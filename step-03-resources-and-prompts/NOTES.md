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
