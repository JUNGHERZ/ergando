# =============================================================================
#  Ergando sandbox: where an agent runs its scripts.
#
#  Python 3 with openpyxl and lxml, Node 22, git and curl, run as the user
#  `agent` (uid 1000). At run time the root filesystem is read-only, /tmp is a
#  tmpfs, and /home/agent, /skills and /memory are volumes of their own (see
#  src/sandbox/engine.ts): what the agent writes lives in its home, skill
#  bundles lie read-only under /skills, memory stores under /memory. The image
#  has no /memory: its volume begins root's with 0755, as Ergando requires.
#
#  ergando-run starts every command as a process group of its own, so that a
#  cancel or a timeout ends it together with everything it started.
#
#  Ergando builds this image itself on first use, tagged with a hash of this
#  folder: a change here makes a new image, and sandboxes created after it use it.
# =============================================================================
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gnupg git jq unzip zip file less procps \
       python3 python3-pip python3-venv python3-openpyxl python3-lxml \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && apt-get purge -y --auto-remove gnupg \
    && rm -rf /var/lib/apt/lists/*

# Ubuntu ships a user `ubuntu` with uid 1000; the agent takes its place
RUN userdel --remove ubuntu 2>/dev/null || true \
    && useradd --uid 1000 --create-home --shell /bin/bash agent \
    && mkdir -p /skills /home/agent/work \
    && chown agent:agent /home/agent/work \
    && chmod 0755 /skills

COPY ergando-run /usr/local/bin/ergando-run
RUN chmod 0755 /usr/local/bin/ergando-run

# The home persists between runs: what one run leaves there must not change what
# a later run's commands do. So the agent's ~/.local/bin comes last in PATH (a
# planted cat never stands in for the system's), and Python reads no user site
# (~/.local/lib, where a usercustomize.py would run in every python3). Python
# packages go into a virtual environment: python3 -m venv ~/venv, then
# ~/venv/bin/pip install ...; pip outside one says so (PEP 668).
ENV LANG=C.UTF-8 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONNOUSERSITE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/agent/.local/bin

USER agent
WORKDIR /home/agent
CMD ["sleep", "infinity"]
