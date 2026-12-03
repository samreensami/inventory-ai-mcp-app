https://learn-mcp-step-02.techbitz-ai-solutions.workers.dev/mcp

# Step 02 notes: Designing good tools

Stockroom's sales reps need to save and find account notes (calls, meetings, follow-ups) from Claude or ChatGPT. This step replaces step 1's demo tools with a notes toolset stored in Workers KV, designed so the model picks the right tool and fills it in correctly.

Worker name: `learn-mcp-step-02` (deployed beside `learn-mcp-step-01`, which stays live).

## The four tools

| Tool | What it does | readOnly | destructive | idempotent | openWorld |
|---|---|---|---|---|---|
| `list_notes` | Lists notes newest first with a short preview; `limit` 1 to 50 (default 20) and a `cursor` for the next page | ✅ true | false | true | false |
| `get_note` | Gets one note in full by its ID | ✅ true | false | true | false |
| `create_note` | Saves a new note: `account` (1 to 100 characters), `kind` (`call`, `meeting`, `email`, `follow_up`, `general`; default `general`), `text` (1 to 2000 characters) | false | false | false (two calls save two notes) | false |
| `delete_note` | Permanently deletes one note by its ID | false | ⚠️ true | true (deleting twice leaves the same result) | false |

Every tool:

- validates its input with a Zod 4 schema wrapped in `z.object(...)`; note IDs must match `note_<uuid>`
- returns a short text summary **and** `structuredContent` that matches its output schema
- returns recoverable tool errors (`isError: true`) instead of throwing, for example "No note with ID … Use list_notes to see valid note IDs." If KV fails, a read says to try again, and a write says to check with `list_notes` first, because the write may have finished

What the hints do in the client: Claude ran `list_notes` without asking permission because it is read-only, and asked me to confirm before `delete_note` because it is destructive.

Code: one tool per file in `src/tools/`, the KV store in `src/notes/store.ts`, schemas in `src/notes/schema.ts`, and the server factory in `src/server.ts`.

## KV setup

The notes live in a Workers KV namespace, never in the Worker's memory. A deployed Worker runs as many short-lived copies, each with its own memory, so a note held in memory would disappear or show up in only one copy.

- I created the namespace myself with Wrangler and added it to `wrangler.jsonc`.
- The binding is named **`NOTES`** (namespace ID `6edc200cd6e9434bbb7e1f66a606e063`). A namespace ID is not a secret, so it can be committed.
- This step has no secrets. `.dev.vars.example` is committed and `.dev.vars` is not.

## Bad design vs good design

The poor tool is in [`src/examples/bad-create-note.ts`](src/examples/bad-create-note.ts). It is called `save`, has no description, takes inputs named `a`, `b` and `t` with no limits, returns just "ok" and throws "bad input". It is **not** registered on the server. The good version is [`src/tools/create-note.ts`](src/tools/create-note.ts).

The full side-by-side comparison is in [`tool-design-comparison.md`](tool-design-comparison.md). In short, the model only sees a tool's name, description and schema, never the code. So `create_note`, with clear field names, a fixed `kind` list, limits, annotations and the new note's ID in the result, gets called correctly far more often than `save`, which leaves the model guessing.

## Test results

### Automated tests

`npm test` runs Vitest in the Workers runtime (`@cloudflare/vitest-plugin`). Result: **7 tests passed**.

- creates, reads, lists and deletes a note across separate requests
- lists the newest note first and pages with `nextCursor`
- returns a recoverable error for a note that does not exist
- rejects bad input with a tool error that names the field
- tells the model how to start over after a cursor that finds nothing
- returns a text summary and structured content from every tool
- marks the read tools read-only and `delete_note` destructive

### Claude (live server)

Screenshot: `claude.png`.

| What I asked | Tool Claude chose | Result |
|---|---|---|
| "I just called Karachi Foods. They want our price list by Friday. Can you note that down?" | `create_note` with `kind: call` | ✅ Saved for Karachi Foods |
| "Remind me to follow up with Lahore Mart next week about their overdue order." | `create_note` with `kind: follow_up` | ✅ Saved for Lahore Mart |
| "What notes do I have on my customers so far?" | `list_notes` | ✅ Listed both notes, newest first. No permission asked (read-only) |
| "Show me the full note about Karachi Foods." | `get_note`, using the ID from `list_notes` | ✅ Showed the full note |
| "The Lahore Mart follow-up is done. Delete that note." | `delete_note` | ✅ Claude asked me to confirm first (destructive), then deleted it |

### ChatGPT

**Pending.** Connecting a custom MCP server in ChatGPT needs a paid plan, which I don't have yet. `chatgpt.png` will be added once I can test it.

## Reflection

**Learned:** The model picks a tool only from its name, description and schema, so the bad save tool with fields a, b and t would rarely be called correctly

**Hard:** delete_note said "no note found" because I used an old ID after refreshing. The error told me to use list_notes, and that is how I found the right ID

**Next on my own:** Read section 17.7 of the book on untrusted tool output, because a note's text could hide instructions for the model
