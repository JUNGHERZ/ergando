# =============================================================================
#  Ergando — application and MongoDB in one container.
#
#  Serves the JSON API under /api, the web UI under /ui, the remote CLI under
#  /cli and the status under /health (port 8787). MongoDB runs as replica set
#  rs0 inside the container and listens on 127.0.0.1 only — it is not reachable
#  from outside. If MONGO_URI points to another host, no mongod of its own is
#  started (see docker/entrypoint.sh).
#
#  IMPORTANT FOR OPERATION: mount /data/db (MongoDB) and /data/files (storage,
#  demo mailbox) as volumes, otherwise everything is gone on every redeploy.
#
#  Targets: `runtime` (the default, last) is the core; `runner`
#  serves the agents' sandboxes from an inner dockerd (split, beside the core);
#  `all` is core, MongoDB and the inner dockerd in one container (single). The
#  two with a dockerd run under the Sysbox runtime.
#
#  Why Ubuntu and not a node image on Debian or Alpine: MongoDB publishes
#  the server for Debian for amd64 only and for Alpine not at all.
#  The Ubuntu branch carries amd64 and arm64 — local testing (Apple Silicon) and
#  deployment thus remain the same image.
# =============================================================================

# --- Base: Ubuntu with Node 22 -----------------------------------------------
# NODE_MIN is the oldest Node 22 an image may carry. Before 22.24.0 a server
# that closed the connection at the wrong moment of a large answer ended the
# process that had asked it with fetch() (GHSA-h5rf-4xrf-76mc). Raising it also
# renews this layer where a build cache still holds an older Node, and the
# build fails rather than taking one.
FROM ubuntu:24.04 AS base
ENV DEBIAN_FRONTEND=noninteractive
ARG NODE_MIN=22.24.0
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && if dpkg --compare-versions "$(node -p process.versions.node)" lt "$NODE_MIN"; then echo "Node $(node --version) is older than $NODE_MIN" >&2; exit 1; fi \
    && rm -rf /var/lib/apt/lists/*


# --- Build -------------------------------------------------------------------
FROM base AS build
WORKDIR /app

# mongodb-memory-server (tests only) would otherwise download a mongod on install
ENV MONGOMS_DISABLE_POSTINSTALL=1
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit

COPY tsconfig.json ./
COPY src ./src
COPY ui ./ui

# UI bundle, then the core (npm run build also produces dist/ergando-cli.mjs,
# the bundle that /cli/install.sh serves), then a Brotli and a gzip version
# beside each text file of the UI, which the server hands out. After that, only
# what is needed at runtime is kept: no tests and no test helpers (dist/testing,
# with the test runner and the screenshots that use them), no packages for
# development.
RUN npm run ui:build && npm run build \
    && node dist/scripts/compress-ui.js ui \
    && rm -rf dist/testing dist/scripts/run-tests.js dist/scripts/screenshots.js \
    && find dist \( -name '*.test.js' -o -name '*.uitest.js' \) -delete \
    && npm prune --omit=dev --no-fund --no-audit


# --- MongoDB (core and all) -------------------------------------------------
FROM base AS with-mongo
# Same version as in the tests (package.json → config.mongodbMemoryServer).
# `mongodb-org-server` ships only the service, without a shell or tools; the
# checks in the entrypoint therefore run with Node.
ARG MONGO_VERSION=8.0.38
RUN apt-get update \
    && curl -fsSL https://pgp.mongodb.com/server-8.0.asc \
       | gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor \
    && echo "deb [ signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu noble/mongodb-org/8.0 multiverse" \
       > /etc/apt/sources.list.d/mongodb-org-8.0.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends "mongodb-org-server=${MONGO_VERSION}" \
    && apt-get purge -y --auto-remove gnupg \
    && rm -rf /var/lib/apt/lists/*


# --- Runner --------------------------------------------------------------------
#  The sandboxes of the agents: an inner dockerd under the Sysbox runtime and
#  the runner's API on :8788. No database, none of Ergando's secrets; it runs
#  as root inside its container, which Sysbox maps to an unprivileged user on
#  the host. /var/lib/docker belongs on a volume (images, sandboxes' files).
FROM base AS runner
RUN apt-get update \
    && apt-get install -y --no-install-recommends docker.io iptables \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE.md THIRD-PARTY-NOTICES.md ./
COPY docker/sandbox ./docker/sandbox
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
VOLUME ["/var/lib/docker"]
ENV NODE_ENV=production \
    ERGANDO_ROLE=runner \
    RUNNER_PORT=8788 \
    TMPDIR=/tmp
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8788/health > /dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]


# --- All in one container (ERGANDO_MODE=single) --------------------------------
#  Core, MongoDB and the inner dockerd of the sandboxes together, under the
#  Sysbox runtime (deploy/compose.single.yaml). As root inside, like the runner.
FROM with-mongo AS all
RUN apt-get update \
    && apt-get install -y --no-install-recommends docker.io iptables \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# With the packed versions beside them (.br, .gz)
COPY --from=build /app/ui/index.html* /app/ui/glasskit.min.css* /app/ui/ergando.css* /app/ui/boot.js* /app/ui/sw.js ./ui/
COPY --from=build /app/ui/dist ./ui/dist
COPY --from=build /app/ui/assets ./ui/assets
COPY package.json LICENSE.md THIRD-PARTY-NOTICES.md ./
COPY demo ./demo
# The docs with the handbook: handbook.* and the MCP resources read docs/handbook next to the code
COPY docs ./docs
COPY docker/sandbox ./docker/sandbox
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh && mkdir -p /data/db /data/files
VOLUME ["/data/db", "/data/files", "/var/lib/docker"]
ENV NODE_ENV=production \
    ERGANDO_ROLE=all \
    ERGANDO_MODE=single \
    TMPDIR=/tmp \
    MONGO_URI=mongodb://127.0.0.1:27017/ergando?replicaSet=rs0 \
    DATA_DIR=/data/files \
    DEMO_DIR=/app/demo \
    UI_DIR=/app/ui \
    HTTP_PORT=8787 \
    POLL_INTERVAL_MS=30000 \
    FAKE_SEED_ON_START=true
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/health > /dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]


# --- Runtime -----------------------------------------------------------------
#  The core (the default target, last): API, UI and the built-in MongoDB; its
#  sandboxes come from the runner (split) or the Docker of the machine (dev).
FROM with-mongo AS runtime
ENV NODE_ENV=production

# Ubuntu does not ship a `node` user, unlike the official Node images.
RUN groupadd --system app && useradd --system --gid app --create-home --home-dir /home/app app

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# With the packed versions beside them (.br, .gz)
COPY --from=build /app/ui/index.html* /app/ui/glasskit.min.css* /app/ui/ergando.css* /app/ui/boot.js* /app/ui/sw.js ./ui/
COPY --from=build /app/ui/dist ./ui/dist
COPY --from=build /app/ui/assets ./ui/assets
COPY package.json LICENSE.md THIRD-PARTY-NOTICES.md ./
# Seed data for the registry (seed --demo, FAKE_SEED_ON_START)
COPY demo ./demo
# The docs with the handbook: handbook.* and the MCP resources read docs/handbook next to the code
COPY docs ./docs
# The sandbox image's build context: built where the sandboxes run
COPY docker/sandbox ./docker/sandbox

COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
    && mkdir -p /data/db /data/files \
    && chown -R app:app /data /app

# Declared as volumes so that a redeploy without explicitly set volumes
# does not silently discard all data.
VOLUME ["/data/db", "/data/files"]

ENV ERGANDO_ROLE=core \
    TMPDIR=/tmp \
    MONGO_URI=mongodb://127.0.0.1:27017/ergando?replicaSet=rs0 \
    DATA_DIR=/data/files \
    DEMO_DIR=/app/demo \
    UI_DIR=/app/ui \
    HTTP_PORT=8787 \
    POLL_INTERVAL_MS=30000 \
    FAKE_SEED_ON_START=true

USER app
EXPOSE 8787

# The application starts only once mongod is ready and rs0 is PRIMARY; the
# start period covers the first start with a fresh volume.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8787/health > /dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
