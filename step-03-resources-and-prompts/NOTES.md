https://learn-mcp-step-03.techbitz-ai-solutions.workers.dev/mcp (placeholder: confirm after `npm run deploy`)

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
