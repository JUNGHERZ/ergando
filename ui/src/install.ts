// Installing Ergando as an app. The manifest
// (/ui/manifest.webmanifest) and the service worker make the interface
// installable; this module offers it.
//
// Chromium browsers (Chrome, Edge, Samsung Internet …) announce with
// `beforeinstallprompt` that the page can be installed. The event is kept, and
// "Install app" in the account menu plays it back. Once per device the
// interface also offers it as a toast, after sign-in, which can be turned down
// for good. Safari (iPhone, iPad, Mac) has neither the event nor a button: there
// the same entry says how it goes (Share → Add to Home Screen; File → Add to
// Dock). Running as an installed app (display-mode standalone), there is
// nothing to offer. Every change says so with the window event "install-changed".

import { t } from "./i18n/index.js";
import { hasOffer, offer, toast } from "./toast.js";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform?: string }>;
}

/** How this browser installs: its own prompt, the steps in Safari on iPhone/iPad or on the Mac, or not at all */
export type InstallWay = "prompt" | "ios" | "mac" | null;

/** Set once the offer was used or turned down: it does not come again on this device */
const OFFER_KEY = "ergando.install-offer";

/** A tray with an arrow into it, without a stroke of its own so it takes the toast's colour */
const INSTALL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11"/><path d="m7.5 10 4.5 4.5 4.5-4.5"/><path d="M4.5 15.5v3a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3"/></svg>';

let deferred: InstallPromptEvent | null = null;
/** Signed in: only then the toast may offer it */
let ready = false;

const standalone = typeof matchMedia === "function" ? matchMedia("(display-mode: standalone)") : null;

/** Running as an installed app */
export function isStandalone(): boolean {
  return Boolean(standalone?.matches) || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function isIOS(): boolean {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac, but with touch
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** Safari on a Mac: from version 17 it adds web apps to the Dock */
function isMacSafari(): boolean {
  const ua = navigator.userAgent;
  if (!/Macintosh/.test(ua) || navigator.maxTouchPoints > 1) return false;
  if (!/Safari\//.test(ua) || /Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|OPR/.test(ua)) return false;
  const version = /Version\/(\d+)/.exec(ua);
  return version !== null && Number(version[1]) >= 17;
}

export function installWay(): InstallWay {
  if (isStandalone()) return null;
  if (deferred) return "prompt";
  if (isIOS()) return "ios";
  if (isMacSafari()) return "mac";
  return null;
}

function changed(): void {
  window.dispatchEvent(new CustomEvent("install-changed"));
}

function remember(): void {
  try {
    localStorage.setItem(OFFER_KEY, "1");
  } catch {
    // the offer may come again on the next start
  }
}

function offeredBefore(): boolean {
  try {
    return localStorage.getItem(OFFER_KEY) !== null;
  } catch {
    return true;
  }
}

/** Plays back the browser's own install dialog (the event can be used once). */
export async function install(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const ev = deferred;
  if (!ev) return "unavailable";
  deferred = null;
  remember();
  changed();
  await ev.prompt();
  return (await ev.userChoice).outcome;
}

function offerOnce(): void {
  if (!ready || !deferred || offeredBefore() || hasOffer()) return;
  offer({
    message: t("install.offer"),
    label: t("install.offer_action"),
    value: "install",
    closeLabel: t("install.later"),
    icon: INSTALL_SVG,
    onAction: () => void install(),
    onClose: remember,
  });
}

/** After sign-in: from now on the toast may offer the installation once. */
export function installReady(): void {
  ready = true;
  offerOnce();
}

export function setupInstall(): void {
  window.addEventListener("beforeinstallprompt", (e) => {
    // Our own entry and offer instead of the browser's bar
    e.preventDefault();
    deferred = e as InstallPromptEvent;
    changed();
    offerOnce();
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    remember();
    changed();
    toast(t("install.done"));
  });
  standalone?.addEventListener("change", changed);
}
