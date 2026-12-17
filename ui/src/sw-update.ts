// The service worker and new versions. The
// worker (ui/sw.js) serves the interface as one closed state from its cache;
// when the server has a newer one, it loads that in the background and waits.
// Then a toast offers "A new version of Ergando · Reload": using it lets the new
// state take over and reloads the page. The × turns the offer down; the new
// state comes with the next start.
//
// It looks on loading, whenever the page comes back to the front, every 15
// minutes (the interface often stays open for days on a desktop) and when the
// live stream connects again after an outage, which is what a deploy looks like.

import { t } from "./i18n/index.js";
import { offer } from "./toast.js";

/** Two arrows in a circle, without a stroke of its own so it takes the toast's colour */
const REFRESH =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 4v5h-5"/><path d="M3 20v-5h5"/><path d="M5.1 9a7.5 7.5 0 0 1 13.4-2.4L21 9"/><path d="M18.9 15a7.5 7.5 0 0 1-13.4 2.4L3 15"/></svg>';

/** Reload only after "Reload" was used, not when the very first worker takes over */
let reloadRequested = false;
/** The waiting worker the offer was made for: one turned down comes again only with the next load */
let offeredFor: ServiceWorker | null = null;
let registration: ServiceWorkerRegistration | null = null;

function offerUpdate(reg: ServiceWorkerRegistration): void {
  const waiting = reg.waiting;
  // Without a worker before, the page is the new state already
  if (!waiting || !navigator.serviceWorker.controller || waiting === offeredFor) return;
  offeredFor = waiting;
  offer({
    message: t("update.available"),
    label: t("update.reload"),
    value: "reload",
    closeLabel: t("update.later"),
    icon: REFRESH,
    onAction: () => {
      reloadRequested = true;
      // The worker waiting now, not the one the offer was made for: a newer one may have replaced it
      const current = reg.waiting;
      if (current) current.postMessage("skip-waiting");
      else location.reload();
    },
  });
}

/** Asks the server for a newer state (after an outage of the live stream, say). */
export function checkForUpdate(): void {
  void registration?.update().catch(() => undefined);
}

export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloadRequested) location.reload();
  });
  const start = async (): Promise<void> => {
    let reg: ServiceWorkerRegistration | undefined;
    try {
      reg = await navigator.serviceWorker.register("/ui/sw.js", { scope: "/ui/" });
    } catch {
      return;
    }
    // A blocked worker (policy, test browser) sometimes yields nothing
    if (!reg) return;
    registration = reg;
    offerUpdate(reg);
    reg.addEventListener("updatefound", () => {
      const worker = reg.installing;
      worker?.addEventListener("statechange", () => {
        if (worker.state === "installed") offerUpdate(reg);
      });
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkForUpdate();
    });
    setInterval(checkForUpdate, 15 * 60_000);
  };
  if (document.readyState === "complete") void start();
  else window.addEventListener("load", () => void start(), { once: true });
}
