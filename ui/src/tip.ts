// The name of an icon-only control, shown as GlassKit's tooltip (glk-tooltip, 3.32): on hover after a moment, at once
// on keyboard focus and on a long press, never as `title` (it shows neither on focus nor on touch). With `as-label`
// the text names the control, and the control keeps an `aria-label` with the same text: a name before the tooltip
// binds.
import { html } from "hybrids";

type Side = "top" | "bottom" | "start" | "end";
type Template = ReturnType<typeof html>;

/**
 * Wraps a control that carries `slot="trigger"`. With `slot`, the tooltip takes the control's place in another
 * element (a list item's trailing end, a sheet's actions); its host is `display: contents`, so the layout stays.
 */
export const tip = (label: string, control: Template, placement: Side = "bottom", slot?: string): Template =>
  slot
    ? html`<glk-tooltip slot="${slot}" as-label placement="${placement}">${control}${label}</glk-tooltip>`
    : html`<glk-tooltip as-label placement="${placement}">${control}${label}</glk-tooltip>`;

/**
 * For a button whose words show only where there is room (`<span class="e-wide-only">`): on a phone, and in a table
 * laid out as cards, only its icon is left, and the tooltip names it there; where its words show, the tooltip does
 * not repeat them (ergando.css, .e-tip-narrow). Wraps a control with `slot="trigger"`, as tip() does.
 */
export const narrowTip = (label: string, control: Template, placement: Side = "bottom"): Template =>
  html`<glk-tooltip class="e-tip-narrow" as-label placement="${placement}">${control}${label}</glk-tooltip>`;

/**
 * For a control that has to stay where it is (the trigger of a menu, the action of a text field, whose rules reach
 * only the control itself): named by its id, unique in the view's shadow root. Place it after the control's host,
 * so the control is there when the tooltip connects.
 */
export const tipFor = (id: string, label: string, placement: Side = "bottom"): Template =>
  html`<glk-tooltip for="${id}" as-label placement="${placement}">${label}</glk-tooltip>`;
