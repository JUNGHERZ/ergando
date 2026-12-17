// Which sandbox provider a process uses, by ERGANDO_MODE:
//   dev     the Docker of this machine (DOCKER_HOST, or OrbStack's or Docker Desktop's socket)
//   single  the inner dockerd of the one container (/var/run/docker.sock)
//   split   the runner's API (RUNNER_URL, RUNNER_TOKEN)
// Without a Docker or a runner there is no provider: sandbox tools and
// operations say why, nothing else changes. Sandboxes with the network
// allowlist reach the egress proxy of the core: in single over the relay on
// their network's gateway, in split over the runner's (SANDBOX_EGRESS_UPSTREAM),
// in dev at host.docker.internal.

import type { AppConfig } from "../core/config.js";
import { said, type Said } from "../i18n/said.js";
import { DockerEngine, localDockerHost } from "./engine.js";
import { RemoteProvider } from "./remote.js";
import type { SandboxProvider } from "./types.js";

export * from "./types.js";

export function createSandboxProvider(
  config: AppConfig,
  log: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): { provider: SandboxProvider | null; reason: Said | null } {
  const s = config.sandbox;
  if (s.mode === "split") {
    if (!s.runnerUrl || !s.runnerToken) return { provider: null, reason: said("sandbox.split_needs_runner") };
    return { provider: new RemoteProvider({ url: s.runnerUrl, token: s.runnerToken, log }), reason: null };
  }
  const host = s.dockerHost || (s.mode === "single" ? "unix:///var/run/docker.sock" : localDockerHost(env));
  if (!host) return { provider: null, reason: said("sandbox.no_docker") };
  // The way of the network allowlist to the egress proxy: in single the relay on the network's gateway,
  // fenced in by the entrypoint, to the proxy of this process; in dev the proxy on this machine, cooperative only
  const egress =
    s.mode === "single"
      ? ({ via: "relay", upstream: `127.0.0.1:${config.egress.port}` } as const)
      : ({ via: "host", address: `host.docker.internal:${config.egress.port}` } as const);
  return { provider: new DockerEngine({ host, log, egress }), reason: null };
}
