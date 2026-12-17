// A watcher's check in the agent's sandbox: the
// command runs there, as the agent, without a model; a line of its output
// wakes the run. The sandbox is the run's (scope run) or the agent's, with the
// agent's settings as they are now and the narrower of the run's network and
// the agent's; the command runs in the run's folder like the run's own. With the
// network allowlist the check goes out through the egress proxy with
// a token of its own, and its accesses go into the run's log.

import type { SandboxEgressData } from "../core/run-log.js";
import type { RunRow } from "../core/store.js";
import { scrubToken } from "../egress/scrub.js";
import type { EgressService } from "../egress/service.js";
import type { CheckOutcome } from "../engine/waits.js";
import { effectiveTrigger } from "../registry/index.js";
import { narrowNetwork } from "../registry/narrow.js";
import type { AgentRecord } from "../registry/store.js";
import { runDirs, sandboxSpecOf } from "./run.js";
import type { SandboxProvider } from "./types.js";

/** Runs whose count of logged accesses this process knows (the most per run holds across checks) */
const COUNTS_KEPT = 1_000;

/** One check runs at most this long */
const CHECK_TIMEOUT_MS = 60_000;

export function sandboxWatcher(deps: {
  provider: () => SandboxProvider | null;
  reason: () => string | null;
  agent: (name: string) => Promise<AgentRecord | null>;
  caps: { maxCpus: number; maxMemoryBytes: number };
  /** The egress proxy; without it a check with the network allowlist cannot run */
  egress?: Pick<EgressService, "unavailable" | "certificate" | "run">;
  /** The check's accesses into the run's log (with the epoch it slept with), and how many the log holds already */
  record?: (run: RunRow, events: SandboxEgressData[]) => Promise<void>;
  logged?: (runId: string) => Promise<number>;
}): (run: RunRow, check: { command: string; network?: "none" | "allowlist" | "public"; allow_hosts?: string[]; vaults?: string[] }) => Promise<CheckOutcome> {
  const counts = new Map<string, number>();
  return async (run, check) => {
    const provider = deps.provider();
    if (!provider) return { error: `Keine Sandbox: ${deps.reason() ?? "nicht eingerichtet"}` };
    const record = await deps.agent(run.agent);
    const trigger = record && !record.archived_at ? record.spec.triggers.find((t) => t.id === run.trigger) : undefined;
    if (!record || !trigger) return { error: "Den Agenten oder Trigger gibt es nicht mehr.", fatal: true };
    const { effective } = effectiveTrigger(record.spec, trigger);
    // Taken away since the run began: the check cannot go on
    if (!effective.tools.includes("sandbox.exec")) return { error: "Der Agent hat das Werkzeug sandbox.exec nicht mehr.", fatal: true };
    // The narrower of the run's network when it fell asleep and the agent's now: a run that began without one never
    // gets one; a wait from before 0.4.6 knows none and gets none. With allowlist only the hosts and vaults both allow
    const { network, allow_hosts } = narrowNetwork(
      { network: check.network ?? "none", allow_hosts: check.allow_hosts ?? [] },
      { network: effective.policy.network, allow_hosts: effective.policy.allow_hosts },
    );
    const vaults = (check.vaults ?? []).filter((v) => effective.policy.vaults.includes(v));
    const spec = sandboxSpecOf({ agent: run.agent, runId: run.run_id, sandbox: record.spec.sandbox, network, caps: deps.caps, placement: effective.placement });
    const egress = deps.egress;
    if (network === "allowlist") {
      const why = egress ? egress.unavailable : "kein Egress-Proxy in diesem Prozess";
      if (why || !egress) return { error: `Kein Netz allowlist: ${why ?? "kein Egress-Proxy"}` };
      const ca = await egress.certificate().catch(() => null);
      if (ca) spec.egress_ca = ca;
    }
    const info = await provider.ensure(spec);
    const dirs = runDirs(run.run_id);
    // In the run's folder, as its commands run: relative paths mean the same there
    await provider.writeFiles(spec.id, dirs.work, []);
    let env: Record<string, string> = { RUN_ID: run.run_id, WORK_DIR: dirs.work, INPUT_DIR: dirs.input, OUTPUT_DIR: dirs.output };
    // A token of its own for the check, gone when it is done; its accesses count towards the run's most
    let checkEgress: ReturnType<EgressService["run"]> | null = null;
    if (network === "allowlist" && egress) {
      if (!info.egress_proxy) return { error: "Kein Netz allowlist: Der Sandbox-Anbieter nennt keinen Weg zum Egress-Proxy." };
      let logged = counts.get(run.run_id);
      if (logged === undefined) {
        logged = deps.logged ? await deps.logged(run.run_id).catch(() => 0) : 0;
        if (counts.size >= COUNTS_KEPT) counts.delete(counts.keys().next().value!);
        counts.set(run.run_id, logged);
      }
      checkEgress = egress.run(run.run_id, () => ({ network, allow_hosts, vaults }), logged);
      env = { ...(await checkEgress.env(info.egress_proxy, Boolean(spec.egress_ca))), ...env };
    }
    let res;
    try {
      res = await provider.exec(spec.id, {
        command: check.command,
        cwd: dirs.work,
        env,
        timeout_ms: CHECK_TIMEOUT_MS,
        keep_bytes: 4_096,
      });
    } finally {
      if (checkEgress) {
        const events = await checkEgress.close();
        counts.set(run.run_id, (counts.get(run.run_id) ?? 0) + events.length);
        if (events.length > 0) await deps.record?.(run, events).catch(() => undefined);
      }
    }
    // Neither the check's output nor its error ever holds the token, plain or in Base64 (it is gone by now anyway)
    const token = checkEgress?.lastToken ?? null;
    if (token) {
      res = { ...res, stdout: scrubToken(res.stdout, token), stderr: scrubToken(res.stderr, token) };
    }
    if (res.ended !== "exited" || res.exit_code !== 0) {
      const why = {
        exited: `Exit-Code ${res.exit_code}`,
        timeout: "nach 60 s beendet",
        memory: "Speichergrenze erreicht",
        cancelled: "abgebrochen",
        disk: "Datenträger der Sandboxen fast voll",
      }[res.ended];
      return { error: `Die Prüfung in der Sandbox scheiterte (${why})${res.stderr.trim() ? `: ${res.stderr.trim().slice(-300)}` : ""}` };
    }
    const line = res.stdout.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
    return line ? { met: true, observed: line.slice(0, 1_000) } : { met: false, observed: "keine Ausgabe" };
  };
}
