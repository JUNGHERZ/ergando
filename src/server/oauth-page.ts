// The pages of OAuth's sign-in (src/server/oauth.ts): the consent page that
// asks for the start token, and the pages that only say something. Plain HTML
// without a script, in the browser's language, in the frame of the approval
// page (light and dark follow the system). Every value from the request is
// escaped; the host a code goes to stands out, as the MCP specification asks.

import type { Locale } from "../i18n/locales.js";
import { t } from "../i18n/index.js";
import { esc } from "../tools/notify-mail.js";
import { frame, until } from "./approve-page.js";
import type { ClientView } from "../core/oauth-store.js";

const STYLE = `  .target { font-size: 19px; font-weight: 700; overflow-wrap: anywhere; }
  .sub { display: block; color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
  input[type=password] { width: 100%; border: 1px solid var(--line); border-radius: 10px; padding: 10px; font: inherit; background: var(--card); color: var(--text); margin-bottom: 6px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
  button.secondary { background: transparent; color: var(--text); border: 1px solid var(--line); }
  .alert { border-left: 4px solid #c0392b; padding: 8px 12px; background: var(--bg); border-radius: 8px; }
  .rights { border-left: 4px solid var(--warn); padding: 10px 12px; background: var(--bg); border-radius: 8px; margin-top: 4px; }
  .rights label { display: flex; gap: 8px; align-items: flex-start; color: var(--text); font-size: 15px; font-weight: 600; margin: 0; cursor: pointer; }
  .rights input { width: 18px; height: 18px; margin: 2px 0 0; flex: none; accent-color: var(--warn); }
  .rights p { margin: 6px 0 0 26px; }
  a.back { display: inline-block; margin: 4px 0 12px; border-radius: 12px; padding: 12px 20px; font-weight: 600; text-decoration: none; background: var(--accent); color: #fff; }
`;

/** The host of a return address, as the page shows it */
export function hostOf(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

export interface ConsentView {
  client: ClientView;
  redirect_uri: string;
  /** The return address is on this computer (localhost, 127.0.0.1, [::1]) */
  local: boolean;
  /** The request's key, for the form */
  key: string;
  expires_at: string;
  /** After a wrong start token: the tries left */
  left?: number;
  /** The box for full rights as the person left it; unticked at first */
  full?: boolean;
}

export function consentPage(locale: Locale, v: ConsentView): string {
  const name = v.client.name || hostOf(v.redirect_uri);
  const title = t(locale, "oauth.title", { name });
  const who = v.client.verified
    ? t(locale, "oauth.app_verified", { name: v.client.name, host: v.client.host })
    : v.client.name
      ? t(locale, "oauth.app_claimed", { name: v.client.name })
      : t(locale, "oauth.app_unnamed");
  return frame(
    locale,
    title,
    `<h1>${esc(title)}</h1>
<p>${esc(t(locale, "oauth.lead"))}</p>
<dl>
<dt>${esc(t(locale, "oauth.k_app"))}</dt><dd>${esc(who)}</dd>
<dt>${esc(t(locale, "oauth.k_return"))}</dt><dd><span class="target">${esc(hostOf(v.redirect_uri))}</span><span class="sub">${esc(v.redirect_uri)}</span></dd>
<dt>${esc(t(locale, "oauth.k_access"))}</dt><dd>${esc(t(locale, "oauth.access"))}</dd>
<dt>${esc(t(locale, "oauth.k_lasts"))}</dt><dd>${esc(t(locale, "oauth.lasts"))}</dd>
</dl>
${v.local ? `<p class="note">${esc(t(locale, "oauth.local"))}</p>\n` : ""}${v.left !== undefined ? `<p class="alert" role="alert">${esc(t(locale, "oauth.wrong_token", { count: v.left }))}</p>\n` : ""}<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${esc(v.key)}">
<label for="start_token">${esc(t(locale, "oauth.token_label"))}</label>
<input id="start_token" name="start_token" type="password" autocomplete="current-password" required autofocus>
<p class="muted">${esc(t(locale, "oauth.token_hint"))}</p>
<div class="rights">
<label><input type="checkbox" name="rights" value="full" aria-describedby="rights_warning"${v.full ? " checked" : ""}> ${esc(t(locale, "oauth.full_label"))}</label>
<p class="muted" id="rights_warning">${esc(t(locale, "oauth.full_warning"))}</p>
</div>
<div class="actions">
<button type="submit" name="decision" value="allow">${esc(t(locale, "oauth.allow"))}</button>
<button type="submit" name="decision" value="deny" class="secondary" formnovalidate>${esc(t(locale, "oauth.deny"))}</button>
</div>
</form>
<p class="muted" style="margin-top:14px">${esc(t(locale, "oauth.expires", { until: until(locale, v.expires_at) }))}</p>`,
    STYLE,
  );
}

/** A page that only says something */
export function noticePage(locale: Locale, title: string, text: string): string {
  return frame(locale, title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`, STYLE);
}

/**
 * A page with the way back to the app: for an error or a denial before the start token was checked, when the
 * return address is not on this computer. The person follows the link or not (RFC 9700 §4.11.2).
 */
export function backPage(locale: Locale, title: string, text: string, back: string): string {
  const host = hostOf(back);
  return frame(
    locale,
    title,
    `<h1>${esc(title)}</h1><p>${esc(text)}</p>
<a class="back" href="${esc(back)}" rel="noreferrer">${esc(t(locale, "oauth.back", { host }))}</a>
<p class="muted">${esc(t(locale, "oauth.back_hint", { host }))}</p>`,
    STYLE,
  );
}
