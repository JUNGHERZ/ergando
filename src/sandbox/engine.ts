// The sandbox engine: one Docker container per sandbox id, built on
// dockerode. It is the provider `local` (dev: the Docker of this machine;
// single: the inner dockerd), and the runner serves it over HTTP.
//
// A sandbox is a container labelled with its id, running `sleep infinity` as
// the user `agent` under docker-init, with
// - limits on CPU, memory (no swap) and processes,
// - no capabilities, no new privileges, a read-only root filesystem,
// - /tmp as a tmpfs, /home/agent, /skills and /memory as volumes of its own
//   (the files stay when the container stops or is created anew),
// - no network, or a bridge of its own without traffic between sandboxes.
//
// Every command runs through ergando-run (docker/sandbox): as a process group
// whose id lies in a file under /tmp, so a timeout or a cancel ends it with
// everything it started; once no command runs any more, the container starts
// anew, which takes along what escaped the group. File
// operations run in the container as the agent; only the skill bundles under
// /skills and the stores to read under /memory are laid as root, read-only for
// it, and never into a folder of the agent's (a store to write the agent
// unpacks itself). Ergando's own commands name their programs by absolute path
// under a PATH of the system's folders: the agent's ~/.local/bin, last in the
// image's PATH for its own commands, never picks one of them.

import Docker from "dockerode";
import tar from "tar-stream";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { availableParallelism, freemem, homedir, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, type Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { parseBytes, relativeName } from "./paths.js";
import { EgressRelay } from "../egress/relay.js";
import { said, say, type Said } from "../i18n/said.js";
import { isCertificatePem } from "../egress/pem.js";
import { NAME_MAX, NAME_RE } from "../registry/names.js";
import {
  EGRESS_CA_BUNDLE,
  EGRESS_CA_DIR,
  EGRESS_CA_FILE,
  EGRESS_RELAY_PORT,
  type EgressHealth,
  SANDBOX_HOME,
  SANDBOX_SKILLS,
  SANDBOX_MEMORY,
  MEMORY_LEFTOVER_RE,
  SANDBOX_AGENT_UID,
  SandboxNotFound,
  SandboxRefusal,
  SandboxUnavailable,
  isSandboxId,
  dockerArch,
  type ExecOptions,
  type ExecResult,
  type FileEntry,
  type MemoryEntry,
  type MemoryEntryType,
  type MemoryListing,
  type MemoryOp,
  type MemoryOpResult,
  type MemorySurvey,
  type SandboxFile,
  type SandboxHealth,
  type SandboxInfo,
  type SandboxLoad,
  type SandboxNetwork,
  type SandboxProvider,
  type SandboxSpec,
} from "./types.js";

/** The image Ergando builds from docker/sandbox, tagged with a hash of that folder */
export const SANDBOX_IMAGE_REPO = "ergando-sandbox";
/** The build context in the repository and in the container (/app/docker/sandbox) */
export const SANDBOX_CONTEXT_DIR = fileURLToPath(new URL("../../docker/sandbox/", import.meta.url));

const RUN_WRAPPER = "/usr/local/bin/ergando-run";
/** Ergando's own commands: the system's folders only, never the agent's ~/.local/bin */
const SAFE_ENV = ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"];
const SH = "/bin/sh";
/** The least a sandbox may have: 0 would mean no limit to Docker */
const MIN_MEMORY_BYTES = 32 * 1024 * 1024;
const MIN_CPUS = 0.05;
const MIN_PIDS = 16;
/** How often a running command looks at the free space of the sandboxes' disk */
const DISK_CHECK_MS = 2_000;
/** Internal commands (listing, reading, writing) end after this long */
const INTERNAL_TIMEOUT_MS = 60_000;
/** After the kill, how long a command's stream may take to close before Ergando closes it */
const KILL_GRACE_MS = 5_000;
const DEFAULT_KEEP_BYTES = 64 * 1024;
const SIGKILL_EXIT = 137;

const LABEL = {
  instance: "ergando.instance",
  id: "ergando.sandbox",
  agent: "ergando.agent",
  scope: "ergando.scope",
  run: "ergando.run",
  network: "ergando.network",
  idle: "ergando.idle-stop-ms",
  pids: "ergando.pids",
  cpus: "ergando.cpus",
  memory: "ergando.memory-bytes",
  image: "ergando.image",
  /** The container's layout: 2 since 0.5.2 (the /memory volume); an older one is created anew when idle */
  layout: "ergando.layout",
} as const;

/** The layout of containers made now: one before it lacks a mount and is made anew */
const LAYOUT = "2";

export interface DockerEngineOptions {
  /** DOCKER_HOST (unix:///…, tcp://host:port) or a socket path; without, dockerode's default */
  host?: string;
  /** Names containers, volumes and the network `<instance>-…`, and keeps its sandboxes apart (tests use their own) */
  instance?: string;
  /** The image's build context; default docker/sandbox */
  contextDir?: string;
  /** How often idle sandboxes are stopped (default every 30 s) */
  sweepMs?: number;
  /** Size of /tmp (default 256m) */
  tmpSize?: string;
  log?: (line: string) => void;
  /**
   * Whether sandboxes may have the public network (default: unless
   * SANDBOX_PUBLIC_NETWORK=off, which the runner's entrypoint sets when it
   * could not keep that network away from internal addresses)
   */
  allowPublic?: boolean;
  /**
   * The folder whose file system holds the sandboxes' Docker data, and the
   * free space below which no command starts and a running one ends (default
   * SANDBOX_DATA_ROOT or /var/lib/docker, and SANDBOX_DISK_FLOOR or 10%; a
   * size like 20g or a share like 10%). Where the folder cannot be read (the
   * Docker of a developer's machine) there is no such guard.
   */
  diskRoot?: string;
  diskFloor?: string;
  /**
   * How a sandbox with the network allowlist reaches the egress proxy. `relay`: Ergando sets iptables
   * around the network's bridge (the roles runner and all), and a relay on its gateway passes bytes on to
   * `upstream` (host:port of the proxy); `host`: the proxy listens on this machine and the sandbox reaches it at
   * `address` (dev: host.docker.internal:8790), which keeps no program from going around it. Without, no allowlist.
   */
  egress?: { via: "relay"; upstream: string; tunnel?: RelayTunnel } | { via: "host"; address: string };
  /**
   * Whether sandboxes may have the network allowlist (default: unless SANDBOX_EGRESS_NETWORK=off, which the
   * entrypoint sets when it could not fence in the network's bridge)
   */
  allowEgress?: boolean;
  /**
   * Connections at once from one sandbox through the relay (default SANDBOX_EGRESS_PER_SANDBOX, else 64), so one
   * sandbox cannot take all of the relay's 512 from the others
   */
  egressPerSandbox?: number;
}

/**
 * The way of a runner on another node to the core's egress proxy (src/egress/tunnel.ts): the relay opens
 * one tunnel per connection, and the runner offers the network allowlist only while a probe gets through
 */
export interface RelayTunnel {
  /** Where it goes, without anything secret */
  readonly where: string;
  dial(signal: AbortSignal): Promise<Duplex>;
  /** The last probe's result */
  state(): EgressHealth;
  start(): void;
  stop(): void;
}

/** How much a network lets through: a sandbox never gets more than it had under the same id */
const NETWORK_RANK: Record<SandboxNetwork, number> = { none: 0, allowlist: 1, public: 2 };

/** The Docker of this machine: DOCKER_HOST, the usual socket, OrbStack's, Docker Desktop's */
export function localDockerHost(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DOCKER_HOST) return env.DOCKER_HOST;
  const home = env.HOME ?? homedir();
  for (const p of ["/var/run/docker.sock", join(home, ".orbstack/run/docker.sock"), join(home, ".docker/run/docker.sock")]) {
    if (existsSync(p)) return `unix://${p}`;
  }
  return null;
}

function dockerFor(host?: string): Docker {
  if (!host) return new Docker();
  if (host.startsWith("unix://")) return new Docker({ socketPath: host.slice("unix://".length) });
  if (host.startsWith("/")) return new Docker({ socketPath: host });
  const url = new URL(host.replace(/^tcp:/, "http:"));
  return new Docker({ host: url.hostname, port: Number(url.port || 2375), protocol: url.protocol === "https:" ? "https" : "http" });
}

/** The files of the build context, and the tag their hash gives */
export function sandboxImage(dir = SANDBOX_CONTEXT_DIR): { tag: string; files: Array<{ name: string; content: Buffer; mode: number }> } {
  const files = readdirSync(dir)
    .filter((n) => statSync(join(dir, n)).isFile())
    .sort()
    .map((name) => ({ name, content: readFileSync(join(dir, name)), mode: statSync(join(dir, name)).mode & 0o111 ? 0o755 : 0o644 }));
  const hash = createHash("sha256");
  for (const f of files) hash.update(`${f.name}\0${f.mode}\0`).update(f.content).update("\0");
  return { tag: `${SANDBOX_IMAGE_REPO}:${hash.digest("hex").slice(0, 12)}`, files };
}

interface StatusCodeError {
  statusCode?: number;
  code?: string;
  message?: string;
}

/** Bytes as gigabytes with one decimal, for messages */
function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** A name from the sandbox as text: UTF-8 when it is, else Latin-1 (a ZIP from Windows), never lost */
function nameOf(raw: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return raw.toString("latin1");
  }
}

/** The records of a NUL-separated listing; one cut off at the end of a truncated listing is none */
function records(out: Buffer, truncated: boolean): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = out.indexOf(0); i !== -1; i = out.indexOf(0, start)) {
    if (i > start) parts.push(out.subarray(start, i));
    start = i + 1;
  }
  // Text after the last NUL is a record only when the listing was whole
  if (start < out.length && !truncated) parts.push(out.subarray(start));
  return parts;
}

// ---------- The memory's commands ----------
//
// Shell for Ergando's own work under /memory: every program by its absolute path, and nothing of the form
// dollar-brace (these are JavaScript templates). Output is NUL-separated: names may hold any byte but NUL.

/** The most a look at /memory may print (manifests, the agent's folders with hashes); more is a listing cut off */
const SURVEY_MAX_BYTES = 32 * 1024 * 1024;
/** Memory work in a sandbox: a look with hashes, a lay, an update */
const MEMORY_TIMEOUT_MS = 2 * 60_000;
/** A manifest longer than this is none */
const MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
/** What an update expects a path to hold: a hash, nothing (-), no regular file (?), or anything (*) */
const EXPECT_RE = /^(?:[0-9a-f]{64}|-|\?|\*)$/;

/**
 * The agent's look at /memory: /memory itself (root's 0755 or nothing is laid), the entries beside .ergando,
 * root's manifests (Base64), and with "1" every folder of the agent's, listed (hidden names once, not below
 * them) and hashed. Ends with Q; a listing without its Z is cut off.
 */
const SURVEY_SH = String.raw`set -u
m=/memory
st=$(/usr/bin/stat -c '%u %a %F' -- "$m" 2>/dev/null) || st=fehlt
printf 'M\0%s\0' "$st"
[ "$st" = "0 755 directory" ] || exit 0
cd -- "$m" || exit 0
/usr/bin/find . -mindepth 1 -maxdepth 1 ! -name .ergando -printf 'T\0%y\0%U\0%P\0' || exit 0
if [ -e .ergando ] || [ -L .ergando ]; then
  printf 'G\0%s\0' "$(/usr/bin/stat -c '%u %F' -- .ergando)"
fi
if [ -d .ergando ] && [ ! -L .ergando ]; then
  for f in .ergando/*.json; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    [ "$(/usr/bin/stat -c '%u' -- "$f")" = 0 ] || continue
    [ "$(/usr/bin/stat -c '%s' -- "$f")" -le 4194304 ] || continue
    printf 'C\0%s\0' "$(/usr/bin/basename -- "$f" .json)"
    /usr/bin/base64 -w0 -- "$f" || exit 0
    printf '\0'
  done
fi
printf 'L\0'
if [ "$1" = 1 ]; then
  for d in *; do
    [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] || continue
    printf 'S\0%s\0' "$d"
    /bin/chmod -R u+rwX -- "$d" 2>/dev/null
    (
      cd -- "$d" 2>/dev/null || { printf 'Z\0cd\0-\0'; exit 0; }
      /usr/bin/find . -mindepth 1 \( -name '.*' -printf 'E\0%y\0%s\0%U:%G:%m\0%P\0' -prune \) -o -printf 'E\0%y\0%s\0%U:%G:%m\0%P\0'
      a=$?
      printf 'H\0'
      /usr/bin/find . -mindepth 1 -name '.*' -prune -o -type f -exec /usr/bin/sha256sum -z -- {} +
      b=$?
      printf 'Z\0%s\0%s\0' "$a" "$b"
    )
  done
fi
printf 'Q\0'
`;

/** Root's look at stores to read: each folder with owner and mode, everything below it, the files hashed */
const VERIFY_SH = String.raw`set -u
for s in "$@"; do
  d="/memory/$s"
  printf 'S\0%s\0' "$s"
  if [ -L "$d" ] || [ ! -d "$d" ]; then printf 'Z\0missing\0-\0'; continue; fi
  printf 'D\0%s\0' "$(/usr/bin/stat -c '%u:%g:%a' -- "$d")"
  (
    cd -- "$d" 2>/dev/null || { printf 'Z\0cd\0-\0'; exit 0; }
    /usr/bin/find . -mindepth 1 -printf 'E\0%y\0%s\0%U:%G:%m\0%P\0'
    a=$?
    printf 'H\0'
    /usr/bin/find . -mindepth 1 -type f -exec /usr/bin/sha256sum -z -- {} +
    b=$?
    printf 'Z\0%s\0%s\0' "$a" "$b"
  )
done
`;

/**
 * Root's check before it lays anything: /memory must be root's with 0755, or the agent could
 * swap what root writes there; .ergando root's (made when missing). Then its helpers: a manifest removed, and
 * folders moved away removed as far as root can (what is left is named).
 */
const MEMORY_ROOT_SH = String.raw`set -u
m=/memory
e=/memory/.ergando
st=$(/usr/bin/stat -c '%u %a %F' -- "$m" 2>/dev/null) || st=fehlt
[ "$st" = "0 755 directory" ] || { echo "/memory ist nicht root mit 0755 ($st)" >&2; exit 20; }
if [ -e "$e" ] || [ -L "$e" ]; then
  [ "$(/usr/bin/stat -c '%u %F' -- "$e")" = "0 directory" ] || { echo "/memory/.ergando gehört nicht root" >&2; exit 21; }
else
  /bin/mkdir -m 0555 -- "$e" || exit 22
fi
unmanifest() {
  /bin/chmod 0755 -- "$e" || return 1
  /bin/rm -f -- "$e/$1.json"
  r=$?
  /bin/chmod 0555 -- "$e"
  return $r
}
tidy() {
  for t in "$m"/.ergando-old-* "$m"/.ergando-new-*; do
    [ -e "$t" ] || [ -L "$t" ] || continue
    /bin/chmod -R u+w -- "$t" 2>/dev/null
    /bin/rm -rf -- "$t" 2>/dev/null
    if [ -e "$t" ] || [ -L "$t" ]; then printf '%s\0' "$(/usr/bin/basename -- "$t")"; fi
  done
}
`;

/** A manifest: a new file beside it, renamed over the old one (set), or removed (rm) */
const MANIFEST_SH = String.raw`
s="$1"
/bin/chmod 0755 -- "$e" || exit 23
rc=0
if [ "$2" = set ]; then
  t="$e/.tmp-$s"
  /bin/rm -f -- "$t"
  /bin/cat > "$t" && /bin/chmod 0444 -- "$t" && /bin/mv -f -T -- "$t" "$e/$s.json" || rc=24
  /bin/rm -f -- "$t"
else
  /bin/rm -f -- "$e/$s.json" || rc=24
fi
/bin/chmod 0555 -- "$e"
exit $rc
`;

/** A store goes: its manifest first, then its folder moved away beside it (no right on the folder needed) */
const REMOVE_SH = String.raw`
s="$1"
case "$s" in
  .ergando-*) ;;
  *)
    unmanifest "$s" || exit 24
    if [ -e "$m/$s" ] || [ -L "$m/$s" ]; then /bin/mv -T -- "$m/$s" "$m/$2" || exit 25; fi
    ;;
esac
tidy
exit 0
`;

/** A store to read swapped in: the new folder checked, the old manifest gone, the old folder moved away, checked again */
const LAY_READ_SH = String.raw`
s="$1"
n="$m/$2"
bad() {
  /usr/bin/find "$1" \( ! -uid 0 -o ! -gid 0 -o \( ! -type d ! -type f \) -o \( -type d ! -perm 0555 \) -o \( -type f ! -perm 0444 \) \) -print -quit 2>&1
}
[ -d "$n" ] && [ ! -L "$n" ] || { echo "der neue Stand fehlt" >&2; exit 26; }
if [ -n "$(bad "$n")" ]; then /bin/mv -T -- "$n" "$m/$3" 2>/dev/null; echo "im neuen Stand liegt etwas, das nicht root gehört" >&2; exit 27; fi
unmanifest "$s" || exit 24
if [ -e "$m/$s" ] || [ -L "$m/$s" ]; then /bin/mv -T -- "$m/$s" "$m/$3" || exit 25; fi
/bin/mv -T -- "$n" "$m/$s" || exit 28
if [ -n "$(bad "$m/$s")" ]; then /bin/mv -T -- "$m/$s" "$m/$4" 2>/dev/null; echo "im Store liegt etwas, das nicht root gehört" >&2; exit 29; fi
tidy
exit 0
`;

/** A store to write anew: the old manifest gone, the old folder moved away (Docker then makes the empty one) */
const LAY_WRITE_SH = String.raw`
s="$1"
unmanifest "$s" || exit 24
if [ -e "$m/$s" ] || [ -L "$m/$s" ]; then /bin/mv -T -- "$m/$s" "$m/$2" || exit 25; fi
tidy
exit 0
`;

/**
 * The agent's own update of its store: the files unpacked into a hidden folder of its own inside the store,
 * then per path of the plan (R remove, W write) only while the path holds what was expected; every path's
 * state afterwards on stdout (hash, - or ?).
 */
const UPDATE_SH = String.raw`set -u
umask 022
d="$1"
s="$2"
[ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] || { echo "kein Ordner des Agenten: $d" >&2; exit 3; }
cd -- "$d" || exit 3
/bin/rm -rf -- "$s"
/bin/mkdir -m 0700 -- "$s" || exit 4
/usr/bin/tar -x -C "$s" -f - || { /bin/rm -rf -- "$s"; echo "Archiv nicht entpackt" >&2; exit 5; }
state() {
  if [ -L "$1" ]; then printf '?'
  elif [ -f "$1" ]; then
    h=$(/usr/bin/sha256sum < "$1" 2>/dev/null | /usr/bin/cut -c1-64)
    if [ -n "$h" ]; then printf '%s' "$h"; else printf '?'; fi
  elif [ -e "$1" ]; then printf '?'
  else printf -- '-'
  fi
}
while IFS= read -r -d '' op && IFS= read -r -d '' p && IFS= read -r -d '' want; do
  cur=$(state "$p")
  if [ "$want" = '*' ] || [ "$cur" = "$want" ]; then
    case "$op" in
      R) /bin/rm -rf -- "$p" ;;
      W)
        q=$(/usr/bin/dirname -- "$p")
        if [ "$q" = . ] || /bin/mkdir -p -- "$q"; then /bin/mv -f -T -- "$s/f/$p" "$p"; fi
        ;;
    esac
  fi
  printf '%s\0%s\0' "$p" "$(state "$p")"
done < "$s/.plan"
/bin/rm -rf -- "$s"
exit 0
`;

/** The agent empties what it owns of folders moved away under /memory (root then takes the rest) */
const AGENT_TIDY_SH = String.raw`for t in /memory/.ergando-old-* /memory/.ergando-new-*; do
  [ -d "$t" ] && [ ! -L "$t" ] || continue
  /bin/chmod -R u+rwX -- "$t" 2>/dev/null
  /usr/bin/find "$t" -mindepth 1 -delete 2>/dev/null
done
exit 0
`;

/** A name for a folder moved away under /memory */
function oldName(): string {
  return `.ergando-old-${randomBytes(6).toString("hex")}`;
}

/** A store's name as the registry's other names */
function isStoreName(name: string): boolean {
  return name.length <= NAME_MAX && NAME_RE.test(name);
}

/** A name as text when it is UTF-8, else null */
function utf8Of(raw: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return null;
  }
}

/** A path of an update's plan: relative, below the store, no part "." or ".." */
function planPath(raw: Buffer): boolean {
  if (raw.length === 0 || raw.length > 4096 || raw.includes(0) || raw[0] === 0x2f) return false;
  return raw
    .toString("latin1")
    .split("/")
    .every((p) => p !== "" && p !== "." && p !== "..");
}

/** NUL-separated tokens; text after the last NUL is cut off and none */
function tokens(out: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = out.indexOf(0); i !== -1; i = out.indexOf(0, start)) {
    parts.push(out.subarray(start, i));
    start = i + 1;
  }
  return parts;
}

function entryType(y: string): MemoryEntryType {
  return y === "f" ? "file" : y === "d" ? "dir" : y === "l" ? "link" : "other";
}

/**
 * One listing of a look (after its S and name): D (the folder), E records, H, the hashes, Z with the exit codes
 * of the listing and the hashing. Whole only with Z and a listing that ended well; a hash that is missing
 * leaves its file without one. Returns where the next record begins.
 */
function parseListing(t: Buffer[], start: number, into: Record<string, MemoryListing>): number {
  let i = start;
  const name = t[i++]?.toString("utf8");
  if (name === undefined) return t.length;
  const listing: MemoryListing = { complete: false, entries: [] };
  into[name] = listing;
  const byRaw = new Map<string, MemoryEntry>();
  let hashing = false;
  while (i < t.length) {
    const tok = t[i]!;
    const tag = tok.length === 1 ? tok.toString("latin1") : "";
    if (tag === "Z") {
      const a = t[i + 1]?.toString("latin1");
      const b = t[i + 2]?.toString("latin1");
      if (b === undefined) return t.length;
      listing.complete = a === "0";
      return i + 3;
    }
    if (!hashing) {
      if (tag === "D") {
        listing.folder = t[i + 1]?.toString("latin1") ?? "";
        i += 2;
      } else if (tag === "E") {
        const [y, size, owner, raw] = [t[i + 1], t[i + 2], t[i + 3], t[i + 4]];
        if (raw === undefined || y === undefined || size === undefined || owner === undefined) return t.length;
        const text = utf8Of(raw);
        const entry: MemoryEntry = {
          path: text ?? raw.toString("latin1"),
          ...(text === null ? { raw: raw.toString("base64") } : {}),
          type: entryType(y.toString("latin1")),
          size: Number(size.toString("latin1")) || 0,
          owner: owner.toString("latin1"),
        };
        listing.entries.push(entry);
        byRaw.set(raw.toString("latin1"), entry);
        i += 5;
      } else if (tag === "H") {
        hashing = true;
        i += 1;
      } else return i;
    } else {
      // "<64 hex>  ./<path>": the hash of a file listed above; anything else means the look broke off here
      if (!(tok.length > 68 && tok[64] === 0x20 && (tok[65] === 0x20 || tok[65] === 0x2a) && tok[66] === 0x2e && tok[67] === 0x2f)) return i;
      const hash = tok.subarray(0, 64).toString("latin1");
      const e = byRaw.get(tok.subarray(68).toString("latin1"));
      if (e && e.type === "file" && /^[0-9a-f]{64}$/.test(hash)) e.sha256 = hash;
      i += 1;
    }
  }
  return i;
}

/** The agent's look at /memory, parsed; `head`: /memory, its entries and the manifests came whole */
function parseSurvey(out: Buffer): { survey: MemorySurvey; head: boolean } {
  const t = tokens(out);
  const survey: MemorySurvey = { root: { ok: false, detail: "fehlt" }, top: [], manifests: {}, listed: {}, verified: {} };
  let head = false;
  let ergando = true;
  for (let i = 0; i < t.length; ) {
    const tag = t[i]!.toString("latin1");
    if (tag === "M") {
      const st = t[i + 1]?.toString("utf8") ?? "";
      survey.root = { ok: st === "0 755 directory", detail: st };
      i += 2;
    } else if (tag === "T") {
      const [y, uid, raw] = [t[i + 1], t[i + 2], t[i + 3]];
      if (raw === undefined || y === undefined || uid === undefined) break;
      const u = uid.toString("latin1");
      survey.top.push({ name: utf8Of(raw) ?? raw.toString("latin1"), type: entryType(y.toString("latin1")), owner: u === "0" ? "root" : u === String(SANDBOX_AGENT_UID) ? "agent" : "other" });
      i += 4;
    } else if (tag === "G") {
      ergando = (t[i + 1]?.toString("utf8") ?? "") === "0 directory";
      i += 2;
    } else if (tag === "C") {
      const [store, b64] = [t[i + 1], t[i + 2]];
      if (store === undefined || b64 === undefined) break;
      survey.manifests[store.toString("utf8")] = Buffer.from(b64.toString("latin1"), "base64");
      i += 3;
    } else if (tag === "L") {
      head = true;
      i += 1;
    } else if (tag === "S") {
      i = parseListing(t, i + 1, survey.listed);
    } else break;
  }
  if (!ergando) {
    // A .ergando that is not root's folder: its manifests are worth nothing, and root lays nothing
    survey.root = { ok: false, detail: `${survey.root.detail}; /memory/.ergando gehört nicht root` };
    survey.manifests = {};
  }
  return { survey, head };
}

function statusOf(err: unknown): number | undefined {
  return (err as StatusCodeError | null)?.statusCode;
}

/** Docker gone (socket missing, refused): a SandboxUnavailable; anything else as it is */
/** How long the health of the sandboxes waits for Docker */
const HEALTH_MS = 5_000;

function unreachable(err: unknown, host: string | undefined): Error {
  const code = (err as StatusCodeError | null)?.code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES" || code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EHOSTUNREACH") {
    return new SandboxUnavailable(`Docker nicht erreichbar${host ? ` unter ${host}` : ""} (${code})`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * A Docker call that answers within `ms`, or fails as ETIMEDOUT: a Docker that takes connections and never answers
 * would otherwise hold up the health of the sandboxes, and with it /health and the agent form
 */
function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`keine Antwort binnen ${ms / 1000} s`), { code: "ETIMEDOUT" })), ms);
    timer.unref();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function bufferOf(pack: tar.Pack): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of pack) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** The end of a stream, at most `keep` bytes, without a broken character at its start */
class Tail {
  private chunks: Buffer[] = [];
  private held = 0;
  total = 0;
  constructor(private readonly keep: number) {}
  push(chunk: Buffer): void {
    this.total += chunk.length;
    this.chunks.push(chunk);
    this.held += chunk.length;
    while (this.chunks.length > 1 && this.held - this.chunks[0]!.length >= this.keep) this.held -= this.chunks.shift()!.length;
  }
  text(): string {
    let buf = Buffer.concat(this.chunks);
    if (buf.length > this.keep) buf = buf.subarray(buf.length - this.keep);
    let start = 0;
    while (start < buf.length && start < 4 && (buf[start]! & 0xc0) === 0x80) start++;
    return buf.subarray(start).toString("utf8");
  }
}

interface RunOptions {
  user?: string;
  stdin?: Buffer;
  /** At most this much stdout; more ends the command (with `truncate`: keeps what came, otherwise fails) */
  maxBytes?: number;
  truncate?: boolean;
  timeoutMs?: number;
  cwd?: string;
}

interface RunOutput {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  /** stdout reached maxBytes, and the command was ended */
  overflow: boolean;
}

export class DockerEngine implements SandboxProvider {
  readonly kind = "local" as const;
  private readonly docker: Docker;
  private readonly instance: string;
  private readonly contextDir: string;
  private readonly log: (line: string) => void;
  private readonly tmpSize: string;
  private readonly sweepMs: number;
  private readonly allowPublic: boolean;
  /** Commands and file operations running per sandbox, and when one last began or ended */
  private readonly active = new Map<string, number>();
  private readonly lastUsed = new Map<string, number>();
  /** Sandboxes where Ergando ended a command (timeout, cancel, the disk): started anew once nothing runs in them */
  private readonly dirty = new Set<string>();
  private readonly diskRoot: string;
  private readonly diskFloor: string;
  /** The kernel's count of processes it ended at the memory limit, per sandbox, when last read */
  private readonly oomSeen = new Map<string, number>();
  /** One ensure or staging per sandbox at a time */
  private readonly locks = new Map<string, Promise<unknown>>();
  private imageState: { state: SandboxHealth["image"]; detail?: string; since?: number } = { state: "missing" };
  private building: Promise<string> | null = null;
  private sweeper: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly allowEgress: boolean;
  /** The relay on the allowlist network's gateway (via relay), once it listens */
  private relay: EgressRelay | null = null;
  private relayAt: string | null = null;
  /** Why the allowlist network cannot be used here, when it was tried and failed */
  private egressProblem: Said | null = null;
  /** Sandboxes whose container has the egress CA: its container id and the CA's hash */
  private readonly caLaid = new Map<string, string>();
  /**
   * The run whose commands with the network allowlist ran in a sandbox's container since it last started ("" for
   * none yet; no entry: unknown, as after a restart of Ergando). A process one run leaves running could read a
   * later run's proxy token from /proc (the environment of its commands): before another run's first command the
   * container starts anew, once nothing runs in it
   */
  private readonly egressRun = new Map<string, string>();
  private readonly egressPerSandbox: number;

  constructor(private readonly opts: DockerEngineOptions = {}) {
    this.docker = dockerFor(opts.host);
    this.instance = opts.instance ?? "ergando";
    this.contextDir = opts.contextDir ?? SANDBOX_CONTEXT_DIR;
    this.log = opts.log ?? ((l) => console.log(l));
    this.tmpSize = opts.tmpSize ?? "256m";
    this.sweepMs = opts.sweepMs ?? 30_000;
    this.allowPublic = opts.allowPublic ?? process.env.SANDBOX_PUBLIC_NETWORK !== "off";
    this.allowEgress = opts.allowEgress ?? process.env.SANDBOX_EGRESS_NETWORK !== "off";
    this.diskRoot = opts.diskRoot ?? (process.env.SANDBOX_DATA_ROOT || "/var/lib/docker");
    this.diskFloor = opts.diskFloor ?? (process.env.SANDBOX_DISK_FLOOR || "10%");
    const perSandbox = opts.egressPerSandbox ?? Number(process.env.SANDBOX_EGRESS_PER_SANDBOX || 64);
    this.egressPerSandbox = Number.isInteger(perSandbox) && perSandbox >= 1 ? perSandbox : 64;
  }

  /**
   * Free space of the sandboxes' disk when it is below the floor; null when it
   * is not, or when the folder cannot be read here (no guard: dev)
   */
  private async diskShort(): Promise<{ free: number; floor: number } | null> {
    let s;
    try {
      s = await statfs(this.diskRoot);
    } catch {
      return null;
    }
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(this.diskFloor.trim());
    let floor: number;
    try {
      floor = pct ? (total * Number(pct[1])) / 100 : parseBytes(this.diskFloor);
    } catch {
      floor = total / 10;
    }
    return free < floor ? { free, floor } : null;
  }

  /** Refuses work that writes while the sandboxes' disk is below its floor */
  private async checkDisk(): Promise<void> {
    const short = await this.diskShort();
    if (short) {
      throw new SandboxRefusal(
        `Auf dem Datenträger der Sandboxen sind nur noch ${gb(short.free)} frei (Untergrenze ${gb(short.floor)}); bis Platz frei wird, startet kein Befehl. Große Dateien in der Sandbox löschen oder die Sandbox löschen.`,
      );
    }
  }

  /** Counts a file operation as work in the sandbox: the idle stop and new settings wait for it */
  private async busy<T>(id: string, fn: () => Promise<T>): Promise<T> {
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
    this.lastUsed.set(id, Date.now());
    try {
      return await fn();
    } finally {
      this.active.set(id, Math.max(0, (this.active.get(id) ?? 1) - 1));
      this.lastUsed.set(id, Date.now());
      await this.settle(id);
    }
  }

  /**
   * After Ergando ended a command: once nothing runs in the sandbox, its
   * container starts anew. That ends what the command started outside its
   * process group (setsid, a daemon) and frees a full process table, which the
   * kill inside the container cannot. The files stay.
   */
  private async settle(id: string): Promise<void> {
    if (!this.dirty.has(id) || (this.active.get(id) ?? 0) > 0) return;
    await this.exclusive(id, async () => {
      if (!this.dirty.has(id) || (this.active.get(id) ?? 0) > 0) return;
      this.dirty.delete(id);
      await this.restartNow(id, "nach beendetem Befehl");
    });
  }

  /** The container anew: every process in it ends, the files stay. The caller holds the sandbox's lock */
  private async restartNow(id: string, when: string): Promise<void> {
    const container = this.docker.getContainer(this.nameOf(id));
    try {
      await container.restart({ t: 0 });
      // A new cgroup: the kernel's count of memory kills begins at 0
      this.oomSeen.set(id, 0);
      this.egressRun.set(id, "");
    } catch (err) {
      if (statusOf(err) === 404) return;
      // Not restarted: the container goes, its volumes stay, the next command makes it anew
      this.log(`Sandbox ${id}: Neustart ${when} gescheitert (${err instanceof Error ? err.message : String(err)}); der Container wird neu angelegt`);
      await container.remove({ force: true }).catch(() => undefined);
      this.oomSeen.delete(id);
      this.egressRun.delete(id);
    }
  }

  /**
   * A command with the network allowlist of run `run`: when another run's commands ran in the container since
   * it started (or nobody knows), it starts anew first, so that nothing that run left running reads this run's
   * token. Not while a command runs in it (parallel runs of one agent): that command is not ended for this one.
   * The caller holds the sandbox's lock.
   */
  private async takeForRun(id: string, run: string): Promise<void> {
    const last = this.egressRun.get(id);
    if (last === run) return;
    if (last !== "" && (this.active.get(id) ?? 0) === 0) await this.restartNow(id, "vor dem ersten Befehl eines anderen Laufs");
    this.egressRun.set(id, run);
  }

  private nameOf(id: string): string {
    return `${this.instance}-${id}`;
  }

  private get publicNetwork(): string {
    return `${this.instance}-sandbox-public`;
  }

  private get egressNetwork(): string {
    return `${this.instance}-sandbox-egress`;
  }

  /** The network allowlist here: enforced (relay), cooperative (dev), or off with the reason */
  egressHealth(): EgressHealth {
    // Codes of the server's catalog: /health and sandboxes.list say them in the caller's language
    if (!this.opts.egress) return { state: "off", reason: said("egress.no_upstream") };
    if (!this.allowEgress) return { state: "off", reason: said("egress.rules_off") };
    if (this.egressProblem) return { state: "off", reason: this.egressProblem };
    // Through a tunnel to a core on another node: only while its last probe got through
    if (this.opts.egress.via === "relay" && this.opts.egress.tunnel) {
      const tunnel = this.opts.egress.tunnel.state();
      if (tunnel.state !== "enforced") return tunnel;
    }
    return this.opts.egress.via === "relay" ? { state: "enforced" } : { state: "cooperative", reason: said("egress.cooperative") };
  }

  /** host:port where a sandbox with the network allowlist reaches the egress proxy, once known */
  private egressAddress(): string | undefined {
    const e = this.opts.egress;
    if (!e) return undefined;
    return e.via === "host" ? e.address : (this.relayAt ?? undefined);
  }

  private checkId(id: string): void {
    if (!isSandboxId(id)) throw new SandboxRefusal(`Keine gültige Sandbox-ID: ${JSON.stringify(id.slice(0, 100))}`);
  }

  /** Runs `fn` alone for this sandbox: ensures and stagings do not cross */
  private async exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const before = this.locks.get(id) ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(fn);
    this.locks.set(id, mine);
    try {
      return await mine;
    } finally {
      if (this.locks.get(id) === mine) this.locks.delete(id);
    }
  }

  // ---------- Image ----------

  /** The image to run: Ergando's own, built once from docker/sandbox when the Docker lacks it */
  private async ensureImage(): Promise<string> {
    const { tag, files } = sandboxImage(this.contextDir);
    try {
      await this.docker.getImage(tag).inspect();
      this.imageState = { state: "ready" };
      return tag;
    } catch (err) {
      if (statusOf(err) !== 404) throw unreachable(err, this.opts.host);
    }
    this.building ??= (async () => {
      this.imageState = { state: "building", since: Date.now() };
      this.log(`Sandbox-Image ${tag} wird gebaut …`);
      const started = Date.now();
      try {
        const pack = tar.pack();
        for (const f of files) pack.entry({ name: f.name, mode: f.mode }, f.content);
        pack.finalize();
        const stream: NodeJS.ReadableStream = await this.docker.buildImage(Readable.from([await bufferOf(pack)]), { t: tag, labels: { [LABEL.image]: "sandbox" } });
        const out = await new Promise<Array<{ stream?: string; error?: string; errorDetail?: { message?: string } }>>((resolve, reject) =>
          this.docker.modem.followProgress(stream, (err: Error | null, res: unknown) => (err ? reject(err) : resolve(res as Array<{ stream?: string; error?: string }>))),
        );
        const failed = out.find((o) => o.error || o.errorDetail);
        if (failed) throw new Error(failed.error ?? failed.errorDetail?.message ?? "Bauen fehlgeschlagen");
        this.imageState = { state: "ready" };
        this.log(`Sandbox-Image ${tag} gebaut (${Math.round((Date.now() - started) / 1000)} s)`);
        return tag;
      } catch (err) {
        const e = unreachable(err, this.opts.host);
        this.imageState = { state: "failed", detail: e.message.slice(0, 500) };
        this.log(`Sandbox-Image ${tag} ließ sich nicht bauen: ${e.message.slice(0, 500)}`);
        throw e instanceof SandboxUnavailable ? e : new SandboxUnavailable(`Das Sandbox-Image ließ sich nicht bauen: ${e.message.slice(0, 300)}`);
      } finally {
        this.building = null;
      }
    })();
    return this.building;
  }

  prepare(): void {
    this.startSweeper();
    void this.ensureImage().catch(() => undefined);
    if (this.opts.egress?.via === "relay") this.opts.egress.tunnel?.start();
    // After a restart with the allowlist network still there: its relay listens again before the first command
    if (this.opts.egress?.via === "relay" && this.allowEgress) {
      void (async () => {
        const found = (await this.docker.listNetworks({ filters: { name: [this.egressNetwork] } })).some((n) => n.Name === this.egressNetwork);
        if (found) await this.ensureEgressNetwork();
      })().catch((err: unknown) => this.log(`[egress] Netz allowlist nicht vorbereitet: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  async health(): Promise<SandboxHealth> {
    try {
      await inTime(this.docker.ping(), HEALTH_MS);
    } catch (err) {
      return { ready: false, docker: "unreachable", image: this.imageState.state, detail: unreachable(err, this.opts.host).message };
    }
    if (this.imageState.state !== "building") {
      try {
        await inTime(this.docker.getImage(sandboxImage(this.contextDir).tag).inspect(), HEALTH_MS);
        this.imageState = { state: "ready" };
      } catch (err) {
        if (statusOf(err) === 404 && this.imageState.state === "ready") this.imageState = { state: "missing" };
      }
    }
    const { state, detail } = this.imageState;
    return { ready: state === "ready", docker: "ok", image: state, ...(detail ? { detail } : {}), egress: this.egressHealth(), public: this.allowPublic };
  }

  /** Its sandboxes and commands, and the machine as this process sees it (for the choice among runners) */
  async load(): Promise<SandboxLoad> {
    const all = await this.list();
    let disk: { disk_total_bytes: number; disk_free_bytes: number } | null = null;
    try {
      const s = await statfs(this.diskRoot);
      disk = { disk_total_bytes: Number(s.blocks) * Number(s.bsize), disk_free_bytes: Number(s.bavail) * Number(s.bsize) };
    } catch {
      // Not readable here (the Docker of a developer's machine): no disk to say
    }
    let commands = 0;
    for (const n of this.active.values()) commands += n;
    return {
      sandboxes: all.length,
      running: all.filter((s) => s.state === "running").length,
      commands,
      cpus: availableParallelism(),
      load1: loadavg()[0] ?? 0,
      memory_total_bytes: totalmem(),
      memory_free_bytes: freemem(),
      ...(disk ?? {}),
      arch: dockerArch(),
    };
  }

  // ---------- Sandboxes ----------

  private async ensureNetwork(): Promise<void> {
    const name = this.publicNetwork;
    // The bridge's own name (when it fits Linux's 15 characters): the runner's entrypoint keeps it away from internal
    // addresses and from the runner itself, by that name
    const bridge = `${this.instance}-pub0`;
    const found = (await this.docker.listNetworks({ filters: { name: [name] } })).find((n) => n.Name === name);
    if (found) {
      const o = found.Options ?? {};
      if (o["com.docker.network.bridge.enable_icc"] === "false" && (bridge.length > 15 || o["com.docker.network.bridge.name"] === bridge)) return;
      // Made otherwise (by Ergando before 0.4.3, or by hand): the entrypoint's rules would not reach it
      const net = this.docker.getNetwork(found.Id);
      const used = Object.keys((await net.inspect()).Containers ?? {}).length > 0;
      if (used) throw new SandboxRefusal(`Das Netz ${name} ist anders eingerichtet, als Ergando es braucht, und noch belegt; bis es frei ist, gibt es kein öffentliches Netz`);
      await net.remove().catch((err: unknown) => {
        if (statusOf(err) !== 404) throw err;
      });
      this.log(`Netz ${name} neu angelegt (Brücke ${bridge}, ohne Verkehr zwischen Sandboxen)`);
    }
    try {
      await this.docker.createNetwork({
        Name: name,
        Driver: "bridge",
        // Sandboxes do not reach each other
        Options: { "com.docker.network.bridge.enable_icc": "false", ...(bridge.length <= 15 ? { "com.docker.network.bridge.name": bridge } : {}) },
        Labels: { [LABEL.instance]: this.instance },
      });
    } catch (err) {
      if (statusOf(err) !== 409) throw err;
    }
  }

  /**
   * The network allowlist. With the relay (runner, all): an internal bridge without a way out, which the
   * entrypoint fences in further by its name (only the relay's port on the gateway; nothing forwarded), and the
   * relay on its gateway. In dev: an ordinary bridge, from which the proxy on the machine is reached through
   * host.docker.internal. Sandboxes on it do not reach each other.
   */
  private async ensureEgressNetwork(): Promise<void> {
    const name = this.egressNetwork;
    const bridge = `${this.instance}-egr0`;
    const internal = this.opts.egress?.via === "relay";
    const found = (await this.docker.listNetworks({ filters: { name: [name] } })).find((n) => n.Name === name);
    if (found) {
      const o = found.Options ?? {};
      const fits =
        o["com.docker.network.bridge.enable_icc"] === "false" && (bridge.length > 15 || o["com.docker.network.bridge.name"] === bridge) && Boolean(found.Internal) === internal;
      if (fits) {
        await this.startRelay();
        return;
      }
      const net = this.docker.getNetwork(found.Id);
      const used = Object.keys((await net.inspect()).Containers ?? {}).length > 0;
      if (used) throw new SandboxRefusal(`Das Netz ${name} ist anders eingerichtet, als Ergando es braucht, und noch belegt; bis es frei ist, gibt es kein Netz allowlist`);
      await net.remove().catch((err: unknown) => {
        if (statusOf(err) !== 404) throw err;
      });
      this.log(`Netz ${name} neu angelegt (Brücke ${bridge}, ohne Verkehr zwischen Sandboxen)`);
    }
    try {
      await this.docker.createNetwork({
        Name: name,
        Driver: "bridge",
        // No way out of its own: the relay on the gateway is the only one (runner, all)
        Internal: internal,
        Options: { "com.docker.network.bridge.enable_icc": "false", ...(bridge.length <= 15 ? { "com.docker.network.bridge.name": bridge } : {}) },
        Labels: { [LABEL.instance]: this.instance },
      });
    } catch (err) {
      if (statusOf(err) !== 409) throw err;
    }
    await this.startRelay();
  }

  /** The relay on the allowlist network's gateway (via relay): listens once, also after a restart */
  private async startRelay(): Promise<void> {
    const egress = this.opts.egress;
    if (egress?.via !== "relay" || this.relay?.listening) return;
    const net = await this.docker.getNetwork(this.egressNetwork).inspect();
    const gateway = (net.IPAM?.Config ?? []).map((c: { Gateway?: string }) => c.Gateway).find((g: string | undefined): g is string => typeof g === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(g));
    if (!gateway) {
      this.egressProblem = said("egress.no_gateway", { network: this.egressNetwork });
      throw new SandboxRefusal(`Kein Netz allowlist: ${say("de", this.egressProblem)}`);
    }
    const tunnel = egress.tunnel;
    const relay = new EgressRelay({
      host: gateway,
      port: EGRESS_RELAY_PORT,
      upstream: tunnel?.where ?? egress.upstream,
      ...(tunnel ? { dial: (signal: AbortSignal) => tunnel.dial(signal) } : {}),
      log: this.log,
      perSource: this.egressPerSandbox,
    });
    try {
      await relay.start();
    } catch (err) {
      this.egressProblem = said("egress.relay_failed", { at: `${gateway}:${EGRESS_RELAY_PORT}`, error: err instanceof Error ? err.message : String(err) });
      throw new SandboxRefusal(`Kein Netz allowlist: ${say("de", this.egressProblem)}`);
    }
    this.relay = relay;
    this.relayAt = `${gateway}:${EGRESS_RELAY_PORT}`;
    this.egressProblem = null;
    this.log(`[egress] Relais auf ${this.relayAt} zum Egress-Proxy ${tunnel ? `durch den Tunnel ${tunnel.where}` : egress.upstream}`);
  }

  /**
   * The egress CA in the sandbox: root's, read-only, beside the system's CAs in one bundle, under
   * /skills/.ergando (the root file system is read-only; /skills is root's). Only the certificate, never a key.
   */
  private async layEgressCa(container: Docker.Container, pem: string): Promise<void> {
    const pack = tar.pack();
    const mtime = new Date();
    pack.entry({ name: ".ergando", type: "directory", mode: 0o755, uid: 0, gid: 0, mtime });
    pack.entry({ name: ".ergando/egress-ca.pem", mode: 0o444, uid: 0, gid: 0, mtime }, pem.endsWith("\n") ? pem : `${pem}\n`);
    pack.finalize();
    await container.putArchive(await bufferOf(pack), { path: SANDBOX_SKILLS });
    // The system's CAs where the usual images keep them (Debian, Ubuntu, Alpine; Fedora, RHEL); without, the egress CA alone
    const script =
      'sys=""; for f in /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/cert.pem; do if [ -f "$f" ]; then sys="$f"; break; fi; done; ' +
      '{ if [ -n "$sys" ]; then cat "$sys"; fi; cat "$1"; } > "$2.new" && chmod 0444 "$2.new" && mv -f "$2.new" "$2"';
    const out = await this.run(container, [SH, "-c", script, "sh", EGRESS_CA_FILE, EGRESS_CA_BUNDLE], { user: "root" });
    if (out.code !== 0) throw new SandboxRefusal(`Die Egress-CA ließ sich nicht unter ${EGRESS_CA_DIR} ablegen: ${out.stderr.trim().slice(0, 300) || `Exit ${String(out.code)}`}`);
  }

  async ensure(spec: SandboxSpec): Promise<SandboxInfo> {
    this.checkId(spec.id);
    // 0 means no limit to Docker: a sandbox always has one
    if (!(spec.memory_bytes >= MIN_MEMORY_BYTES) || !(spec.cpus >= MIN_CPUS) || !(spec.pids >= MIN_PIDS) || !(spec.cpus <= 64) || !Number.isFinite(spec.memory_bytes)) {
      throw new SandboxRefusal(`Ungültige Grenzen für die Sandbox: mindestens ${MIN_CPUS} CPUs, ${MIN_MEMORY_BYTES / 1024 ** 2} MB und ${MIN_PIDS} Prozesse`);
    }
    if (spec.network === "public" && !this.allowPublic) {
      throw new SandboxRefusal("Auf diesem Runner haben Sandboxen kein öffentliches Netz (die Sperre interner Adressen ließ sich nicht setzen)");
    }
    // Off by its settings: refused at once. A network or relay that failed before is tried again below
    if (spec.network === "allowlist" && (!this.opts.egress || !this.allowEgress)) {
      throw new SandboxRefusal(`Auf diesem Runner haben Sandboxen kein Netz allowlist (${say("de", this.egressHealth().reason ?? "aus")})`);
    }
    // A tunnel to the core that does not get through: no sandbox with the allowlist here
    if (spec.network === "allowlist" && this.opts.egress?.via === "relay" && this.opts.egress.tunnel && this.opts.egress.tunnel.state().state !== "enforced") {
      throw new SandboxRefusal(`Auf diesem Runner haben Sandboxen kein Netz allowlist (${say("de", this.egressHealth().reason ?? "aus")})`);
    }
    if (spec.egress_ca !== undefined && !isCertificatePem(spec.egress_ca)) throw new SandboxRefusal("Die Egress-CA der Sandbox ist kein Zertifikat");
    this.startSweeper();
    return this.exclusive(spec.id, async () => {
      const image = spec.image ?? (await this.ensureImage());
      if (spec.image) {
        try {
          await this.docker.getImage(spec.image).inspect();
        } catch (err) {
          if (statusOf(err) === 404) throw new SandboxRefusal(`Das Image ${spec.image} gibt es im Docker der Sandbox nicht; Ergando holt keine Images`);
          throw unreachable(err, this.opts.host);
        }
      }
      const labels: Record<string, string> = {
        [LABEL.instance]: this.instance,
        [LABEL.id]: spec.id,
        [LABEL.agent]: spec.agent,
        [LABEL.scope]: spec.scope,
        ...(spec.run ? { [LABEL.run]: spec.run } : {}),
        [LABEL.network]: spec.network,
        [LABEL.idle]: String(spec.idle_stop_ms),
        [LABEL.pids]: String(spec.pids),
        [LABEL.cpus]: String(spec.cpus),
        [LABEL.memory]: String(spec.memory_bytes),
        [LABEL.image]: image,
        [LABEL.layout]: LAYOUT,
      };
      const name = this.nameOf(spec.id);
      const container = this.docker.getContainer(name);
      let info: Docker.ContainerInspectInfo | null = null;
      try {
        info = await container.inspect();
      } catch (err) {
        if (statusOf(err) !== 404) throw unreachable(err, this.opts.host);
      }
      if (info) {
        const have = info.Config.Labels ?? {};
        // A home that ran without a network never gets one: what a run without it left there must not run with it;
        // an agent's sandbox with a network has an id of its own
        const had = (have[LABEL.network] ?? "none") as SandboxNetwork;
        if ((NETWORK_RANK[had] ?? 0) < NETWORK_RANK[spec.network]) {
          const wider = spec.network === "public" ? "öffentlichem Netz" : `dem Netz ${spec.network}`;
          throw new SandboxRefusal(
            had === "none"
              ? `Die Sandbox ${spec.id} hatte bisher kein Netz; mit ${wider} arbeitet eine eigene Sandbox`
              : `Die Sandbox ${spec.id} hatte bisher das engere Netz ${had}; mit ${wider} arbeitet eine eigene Sandbox`,
          );
        }
        const differs = Object.entries(labels).some(([k, v]) => have[k] !== v);
        if (differs) {
          if ((this.active.get(spec.id) ?? 0) > 0) {
            // Commands still run under the old settings: a narrower network must not wait for them to end
            if (have[LABEL.network] !== spec.network) throw new SandboxRefusal("Die Sandbox läuft noch mit anderem Netzwerk; der Befehl kann laufen, sobald die laufenden Befehle enden");
          } else {
            // New settings (limits, network, a new image): the container anew, the files stay in their volumes
            await container.remove({ force: true }).catch((err: unknown) => {
              if (statusOf(err) !== 404) throw err;
            });
            this.oomSeen.delete(spec.id);
            info = null;
          }
        }
      }
      // The allowlist network and its relay, also for a sandbox there already (a restart of the runner)
      if (spec.network === "allowlist") await this.ensureEgressNetwork();
      if (!info) {
        if (spec.network === "public") await this.ensureNetwork();
        await this.docker.createContainer({
          name,
          Image: image,
          // By its absolute path: what the image's PATH holds is not Ergando's to trust
          Cmd: ["/usr/bin/sleep", "infinity"],
          User: "agent",
          WorkingDir: SANDBOX_HOME,
          Hostname: "sandbox",
          Labels: labels,
          // Python never reads a user site in the persistent home: what one run plants there (usercustomize.py)
          // would run in every later python3; packages go into a venv
          Env: [`HOME=${SANDBOX_HOME}`, "USER=agent", "PYTHONNOUSERSITE=1"],
          StopTimeout: 2,
          HostConfig: {
            Init: true,
            NanoCpus: Math.round(spec.cpus * 1e9),
            Memory: spec.memory_bytes,
            MemorySwap: spec.memory_bytes,
            PidsLimit: spec.pids,
            NetworkMode: spec.network === "public" ? this.publicNetwork : spec.network === "allowlist" ? this.egressNetwork : "none",
            // dev: the proxy on the machine, also on Linux (host-gateway); with the relay the gateway is its address
            ...(spec.network === "allowlist" && this.opts.egress?.via === "host" ? { ExtraHosts: ["host.docker.internal:host-gateway"] } : {}),
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges"],
            ReadonlyRootfs: true,
            Tmpfs: { "/tmp": `rw,nosuid,nodev,size=${this.tmpSize}` },
            Mounts: [
              { Type: "volume", Source: `${name}-home`, Target: SANDBOX_HOME },
              { Type: "volume", Source: `${name}-skills`, Target: SANDBOX_SKILLS },
              { Type: "volume", Source: `${name}-memory`, Target: SANDBOX_MEMORY },
            ],
            RestartPolicy: { Name: "no" },
          },
        });
      }
      const fresh = await container.inspect();
      if (!fresh.State.Running) {
        try {
          await container.start();
        } catch (err) {
          if (statusOf(err) !== 304) throw err;
        }
        this.oomSeen.delete(spec.id);
        // Started here: no run's process is in it yet
        this.egressRun.set(spec.id, "");
      }
      if (!this.oomSeen.has(spec.id)) this.oomSeen.set(spec.id, await this.oomKills(spec.id));
      // The egress CA: once per container and CA; a new one (another master key) reaches the sandbox with its next command
      if (spec.network === "allowlist" && spec.egress_ca) {
        const laid = `${fresh.Id}:${createHash("sha256").update(spec.egress_ca).digest("hex")}`;
        if (this.caLaid.get(spec.id) !== laid) {
          await this.layEgressCa(container, spec.egress_ca);
          this.caLaid.set(spec.id, laid);
        }
      }
      this.lastUsed.set(spec.id, Date.now());
      return (await this.status(spec.id))!;
    });
  }

  private infoOf(c: { Labels?: Record<string, string>; State?: string; Created?: number; Image?: string }): SandboxInfo {
    const l = c.Labels ?? {};
    const id = l[LABEL.id] ?? "";
    const last = this.lastUsed.get(id);
    return {
      id,
      agent: l[LABEL.agent] ?? "",
      scope: l[LABEL.scope] === "run" ? "run" : "agent",
      ...(l[LABEL.run] ? { run: l[LABEL.run] } : {}),
      state: c.State === "running" ? "running" : "stopped",
      image: l[LABEL.image] ?? c.Image ?? "",
      cpus: Number(l[LABEL.cpus] ?? 0),
      memory_bytes: Number(l[LABEL.memory] ?? 0),
      pids: Number(l[LABEL.pids] ?? 0),
      network: (l[LABEL.network] === "public" ? "public" : l[LABEL.network] === "allowlist" ? "allowlist" : "none") as SandboxNetwork,
      idle_stop_ms: Number(l[LABEL.idle] ?? 0),
      created_at: new Date((c.Created ?? 0) * 1000).toISOString(),
      ...(last ? { last_used_at: new Date(last).toISOString() } : {}),
      active: this.active.get(id) ?? 0,
      ...(l[LABEL.network] === "allowlist" && this.egressAddress() ? { egress_proxy: this.egressAddress()! } : {}),
    };
  }

  async list(filter: { agent?: string } = {}): Promise<SandboxInfo[]> {
    const labels = [`${LABEL.instance}=${this.instance}`, ...(filter.agent ? [`${LABEL.agent}=${filter.agent}`] : [])];
    let found: Docker.ContainerInfo[];
    try {
      found = await this.docker.listContainers({ all: true, filters: { label: labels } });
    } catch (err) {
      throw unreachable(err, this.opts.host);
    }
    return found
      .filter((c) => isSandboxId(c.Labels?.[LABEL.id] ?? ""))
      .map((c) => this.infoOf(c))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async status(id: string): Promise<SandboxInfo | null> {
    this.checkId(id);
    const found = await this.list().then((all) => all.find((s) => s.id === id));
    return found ?? null;
  }

  async stop(id: string): Promise<boolean> {
    this.checkId(id);
    try {
      await this.docker.getContainer(this.nameOf(id)).stop({ t: 2 });
    } catch (err) {
      const s = statusOf(err);
      if (s === 404) return false;
      if (s !== 304) throw unreachable(err, this.opts.host);
    }
    this.oomSeen.delete(id);
    // Stopped: nothing it ran lives on
    this.dirty.delete(id);
    this.egressRun.set(id, "");
    return true;
  }

  async remove(id: string): Promise<boolean> {
    this.checkId(id);
    return this.exclusive(id, async () => {
      const name = this.nameOf(id);
      let existed = false;
      try {
        await this.docker.getContainer(name).remove({ force: true });
        existed = true;
      } catch (err) {
        if (statusOf(err) !== 404) throw unreachable(err, this.opts.host);
      }
      for (const vol of [`${name}-home`, `${name}-skills`, `${name}-memory`]) {
        try {
          await this.docker.getVolume(vol).remove();
          existed = true;
        } catch (err) {
          if (statusOf(err) !== 404) throw unreachable(err, this.opts.host);
        }
      }
      this.oomSeen.delete(id);
      this.lastUsed.delete(id);
      this.dirty.delete(id);
      this.egressRun.delete(id);
      return existed;
    });
  }

  /** The running container of a sandbox; a stopped one starts again */
  private async running(id: string): Promise<Docker.Container> {
    this.checkId(id);
    const container = this.docker.getContainer(this.nameOf(id));
    let info: Docker.ContainerInspectInfo;
    try {
      info = await container.inspect();
    } catch (err) {
      if (statusOf(err) === 404) throw new SandboxNotFound(`Die Sandbox ${id} gibt es nicht`);
      throw unreachable(err, this.opts.host);
    }
    if (info.Config.Labels?.[LABEL.instance] !== this.instance) throw new SandboxNotFound(`Die Sandbox ${id} gibt es nicht`);
    if (!info.State.Running) {
      try {
        await container.start();
      } catch (err) {
        if (statusOf(err) !== 304) throw err;
      }
      this.oomSeen.delete(id);
    }
    // Started or used: its idle time begins now, so the idle sweeper never stops a sandbox amid a collect
    this.lastUsed.set(id, Date.now());
    return container;
  }

  // ---------- Commands ----------

  /** Ends a command's process group (as the user it runs as); its id may take a moment to be written */
  private async killGroup(container: Docker.Container, pidfile: string, user: string): Promise<void> {
    for (let i = 0; i < 30; i++) {
      const out = await this.raw(container, [SH, "-c", 'p=$(cat "$1" 2>/dev/null) || exit 3; [ -n "$p" ] || exit 3; kill -s KILL -- "-$p"', "sh", pidfile], { user, timeoutMs: 10_000 }).catch(() => null);
      if (!out || out.code !== 3) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** A command without the wrapper: only for Ergando's own short commands (the kill, a read of the cgroup) */
  private async raw(container: Docker.Container, cmd: string[], opts: { user?: string; timeoutMs: number }): Promise<RunOutput> {
    const ex = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true, Env: SAFE_ENV, WorkingDir: "/", ...(opts.user ? { User: opts.user } : {}) });
    const stream = (await ex.start({ hijack: true, stdin: false })) as Duplex;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const o = new PassThrough();
    const e = new PassThrough();
    o.on("data", (d: Buffer) => out.push(d));
    e.on("data", (d: Buffer) => err.push(d));
    this.docker.modem.demuxStream(stream, o, e);
    const timer = setTimeout(() => stream.destroy(), opts.timeoutMs);
    await new Promise<void>((resolve) => {
      stream.once("end", resolve);
      stream.once("close", resolve);
      stream.once("error", () => resolve());
    });
    clearTimeout(timer);
    const code = await this.exitOf(ex);
    return { code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8"), overflow: false };
  }

  private async exitOf(ex: Docker.Exec): Promise<number | null> {
    for (let i = 0; i < 20; i++) {
      const info = await ex.inspect().catch(() => null);
      if (!info) return null;
      if (!info.Running) return info.ExitCode ?? null;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  }

  /** How many processes the kernel ended at the sandbox's memory limit so far (cgroup v2; 0 when unreadable) */
  private async oomKills(id: string): Promise<number> {
    try {
      const container = this.docker.getContainer(this.nameOf(id));
      const out = await this.raw(container, ["/bin/cat", "/sys/fs/cgroup/memory.events"], { timeoutMs: 10_000 });
      const m = /^oom_kill (\d+)$/m.exec(out.stdout.toString("utf8"));
      return m ? Number(m[1]) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * One of Ergando's commands in the sandbox, through the wrapper: stdin
   * optional, stdout bounded, a time limit; past a limit the process group ends.
   */
  private async run(container: Docker.Container, cmd: string[], opts: RunOptions = {}): Promise<RunOutput> {
    const user = opts.user ?? "agent";
    const pidfile = `/tmp/.ergando-${randomUUID()}`;
    const ex = await container.exec({
      Cmd: [RUN_WRAPPER, pidfile, ...cmd],
      AttachStdout: true,
      AttachStderr: true,
      AttachStdin: Boolean(opts.stdin),
      User: user,
      // Root without capabilities may not enter the agent's home: it works from /
      WorkingDir: opts.cwd ?? (user === "root" ? "/" : SANDBOX_HOME),
      Env: SAFE_ENV,
    });
    const stream = (await ex.start({ hijack: true, stdin: Boolean(opts.stdin) })) as Duplex;
    const out: Buffer[] = [];
    let outBytes = 0;
    const err = new Tail(8 * 1024);
    let overflow = false;
    const o = new PassThrough();
    const e = new PassThrough();
    const ended = new Promise<void>((resolve) => {
      stream.once("end", resolve);
      stream.once("close", resolve);
      stream.once("error", () => resolve());
    });
    const stopNow = (): void => {
      void this.killGroup(container, pidfile, user);
      setTimeout(() => stream.destroy(), KILL_GRACE_MS).unref();
    };
    o.on("data", (d: Buffer) => {
      if (overflow) return;
      const room = (opts.maxBytes ?? Infinity) - outBytes;
      if (d.length > room) {
        out.push(d.subarray(0, Math.max(0, room)));
        outBytes += Math.max(0, room);
        overflow = true;
        stopNow();
        return;
      }
      out.push(d);
      outBytes += d.length;
    });
    e.on("data", (d: Buffer) => err.push(d));
    this.docker.modem.demuxStream(stream, o, e);
    if (opts.stdin) {
      stream.write(opts.stdin);
      stream.end();
    }
    const timer = setTimeout(stopNow, opts.timeoutMs ?? INTERNAL_TIMEOUT_MS);
    await ended;
    clearTimeout(timer);
    const code = await this.exitOf(ex);
    if (overflow && !opts.truncate) throw new SandboxRefusal(`Mehr als ${opts.maxBytes} Bytes: zu groß`);
    return { code, stdout: Buffer.concat(out), stderr: err.text(), overflow };
  }

  async exec(id: string, opts: ExecOptions): Promise<ExecResult> {
    const started = Date.now();
    const keep = opts.keep_bytes ?? DEFAULT_KEEP_BYTES;
    const outTail = new Tail(keep);
    const errTail = new Tail(keep);
    const result = (ended: ExecResult["ended"], exit_code: number | null): ExecResult => ({
      exit_code,
      ended,
      stdout: outTail.text(),
      stderr: errTail.text(),
      stdout_bytes: outTail.total,
      stderr_bytes: errTail.total,
      duration_ms: Date.now() - started,
    });
    if (opts.signal?.aborted) return result("cancelled", null);
    this.checkId(id);
    // Counted before the container is looked at: a restart after another command waits for this one. A command
    // with the network allowlist (its proxy in HTTPS_PROXY) first takes the container for its run
    const run = opts.env?.HTTPS_PROXY !== undefined ? opts.env.RUN_ID : undefined;
    if (run) {
      await this.exclusive(id, async () => {
        await this.takeForRun(id, run);
        this.active.set(id, (this.active.get(id) ?? 0) + 1);
      });
    } else this.active.set(id, (this.active.get(id) ?? 0) + 1);
    this.lastUsed.set(id, Date.now());
    let ending: ExecResult["ended"] = "exited";
    try {
      await this.checkDisk();
      const container = await this.running(id);
      const pidfile = `/tmp/.ergando-${randomUUID()}`;
      const env = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
      const ex = await container.exec({
        // bash by its absolute path; the command finds the system's programs first and the agent's own
        // ~/.local/bin last, as the image's PATH says: a program one run plants in the persistent home never
        // stands in for a system program of a later one
        Cmd: [RUN_WRAPPER, pidfile, "/bin/bash", "-c", opts.command],
        AttachStdout: true,
        AttachStderr: true,
        User: "agent",
        WorkingDir: opts.cwd ?? SANDBOX_HOME,
        Env: env,
      });
      const stream = (await ex.start({ hijack: true, stdin: false })) as Duplex;
      const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
      const emit = (which: "stdout" | "stderr", text: string): void => {
        if (text && opts.onOutput) {
          try {
            opts.onOutput(which, text);
          } catch {
            // A listener's trouble does not end the command
          }
        }
      };
      const o = new PassThrough();
      const e = new PassThrough();
      o.on("data", (d: Buffer) => {
        outTail.push(d);
        emit("stdout", decoders.stdout.write(d));
      });
      e.on("data", (d: Buffer) => {
        errTail.push(d);
        emit("stderr", decoders.stderr.write(d));
      });
      this.docker.modem.demuxStream(stream, o, e);
      const ended = new Promise<void>((resolve) => {
        stream.once("end", resolve);
        stream.once("close", resolve);
        stream.once("error", () => resolve());
      });
      const stopNow = (why: "timeout" | "cancelled" | "disk"): void => {
        if (ending !== "exited") return;
        ending = why;
        void this.killGroup(container, pidfile, "agent");
        setTimeout(() => stream.destroy(), KILL_GRACE_MS).unref();
      };
      const timer = setTimeout(() => stopNow("timeout"), opts.timeout_ms);
      // The sandboxes' disk while the command writes: below its floor the command ends
      const disk = setInterval(() => {
        void this.diskShort().then((short) => {
          if (short) {
            this.log(`Sandbox ${id}: Datenträger unter der Untergrenze (${gb(short.free)} frei, Grenze ${gb(short.floor)}); der Befehl wird beendet`);
            stopNow("disk");
          }
        });
      }, DISK_CHECK_MS);
      disk.unref();
      const onAbort = (): void => stopNow("cancelled");
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();
      await ended;
      clearTimeout(timer);
      clearInterval(disk);
      opts.signal?.removeEventListener("abort", onAbort);
      emit("stdout", decoders.stdout.end());
      emit("stderr", decoders.stderr.end());
      const code = await this.exitOf(ex);
      if (ending === "exited" && code === SIGKILL_EXIT) {
        // Killed, and not by Ergando: was it the memory limit?
        const before = this.oomSeen.get(id) ?? 0;
        const now = await this.oomKills(id);
        this.oomSeen.set(id, now);
        if (now > before) ending = "memory";
      }
      return result(ending, code);
    } finally {
      // Ended by Ergando: what the command started outside its group ends with a restart, once nothing runs here
      if (ending !== "exited" && ending !== "memory") this.dirty.add(id);
      this.active.set(id, Math.max(0, (this.active.get(id) ?? 1) - 1));
      this.lastUsed.set(id, Date.now());
      await this.settle(id).catch(() => undefined);
    }
  }

  // ---------- Files ----------

  async files(id: string, dir: string, opts: { depth?: number; limit?: number } = {}): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    this.checkId(id);
    return this.busy(id, async () => {
      const container = await this.running(id);
      const depth = Math.min(Math.max(1, opts.depth ?? 1), 10);
      const limit = Math.min(Math.max(1, opts.limit ?? 500), 5_000);
      const out = await this.run(container, [SH, "-c", 'test -d "$1" || { test -e "$1" && exit 4; exit 3; }; find "$1" -mindepth 1 -maxdepth "$2" -printf "%y\\t%s\\t%T@\\t%P\\0"', "sh", dir, String(depth)], {
        maxBytes: 4 * 1024 * 1024,
        truncate: true,
      });
      if (out.code === 3) throw new SandboxNotFound(`${dir} gibt es nicht`);
      if (out.code === 4) throw new SandboxRefusal(`${dir} ist kein Ordner`);
      const entries: FileEntry[] = [];
      for (const rec of records(out.stdout, out.overflow)) {
        const fields: Buffer[] = [];
        let from = 0;
        for (let k = 0; k < 3; k++) {
          const tab = rec.indexOf(0x09, from);
          if (tab === -1) break;
          fields.push(rec.subarray(from, tab));
          from = tab + 1;
        }
        if (fields.length < 3 || from >= rec.length) continue;
        const [type, size, mtime] = fields.map((f) => f.toString("latin1"));
        entries.push({
          path: nameOf(rec.subarray(from)),
          type: type === "f" ? "file" : type === "d" ? "dir" : type === "l" ? "link" : "other",
          size: Number(size) || 0,
          modified_at: new Date(Math.round(Number(mtime) * 1000) || 0).toISOString(),
        });
      }
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return { entries: entries.slice(0, limit), truncated: out.overflow || entries.length > limit };
    });
  }

  async readFile(id: string, path: string, max_bytes: number): Promise<{ content: Buffer; size: number; truncated: boolean }> {
    this.checkId(id);
    return this.busy(id, async () => {
      const container = await this.running(id);
      // The size of what a link points to, as test -f and head see it, not the size of the link itself
      const out = await this.run(container, [SH, "-c", 'test -f "$1" || { test -e "$1" && exit 4; exit 3; }; stat -L -c "%s" -- "$1" && head -c "$2" -- "$1"', "sh", path, String(max_bytes)], {
        maxBytes: max_bytes + 32,
      });
      if (out.code === 3) throw new SandboxNotFound(`${path} gibt es nicht`);
      if (out.code === 4) throw new SandboxRefusal(`${path} ist keine Datei`);
      if (out.code !== 0) throw new SandboxRefusal(`${path} ließ sich nicht lesen: ${out.stderr.trim().slice(0, 300)}`);
      const nl = out.stdout.indexOf(0x0a);
      const size = Number(out.stdout.subarray(0, nl).toString("utf8"));
      const content = out.stdout.subarray(nl + 1);
      return { content, size, truncated: size > content.length };
    });
  }

  async writeFiles(id: string, dir: string, files: SandboxFile[]): Promise<void> {
    this.checkId(id);
    await this.busy(id, async () => {
      if (files.length > 0) await this.checkDisk();
      const container = await this.running(id);
      const pack = tar.pack();
      for (const f of files) pack.entry({ name: relativeName(f.path), mode: f.mode ?? 0o644, mtime: new Date() }, f.content);
      pack.finalize();
      const out = await this.run(container, [SH, "-c", 'mkdir -p -- "$1" && tar -x -C "$1" -f -', "sh", dir], { stdin: await bufferOf(pack) });
      if (out.code !== 0) throw new SandboxRefusal(`Schreiben nach ${dir} gescheitert: ${out.stderr.trim().slice(0, 300)}`);
    });
  }

  /**
   * The files below a folder within limits, as one archive. What cannot be
   * read, vanished, grew, or does not fit is skipped and named, never the whole
   * lot; names that are not UTF-8 come as Latin-1.
   */
  async collectFiles(
    id: string,
    dir: string,
    limits: { max_files: number; max_bytes: number },
    opts: { files?: Array<{ path: string; size: number }> } = {},
  ): Promise<{ files: SandboxFile[]; skipped: string[] }> {
    this.checkId(id);
    return this.busy(id, async () => {
      const container = await this.running(id);
      let found: Array<{ size: number; raw: Buffer; path: string }>;
      let cut = false;
      if (opts.files) {
        // These files only, as they were listed (the memory's checkpoint: what changed)
        found = opts.files
          .filter((f) => {
            try {
              return relativeName(f.path) === f.path;
            } catch {
              return false;
            }
          })
          .map((f) => ({ size: f.size, raw: Buffer.from(f.path, "utf8"), path: f.path }));
      } else {
        const listed = await this.run(container, [SH, "-c", 'test -d "$1" || exit 3; find "$1" -type f -printf "%s\\t%P\\0"', "sh", dir], { maxBytes: 4 * 1024 * 1024, truncate: true });
        if (listed.code === 3) return { files: [], skipped: [] };
        cut = listed.overflow;
        found = records(listed.stdout, listed.overflow).map((rec) => {
          const tab = rec.indexOf(0x09);
          const raw = tab === -1 ? Buffer.alloc(0) : rec.subarray(tab + 1);
          return { size: Number(rec.subarray(0, Math.max(0, tab)).toString("latin1")) || 0, raw, path: nameOf(raw) };
        });
      }
      found = found.filter((f) => f.raw.length > 0).sort((a, b) => a.path.localeCompare(b.path));
      const picked = new Map<string, { size: number; path: string }>();
      const skipped: string[] = [];
      let total = 0;
      for (const f of found) {
        if (picked.size < limits.max_files && total + f.size <= limits.max_bytes && !f.raw.includes(0x0a)) {
          picked.set(f.raw.toString("latin1"), { size: f.size, path: f.path });
          total += f.size;
        } else skipped.push(f.path);
      }
      if (cut) skipped.push("…");
      if (picked.size === 0) return { files: [], skipped };
      const names = Buffer.concat([...picked.keys()].flatMap((k) => [Buffer.from(k, "latin1"), Buffer.from([0])]));
      // What cannot be read is left out (tar exits with 1), the archive holds the rest
      const archive = await this.run(container, ["/usr/bin/tar", "-c", "-C", dir, "--null", "--no-recursion", "--ignore-failed-read", "-T", "-"], {
        stdin: names,
        maxBytes: total + picked.size * 1536 + 64 * 1024,
        truncate: true,
        timeoutMs: 5 * 60_000,
      });
      const files: SandboxFile[] = [];
      let bytes = 0;
      const extract = tar.extract({ filenameEncoding: "latin1" } as Parameters<typeof tar.extract>[0]);
      await new Promise<void>((resolve) => {
        extract.on("entry", (header, body, next) => {
          const chunks: Buffer[] = [];
          let size = 0;
          body.on("data", (data: unknown) => {
            const c = data as Buffer;
            size += c.length;
            if (size <= limits.max_bytes) chunks.push(c);
          });
          body.on("end", () => {
            const key = header.name.replace(/^\.\//, "");
            const want = picked.get(key);
            // Only what was listed, a regular file, no bigger than listed and within the limit
            if (want && header.type === "file" && size <= want.size && bytes + size <= limits.max_bytes) {
              files.push({ path: want.path, content: Buffer.concat(chunks), mode: header.mode ?? 0o644 });
              bytes += size;
              picked.delete(key);
            }
            next();
          });
          body.resume();
        });
        extract.on("finish", resolve);
        // A cut-off archive (too big, a failed read at its end): what came whole stays
        extract.on("error", () => resolve());
        extract.end(archive.stdout);
      });
      for (const left of picked.values()) skipped.push(left.path);
      if (files.length === 0 && archive.code !== 0 && archive.code !== 1) {
        throw new SandboxRefusal(`Lesen von ${dir} gescheitert: ${archive.stderr.trim().slice(0, 300)}`);
      }
      return { files, skipped };
    });
  }

  async stageSkill(id: string, name: string, version: number, files: SandboxFile[]): Promise<void> {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name)) throw new SandboxRefusal(`Kein gültiger Skill-Name: ${name}`);
    this.checkId(id);
    await this.busy(id, () =>
      this.exclusive(id, async () => {
        const container = await this.running(id);
        const dir = `${SANDBOX_SKILLS}/${name}`;
        const marker = await this.run(container, ["/bin/cat", `${dir}/.ergando-version`], { user: "root", maxBytes: 64, truncate: true });
        if (marker.code === 0 && marker.stdout.toString("utf8").trim() === String(version)) return;
        await this.checkDisk();
        const cleared = await this.run(container, [SH, "-c", 'if [ -e "$1" ]; then chmod -R u+w "$1" && rm -rf "$1"; fi', "sh", dir], { user: "root" });
        if (cleared.code !== 0) throw new SandboxRefusal(`Skill ${name} ließ sich nicht ersetzen: ${cleared.stderr.trim().slice(0, 300)}`);
        // Root owns it, the agent reads it: folders 0555, files 0444, scripts 0555
        const pack = tar.pack();
        const dirs = new Set<string>([name]);
        const entries = files.map((f) => ({ ...f, path: `${name}/${relativeName(f.path)}` }));
        for (const f of entries) {
          const parts = f.path.split("/");
          for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
        }
        const mtime = new Date();
        for (const d of [...dirs].sort()) pack.entry({ name: d, type: "directory", mode: 0o555, uid: 0, gid: 0, mtime });
        for (const f of entries) {
          const script = f.path.startsWith(`${name}/scripts/`);
          pack.entry({ name: f.path, mode: script ? 0o555 : 0o444, uid: 0, gid: 0, mtime }, f.content);
        }
        pack.entry({ name: `${name}/.ergando-version`, mode: 0o444, uid: 0, gid: 0, mtime }, `${version}\n`);
        pack.finalize();
        await container.putArchive(await bufferOf(pack), { path: SANDBOX_SKILLS });
      }),
    );
  }

  // ---------- The memory under /memory ----------
  //
  // Neither Docker nor root ever unpacks into a folder of the agent's (otherwise a command still running could
  // swap a folder Docker had just made for a link, and Docker would write through it into a store to read).
  // Docker unpacks only into /memory itself (root's 0755, checked first) under a name the agent
  // cannot know beforehand: a store to read whole, a store to write as its empty folder. The files of a store to
  // write are unpacked by the agent itself, which reaches nothing it could not reach anyway; manifests are root's,
  // in root's /memory/.ergando.

  async surveyMemory(id: string, opts: { list: boolean; verify?: string[] }): Promise<MemorySurvey> {
    const verify = opts.verify ?? [];
    for (const s of verify) if (!isStoreName(s)) throw new SandboxRefusal(`Kein gültiger Store: ${JSON.stringify(s.slice(0, 80))}`);
    this.checkId(id);
    return this.busy(id, async () => {
      const container = await this.running(id);
      const out = await this.run(container, ["/bin/bash", "-c", SURVEY_SH, "survey", opts.list ? "1" : "0"], {
        maxBytes: SURVEY_MAX_BYTES,
        truncate: true,
        timeoutMs: MEMORY_TIMEOUT_MS,
      });
      const { survey, head } = parseSurvey(out.stdout);
      // /memory and its manifests must have come whole; a listing cut off is incomplete (it lacks its end)
      if (survey.root.ok && !head) throw new SandboxRefusal(`Der Blick auf ${SANDBOX_MEMORY} brach ab: ${out.stderr.trim().slice(0, 200) || `Exit ${String(out.code)}`}`);
      if (verify.length > 0 && survey.root.ok) {
        const seen = await this.run(container, ["/bin/bash", "-c", VERIFY_SH, "verify", ...verify], { user: "root", maxBytes: SURVEY_MAX_BYTES, truncate: true, timeoutMs: MEMORY_TIMEOUT_MS });
        const t = tokens(seen.stdout);
        for (let i = 0; i < t.length; ) {
          if (t[i]!.toString("latin1") !== "S") break;
          i = parseListing(t, i + 1, survey.verified);
        }
      }
      return survey;
    });
  }

  async stageMemory(id: string, name: string, op: MemoryOp): Promise<MemoryOpResult> {
    if (!isStoreName(name) && !(op.op === "remove" && MEMORY_LEFTOVER_RE.test(name))) throw new SandboxRefusal(`Kein gültiger Store: ${JSON.stringify(name.slice(0, 80))}`);
    this.checkId(id);
    return this.busy(id, () =>
      this.exclusive(id, async () => {
        const container = await this.running(id);
        switch (op.op) {
          case "manifest":
            return this.memoryManifest(container, name, op.manifest);
          case "remove":
            return this.memoryRemove(container, name);
          case "lay-read":
            return this.memoryLayRead(container, name, op.files);
          case "lay-write":
            return this.memoryLayWrite(container, name);
          case "update":
            return this.memoryUpdate(container, name, op.write, op.remove);
          default:
            throw new SandboxRefusal("Unbekannte Änderung am Gedächtnis");
        }
      }),
    );
  }

  /** Root's manifest of a store, written whole (a new file renamed over the old) or removed */
  private async memoryManifest(container: Docker.Container, name: string, manifest: Buffer | null): Promise<MemoryOpResult> {
    if (manifest && manifest.length > MANIFEST_MAX_BYTES) throw new SandboxRefusal(`Das Manifest von ${name} ist zu groß`);
    const out = await this.run(container, ["/bin/bash", "-c", MEMORY_ROOT_SH + MANIFEST_SH, "manifest", name, manifest ? "set" : "rm"], {
      user: "root",
      ...(manifest ? { stdin: manifest } : {}),
    });
    if (out.code !== 0) throw new SandboxRefusal(`Das Manifest von ${name} ließ sich nicht schreiben: ${out.stderr.trim().slice(0, 300) || `Exit ${String(out.code)}`}`);
    return {};
  }

  /** A store goes: its manifest, then its folder (moved away beside it, then removed as far as root and the agent can) */
  private async memoryRemove(container: Docker.Container, name: string): Promise<MemoryOpResult> {
    const out = await this.run(container, ["/bin/bash", "-c", MEMORY_ROOT_SH + REMOVE_SH, "remove", name, oldName()], { user: "root" });
    if (out.code !== 0) throw new SandboxRefusal(`Store ${name} ließ sich nicht entfernen: ${out.stderr.trim().slice(0, 300) || `Exit ${String(out.code)}`}`);
    await this.tidyMemory(container, out.stdout);
    return {};
  }

  /**
   * A store to read: laid whole, root's and read-only, under a name of its own beside the old folder, checked
   * (nothing in it but root's folders 0555 and files 0444), swapped in and checked again. When the check fails
   * the store is not left half: the new folder goes, and either the old one stays as it was or the store is gone
   * with its manifest (the next checkpoint lays it again).
   */
  private async memoryLayRead(container: Docker.Container, name: string, files: SandboxFile[]): Promise<MemoryOpResult> {
    if (files.length > 0) await this.checkDisk();
    const check = await this.run(container, ["/bin/bash", "-c", `${MEMORY_ROOT_SH}exit 0`, "check"], { user: "root" });
    if (check.code !== 0) throw new SandboxRefusal(`Store ${name} nicht abgelegt: ${check.stderr.trim().slice(0, 300) || `Exit ${String(check.code)}`}`);
    const fresh = `.ergando-new-${randomBytes(6).toString("hex")}`;
    const mtime = new Date();
    const pack = tar.pack();
    const entries = files.map((f) => ({ ...f, path: `${fresh}/${relativeName(f.path)}` }));
    const dirs = new Set<string>([fresh]);
    for (const f of entries) {
      const parts = f.path.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    }
    for (const d of [...dirs].sort()) pack.entry({ name: d, type: "directory", mode: 0o555, uid: 0, gid: 0, mtime });
    for (const f of entries) pack.entry({ name: f.path, mode: 0o444, uid: 0, gid: 0, mtime }, f.content);
    pack.finalize();
    try {
      await container.putArchive(await bufferOf(pack), { path: SANDBOX_MEMORY });
    } catch (err) {
      // A container from before 0.5.2 has no /memory: it is made anew once no command runs in it
      throw new SandboxRefusal(`Das Gedächtnis ließ sich nicht unter ${SANDBOX_MEMORY} ablegen: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    }
    const out = await this.run(container, ["/bin/bash", "-c", MEMORY_ROOT_SH + LAY_READ_SH, "lay", name, fresh, oldName(), oldName()], { user: "root" });
    if (out.code !== 0) {
      const left = await this.run(container, ["/bin/bash", "-c", `${MEMORY_ROOT_SH}tidy; exit 0`, "tidy"], { user: "root" }).catch(() => null);
      if (left) await this.tidyMemory(container, left.stdout);
      throw new SandboxRefusal(`Store ${name} ließ sich nicht schreibgeschützt ablegen: ${out.stderr.trim().slice(0, 300) || `Exit ${String(out.code)}`}`);
    }
    await this.tidyMemory(container, out.stdout);
    return {};
  }

  /** A store to write: the old manifest and folder go, an empty folder of the agent's takes its place (update fills it) */
  private async memoryLayWrite(container: Docker.Container, name: string): Promise<MemoryOpResult> {
    const out = await this.run(container, ["/bin/bash", "-c", MEMORY_ROOT_SH + LAY_WRITE_SH, "lay", name, oldName()], { user: "root" });
    if (out.code !== 0) throw new SandboxRefusal(`Store ${name} ließ sich nicht neu anlegen: ${out.stderr.trim().slice(0, 300) || `Exit ${String(out.code)}`}`);
    // Only the empty folder comes through Docker, into root's /memory where nothing lies under that name now
    const pack = tar.pack();
    pack.entry({ name, type: "directory", mode: 0o755, uid: SANDBOX_AGENT_UID, gid: SANDBOX_AGENT_UID, mtime: new Date() });
    pack.finalize();
    try {
      await container.putArchive(await bufferOf(pack), { path: SANDBOX_MEMORY });
    } catch (err) {
      throw new SandboxRefusal(`Das Gedächtnis ließ sich nicht unter ${SANDBOX_MEMORY} ablegen: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
    }
    await this.tidyMemory(container, out.stdout);
    return {};
  }

  /**
   * In a store to write, as the agent: first the removals, then the files, each path only while it holds what
   * the checkpoint saw there (a file changed meanwhile stays as it is); new files beside them are not touched.
   * Answers what every path holds afterwards.
   */
  private async memoryUpdate(container: Docker.Container, name: string, write: Array<{ path: string; content: Buffer; expect: string }>, remove: Array<{ path: string; raw?: string; expect: string }>): Promise<MemoryOpResult> {
    if (write.length > 0) await this.checkDisk();
    const NUL = Buffer.from([0]);
    const plan: Buffer[] = [];
    const record = (op: "R" | "W", path: Buffer, expect: string): void => {
      if (!EXPECT_RE.test(expect)) throw new SandboxRefusal(`Keine gültige Erwartung: ${JSON.stringify(expect.slice(0, 80))}`);
      plan.push(Buffer.from(op), NUL, path, NUL, Buffer.from(expect), NUL);
    };
    for (const r of remove) {
      const raw = r.raw !== undefined ? Buffer.from(r.raw, "base64") : Buffer.from(r.path, "utf8");
      if (!planPath(raw)) throw new SandboxRefusal(`Kein gültiger Pfad: ${JSON.stringify(r.path.slice(0, 80))}`);
      record("R", raw, r.expect);
    }
    const mtime = new Date();
    const pack = tar.pack();
    for (const w of write) {
      const path = relativeName(w.path);
      record("W", Buffer.from(path, "utf8"), w.expect);
      pack.entry({ name: `f/${path}`, mode: 0o644, mtime }, w.content);
    }
    pack.entry({ name: ".plan", mode: 0o600, mtime }, Buffer.concat(plan));
    pack.finalize();
    const stage = `.ergando-stage-${randomBytes(6).toString("hex")}`;
    const out = await this.run(container, ["/bin/bash", "-c", UPDATE_SH, "update", `${SANDBOX_MEMORY}/${name}`, stage], {
      stdin: await bufferOf(pack),
      maxBytes: SURVEY_MAX_BYTES,
      timeoutMs: MEMORY_TIMEOUT_MS,
    });
    if (out.code !== 0) throw new SandboxRefusal(`Store ${name} nicht abgeglichen: ${out.stderr.trim().slice(0, 300) || `Exit ${String(out.code)}`}`);
    const t = tokens(out.stdout);
    const after: NonNullable<MemoryOpResult["after"]> = [];
    for (let i = 0; i + 1 < t.length; i += 2) {
      const raw = t[i]!;
      const text = utf8Of(raw);
      after.push({ path: text ?? raw.toString("latin1"), ...(text === null ? { raw: raw.toString("base64") } : {}), state: t[i + 1]!.toString("latin1") || "?" });
    }
    return { after };
  }

  /** What root could not take of folders moved away is the agent's: it empties that, then root takes the rest */
  private async tidyMemory(container: Docker.Container, leftovers: Buffer): Promise<void> {
    if (leftovers.length === 0) return;
    await this.run(container, ["/bin/bash", "-c", AGENT_TIDY_SH, "tidy"]).catch(() => undefined);
    await this.run(container, ["/bin/bash", "-c", `${MEMORY_ROOT_SH}tidy; exit 0`, "tidy"], { user: "root" }).catch(() => undefined);
  }

  // ---------- Idle stop ----------

  private startSweeper(): void {
    if (this.sweeper || this.closed) return;
    this.sweeper = setInterval(() => void this.sweep().catch(() => undefined), this.sweepMs);
    this.sweeper.unref();
  }

  /** Stops running sandboxes idle longer than their idle stop: no command for that long */
  async sweep(now = Date.now()): Promise<string[]> {
    const stopped: string[] = [];
    for (const s of await this.list()) {
      if (s.state !== "running" || s.active > 0 || s.idle_stop_ms <= 0) continue;
      const last = this.lastUsed.get(s.id);
      // Known since this process began (a sandbox from before: its idle time counts from now)
      if (last === undefined) {
        this.lastUsed.set(s.id, now);
        continue;
      }
      if (now - last < s.idle_stop_ms) continue;
      if (await this.stop(s.id)) {
        stopped.push(s.id);
        this.log(`Sandbox ${s.id} im Leerlauf gestoppt (nach ${Math.round(s.idle_stop_ms / 60_000)} min ohne Befehl)`);
      }
    }
    return stopped;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    if (this.opts.egress?.via === "relay") this.opts.egress.tunnel?.stop();
    await this.relay?.close();
    this.relay = null;
    this.relayAt = null;
  }
}
