// Where the "?" in the head of each place leads: one table from every place and tab of the web UI to
// a chapter of the handbook and the section in it. The types come from the frame, so a new tab without its entry
// does not compile; src/ui/handbook-map.test.ts checks that every chapter and section exists in both languages.
// No imports but types: the test loads this file as it is.

import type { BlocksTab, ConnTab, OverviewTab, RunsTab } from "./app.js";

/** What an agent's place shows: the list, one agent (its overview or a tab), the form or the trash */
export type AgentsSpot = "list" | "agent" | "triggers" | "versions" | "runs" | "form" | "trash";

export type HelpSpot = `overview.${OverviewTab}` | `agents.${AgentsSpot}` | `runs.${RunsTab}` | `blocks.${BlocksTab}` | `connections.${ConnTab}`;

export interface HelpTarget {
  /** The chapter's file name without .md, the same in both languages */
  chapter: string;
  /** The id of a `##` section, empty for the chapter's start */
  section: string;
}

export const HANDBOOK_MAP: Readonly<Record<HelpSpot, HelpTarget>> = {
  "overview.figures": { chapter: "overview", section: "" },
  "overview.process": { chapter: "overview", section: "process" },
  "agents.list": { chapter: "agents", section: "list" },
  "agents.agent": { chapter: "agents", section: "agent" },
  "agents.triggers": { chapter: "agents", section: "triggers" },
  "agents.versions": { chapter: "agents", section: "versions" },
  "agents.runs": { chapter: "agents", section: "runs" },
  "agents.form": { chapter: "agents", section: "form" },
  "agents.trash": { chapter: "agents", section: "trash" },
  "runs.list": { chapter: "runs", section: "list" },
  "runs.live": { chapter: "runs", section: "live" },
  "runs.waiting": { chapter: "runs", section: "waiting" },
  "blocks.sources": { chapter: "sources", section: "" },
  "blocks.skills": { chapter: "skills", section: "" },
  "blocks.vault": { chapter: "vault", section: "" },
  "blocks.memory": { chapter: "memory", section: "" },
  "connections.models": { chapter: "connections", section: "models" },
  "connections.access": { chapter: "connections", section: "mcp-and-tokens" },
  "connections.webhooks": { chapter: "connections", section: "webhooks" },
  "connections.mcp": { chapter: "connections", section: "external-mcp-servers" },
  "connections.runners": { chapter: "connections", section: "runners" },
};
