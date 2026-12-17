// Runner servers in this process for the tests of the pool of runners: each
// serves sandboxes in memory behind the runner's API, with a token of its own,
// on a port of 127.0.0.1.

import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildRunnerServer } from "../runner/server.js";
import { FakeSandboxes } from "./sandbox.js";

export interface RunnerNode {
  name: string;
  fake: FakeSandboxes;
  app: FastifyInstance;
  url: string;
  token: string;
}

export async function runnerNode(name: string, fake = new FakeSandboxes()): Promise<RunnerNode> {
  const token = randomBytes(24).toString("hex");
  const app = buildRunnerServer({ provider: fake, token, log: () => {} });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { name, fake, app, url: `http://127.0.0.1:${port}`, token };
}
