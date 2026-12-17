#!/bin/bash
#
# Starts MongoDB (replica set rs0) and Ergando in one container; with
# ERGANDO_ROLE=runner the inner dockerd of the sandboxes and the runner instead,
# with ERGANDO_ROLE=all all three (under the Sysbox runtime). For MongoDB, the
# replica set and its one-time setup come on top of a plain mongod start.
#
# Deliberately no supervisord: that would bring Python into the image as a
# second runtime. Bash is enough for two processes — as long as signal handling
# and termination are clean, and that is exactly what this is about.
#
# Behavior: if one of the two processes dies, the other is shut down in an
# orderly way and the container exits with the exit code of the one that died.
# Restarting is the job of the restart policy, not of a half-working container.
#
# If MONGO_URI points to a host other than 127.0.0.1/localhost, no mongod is
# started — the database then runs as a service of its own and must itself
# already be a replica set.
#
# Stopping: after SIGTERM, Docker waits only STOP_GRACE_SECONDS (default 10 s;
# set `stop_grace_period` in Compose to the same value) and then kills hard.
# Ergando therefore gets at most STOP_GRACE_SECONDS − 4 s, after which mongod gets
# up to 3 s to shut down cleanly. A run that is cut off in the process shows up
# as `interrupted` after the next start. Log: from mongod only warnings and
# errors (MONGO_LOG=all shows everything).

set -uo pipefail

# The role: `core` (default) with its MongoDB; `runner` with
# the inner dockerd of the sandboxes and no database; `all` with both.
ROLE="${ERGANDO_ROLE:-core}"
case "$ROLE" in
  core|runner|all) ;;
  *) printf '{"level":"error","msg":"entrypoint: ERGANDO_ROLE=%s ist weder core noch runner noch all"}\n' "$ROLE" >&2; exit 1 ;;
esac

DB_DIR="${MONGO_DATA_DIR:-/data/db}"
MONGO_PORT="${MONGO_PORT:-27017}"
MONGO_URI="${MONGO_URI:-mongodb://127.0.0.1:27017/ergando?replicaSet=rs0}"
STOP_GRACE_SECONDS="${STOP_GRACE_SECONDS:-10}"
MONGO_LOG="${MONGO_LOG:-warn}"
# mongod warnings that mean nothing in this container (seen with
# MongoDB 8.0.32): 22120 access control disabled (mongod listens only on
# 127.0.0.1), 9068900/8640302/8718500/8386700 notes on host settings
# (Transparent Huge Pages, rseq, swappiness — cannot be changed inside the
# container), 636300/23803 deprecated parameter names. New due to the replica set
# (checked with 8.0.38): 7012500 query analysis before the node is PRIMARY,
# 21533 and 23799 only from FTDC before setup (the same messages from
# other sources, such as aggregation errors, stay visible), 6100702 announced
# at shutdown. After a version change, start once with MONGO_LOG=all and look
# at the warnings.
MONGO_LOG_IGNORE='"id":(22120|9068900|8640302|8718500|8386700|636300|23803|7012500|6100702),|"id":(21533|23799), *"ctx":"ftdc"'

export MONGO_URI MONGO_PORT

log() {
  printf '{"ts":"%s","level":"info","msg":"entrypoint: %s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1"
}

fail() {
  printf '{"ts":"%s","level":"error","msg":"entrypoint: %s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >&2
  exit 1
}

if ! [[ "$STOP_GRACE_SECONDS" =~ ^[0-9]{1,3}$ ]] || (( 10#$STOP_GRACE_SECONDS < 6 || 10#$STOP_GRACE_SECONDS > 300 )); then
  fail "STOP_GRACE_SECONDS=${STOP_GRACE_SECONDS} ist keine ganze Zahl von 6 bis 300 (Stopp-Frist des Containers in Sekunden, Vorgabe 10)"
fi
MONGO_STOP_SECONDS=3
# With a dockerd it gets 10 s at the end (it stops the sandboxes); Ergando what is left, at least 2 s
DOCKERD_STOP_SECONDS=10
if [ "$ROLE" = "core" ]; then
  APP_STOP_SECONDS=$(( 10#$STOP_GRACE_SECONDS - 4 ))
else
  APP_STOP_SECONDS=$(( 10#$STOP_GRACE_SECONDS - 4 - DOCKERD_STOP_SECONDS ))
  [ "$APP_STOP_SECONDS" -ge 2 ] || APP_STOP_SECONDS=2
fi

# mongod writes one JSON line per message (severity in "s": I, D1–D5, W, E,
# F). Only W, E and F go into the container log, minus the known startup
# warnings. Lines that are not JSON from mongod (e.g. an error before its
# logger has started) always pass through.
mongo_log() {
  if [ "$MONGO_LOG" = "all" ]; then exec cat; fi
  grep --line-buffered -vE '^\{"t":\{"\$date":"[^"]*"\},"s":"(I|D[1-5])"' | grep --line-buffered -vE "$MONGO_LOG_IGNORE"
}

# Stops a process within at most LIMIT seconds: TERM first, KILL once the time is up.
stop_within() { # PID LIMIT NAME
  local pid="$1" limit="$2" name="$3" ticks=0
  kill -TERM "$pid" 2>/dev/null || return 0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$ticks" -ge $(( limit * 10 )) ]; then
      log "${name} nach ${limit} s nicht beendet — hart beendet"
      kill -KILL "$pid" 2>/dev/null
      break
    fi
    sleep 0.1
    ticks=$(( ticks + 1 ))
  done
  wait "$pid" 2>/dev/null
}

# mongod recommends at least 64000 open files; Docker often sets the soft
# limit to 1024. Raise only the soft limit — without -S, Bash would lower the
# hard limit as well.
SOFT_NOFILE="$(ulimit -Sn)"; HARD_NOFILE="$(ulimit -Hn)"
if [ "$SOFT_NOFILE" != "unlimited" ] && [ "$SOFT_NOFILE" -lt 64000 ]; then
  if [ "$HARD_NOFILE" = "unlimited" ] || [ "$HARD_NOFILE" -ge 64000 ]; then ulimit -Sn 64000; else ulimit -Sn "$HARD_NOFILE"; fi
fi

MONGO_PID=""
APP_PID=""
DOCKERD_PID=""

# The trap is already active while mongod is starting up: Bash is PID 1 in the
# container, and without a handler of its own a SIGTERM never reaches PID 1.
shutdown() {
  if [ -n "$MONGO_PID" ]; then
    log "Signal empfangen — fahre herunter (Ergando höchstens ${APP_STOP_SECONDS} s, dann mongod)"
  else
    log "Signal empfangen — fahre herunter (Ergando höchstens ${APP_STOP_SECONDS} s)"
  fi
  if [ -n "$APP_PID" ]; then
    stop_within "$APP_PID" "$APP_STOP_SECONDS" "Ergando"
  fi
  if [ -n "$MONGO_PID" ]; then
    # Only then the database, so that in-flight writes can complete.
    stop_within "$MONGO_PID" "$MONGO_STOP_SECONDS" "mongod"
  fi
  if [ -n "$DOCKERD_PID" ]; then
    # Last the inner Docker: it stops the sandboxes; their files stay in its volume
    stop_within "$DOCKERD_PID" "$DOCKERD_STOP_SECONDS" "dockerd"
  fi
  log "beendet"
  exit 0
}
trap shutdown TERM INT

# --- The inner Docker of the sandboxes (runner, all) ---------------------------
# Public sandboxes reach the internet, never an internal address (this
# container's network, the core, the host's) nor this container itself. The
# bridge of the public network is named ergando-pub0 by the engine. If the rules
# cannot be set, sandboxes here get no public network at all (fail closed).
# SANDBOX_BLOCK_CIDRS adds ranges of one's own, such as the node's public
# addresses: a sandbox reaching them would come in past a firewall that only
# sees the internet. Sandboxes on the bridge are kept apart
# only where the kernel lets iptables see bridged traffic (br_netfilter); where
# it does not, there is no public network either.
PUBLIC_BRIDGE=ergando-pub0
protect_public_bridge() {
  local net nf=/proc/sys/net/bridge/bridge-nf-call-iptables
  if [ "$(cat "$nf" 2>/dev/null)" != "1" ]; then
    echo 1 > "$nf" 2>/dev/null
    if [ "$(cat "$nf" 2>/dev/null)" != "1" ]; then
      log "br_netfilter fehlt oder ist aus ($nf) — Sandboxen mit öffentlichem Netz sähen einander"
      return 1
    fi
  fi
  for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8 $(echo "${SANDBOX_BLOCK_CIDRS:-}" | tr ',' ' '); do
    iptables -C DOCKER-USER -i "$PUBLIC_BRIDGE" -d "$net" -j DROP 2>/dev/null \
      || iptables -I DOCKER-USER -i "$PUBLIC_BRIDGE" -d "$net" -j DROP || return 1
  done
  iptables -C INPUT -i "$PUBLIC_BRIDGE" -j DROP 2>/dev/null || iptables -I INPUT -i "$PUBLIC_BRIDGE" -j DROP || return 1
  # Without IPv6 on the bridge this changes nothing; with it, the same for v6
  ip6tables -C INPUT -i "$PUBLIC_BRIDGE" -j DROP 2>/dev/null || ip6tables -I INPUT -i "$PUBLIC_BRIDGE" -j DROP 2>/dev/null || true
}

# --- The network allowlist of the sandboxes ------------------------------------
# Sandboxes with the network allowlist reach nothing but the relay on their
# bridge's gateway (port 3128), which passes their bytes on to the core's egress
# proxy (SANDBOX_EGRESS_UPSTREAM; in `all` the core in this container). The
# engine names the bridge ergando-egr0 and makes the network internal (no route
# out, no names of the outside); here nothing from the bridge is forwarded, and
# of this container only the relay's port answers it. If the rules cannot be
# set, sandboxes here get no allowlist network (fail closed).
EGRESS_BRIDGE=ergando-egr0
EGRESS_RELAY_PORT=3128
protect_egress_bridge() {
  # Without br_netfilter the rules below never see traffic between two sandboxes on the bridge (as for the public one)
  local nf=/proc/sys/net/bridge/bridge-nf-call-iptables
  if [ "$(cat "$nf" 2>/dev/null)" != "1" ]; then
    echo 1 > "$nf" 2>/dev/null
    if [ "$(cat "$nf" 2>/dev/null)" != "1" ]; then
      log "br_netfilter fehlt oder ist aus ($nf) — Sandboxen mit dem Netz allowlist sähen einander"
      return 1
    fi
  fi
  iptables -C INPUT -i "$EGRESS_BRIDGE" -j DROP 2>/dev/null || iptables -I INPUT -i "$EGRESS_BRIDGE" -j DROP || return 1
  # The relay's port before the drop
  iptables -C INPUT -i "$EGRESS_BRIDGE" -p tcp --dport "$EGRESS_RELAY_PORT" -j ACCEPT 2>/dev/null \
    || iptables -I INPUT -i "$EGRESS_BRIDGE" -p tcp --dport "$EGRESS_RELAY_PORT" -j ACCEPT || return 1
  iptables -C DOCKER-USER -i "$EGRESS_BRIDGE" -j DROP 2>/dev/null || iptables -I DOCKER-USER -i "$EGRESS_BRIDGE" -j DROP || return 1
  # Without IPv6 on the bridge this changes nothing; with it, nothing over v6 either
  ip6tables -C INPUT -i "$EGRESS_BRIDGE" -j DROP 2>/dev/null || ip6tables -I INPUT -i "$EGRESS_BRIDGE" -j DROP 2>/dev/null || true
  ip6tables -C DOCKER-USER -i "$EGRESS_BRIDGE" -j DROP 2>/dev/null || ip6tables -I DOCKER-USER -i "$EGRESS_BRIDGE" -j DROP 2>/dev/null || true
}

if [ "$ROLE" != "core" ]; then
  # cgroup v2 inside a container: this container's processes move into a group of their own and the
  # controllers are handed down, so the inner dockerd can limit the sandboxes' CPU, memory and
  # processes (moby's dind script does the same; under Sysbox it changes nothing that matters)
  if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
    mkdir -p /sys/fs/cgroup/init 2>/dev/null \
      && xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null
    sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null \
      || log "cgroup-Controller ließen sich nicht weiterreichen — Grenzen der Sandboxen greifen dann womöglich nicht"
  fi
  log "starte dockerd (inneres Docker der Sandboxen)"
  dockerd --host=unix:///var/run/docker.sock --shutdown-timeout=5 --log-level=warn &
  DOCKERD_PID=$!
  for versuch in $(seq 1 60); do
    docker info >/dev/null 2>&1 && break
    kill -0 "$DOCKERD_PID" 2>/dev/null || fail "dockerd hat sich beim Start beendet — läuft der Container unter Sysbox (runtime: sysbox-runc)?"
    sleep 1
  done
  docker info >/dev/null 2>&1 || fail "dockerd antwortet nach 60 s nicht"
  if protect_public_bridge; then
    log "dockerd bereit; öffentliches Netz der Sandboxen gegen interne Adressen gesperrt"
  else
    export SANDBOX_PUBLIC_NETWORK=off
    log "dockerd bereit; die Sperre interner Adressen ließ sich nicht setzen — Sandboxen bekommen hier kein öffentliches Netz"
  fi
  if protect_egress_bridge; then
    log "Netz allowlist der Sandboxen abgeschottet: nur das Relais auf Port ${EGRESS_RELAY_PORT}"
  else
    export SANDBOX_EGRESS_NETWORK=off
    log "die Regeln für das Netz allowlist ließen sich nicht setzen — Sandboxen bekommen hier kein Netz allowlist"
  fi
fi

case "$MONGO_URI" in
  mongodb://127.0.0.1*|mongodb://localhost*)
    EMBEDDED_MONGO=1 ;;
  *)
    EMBEDDED_MONGO=0 ;;
esac
# The runner has no database
[ "$ROLE" = "runner" ] && EMBEDDED_MONGO=0

if [ "$EMBEDDED_MONGO" -eq 1 ]; then
  mkdir -p "$DB_DIR" || fail "Datenverzeichnis $DB_DIR nicht anlegbar"
  [ -w "$DB_DIR" ] || fail "Datenverzeichnis $DB_DIR ist nicht beschreibbar — Volume-Rechte prüfen"

  # --- MongoDB ---------------------------------------------------------------
  # Why we wait and retry here: if a platform deploys with overlap, the new
  # version starts while the old one still locks the data directory
  # (DBPathInUse). As soon as the old one ends, the next attempt succeeds.
  # Docker Compose stops the old container first; the loop stays as a
  # safeguard.
  log "starte mongod (Replica-Set rs0) auf 127.0.0.1:${MONGO_PORT} (${DB_DIR})"

  for versuch in $(seq 1 60); do
    # Process substitution instead of a pipe: $! stays the PID of mongod.
    mongod \
      --dbpath "$DB_DIR" \
      --bind_ip 127.0.0.1 \
      --port "$MONGO_PORT" \
      --replSet rs0 \
      --setParameter transactionLifetimeLimitSeconds=10 \
      --quiet \
      > >(mongo_log) 2>&1 &
    MONGO_PID=$!

    sleep 2
    if kill -0 "$MONGO_PID" 2>/dev/null; then
      break
    fi

    MONGO_PID=""
    if [ "$versuch" -eq 1 ]; then
      log "Datenverzeichnis noch belegt — vermutlich läuft die vorige Fassung noch. Warte."
    fi
    if [ "$((versuch % 10))" -eq 0 ]; then
      log "Datenverzeichnis nach ${versuch} Versuchen weiterhin belegt"
    fi
    sleep 3
  done

  [ -n "$MONGO_PID" ] || fail "mongod ließ sich in 5 Minuten nicht starten — Log oben prüfen"

  # Set up the replica set on first start and wait until the node is PRIMARY.
  # Node is in the image anyway; mongosh is not needed for this.
  node dist/scripts/mongo-init.js &
  INIT_PID=$!
  wait "$INIT_PID" || fail "Replica-Set rs0 ließ sich nicht einrichten — Log oben prüfen"
  kill -0 "$MONGO_PID" 2>/dev/null || fail "mongod ist beim Start beendet worden — Log oben prüfen"
  log "mongod bereit"
elif [ "$ROLE" != "runner" ]; then
  log "MONGO_URI zeigt auf einen externen Host — kein eingebauter mongod"
fi

# --- Ergando ----------------------------------------------------------------
log "starte Ergando (${ROLE})"
# The runner has no database: not even its address goes along
[ "$ROLE" = "runner" ] && unset MONGO_URI MONGO_PORT
node dist/main.js "$ROLE" &
APP_PID=$!

# Wait for whichever process exits first; then the others end in order
PIDS=("$APP_PID")
[ -n "$MONGO_PID" ] && PIDS+=("$MONGO_PID")
[ -n "$DOCKERD_PID" ] && PIDS+=("$DOCKERD_PID")
wait -n "${PIDS[@]}"
EXIT_CODE=$?
if kill -0 "$APP_PID" 2>/dev/null; then
  if [ -n "$MONGO_PID" ] && ! kill -0 "$MONGO_PID" 2>/dev/null; then
    log "mongod hat sich unerwartet beendet (Code ${EXIT_CODE}) — beende Container"
  else
    log "dockerd hat sich unerwartet beendet (Code ${EXIT_CODE}) — beende Container"
  fi
else
  log "Ergando hat sich beendet (Code ${EXIT_CODE}) — beende Container"
fi
stop_within "$APP_PID" "$APP_STOP_SECONDS" "Ergando"
[ -n "$MONGO_PID" ] && stop_within "$MONGO_PID" "$MONGO_STOP_SECONDS" "mongod"
[ -n "$DOCKERD_PID" ] && stop_within "$DOCKERD_PID" "$DOCKERD_STOP_SECONDS" "dockerd"
exit "$EXIT_CODE"
