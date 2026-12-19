# Step 13 notes

## My decisions

### Neon and Hyperdrive: step 13 reuses step 11's branch

- **Decision (2026-12-20):** step 13 gets no Neon branch and no Hyperdrive config of its own, exactly like step 12. It binds the same configs:
  - `HYPERDRIVE` → `learn-mcp-step-11-db`, the shared project's `step-11` branch (scripts use `.dev.vars.step-13`, a copy of step 12's `.dev.vars.step-12`, so the same branch).
  - `HYPERDRIVE_TENANT_NORTHWIND` → `learn-mcp-step-10-tenant-northwind`, Northwind's `step-10` branch (`.dev.vars.tenant-northwind` is copied from step 12, so migrations reach the same branch Hyperdrive uses).
- **Why:** the Cloudflare account is at its limit of 10 Hyperdrive configs and the shared Neon project at 10 branches. Every config is in use by a live step, and I chose not to break a step that is still being graded.
- **What step 13 does get of its own:** Worker `learn-mcp-step-13`, D1 `learn-mcp-step-13-auth` (`ec21611f-175e-4fbf-aed0-fa940a87d488`, auth migrations applied locally and remotely; this is the account's 10th of 10 D1 databases), KV `learn-mcp-step-13-config` (`abd032d1d5014585b29686aec6658630`), queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` (created at deploy, so step 13 never takes step 12's messages), CI workflow `.github/workflows/step-13.yml`, and a new `BETTER_AUTH_SECRET`.
- **Env files:** copied from step 12 by a script that printed only true/false checks, with a freshly generated `BETTER_AUTH_SECRET` in `.dev.vars`. No value was shown in the chat.
- **Connector password:** I did not run `db:connector-password` on either reused branch. The step 10 and step 11 Hyperdrive configs hold the current connector passwords, and resetting them would break those deployed steps.
- **The rule this puts on step 13's migrations:** anything added to Neon (for example a `reports` table) lands on the `step-11` branch (deployed steps 11 and 12) and Northwind's `step-10` branch (deployed steps 10 to 12), so it must be **additive only**: no `ALTER`, `DROP` or `RENAME` of an existing table.
- **The cost:** the one-branch-per-step rule is broken for step 13 on both databases, and there is no free D1 slot left for step 14 until one is deleted (see `docs/costs-and-cleanup.md`).
