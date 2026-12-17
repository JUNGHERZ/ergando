// The results of a run: the files it left in its sandbox's
// output folder, kept when it ended, each with its size and a download. The
// list comes from runs.artifacts; it loads again when the run's log says it
// kept its files (the row of run.artifacts).

import { define, html } from "hybrids";
import { api, download, type Artifact } from "./api.js";
import { t } from "./i18n/index.js";
import { icon } from "./icons.js";
import { tip } from "./tip.js";
import { toast } from "./toast.js";
import { fileSize } from "./files.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface ArtifactsHost extends HTMLElement {
  locale: string;
  run: string;
  /** The seq of the run's row run.artifacts: a new one loads the list again */
  marker: number;
  items: Artifact[] | null;
  load(): Promise<void>;
}

export default define<ArtifactsHost>({
  tag: "ah-run-artifacts",
  locale: "",
  run: {
    value: "",
    observe: (host, value, last) => {
      if (value && value !== last) {
        host.items = null;
        void host.load();
      }
    },
  },
  marker: {
    value: 0,
    observe: (host, value, last) => {
      // A new row run.artifacts: the list anew; on connect the run's own observer loads it, so it does not load twice
      if (last !== undefined && value !== last && host.run) void host.load();
    },
  },
  items: { value: null },
  load: (host) => async () => {
    const run = host.run;
    try {
      const res = await api.artifacts(run);
      if (host.run === run) host.items = res.artifacts;
    } catch (err) {
      if (host.run === run) host.items = [];
      toast(message(err), "error");
    }
  },
  render: (host) => {
    const items = host.items ?? [];
    if (items.length === 0) return html`<div hidden></div>`;
    return html`<div class="e-stack-xs" data-locale="${host.locale}">
      <h3 class="e-pane-title">${t("run.results")}</h3>
      <glk-list bare>
        ${items.map(
          (a) => html`<glk-list-item title="${a.path}" subtitle="${fileSize(a.size)} · ${a.content_type.split(";")[0]}"
            >${icon.file("leading")}${tip(
              t("run.download", { name: a.path }),
              html`<glk-button
                slot="trigger" aria-label="${t("run.download", { name: a.path })}"
                variant="secondary"
                size="sm icon"
                onclick=${() => {
                  void download(a.download, a.path.split("/").pop() ?? a.path).catch((err: unknown) => toast(message(err), "error"));
                }}
                >${icon.install()}</glk-button
              >`,
              "top",
              "trailing",
            )}</glk-list-item
          >`,
        )}
      </glk-list>
    </div>`;
  },
});
