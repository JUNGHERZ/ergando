// The rules of the network allowlist as the server checks them: host
// patterns (src/egress/hosts.ts) and the names of variables
// (src/egress/names.ts), so the forms say what is wrong before saving does.
// src/ui/egress-rules.test.ts checks that both sides decide alike.
// No imports: the test loads this file as it is.

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

/**
 * A host pattern: api.example.com (that host only) or *.example.com (every subdomain, at any depth, not
 * example.com itself); at least two labels, the last not all digits; no IP address, no port, no scheme, no path
 */
export const HOST_PATTERN_RE = new RegExp(`^(?:\\*\\.)?(?=[^*]{1,253}$)${LABEL}(?:\\.${LABEL})+(?<!\\.[0-9]+)$`);

/** A pattern as the server stores it: trimmed, in lower case */
export function normalizePattern(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Whether a typed pattern is one the server takes (after normalizing) */
export function isHostPattern(raw: string): boolean {
  const p = normalizePattern(raw);
  return p.length <= 255 && HOST_PATTERN_RE.test(p);
}

/** The patterns of a list the server would refuse, as typed */
export function badPatterns(list: readonly string[]): string[] {
  return list.filter((p) => !isHostPattern(p));
}

/** A variable's name: capitals, digits and underscores, not starting with a digit, at most 128 characters */
export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;

const RESERVED_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "OLDPWD", "HOSTNAME", "LANG", "LANGUAGE", "TZ", "TERM", "TERMINFO",
  "TMPDIR", "TMP", "TEMP", "MAIL", "BASH_ENV", "ENV", "IFS", "CDPATH", "GLOBIGNORE", "SHELLOPTS", "BASHOPTS",
  "PROMPT_COMMAND", "PS1", "PS2", "PS3", "PS4", "HISTFILE", "EDITOR", "VISUAL", "PAGER", "GCONV_PATH", "GLIBC_TUNABLES",
  "HOSTALIASES", "LOCALDOMAIN", "RES_OPTIONS", "NLSPATH", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "CURL_HOME", "NETRC",
  "WGETRC", "CLASSPATH", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "RUBYOPT", "RUBYLIB", "VIRTUAL_ENV",
  "GNUPGHOME", "RUN_ID", "WORK_DIR", "INPUT_DIR", "OUTPUT_DIR",
]);

const RESERVED_PREFIXES = [
  "LC_", "LD_", "BASH_", "NODE_", "NPM_CONFIG_", "YARN_", "PYTHON", "PIP_", "UV_", "CONDA_", "PERL", "GIT_", "SSH_",
  "SSL_CERT_", "OPENSSL_", "MALLOC_", "XDG_", "DOTNET_", "ERGANDO_",
];

/** Why a name cannot be an entry's variable, or null when it can: one Ergando sets or that steers programs is reserved */
export function secretNameProblem(name: string): "format" | "reserved" | null {
  if (!SECRET_NAME_RE.test(name)) return "format";
  if (name === "PROXY" || name.endsWith("_PROXY")) return "reserved";
  if (RESERVED_NAMES.has(name)) return "reserved";
  if (RESERVED_PREFIXES.some((p) => name.startsWith(p))) return "reserved";
  return null;
}

/** The shortest value of an environment_variable: the proxy swaps it back for its placeholder in every answer */
export const ENV_VALUE_MIN = 8;
/** At most this many hosts per entry */
export const ENV_HOSTS_MAX = 20;
/** At most this many hosts in an agent's allow_hosts */
export const ALLOW_HOSTS_MAX = 50;

/** Why a value cannot be an environment_variable's: visible ASCII only (it goes into headers), at least 8 characters */
export function envValueProblem(value: string): "chars" | "short" | null {
  if (value === "") return null;
  if (!/^[\x21-\x7e]+$/.test(value)) return "chars";
  if (value.length < ENV_VALUE_MIN) return "short";
  return null;
}
