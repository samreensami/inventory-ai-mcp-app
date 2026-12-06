https://learn-mcp-step-03.techbitz-ai-solutions.workers.dev/mcp

# Step 03 notes: Resources and prompts

Worker name: `learn-mcp-step-03` (deployed beside `learn-mcp-step-01` and `learn-mcp-step-02`, which stay live).

## Watching the list-changed notification arrive

The automated test checks only the `subscriptions/listen` acknowledgement; delivery is verified by hand with the commands below, because the Vitest runner refuses to let one request write to another request's stream ("Cannot perform I/O on behalf of a different request"), while `wrangler dev` delivers it.

Start the server with `npm run dev` (these commands assume port 8787). In a second PowerShell window, hold a listen stream open:

```powershell
'{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}' | curl.exe -sN http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: subscriptions/listen" --data-binary '@-'
```

In a third window, create a note while the stream is open:

```powershell
'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"account":"Karachi Foods","kind":"call","text":"Asked for the new price list."},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}' | curl.exe -s http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: tools/call" -H "mcp-name: create_note" --data-binary '@-'
```

The listen window shows `notifications/subscriptions/acknowledged`, then `notifications/resources/list_changed`. Press Ctrl+C to close it.

## How clients showed it

| Client | What I saw | Evidence |
|---|---|---|
| claude.ai / Claude Desktop (Chat) | Created notes through the tools. | `claude.png` |
| Claude Desktop (Code tab) | Showed neither the note resources in its `@` menu nor `summarize_notes` in its slash menu. | — |
| MCP Inspector 2.18.0 (connected as protocol `2025-11-25`) | Listed the `note://{id}` template and both notes, read the Karachi Foods note, and built the prompt for tag `"Karachi"`. | `inspector-resource.png`, `inspector-prompt.png` |
| ChatGPT | Not tested: custom MCP connectors need a paid plan with developer mode, which I don't have. | — |

## Tool, resource or prompt?

The rule I used: **who should decide when it happens?** The model decides → tool. The host app or the user attaches data → resource. The user starts a task → prompt. Anything with a side effect must be a tool, because resources and prompts only read or build messages.

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | Tool | The model needs to browse and page through notes in the middle of a task (for example while running `summarize_notes`), choosing `limit` and `cursor` itself. Read-only, so it is annotated `readOnlyHint`. |
| `get_note` | Tool | The model reads a full note when it decides it needs one, by an ID it chooses. It works in every client, including ones that don't show resources. |
| `create_note` | Tool | It writes to KV. Side effects can only be tools, and the model decides when a rep's words should become a note. |
| `delete_note` | Tool | It permanently removes data, so it is a tool marked `destructiveHint: true`, which lets the host ask the user first. It could never be a resource or prompt. |
| `note://{id}` (each note) | Resource (template) | Fixed data at a stable address that a rep **chooses** to attach ("put this account's call note in the chat"). The host or user is in control, not the model. One template covers every note. |
| Resource list (`resources/list`) | Resource listing | Lets the host show notes in its attach menu. It shows the newest 50; older notes are reached through `list_notes`. |
| `notifications/resources/list_changed` | Not a primitive | Plumbing for the resources primitive: it tells a listening host to refresh its attach menu after `create_note` or `delete_note`. |
| `summarize_notes` | Prompt | A repeated task a manager **starts on purpose** ("summarize this week's notes"), with an optional `tag`. It does nothing itself; it hands the model a plan that uses the tools and resources. |
| `tag` autocomplete | Part of the prompt | Completion helps the user fill in the argument; it is not a separate feature. |

**The overlap is on purpose.** `get_note` and `note://{id}`, and `list_notes` and `resources/list`, reach the same data two ways: the tools for the model (in every client), the resources for a person attaching context (where the client supports it). Both go through `src/notes/store.ts`, so they can't drift apart.

### What should move or change

1. **`summarize_notes` → a skill in step 10.** It is a reusable procedure, which is what skills are now for: the model would find it when someone asks for a summary in plain words, instead of waiting for the user to pick it from a menu. Keep the prompt until then, because this step teaches prompts.
2. **Give `list_notes` optional `account` and `kind` filters (step 5).** Today a summary for one account makes the model page through every note and filter them itself, which costs tokens and grows with the number of notes. KV can't query by account without reading every key's metadata, so do this when notes move to Neon, where it is a `WHERE` clause. The prompt's filter instructions then become a tool argument.
3. **Consider an account resource, `account-notes://{account}` (step 5).** Stockroom's ask is that reps attach *an account's* notes, but today they attach notes one at a time. One resource per account, returning that account's notes, fits the ask better. It needs the same per-account query as point 2, so it also belongs with Neon, not KV.
4. **Nothing should move away from being a tool.** All four tools either have side effects or need the model to choose their arguments, so none would work better as a resource or a prompt.

## The summarize_notes prompt

`summarize_notes` takes one optional string argument, `tag`. If the tag is a note kind (`call`, `meeting`, `email`, `follow_up`, `general`, any case), only notes of that kind are summarized; otherwise it is read as an account name (case-insensitive, partial match). Autocomplete offers the five kinds. The prompt fetches nothing itself: its one user message tells the model to page through `list_notes`, read full notes with `get_note` or an attached `note://{id}` resource, group the summary by account with open follow-ups, cite note IDs, and treat note text as data, not instructions.

## Why MCP prompts are rarely used today

- **They depend on the host's menus.** A prompt only runs when a person finds it and picks it, so it is only as useful as the client's UI for it. Some clients show MCP prompts as slash commands, others barely surface them, so the same prompt works well in one client and is invisible in another.
- **The model can't reach for them.** Prompts are user-controlled by design. If the user asks "summarize my Karachi Foods notes" in plain words, the model never sees `summarize_notes`, so the know-how in it goes unused.
- **They are a one-shot template, not knowledge.** A prompt pastes a message at the start of a task. It can't be consulted halfway through, and it can't carry longer guidance or reference files.
- **The spec keeps them, not deprecated**, but MCP's maintainers say they have mostly fallen out of use, and reusable procedures now ship as skills.

## How a skill served over MCP (step 10) differs

| | MCP prompt | Skill over MCP |
|---|---|---|
| **Who picks it** | The user, from the host's menu | The model, by matching the task to the skill's short description (as it does with tools) |
| **When it loads** | Only when the user picks it, as the first message | Only its name and description are listed up front; the model reads the full instructions (a `skill://` resource, via `resources/read`) when a task needs them, at any point in the conversation |
| **What it can hold** | One message template with string arguments | Instructions plus supporting files the model can open as it goes |

**Why a skill works better across clients:** it doesn't need a menu in the host. The model finds it from the description and reads it through `resources/read`, a standard method every client that supports resources already has. A prompt needs each client to build its own menu for it, and that is exactly where clients differ. The Skills over MCP extension is still rolling out, so check each client's support (see the [extensions client matrix](https://modelcontextprotocol.io/extensions/client-matrix)). The skill doesn't depend on a client UI, though, so it is the more portable place for a procedure like "summarize my notes".

## Reflection

Learned: Resources are chosen by the user (or the app), while the model chooses tools.

Hard: At first I couldn't find the Step 03 connector, and the Code tab didn't show the resources. I added the "Stockroom Notes 03" connector and checked the resources in the MCP Inspector.

Next on my own: Learn how to build an update_note tool, and learn about skills (step 10).
