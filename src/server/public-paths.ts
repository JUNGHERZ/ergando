// The addresses the server answers without a bearer, and among them those whose
// path holds a key: whoever has such an address has the
// permission. The links of an approval mail and of a question's mail, a one-time
// upload address, the MCP client's login link. Their key never goes into a log
// or onto the live stream, whose events every token sees: one list says which
// paths hold one, the auth hook lets them through, every error handler hides
// their key, and a public route with a parameter in its path that is in neither
// list below cannot be registered (app.ts). So a new kind of link cannot be
// public without its key being hidden.

/** The public paths whose remainder is a key */
export const KEYED_PATHS = ["/approve/", "/answer/", "/upload/", "/oauth/mcp-login/"] as const;

/** Public routes whose parameter is no key: the name of a source, a file of the web UI */
export const NAMED_ROUTES: ReadonlySet<string> = new Set(["/trigger/webhook/:name", "/trigger/mailverse/:name", "/ui/*"]);

export function isPublicPath(url: string): boolean {
  // The path alone: /cli?lang=de is as public as /cli
  const q = url.indexOf("?");
  if (q >= 0) url = url.slice(0, q);
  return (
    url === "/health" ||
    url.startsWith("/trigger/webhook/") ||
    // Mailverse's posts carry their own signature
    url.startsWith("/trigger/mailverse/") ||
    url === "/ui" ||
    url.startsWith("/ui/") ||
    url === "/cli" ||
    url.startsWith("/cli/") ||
    // The links of an approval mail and of a question's mail, a one-time upload address,
    // the MCP client's login link: the key in the address is the permission
    KEYED_PATHS.some((prefix) => url.startsWith(prefix)) ||
    // OAuth for the MCP server: its metadata, the sign-in page and the endpoints check what they need themselves
    url === "/.well-known/oauth-protected-resource" ||
    url.startsWith("/.well-known/oauth-protected-resource/") ||
    url === "/.well-known/oauth-authorization-server" ||
    url.startsWith("/oauth/") ||
    url === "/" // UI index
  );
}

/**
 * The address as a log or the live stream may name it: the rest of a
 * keyed path as "…", and the query of an OAuth address as "?…", since the callbacks carry a code and a state
 */
export function hideKeys(url: string): string {
  const prefix = KEYED_PATHS.find((p) => url.startsWith(p));
  if (prefix) {
    const end = url.slice(prefix.length).search(/[?#]/);
    url = `${prefix}…${end < 0 ? "" : url.slice(prefix.length + end)}`;
  }
  return url.replace(/^(\/oauth\/[^?]*)\?.*$/, "$1?…");
}

/**
 * Why a route cannot be registered, or null when it can: a public route with a parameter in its path is one of the
 * keyed paths, or one whose parameter names something (NAMED_ROUTES)
 */
export function unlistedKey(route: string): string | null {
  if (!/[:*]/.test(route) || !isPublicPath(route)) return null;
  if (KEYED_PATHS.some((prefix) => route.startsWith(prefix)) || NAMED_ROUTES.has(route)) return null;
  return `Die öffentliche Route ${route} hat einen Parameter im Pfad: ist er ein Schlüssel, gehört ihr Pfad in KEYED_PATHS, sonst die Route in NAMED_ROUTES (src/server/public-paths.ts)`;
}
