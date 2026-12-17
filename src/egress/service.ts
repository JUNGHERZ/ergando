// The egress proxy of the core as one piece: the CA (made on first
// need, its key sealed with the master key), the proxy and its listener, the
// values it may open (from the vault, nowhere else), and what /health and
// agents.validate say about it. The runner hands each run that opens a sandbox
// with the network allowlist its own RunEgress.

import type { Db } from "mongodb";
import type { SecretBox } from "../core/secret-box.js";
import type { VaultStore } from "../core/vault.js";
import type { EgressHealth } from "../sandbox/types.js";
import type { Locale } from "../i18n/index.js";
import { said, say, type Said, type Text } from "../i18n/said.js";
import { EgressCa } from "./ca.js";
import { EgressProxy, type EgressLimits, type EgressProxyOptions, type EgressResolver } from "./proxy.js";
import { RunEgress, type EgressRights } from "./run.js";

/** What /health says of the network allowlist: the engine's state, this process's proxy, and whether values go in */
export interface EgressState extends EgressHealth {
  /** Whether the proxy can put values in: it needs the egress CA, and that the master key */
  mitm: boolean;
  mitm_reason?: Text;
}

/**
 * The network allowlist as the core offers it on a sandbox provider or a runner: what the core's egress
 * service makes of the engine's state; without the service it is off, whatever the engine says (as sandboxes.list
 * says). Undefined when the engine says nothing and there is no service.
 */
export function egressOn(service: Pick<EgressService, "state"> | undefined, engine: EgressHealth | undefined): EgressHealth | undefined {
  if (service) return service.state(engine);
  return engine ? { state: "off", reason: said("egress.no_proxy") } : undefined;
}

/**
 * An egress state or health in words, in the caller's language: the reasons are codes of the server's
 * catalog until an answer goes out; a runner before 0.7.3 sends German words, which pass as they came.
 */
export function sayEgress<T extends EgressHealth & { mitm_reason?: Text }>(locale: Locale, s: T): Omit<T, "reason" | "mitm_reason"> & { reason?: string; mitm_reason?: string } {
  const { reason, mitm_reason, ...rest } = s;
  return { ...rest, ...(reason !== undefined ? { reason: say(locale, reason) } : {}), ...(mitm_reason !== undefined ? { mitm_reason: say(locale, mitm_reason) } : {}) };
}

export interface EgressServiceOptions {
  db: Db;
  box: SecretBox | null;
  vault: Pick<VaultStore, "envEntries" | "openEnvValues"> | null;
  log: (line: string) => void;
  /** Where the proxy listens (ERGANDO_EGRESS_PORT, ERGANDO_EGRESS_HOST) */
  listen: { port: number; host: string };
  /** Tests: names to addresses, the CAs of upstream servers, other limits */
  resolve?: EgressResolver;
  upstreamCa?: string[];
  limits?: Partial<EgressLimits>;
}

/** The values of entries by reference (`<vault>/<name>`), opened by one vault */
function valuesOf(vault: Pick<VaultStore, "openEnvValues"> | null): EgressProxyOptions["values"] {
  return async (refs) => {
    if (!vault) return { values: new Map(), failed: refs.map((ref) => ({ ref, reason: "kein Tresor", code: "no_vault" as const })) };
    return vault.openEnvValues(
      refs.map((ref) => {
        const slash = ref.indexOf("/");
        return { vault: ref.slice(0, slash), name: ref.slice(slash + 1) };
      }),
    );
  };
}

export class EgressService {
  readonly proxy: EgressProxy;
  readonly ca: EgressCa | null;
  private listenProblem: Said | null = said("egress.not_started");
  /** Where this process reaches its own listener once it listens (the egress tunnel dials it) */
  private at: { host: string; port: number } | null = null;

  constructor(private readonly d: EgressServiceOptions) {
    this.ca = d.box ? new EgressCa(d.db, d.box, d.log) : null;
    this.proxy = new EgressProxy({
      ca: this.ca,
      values: valuesOf(d.vault),
      log: d.log,
      ...(d.resolve ? { resolve: d.resolve } : {}),
      ...(d.upstreamCa ? { upstreamCa: d.upstreamCa } : {}),
      ...(d.limits ? { limits: d.limits } : {}),
    });
  }

  /** The listener of the core (the daemon only; the local CLI runs nothing) */
  async start(): Promise<void> {
    const { port, host } = this.d.listen;
    try {
      const at = await this.proxy.listen(port, host);
      this.listenProblem = null;
      // A listener on every address is reached on loopback
      this.at = { host: at.address === "0.0.0.0" ? "127.0.0.1" : at.address === "::" ? "::1" : at.address, port: at.port };
      this.d.log(`[egress] Egress-Proxy hört auf ${at.address}:${at.port}`);
    } catch (err) {
      this.listenProblem = said("egress.not_listening", { at: `${host}:${port}`, error: err instanceof Error ? err.message : String(err) });
      this.d.log(`[egress] Achtung: ${say("de", this.listenProblem)}; Sandboxen mit dem Netz allowlist laufen nicht`);
    }
  }

  /** Where the egress tunnel passes a runner's connections: this process's listener, or null */
  get listening(): { host: string; port: number } | null {
    return this.listenProblem ? null : this.at;
  }

  /** Why sandboxes with the network allowlist cannot run from this process, or null; German, as a run's log is */
  get unavailable(): string | null {
    return this.listenProblem ? say("de", this.listenProblem) : null;
  }

  /** The CA's certificate for a sandbox's spec; null without master key (then nothing is put in) */
  async certificate(): Promise<string | null> {
    return this.ca ? this.ca.certificate() : null;
  }

  /** Why no value can be put in (no master key, no CA), or null */
  get mitmUnavailable(): Said | null {
    return this.ca ? this.ca.unavailable : said("egress.no_master_key");
  }

  /** The state as /health says it, with what the sandboxes' engine reported; its reasons in words with sayEgress */
  state(engine: EgressHealth | undefined): EgressState {
    const mitm = this.mitmUnavailable;
    const base: EgressHealth = this.listenProblem ? { state: "off", reason: this.listenProblem } : (engine ?? { state: "off", reason: said("egress.no_engine") });
    return { ...base, mitm: mitm === null, ...(mitm ? { mitm_reason: mitm } : {}) };
  }

  /** A run's side: its lease while its sandbox is open, its variables, its journal; `refresh` brings `rights` up to date */
  run(runId: string, rights: () => EgressRights, logged = 0, refresh?: () => Promise<void>): RunEgress {
    return new RunEgress({ proxy: this.proxy, vault: this.d.vault, runId, rights, logged, ...(refresh ? { refresh } : {}) });
  }

  /**
   * The same proxy and CA for a tenant: its runs' entries and values come from its own vault, never from
   * another tenant's. The listener, the CA and closing stay the installation's.
   */
  forVault(vault: Pick<VaultStore, "envEntries" | "openEnvValues"> | null): EgressService {
    const values = valuesOf(vault);
    const tenant = Object.create(this) as EgressService;
    tenant.run = (runId, rights, logged = 0, refresh) => new RunEgress({ proxy: this.proxy, vault, values, runId, rights, logged, ...(refresh ? { refresh } : {}) });
    tenant.start = async () => undefined;
    tenant.close = async () => undefined;
    return tenant;
  }

  async close(): Promise<void> {
    await this.proxy.close();
  }
}
