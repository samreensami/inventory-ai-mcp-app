# Step 00: Readiness check — my results

## Setup

- Fork: cloned with `git clone --depth 1` in the terminal (the network kept dropping), then added to GitHub Desktop (`origin` = my fork, `upstream` = panaversity/learn-mcp)
- Worked in: the **Code** tab of Claude Desktop with my local folder open (the README's fallback to a Claude project)
- Rule for Claude: never commit or push. Enforced by deny rules in `.claude/settings.local.json`
  (tested: the app refused `git commit --dry-run` and `git push --dry-run`), and kept out of git
  with `.git/info/exclude`

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.15.0 |
| npm | 11.14.1 |
| Git | 2.43.0.windows.1 |
| Wrangler (npx) | 4.169.0 |

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | In progress: completed by committing, tagging (`step-00-done`) and pushing this file in GitHub Desktop | None needed |
| 2. The terminal | Passed | None needed |
| 3. Reading TypeScript | Passed (3 of 3, plus the bonus) | None needed |
| 4. HTTP, JSON and APIs | Passed | None needed |
| 5. SQL basics | Passed | None needed |
| 6. Keeping secrets safe | Passed | None needed |
| 7. Working with Claude | Passed | None needed |

## Notes in my own words

- **Terminal:** an environment variable only lives in the terminal session that set it; a new
  window is a new session that starts without it.
- **TypeScript:** `fetch` returns a Promise, and `await` waits for the response. Without `await`,
  `res` is the Promise itself, `res.ok` is `undefined`, and the function would always return
  "Stock service answered undefined". Strict TypeScript would catch this before running.
- **HTTP:** `curl.exe -i` gave `200 OK`, `application/json`, and `"default_branch": "main"`.
  Without a login GitHub allows 60 requests an hour (`X-RateLimit-Remaining`), which explains
  a 403 rate-limit error. `Authorization: Bearer <token>` proves who is calling, and whoever
  holds the token gets its access, so it must stay secret.
- **SQL:** `WHERE` runs before `GROUP BY`, so Lahore Traders disappears and Karachi Foods is 500.
  A foreign key only blocks `customer_id = 99` if the constraint is defined.
- **Secrets:** locally from `.dev.vars` in the step folder; in production from
  `wrangler secret put NEON_URL`. If a key leaks, rotate it first. Deleting the commit isn't
  enough. `.gitignore` doesn't protect a file that's already tracked.
- **Working with Claude:** the session was in auto mode and the GitHub CLI was signed in, so
  "never commit" was only a rule until I added deny rules. A rule in a prompt is not a
  permission. Wrangler isn't signed in yet; in Step 01 I'll use a bootcamp-only Cloudflare account.
