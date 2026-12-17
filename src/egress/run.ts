// A run's side of the egress proxy: its lease (the token in the
// proxy URL of its commands, while its sandbox is open), the variables a
// command with the network allowlist gets, and the journal of its accesses,
// which the run's worker writes as events. The rules the proxy applies are
// the run's rights as they are at each connection: a host or a vault taken
// away holds at once.

import type { SandboxEgressData } from "../core/run-log.js";
import type { EnvEntry, VaultStore } from "../core/vault.js";
import { EGRESS_CA_BUNDLE, EGRESS_CA_FILE, type SandboxNetwork } from "../sandbox/types.js";
import { EgressJournal } from "./journal.js";
import type { EgressEntry, EgressLease, EgressLeaseOptions, EgressProxy, EgressRules } from "./proxy.js";

/** The rights that decide what goes through: the network, its hosts, the vaults in the agent's order */
export interface EgressRights {
  network: SandboxNetwork;
  allow_hosts: string[];
  vaults: string[];
}

/**
 * The entries a run binds, one per variable: the first vault in the agent's
 * order wins, the others are shadowed (the run's log says so).
 */
export function bindEntries(entries: readonly EnvEntry[]): { active: EnvEntry[]; shadowed: Array<{ secret_name: string; vault: string; shadowed: string[] }> } {
  const byName = new Map<string, EnvEntry>();
  const covered = new Map<string, string[]>();
  for (const e of entries) {
    const first = byName.get(e.secret_name);
    if (!first) byName.set(e.secret_name, e);
    else covered.set(e.secret_name, [...(covered.get(e.secret_name) ?? []), e.vault]);
  }
  return {
    active: [...byName.values()],
    shadowed: [...covered.entries()].map(([secret_name, vaults]) => ({ secret_name, vault: byName.get(secret_name)!.vault, shadowed: vaults })),
  };
}

/** The variables that send a command's clients through the proxy and make them trust the egress CA */
export function proxyEnv(url: string, withCa: boolean): Record<string, string> {
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    // curl reads only the lower-case http_proxy; most clients both
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    // Node 22 sends fetch and https through HTTP(S)_PROXY only with this
    NODE_USE_ENV_PROXY: "1",
    // ...and then warns on stderr of every Node command that EnvHttpProxyAgent is experimental, which reads as an error
    NODE_OPTIONS: "--disable-warning=UNDICI-EHPA",
    ...(withCa
      ? {
          NODE_EXTRA_CA_CERTS: EGRESS_CA_FILE,
          SSL_CERT_FILE: EGRESS_CA_BUNDLE,
          REQUESTS_CA_BUNDLE: EGRESS_CA_BUNDLE,
          CURL_CA_BUNDLE: EGRESS_CA_BUNDLE,
          GIT_SSL_CAINFO: EGRESS_CA_BUNDLE,
          PIP_CERT: EGRESS_CA_BUNDLE,
        }
      : {}),
  };
}

/** How long the proxy goes by the rules it last got for a run: a right taken away holds within about this */
export const RULES_FRESH_MS = 1_000;

export class RunEgress {
  private lease: EgressLease | null = null;
  private last: string | null = null;
  private readonly journal: EgressJournal;
  private readonly noted = new Set<string>();
  /** The rules the proxy asked for last, and when: asked for anew (rights and entries) once they are older than RULES_FRESH_MS */
  private fresh: { at: number; rules: Promise<EgressRules> } | null = null;

  constructor(
    private readonly d: {
      proxy: EgressProxy;
      vault: Pick<VaultStore, "envEntries"> | null;
      /** The values of the run's entries, from its tenant's vault; without it the proxy's own */
      values?: EgressLeaseOptions["values"];
      runId: string;
      /** The run's rights as they are now */
      rights: () => EgressRights;
      /** Accesses the run logged before (a resumed run): they count towards its most */
      logged?: number;
      /**
       * Brings the rights up to date from the agent and trigger as they are now (the runner's refresh): asked
       * at most once in RULES_FRESH_MS while a command runs, so that a right taken away reaches the proxy
       * during the command, not only at the next tool call
       */
      refresh?: () => Promise<void>;
    },
  ) {
    this.journal = new EgressJournal(undefined, d.logged ?? 0);
  }

  /** The run's token while its lease is open (output of a command is cleaned of it) */
  get token(): string | null {
    return this.lease?.token ?? null;
  }

  /** The last token handed out, also after its lease closed (a check's output is cleaned of it afterwards) */
  get lastToken(): string | null {
    return this.last;
  }

  private async entries(vaults: readonly string[]): Promise<EnvEntry[]> {
    if (!this.d.vault || vaults.length === 0) return [];
    const { active, shadowed } = bindEntries(await this.d.vault.envEntries(vaults));
    for (const s of shadowed) {
      if (this.noted.has(s.secret_name)) continue;
      this.noted.add(s.secret_name);
      this.journal.push({ kind: "shadowed", secret_name: s.secret_name, vault: s.vault, shadowed: s.shadowed });
    }
    return active;
  }

  /** The rules for the proxy: the same promise for every access within RULES_FRESH_MS, then asked for anew */
  private rules(): Promise<EgressRules> {
    const now = Date.now();
    if (this.fresh && now - this.fresh.at < RULES_FRESH_MS) return this.fresh.rules;
    const rules = this.currentRules();
    const fresh = { at: now, rules };
    this.fresh = fresh;
    // A failed question is not kept: the next access asks again
    rules.catch(() => {
      if (this.fresh === fresh) this.fresh = null;
    });
    return rules;
  }

  private async currentRules(): Promise<EgressRules> {
    await this.d.refresh?.();
    const r = this.d.rights();
    // Narrowed away from allowlist since the command began: nothing goes out any more
    if (r.network !== "allowlist") return { allowHosts: [], entries: [] };
    // Entries without a value too: the proxy says in the run's log why it put none in
    const entries: EgressEntry[] = (await this.entries(r.vaults)).map((e) => ({ ref: `${e.vault}/${e.name}`, secret_name: e.secret_name, placeholder: e.placeholder, allowed_hosts: e.allowed_hosts, injection_location: e.injection_location }));
    return { allowHosts: [...r.allow_hosts], entries };
  }

  /**
   * The variables of a command with the network allowlist: the proxy with the
   * run's token at `address` (host:port, as the sandbox's engine reports it),
   * the CA (when the sandbox has it) and each bound entry's placeholder
   */
  async env(address: string, withCa: boolean): Promise<Record<string, string>> {
    // Opened anew (the end of the run was refused for a message), the lease keeps the run's token
    this.lease ??= this.d.proxy.open({
      runId: this.d.runId,
      rules: () => this.rules(),
      record: (data) => this.journal.push(data),
      ...(this.d.values ? { values: this.d.values } : {}),
      ...(this.last ? { token: this.last } : {}),
    });
    this.last = this.lease.token;
    const placeholders = Object.fromEntries((await this.entries(this.d.rights().vaults)).map((e) => [e.secret_name, e.placeholder]));
    return { ...placeholders, ...proxyEnv(`http://run-${this.d.runId}:${this.lease.token}@${address}`, withCa) };
  }

  /** The accesses to write now */
  drain(): SandboxEgressData[] {
    return this.journal.drain();
  }

  /**
   * The run leaves its worker (asleep, waiting, ended) or the check is done: the token goes, what was open ends,
   * and the rest of the journal with its summary is to be written. A later command opens a new lease.
   */
  async close(): Promise<SandboxEgressData[]> {
    const lease = this.lease;
    this.lease = null;
    this.fresh = null;
    await lease?.close();
    return this.journal.final();
  }
}
