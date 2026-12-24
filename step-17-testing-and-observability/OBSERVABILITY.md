# When something breaks: where to look

This server records what it does in two places in Cloudflare, both kept for seven days:

- **Logs** say what happened. Every line the server writes is one JSON object, so you can filter on any field.
- **Traces** say where the time went. A trace is one request drawn as nested, timed bars called **spans**.

The `audit_log` table in each company's database also keeps who called which tool, with no seven-day limit. It doesn't say why a call failed.

## Start here

1. Ask for the **time**, the **company** and what the person was doing.
2. Find the `audit` line for that call. Its `outcome` and `errorType` name the part that failed.
3. Copy its `requestId` and filter on that alone. You now have every line of the same request, including work that ran later in a queue or a Workflow.
4. If it was slow and not broken, open the trace.

**In the dashboard:** Workers & Pages → `learn-mcp-step-17` → Observability. Add a filter such as `event` equals `audit`.

**With the Cloudflare CLI:** ask Claude to run these from this folder (it is linked to the right account). They only read.

```bash
# Watch the logs live
npx cf observability tail --worker learn-mcp-step-17

# Failed tool calls in the last 24 hours
now=$(node -p "Date.now()")
npx cf o11y telemetry query --query-id adhoc --view events --limit 20 \
  --timeframe-from $((now - 86400000)) --timeframe-to $now \
  --parameters-filters '[{"key":"$metadata.service","operation":"eq","type":"string","value":"learn-mcp-step-17"},{"key":"event","operation":"eq","type":"string","value":"audit"},{"key":"outcome","operation":"eq","type":"string","value":"error"}]'
```

For everything about one request, replace the last two filters with one on `requestId`.

## What the user says, and where to look

| The user says | Filter the logs on | Then |
| --- | --- | --- |
| "It says the sales database did not respond" | `event` = `database_error` | Read `code`. `57014` means a query ran over 5 seconds: find the slow `db.query` in the trace. A connection error: check Neon and Hyperdrive. |
| "It's slow" | `event` = `audit`, sorted by `durationMs` | Open the trace and find the longest bar. Long `db.connect`: Neon was asleep or no connection was free. Long `db.query`: the query. Long `ai.embed`: Workers AI. |
| "My import is stuck" | `event` = `import_message` and the `importId` | `result` = `retry`: the database was down, and it will try again. `dead_letter`: it ran out of tries. `stopped`: the person lost access. No lines at all: look for `queue_send_failed`. |
| "My report never finished" | `event` = `report_run` or `report_run_failed`, and the `runId` | `awaiting_approval` is normal: an admin must approve it. No lines: look for `report_start_failed`. |
| "I didn't get the event" | `event` = `event_message` | `webhooksFailed` above 0: their address refused it (webhooks aren't sent again). `retry`: still trying. Nothing: look for `event_send_failed`. |
| "The policy search doesn't work" | `event` = `embedding_failed` | Workers AI failed. If there is no such line, the search worked and found no close rule. |
| "It says I can't do that" | `event` = `audit`, `outcome` = `refused` | Check their role, and which permissions they gave the app. For a confirmation, read `reason` on `confirmation_refused`. |
| "It keeps asking me to sign in" | `event` = `request_stopped` | `not_a_member`: they were removed from the company. No line: their token was refused before our code ran. |
| "It says too many requests" | `event` = `request_stopped` | `too_many_requests`: one app is calling in a loop. |
| "Nothing works for our company" | `event` = `request_stopped` | `company_not_set_up`: run `tenant:register`. `database`: see the first row. |
| "Something went wrong", with no reason | `event` = `tool_crashed` | A bug in our code. `tool` and `error` say where to start. |

## The tool-call line

One per tool call, with `event` = `audit`:

```json
{"event":"audit","orgId":"…","requestId":"…","actorKind":"user","actorId":"…","app":"https://claude.ai/…","action":"list_orders","outcome":"error","durationMs":412,"errorType":"database"}
```

`action` is the tool, `actorId` the user's ID (or the service's name, when `actorKind` is `service`), and `app` the client that called.

| `outcome` | Meaning |
| --- | --- |
| `ok` | It did its job |
| `asked` | Nothing done yet: the person was asked to confirm |
| `declined` | The person said no |
| `refused` | Not allowed: permission, role or a confirmation that didn't check out |
| `rate_limited` | Over a limit |
| `invalid` | Never reached the tool: wrong arguments or an unknown tool |
| `error` | The tool ran and failed: read `errorType` |

| `errorType` | What failed | Whose job |
| --- | --- | --- |
| `input` | Something the caller can fix, such as an unknown customer | The user's or the model's. Many of these for one tool: improve its description. |
| `database` | The sales database (Neon through Hyperdrive) | Ours |
| `auth_database` | The sign-in database (D1) | Ours |
| `embeddings` | Workers AI | Ours or Cloudflare's |
| `queue` | The import queue refused the rows | Ours or Cloudflare's |
| `workflow` | The report job couldn't be started or reached | Ours or Cloudflare's |
| `state` | The Durable Object with drafts, limits and confirmations | Ours or Cloudflare's |
| `unexpected` | A bug | Ours: look for `tool_crashed` |

## Every other log line

| `event` | Meaning |
| --- | --- |
| `request_stopped` | Stopped before any tool ran. `reason`: `not_a_member`, `too_many_requests`, `database` or `company_not_set_up` |
| `tool_crashed` | A tool threw an error nobody planned for |
| `task_call_failed` | Answering or cancelling a report task failed. `part` says which part |
| `database_error` | A transaction failed and was rolled back |
| `database_connection_dropped` | A connection closed by itself. Alone, harmless |
| `placement_unusable` | The `tenants` table names a database this Worker doesn't have |
| `company_tier_not_recorded` | A new company was created without a placement: run `tenant:register` |
| `settings_cache_not_cleared` | Old settings can show for up to 5 minutes |
| `playbook_not_listed` | The company's playbook was left out of the skills list |
| `request_limit_unavailable` | The request counter didn't answer, so the request was let through |
| `confirmation_refused` | A confirmation didn't check out: used, expired, or for another person or call |
| `envelope_refused` | Background work was stopped, because the person's rights changed or couldn't be checked |
| `service_read` | Background work with nobody behind it read something |
| `embedding_failed` | Workers AI failed |
| `policy_document_saved` | A policy was saved, with its version |
| `queue_send_failed` | An import could not be queued: nothing was imported |
| `import_message` | How one message of an import ended |
| `event_send_failed` | An event could not be queued. It waits in the outbox for the company's next order |
| `event_message` | How delivering one event ended |
| `queue_message_crashed` | A bug while handling a message. It is tried again, then goes to the dead-letter queue |
| `unknown_queue` | A message came from a queue this Worker doesn't know |
| `report_start_failed` | The report job couldn't be started |
| `approval_send_failed` | An admin's approval couldn't be sent to the job |
| `report_run` | A report reached a new `status` |
| `report_run_failed` | A report's step failed after all its tries |
| `auth` | A message from Better Auth, the sign-in library |

## Spans

| Span | What it times |
| --- | --- |
| `tool <name>` | The whole tool |
| `db.find_placement` | Looking up which database holds the company's data |
| `db.transaction` | One transaction, from connecting to COMMIT |
| `db.connect` | Only getting the connection |
| `db.query` | One query. Has the verb, the first table and the number of rows |
| `ai.embed` | Turning text into numbers with Workers AI |
| `queue.send` | Putting messages on the queue |
| `queue.message` | Handling one message |
| `workflow.start` | Starting a report |
| `workflow.send_event` | Sending an approval or an answer to a report |
| `workflow.terminate` | Cancelling a report |
| `workflow.step` | One step of a report, with its attempt number |

Cloudflare adds its own spans around these for the request, D1, KV and outgoing calls.

**From a tool call to the work it started.** A queue message and a report run in their own traces, because Cloudflare doesn't join them to the call. On those spans, `caused_by.trace_id` is the trace of the call that started them. Events carry no trace ID, so follow their `requestId`.

## What is never recorded

Our own lines and spans hold IDs, counts and fixed words. They never hold tool arguments, results, names, emails, SQL values, tokens or keys. `src/log.ts` also cleans every text field and error message, and `test/observability.test.ts` checks both.

- **Web addresses** lose everything after the `?` (`redactQueryString`), because sign-in links carry codes there.
- **Known risk: webhook addresses.** Cloudflare's own span for an outgoing call records the address's path. Some services put a secret in the path, and we found no setting that hides it. Anyone who can open this Cloudflare account's traces could read it.
- **User and company IDs are personal data too.** Only people who support customers should have access to this Cloudflare account.

## Limits

- **Cost:** Cloudflare's free plan takes in 0.5 GB of logs and traces a day. Past that, it records nothing more until midnight UTC. Every request is recorded now. If traffic grows, lower `traces.headSamplingRate` in `cloudflare.config.ts` first, because the logs hold the tool-call lines.
- **Tracing is in beta,** so Cloudflare's own span names can change. If tracing fails, the tools still work.
- **A very short span can show 0 ms.** The clock in a Worker moves only when it waits for something.
- **New lines appear after 15 to 60 seconds.**
