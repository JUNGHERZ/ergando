// The names and placeholders of vault entries of the kind
// environment_variable. Such an entry reaches a sandbox only
// as a variable whose value is a placeholder; the egress proxy puts the real
// value in where the entry allows it. The variable's name must never be one
// that Ergando sets itself or that changes how programs in the sandbox run:
// a placeholder there would break them, or worse, steer them.

import { randomBytes } from "node:crypto";

/** A variable's name: capitals, digits and underscores, not starting with a digit, at most 128 characters */
export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;

/** Names Ergando sets or that steer the shell, the loader, the runtimes, the package managers or the TLS clients */
const RESERVED_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "HOSTNAME",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "TERMINFO",
  "TMPDIR",
  "TMP",
  "TEMP",
  "MAIL",
  "BASH_ENV",
  "ENV",
  "IFS",
  "CDPATH",
  "GLOBIGNORE",
  "SHELLOPTS",
  "BASHOPTS",
  "PROMPT_COMMAND",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "HISTFILE",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "GCONV_PATH",
  "GLIBC_TUNABLES",
  "HOSTALIASES",
  "LOCALDOMAIN",
  "RES_OPTIONS",
  "NLSPATH",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "CURL_HOME",
  "NETRC",
  "WGETRC",
  "CLASSPATH",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "RUBYOPT",
  "RUBYLIB",
  "VIRTUAL_ENV",
  "GNUPGHOME",
  "RUN_ID",
  "WORK_DIR",
  "INPUT_DIR",
  "OUTPUT_DIR",
]);

/** Prefixes of such names: whole families (LC_ALL, LD_PRELOAD, NODE_OPTIONS, PYTHONPATH, GIT_SSH_COMMAND, …) */
const RESERVED_PREFIXES = [
  "LC_",
  "LD_",
  "BASH_",
  "NODE_",
  "NPM_CONFIG_",
  "YARN_",
  "PYTHON",
  "PIP_",
  "UV_",
  "CONDA_",
  "PERL",
  "GIT_",
  "SSH_",
  "SSL_CERT_",
  "OPENSSL_",
  "MALLOC_",
  "XDG_",
  "DOTNET_",
  "ERGANDO_",
];

/** Why a name cannot be the variable of an entry, or null when it can */
export function secretNameProblem(name: string): "format" | "reserved" | null {
  if (!SECRET_NAME_RE.test(name)) return "format";
  // Any *_PROXY in any case: curl reads http_proxy, Python and Node both forms
  if (name === "PROXY" || name.endsWith("_PROXY")) return "reserved";
  if (RESERVED_NAMES.has(name)) return "reserved";
  if (RESERVED_PREFIXES.some((p) => name.startsWith(p))) return "reserved";
  return null;
}

/** The prefix of every placeholder: a sandbox's variable holds this and 26 base32 characters */
export const PLACEHOLDER_PREFIX = "ergando_ph_";
export const PLACEHOLDER_RE = /^ergando_ph_[a-z2-7]{26}$/;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A new placeholder: random (128 bits), stable for its entry once made, and no secret */
export function newPlaceholder(): string {
  const bytes = randomBytes(17);
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      out += BASE32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return `${PLACEHOLDER_PREFIX}${out}`;
}
