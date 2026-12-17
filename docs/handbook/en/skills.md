# Skills

A skill bundle gives agents knowledge and scripts in the open Agent Skills format. Under "Blocks" → "Skills" you upload bundles as ZIP files, read their files and versions, see whether their tools fit the agents that use them and download them again. Bundles can also come from a skills library in Notion, which releases and withdraws them.

## Skill bundles {#bundles}

A bundle is a folder with a `SKILL.md` at its root: frontmatter (`name`, `description`, `allowed-tools` and a few more) and Markdown text. Next to it may lie `scripts/`, `assets/` and `references/`. A version holds at most 10 MB.

- The text of `SKILL.md` goes into the system prompt of every agent that binds the bundle, after the agent's instruction and the trigger's task.
- In the agent's sandbox the bundle's files lie read-only under `/skills/<name>`, so scripts and templates can be used there; see [Sandbox](sandbox.md#folders).
- `allowed-tools` names the tools the bundle needs. Whether and with which rights a bundle is used is decided by the agent and its triggers, not by the bundle.
- Every change of content makes a new version; the same content makes none.

## The Skills tab {#view}

On the left are the bundles. In the middle the chosen bundle shows its name, its version and its buttons in one row, its description below them in two lines; "Show more" shows the rest, "Show less" folds it again. Below that stand its files as a tree, with their whole names and sizes; a file you pick opens below the tree as code. If its code would start below what you see, it scrolls up to you; the keyboard stays in the tree, so you can pick the next file with the arrow keys and Enter. A binary or very large file shows only its size.

On the right are "Size of the version", "allowed-tools" (or "None: the bundle asks for no tools."), "Used by" and "Versions" with time and origin. An older version can be read too.

For the current version, a note at the top says whether the narrowing holds: "Narrowing holds: allowed-tools lies within the tools of …", or "Narrowing broken:" with what each agent lacks. If no agent uses the bundle yet, it says the check follows once one binds it.

## Uploading {#upload}

1. Choose "Upload a bundle" in the list's head. For an existing bundle choose "Upload a new version" in its head ("New version" where its head is narrow, the middle one of three columns included); then the sheet takes only that bundle.
2. Drop a ZIP on "Drop a ZIP here" or choose one. It holds one bundle, up to 10 MB.
3. Ergando checks before it saves anything and shows "Checked before saving" with four lines: "ZIP read", "SKILL.md found", "Size" and "allowed-tools" against the tools of the agents that use the bundle. A failed check shows its reason and a red mark ("Narrowing", "too large", "Error"); the checks after it say "not checked".
4. "Compared with vN" lists new, changed and removed files, changed `allowed-tools` and how many files stayed the same. With the same content the sheet says so, and saving makes no new version.
5. "Save as vN" writes the whole version in one go. It works only after the checks passed.

The bundle's name comes from `SKILL.md`; a bundle that exists gets its next version.

## Downloading {#download}

"Download bundle" in the head saves the version shown, also an older one, as `<name>-v<n>.zip`. Uploaded again, the file gives the same content and therefore no new version. This is how you take a bundle to another Ergando or change it locally.

## Binding to an agent {#bind}

You bind bundles in the agent's form under "Blocks" → "Skill bundles"; see [Agents](agents.md#form). One rule applies: "A bundle's allowed-tools must lie within the agent's tools." Saving the agent, and saving a new version of the bundle, checks it. If it does not hold, nothing is saved, and the issue names the agent and the missing tool.

The agent's overview lists each bound bundle with its version and number of files. To run the bundle's scripts, the agent needs `sandbox.exec`, and usually more turns: 10 to 20 instead of 8.

## Skills libraries {#libraries}

A skills library keeps bundles where your team writes them: a Notion database with one entry per skill. Ergando synchronises it by itself, every hour unless the library names another interval (at least 5 minutes), and only released entries run.

In "Blocks" → "Skills" the libraries stand below the bundles under "Libraries", each with its state and its last sync. An opened library has "Sync now" in its head and lists its entries and what became of each: created, new version, unchanged, released again, withdrawn, not released, or an issue with its reason. A bundle from a library names its origin: "from library …, version …, released", or "withdrawn" with the reason.

An entry becomes a bundle like this:

- "Name", the entry's title, is the bundle's name: lowercase letters, digits and single hyphens, at most 64 characters.
- "Description", "Version" and "Allowed tools" go into the frontmatter of `SKILL.md`; the page's content becomes its text.
- "Files" may hold one ZIP with the other files, such as `scripts/` and `references/`. It must not contain a `SKILL.md`; that comes from the page.
- "Status" decides whether the bundle runs; see below.

These are the default names of the properties; a library can name others. The bundle passes the same checks as an upload, `allowed-tools` within the tools of every agent that binds it included. The same content makes no new version; a new "Version" is new content.

"New library" in the head of "Libraries" (with no bundle yet, also in the empty view) opens the form: "Library name" (fixed once created), "Switched on", under "Connection" the "Token" and the "Database" (its link or ID) of a Notion integration, set up as for a Notion source (see [Sources](sources.md#notion)), and under "Sync" "Released at status" (empty: Released), "Sync every" (empty: 1h; at least 5m, a shorter interval is refused before anything is saved) and, folded, "Database properties" with the six names, the defaults shown in the fields. A token typed in goes into the vault "bibliotheken" as `<library>-token` on saving, and the library keeps only the reference, as a source does; a `${env:…}` reference stays one. The first sync comes with the daemon's next look; "Sync now" reads the library at once. An opened library has "Edit library" and "Delete library" next to "Sync now"; deleting asks first and names the bundles the library made, which stay. On the phone the library and its form are pages of their own, with "Back to the list".

Only the start token or a token with full rights creates, changes, deletes or syncs a library, in the web UI as over MCP or the CLI (`libraries.create`, see [the table](#operations)); with another token the form shows the server's refusal.

### Released and withdrawn

An entry with the status "Released" (a library can name another value) is released, as long as a person edited it last: the library creates or updates its bundle, and the agents that bind it work with it. If the status changes to anything else, the bundle is withdrawn. It keeps its versions, but the runs of every agent that binds it wait until it is released again or the agent lets go of it; the agent's check says so too. An entry that leaves the database (archived, deleted or no longer shared) withdraws its bundle the same way. Released again, the same version runs again; nothing new is saved. A run that was under way when Ergando stopped waits too, instead of going on with the withdrawn text.

**Only a person releases.** If an integration (a bot) edited an entry last, such as an agent writing back with the integration of a Notion source, the entry releases nothing: its bundle stays as it was, and the entry shows an issue until a person saves it again. Look at the content before you do: your edit releases the entry as it then is. Setting another status works whoever does it. So that Ergando recognises the bots of other integrations too, give the library's integration the capability "Read user information without email addresses"; Ergando knows its own integrations anyway. Don't let agents work in the library's database.

An entry that Notion delivers only in part (cut short, or with blocks Notion cannot write as Markdown) shows an issue, and its bundle stays at its version. A copy of an entry with the same name, such as a draft of the next version, does not matter while it is not released: if you withdraw the original, the bundle is withdrawn. Two entries with the same name that are both released show an issue, and the bundle stays as it is.

A library changes only the bundles it made itself. If a bundle with the entry's name was uploaded by hand or comes from another library, the entry shows an issue, and the bundle stays as it is. If you upload a library's bundle by hand, the bundle no longer belongs to the library, even with the same content. A faulty entry, such as a name that is no bundle name, two released entries with the same name or a broken ZIP, is an issue of that entry alone. If the library cannot be read at all (token, sharing, a property missing), the sync fails with its reason, and nothing is withdrawn.

Deleting a library leaves its bundles as they are: released ones keep running, withdrawn ones stay withdrawn. To bring a withdrawn bundle back without its library, upload it by hand again ("Download", then upload the same ZIP): from then on it belongs to no library and runs again.

## Deleting {#delete}

Choose "•••" → "Delete …" in the bundle's head. The bundle goes with all its versions. Agents that bind it must let go of it first.

## Over MCP and the CLI {#operations}

| What | Operation | Remote CLI |
|---|---|---|
| List, show | `skills.list`, `skills.get` | `ergando skills list`, `ergando skills get <name>` |
| Read a file | `skills.file` | `ergando skills file <name> --path SKILL.md` |
| Check without saving | `skills.validate` | `ergando skills validate --zip @bundle.zip` |
| Upload | `skills.upload` | `ergando skills upload --zip @bundle.zip` or `--files @folder/` |
| Download | `skills.download` | `ergando skills download <name> --version 2` |
| Versions | `skills.versions` | `ergando skills versions <name>` |
| Delete | `skills.delete` | `ergando skills delete <name>` |
| Libraries: list, show | `libraries.list`, `libraries.get` | `ergando libraries list`, `ergando libraries get <name>` |
| Create, change, delete a library | `libraries.create`, `libraries.update`, `libraries.delete` | `ergando libraries create --library @library.yaml` |
| Sync a library now | `libraries.sync` | `ergando libraries sync <name>` |

The MCP tools have the same names with `_`, for example `skills_upload`. `skills.validate` only reads, so an MCP client may call it without asking.
