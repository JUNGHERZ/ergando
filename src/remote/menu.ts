// Remote CLI menu: @clack/prompts (intro/select/spinner/note) + picocolors.
// Claude Code-style menu navigation against the Fastify API, in the CLI's language.
// What the server says shows the characters a terminal acts on as escapes.

import { confirm, intro, isCancel, note, outro, select, spinner } from "@clack/prompts";
import pc from "picocolors";
import { ErgandoClient, ApiError } from "./client.js";
import { runAndFollow, watch } from "./watch.js";
import { t } from "./i18n/index.js";
import { agentLines, sourceLines, statsLines } from "./views.js";
import { visible, visibleDeep } from "./visible.js";

const c = pc;

function statusColor(status: string): string {
  if (status === "ok") return c.green(status);
  if (status === "error") return c.red(status);
  if (status === "escalated") return c.yellow(status);
  return c.dim(status);
}

export async function runMenu(client: ErgandoClient, url: string): Promise<void> {
  const stats = visibleDeep(await client.stats());
  intro(`${c.bold("Ergando")} ${c.dim(`— ${t("menu.remote")} ·`)} ${c.cyan(visible(url))} ${c.dim(`· ${t("menu.model", { model: stats.model })}`)}`);

  let running = true;
  while (running) {
    const action = await select({
      message: t("menu.question"),
      options: [
        { value: "dashboard", label: t("menu.dashboard"), hint: t("menu.dashboard_hint") },
        { value: "agents", label: t("menu.agents"), hint: t("menu.agents_hint") },
        { value: "skills", label: t("menu.triggers"), hint: t("menu.triggers_hint") },
        { value: "sources", label: t("menu.sources"), hint: t("menu.sources_hint") },
        { value: "escalations", label: t("menu.escalations"), hint: t("menu.escalations_hint") },
        { value: "events", label: t("menu.events"), hint: t("menu.events_hint") },
        { value: "live", label: t("menu.live"), hint: t("menu.live_hint") },
        { value: "run", label: t("menu.run"), hint: t("menu.run_hint") },
        { value: "reload", label: t("menu.reload"), hint: t("menu.reload_hint") },
        { value: "exit", label: t("menu.exit") },
      ],
    });
    if (isCancel(action) || action === "exit") {
      running = false;
      break;
    }

    try {
      if (action === "dashboard") await showDashboard(client);
      else if (action === "agents") await showAgents(client);
      else if (action === "skills") await showSkills(client);
      else if (action === "sources") await showSources(client);
      else if (action === "escalations") await showEscalations(client);
      else if (action === "events") await showEvents(client);
      else if (action === "live") await doWatch(client);
      else if (action === "run") await doRun(client);
      else if (action === "reload") await doReload(client);
    } catch (err) {
      if (err instanceof ApiError) {
        note(c.red(t("error.api", { status: err.status, message: visible(err.message) })), t("menu.error"));
      } else {
        note(c.red(visible(err instanceof Error ? err.message : String(err))), t("menu.error"));
      }
    }
  }
  outro(c.dim(t("menu.bye")));
}

async function showDashboard(client: ErgandoClient): Promise<void> {
  const [stats, sources] = await Promise.all([client.stats(), client.sources()]);
  const lines = [...statsLines(stats), "", c.bold(t("sources.title")), ...sourceLines(sources).map((l) => `  ${l}`)];
  note(lines.join("\n"), t("menu.dashboard"));
}

async function showAgents(client: ErgandoClient): Promise<void> {
  const lines = agentLines(await client.agents());
  note(lines.join("\n") || c.dim(t("agents.none")), t("menu.agents"));
}

async function showSkills(client: ErgandoClient): Promise<void> {
  const answer = await client.skills();
  const { skills, errors } = visibleDeep(answer);
  for (const e of errors) note(c.yellow(e), t("triggers.load_error"));
  if (skills.length === 0) {
    note(c.dim(t("triggers.none")), t("menu.triggers"));
    return;
  }
  const pick = await select({
    message: t("triggers.pick"),
    options: [
      // Shown visible, looked up as the server named it
      ...skills.map((s, i) => ({
        value: answer.skills[i]?.name ?? s.name,
        label: `${s.name}${s.enabled ? "" : ` (${t("state.disabled")})`}${s.fastPath ? " ⚡" : ""}`,
        hint: s.description.slice(0, 60),
      })),
      { value: "__back", label: t("menu.back") },
    ],
  });
  if (isCancel(pick) || pick === "__back") return;
  const detail = await client.skill(pick);
  note(visible(detail.raw.trim()), visible(pick));
}

async function showSources(client: ErgandoClient): Promise<void> {
  const lines = sourceLines(await client.sources());
  note(lines.join("\n") || c.dim(t("sources.none")), t("sources.title"));
}

async function showEscalations(client: ErgandoClient): Promise<void> {
  const { escalations } = visibleDeep(await client.escalations());
  if (escalations.length === 0) {
    note(c.green(t("escalations.none")), t("escalations.title"));
    return;
  }
  const pick = await select({
    message: t("escalations.open"),
    options: [
      ...escalations.map((e) => ({
        value: Number(e.id),
        label: `#${String(e.id)} [${String(e.skill)}] „${String(e.subject).slice(0, 40)}…"`,
        hint: String(e.reason).slice(0, 60),
      })),
      { value: -1, label: t("menu.back") },
    ],
  });
  if (isCancel(pick) || pick === -1) return;
  const yes = await confirm({ message: t("escalations.confirm", { id: pick }), active: t("prompt.yes"), inactive: t("prompt.no") });
  if (isCancel(yes) || !yes) return;
  await client.resolveEscalation(pick);
  note(c.green(`✔ ${t("escalations.resolved", { id: pick })}`), t("escalations.title"));
}

async function showEvents(client: ErgandoClient): Promise<void> {
  const limit = await select({
    message: t("events.how_many"),
    options: [
      { value: 20, label: "20" },
      { value: 50, label: "50" },
      { value: 100, label: "100" },
      { value: 200, label: "200" },
    ],
  });
  if (isCancel(limit)) return;
  const { events } = visibleDeep(await client.events(limit));
  const lines = events.map(
    (e) =>
      `${c.dim(String(e.ts).slice(11, 19))}  ${statusColor(String(e.status)).padEnd(18)}  ${String(e.tool)} ${c.dim("—")} ${String(e.detail).slice(0, 80)}`,
  );
  note(lines.join("\n") || c.dim(t("events.none")), `${t("menu.events")} (${events.length})`);
}

async function doRun(client: ErgandoClient): Promise<void> {
  const spin = spinner();
  spin.start(t("run.queuing"));
  // The scheduler works asynchronously — we listen first and then enqueue, otherwise
  // the spinner would vanish immediately and nobody would know the result.
  const seen: string[] = [];
  const outcome = await runAndFollow(client, (line) => {
    seen.push(line);
    spin.message(line.replace(/\s+/g, " ").slice(0, 70));
  });
  spin.stop(t("run.finished"));
  if (!outcome) {
    note(c.red(t("run.connection_ended")), t("menu.run"));
    return;
  }
  const summary =
    Object.entries(outcome.byStatus)
      .map(([k, v]) => `${v} ${visible(k)}`)
      .join(" · ") || t("watch.runs", { count: 0 });
  note(
    [
      outcome.runs > 0 || outcome.queued === 0
        ? `${outcome.error ? c.red("✖") : c.green("✔")} ${t("watch.runs", { count: outcome.runs })} · ${summary}`
        : `${outcome.error ? c.red("✖") : c.green("✔")} ${t("run.queued_live", { count: outcome.queued })}`,
      ...(outcome.error ? [c.red(visible(outcome.error))] : []),
      ...seen.slice(-8),
    ].join("\n"),
    t("menu.run"),
  );
}

async function doWatch(client: ErgandoClient): Promise<void> {
  note(c.dim(t("menu.live_note")), t("menu.live"));
  const ac = new AbortController();
  const onSigint = (): void => ac.abort();
  process.on("SIGINT", onSigint);
  try {
    await watch(client, (line) => console.log(line), ac.signal);
  } catch (err) {
    if (!ac.signal.aborted) throw err;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

async function doReload(client: ErgandoClient): Promise<void> {
  const spin = spinner();
  spin.start(t("reload.running"));
  await client.reload();
  spin.stop(c.green(`✔ ${t("reload.done")}`));
}
