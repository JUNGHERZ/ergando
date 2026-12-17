// One toast for the whole UI. GlassKit's glk-toast is shown imperatively
// (show(); since 1.19 a toast in the markup stays hidden), so a view calls
// toast() at the moment something happened instead of rendering one from state.
//
// Beside the short notes there is one standing offer with a button, so far only
// "A new version of Ergando · Reload" (ui/src/sw-update.ts): it stays until
// someone uses the button or the ×. A note in between takes the toast for its
// time, and the offer comes back once the note has gone.

type Variant = "success" | "error" | "warning";
interface ShowOptions {
  variant?: Variant | null;
  duration?: number;
  action?: { label: string; value: string };
}
type ToastElement = HTMLElement & { show(message: string, options?: ShowOptions): void };

interface Offer {
  message: string;
  label: string;
  value: string;
  closeLabel: string;
  /** An SVG as text, without a stroke of its own: it takes the toast's colour */
  icon?: string;
  onAction: () => void;
  /** The × or Escape turned it down */
  onClose?: () => void;
}

let element: ToastElement | null = null;
/** The standing offer, or null */
let pending: Offer | null = null;
/** What the toast shows now */
let showing: "offer" | "note" | null = null;

function host(): ToastElement {
  if (element) return element;
  const el = document.createElement("glk-toast") as ToastElement;
  el.addEventListener("glk-action", (e) => {
    const action = (e as CustomEvent<{ action?: string }>).detail?.action;
    if (showing !== "offer" || !pending || action !== pending.value) return;
    const { onAction } = pending;
    pending = null;
    onAction();
  });
  // The × or Escape: the offer is turned down
  el.addEventListener("glk-close", () => {
    if (showing !== "offer" || !pending) return;
    const { onClose } = pending;
    pending = null;
    onClose?.();
  });
  // A note has run out: a standing offer comes back
  el.addEventListener("glk-dismiss", () => {
    if (showing === "note" && pending) showOffer(el, pending);
  });
  document.body.append(el);
  element = el;
  return el;
}

function setIcon(el: HTMLElement, svg: string): void {
  el.querySelector('[slot="icon"]')?.remove();
  if (!svg) return;
  const holder = document.createElement("template");
  holder.innerHTML = svg;
  const icon = holder.content.firstElementChild;
  if (!icon) return;
  icon.setAttribute("slot", "icon");
  el.append(icon);
}

function showOffer(el: ToastElement, offer: Offer): void {
  showing = "offer";
  setIcon(el, offer.icon ?? "");
  el.setAttribute("close-label", offer.closeLabel);
  el.show(offer.message, { variant: null, action: { label: offer.label, value: offer.value } });
}

export function toast(message: string, variant: Variant = "success", duration = variant === "success" ? 3500 : 6000): void {
  const el = host();
  showing = "note";
  setIcon(el, "");
  el.show(message, { variant, duration });
}

/** Whether an offer stands (one does not push another aside). */
export function hasOffer(): boolean {
  return pending !== null;
}

/** A standing offer with a button; `onAction` runs when it is used. */
export function offer(o: Offer): void {
  pending = o;
  showOffer(host(), o);
}
