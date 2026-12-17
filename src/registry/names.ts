// Names, tool names and fast-path tables shared by the registry and the core.

/** Names of agents, triggers, sources, providers and skill bundles. */
export const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NAME_MAX = 64;

/** The longest name of an external MCP server: `mcp__<server>__<tool>` stays within 64 characters on the wire */
export const MCP_SERVER_NAME_MAX = 30;
/** A tool of an external MCP server as Ergando names it: `mcp.<server>.<tool>`, never with `__` (the wire's dot) */
export const MCP_TOOL_PART = "[a-z0-9]+(?:[-_][a-z0-9]+)*";
/** `mcp.<server>.<tool>`: the server as other names, the tool in lowercase letters and digits with single `-` or `_` */
export const MCP_TOOL_RE = new RegExp(`^mcp\\.([a-z0-9]+(?:-[a-z0-9]+)*)\\.(${MCP_TOOL_PART})$`);

/**
 * Tool names as the tool registry knows them, e.g. `mail.forward`, and since
 * 8.1 the tools of external MCP servers, `mcp.notion.notion-search`: their
 * own shape, which keeps `__` out (on the wire `.` goes out as `__` and comes
 * back) and allows a hyphen in the server and the tool.
 */
export const TOOL_RE = new RegExp(`^(?:(?!mcp\\.)[a-z][a-z0-9_.]*|mcp\\.[a-z0-9]+(?:-[a-z0-9]+)*\\.${MCP_TOOL_PART})$`);

/** Which tool each fast-path action needs. */
export const FAST_PATH_TOOLS = {
  forward: "mail.forward",
  save_attachments: "storage.save_attachments",
  mark_seen: "mail.mark_seen",
  move: "mail.move",
} as const;

export type FastPathAction = keyof typeof FAST_PATH_TOOLS;
export const FAST_PATH_ACTIONS = Object.keys(FAST_PATH_TOOLS) as FastPathAction[];

/** The parameter each fast-path action cannot do without. */
export const FAST_PATH_REQUIRED: Record<FastPathAction, string | undefined> = {
  forward: "to",
  save_attachments: "folder",
  mark_seen: undefined,
  move: "folder",
};

/** The wait tools: they put a run to sleep, change nothing outside and never wait for an approval. */
export const WAIT_TOOL_NAMES: ReadonlySet<string> = new Set(["wait.timer", "wait.until", "wait.event"]);

/**
 * The question to a human: the run waits for the answer as for an approval. It changes
 * nothing outside, waits for a human already and so never for an approval; only an agent that lists it has it.
 */
export const ASK_TOOL = "human.ask";

/** A secret is only ever stored as a reference, never as its value. */
export const ENV_REF_RE = /^\$\{env:[A-Z][A-Z0-9_]*\}$/;

/** A name of a vault or of one of its entries: as other names */
const VAULT_NAME = "[a-z0-9]+(?:-[a-z0-9]+)*";
/** An entry in the vault: `${vault:<vault>/<entry>}` */
export const VAULT_REF_RE = new RegExp(`^\\$\\{vault:(${VAULT_NAME})/(${VAULT_NAME})\\}$`);
/** Every reference a secret field may hold: an environment variable or an entry in the vault */
export const SECRET_REF_RE = new RegExp(`^\\$\\{(?:env:[A-Z][A-Z0-9_]*|vault:${VAULT_NAME}/${VAULT_NAME})\\}$`);
/**
 * What the schema says to a secret given as a value; issues.ts maps these very
 * words to their catalog key (should they drift apart, the refusal goes out
 * in English to every caller)
 */
export const SECRET_REF_MESSAGE = "a reference like ${vault:<vault>/<entry>} or ${env:NAME}, never the secret itself";

/** The source kinds whose mails carry a checked sender: Ergando's SMTP receiver and Mailverse */
export const SENDER_CHECKING_KINDS: ReadonlySet<string> = new Set(["smtp", "mailverse"]);

/** The domain of an address of Ergando's SMTP receiver, and what the schema says to another value */
export const MAIL_DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const MAIL_DOMAIN_MESSAGE = "a mail domain like in.example.com";
/** Its local part: no +, which carries a tag to the same source */
export const LOCAL_PART_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
export const LOCAL_PART_MESSAGE = "a local part like invoices: letters, digits, dots, hyphens and underscores";
