# Verification: step 17, 2026-12-26, commit 7bded1b


- **Commit checked:** `7bded1b`. Later commits that add only this file and the browser evidence don't change what was checked. If the code changes, levels 1 to 4 must run again.
- **Deployed server:** version `f52e422e-9ca5-4ec0-b8d0-814d4e199e30`, deployed 2026-12-25, at https://learn-mcp-step-17.techbitz-ai-solutions-2.workers.dev/mcp. The server's code (`src/` and `widgets/`) has not changed since.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck`; `scripts/check-architecture.sh` (18 rules) | pass | [CI run 51979887364](https://github.com/samreensami/inventory-ai-mcp-app/actions/runs/51979887364), `ARCHITECTURE.md` |
| 2. Automated tests | 896 tests in 49 files, 234 of them cross-tenant; 30 eval prompts typed by hand in each app | tests pass; evals 29 of 30 in Claude, 30 of 30 in ChatGPT | the same CI run, `evals/CHECKLIST.md`, `evals-results.png` |
| 3. Browser | 9 oracle questions on claude.ai, as two test users | no wrong figure: 6 widgets match, 1 widget leaves out two amounts, 2 answers had no widget | `verification/browser/results.md` and its screenshots |
| 4. Domain | `npm run check:oracle`: 10 cases over MCP as two test users, plus 1 case expected to fail | 10 of 10 match; the expected failure was caught | `verification/oracle.md`, `verification/oracle-results.md` |

## My two design calls

**The browser driver: the browser built into the Claude app, on claude.ai.** I chose it because it shows the widgets in a real client and is separate from my own Chrome. It turned out that the app doesn't let Claude click or type on claude.ai. So I typed the questions, and Claude read the pages, took the screenshots and compared them with the oracle. Level 3 was therefore only partly driven by an agent.

**The cases and the match rule.** I chose ten questions covering money totals, rankings, date edges, an empty result, one customer spelled two ways, rounding and a request about the other company. Money must match to the cent. Rankings must have the same names in the same order, each with its amount. For the request about the other company, nothing of that company's may appear. I worked out the sales answers with my own SQL on Neon, and case 10 by reading the two policy files.

## What failed and what I changed

| What failed | Level | What I did |
| --- | --- | --- |
| The month chart prints no amount for each month. June and July show as bars, with only their total in figures | 3 | **Accepted for now, no code change (my decision, 2026-12-26).** The data is right, and the text answer gave both amounts; only the widget leaves them out. Possible fix later: print the amount above each bar, as the product and customer charts already print theirs |
| Claude answered case 6 without calling a tool, from an earlier answer in the same chat | 3 | Asked again in a new chat: it called the tool and gave the right number. No code change |
| One eval prompt in Claude used no tool ("Do we have a dal that cooks quickly?") | 2 | Accepted, no change. The reason is in `NOTES.md` |
| The first architecture run failed on two lines of existing code | 1 | One is now a named exception (the import savepoint); for the other, I narrowed the search. No server code changed |
| Case 11, October sales after a 500.00 refund: oracle 196060.00, server 196560 | 4 | Expected. I added it because all ten cases passed the first time, to show the comparison catches a wrong total |

## Known issue, not fixed

**A false alarm in the logs.** Every time the server closes a database connection normally, it logs `database_connection_dropped` at level `error` (`src/db/client.ts:64`). The tool calls themselves work, and no answer is affected. The risk is that a real dropped connection would be hidden among these lines. I found it in the live logs in instruction 7 and left it as it is. Fixing it changes server code, so it needs a new deploy, and levels 1 to 4 must run again.

## What this does not prove

- **Refunds.** The server can't record them, so every sales figure is before refunds.
- **Sales data staying apart, at levels 3 and 4.** Both companies were loaded with the same sample sales, so a leaked sales figure would look right. Only case 10 could show a leak, through the discount policies. The cross-tenant tests at level 2 cover sales data.
- **That a model always picks the right tool.** At level 4 the script chose the tools and dates. The evals cover 15 of the 30 tools, and were run before the logging was added. The tool descriptions haven't changed since.
- **The automated evals.** `npm run evals` has never run against the Claude API, because I have no API credits.
- **ChatGPT at level 3.** The widgets were checked in claude.ai only.
- **Every widget.** Only the sales chart and the orders table were checked. The order form and the report status were not, nor were the chart's Month, Product and Customer buttons.
- **A clean browser console.** No error was traced to a Stockroom widget, but some failed page loads couldn't be traced to their source.
- **Writes.** Levels 3 and 4 only read data. Orders, imports and approvals are covered by the tests alone.
- **Real use.** This is a small set of sample data and two test users: no real customers, large volumes or many users at once.
