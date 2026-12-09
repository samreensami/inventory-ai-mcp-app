import { env } from "cloudflare:workers";
import { z } from "zod";
import { type TenantScope, forTenant } from "../db/tenant";
import type { TenantContext } from "../tenant/context";
import { tenantKey } from "../tenant/names";

// Each company's settings (book lesson 19.11). Neon is the source of truth,
// in the company's own database (the router picks it). Workers KV caches them
// under org:<orgId>:settings, so most reads skip the database.
//
// KV is eventually consistent: after an update we delete the key, but another
// Cloudflare location may still serve its copy for up to about a minute. That
// is fine for settings that change rarely, and it is why nothing that must be
// exact (a limit, a counter) is ever read from KV. See TENANCY.md section 11.

export const settingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, "a three-letter ISO 4217 code, such as PKR or USD"),
  fiscal_year_start_month: z.number().int().min(1).max(12),
  sales_threshold: z.number().min(0).max(1_000_000_000_000),
});

export type CompanySettings = z.infer<typeof settingsSchema>;

/** A company that never changed anything uses these (the same as the table's defaults). */
export const DEFAULT_SETTINGS: CompanySettings = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 0 };

/** How long a cached copy may live, in seconds, even if no update deletes it. */
const CACHE_TTL_SECONDS = 300;

function cacheKey(ctx: Pick<TenantContext, "orgId">): string {
  return tenantKey(ctx, "settings");
}

async function readFromDatabase(ctx: TenantScope): Promise<CompanySettings> {
  return forTenant(ctx, async (db) => {
    const [row] = await db.query<{ currency: string; fiscal_year_start_month: number; sales_threshold: string }>(
      `SELECT currency, fiscal_year_start_month, sales_threshold FROM company_settings WHERE org_id = $1`,
      [db.orgId],
    );
    return row
      ? { currency: row.currency, fiscal_year_start_month: row.fiscal_year_start_month, sales_threshold: Number(row.sales_threshold) }
      : DEFAULT_SETTINGS;
  });
}

/**
 * The caller's company's settings: from KV if cached, else from its database
 * (then cached). A broken or unreadable cache entry is ignored, never trusted:
 * the database answers instead.
 */
export async function getSettings(ctx: TenantScope): Promise<{ settings: CompanySettings; cached: boolean }> {
  const key = cacheKey(ctx);
  try {
    const parsed = settingsSchema.safeParse(await env.CONFIG.get(key, "json"));
    if (parsed.success) return { settings: parsed.data, cached: true };
  } catch {
    // KV unavailable or the value isn't JSON: fall through to the database.
  }
  const settings = await readFromDatabase(ctx);
  try {
    await env.CONFIG.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  } catch {
    // A cache we couldn't fill only costs a database read next time.
  }
  return { settings, cached: false };
}

/**
 * Changes some of the caller's company's settings, in its database, then
 * clears the cached copy. Whoever calls this has already checked the admin
 * role: the database only knows the company, not the role.
 */
export async function updateSettings(
  ctx: TenantScope & Pick<TenantContext, "userId">,
  changes: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const settings = await forTenant(ctx, async (db) => {
    const [row] = await db.query<{ currency: string; fiscal_year_start_month: number; sales_threshold: string }>(
      `SELECT currency, fiscal_year_start_month, sales_threshold FROM company_settings WHERE org_id = $1 FOR UPDATE`,
      [db.orgId],
    );
    const current = row
      ? { currency: row.currency, fiscal_year_start_month: row.fiscal_year_start_month, sales_threshold: Number(row.sales_threshold) }
      : DEFAULT_SETTINGS;
    const next = settingsSchema.parse({ ...current, ...changes });
    await db.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency,
         fiscal_year_start_month = EXCLUDED.fiscal_year_start_month, sales_threshold = EXCLUDED.sales_threshold,
         updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
      [db.orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold, ctx.userId],
    );
    return next;
  });
  // After the commit, never before: a cache cleared first could be refilled
  // with the old value by a read that ran in between.
  try {
    await env.CONFIG.delete(cacheKey(ctx));
  } catch {
    // The 5-minute expiry still ends a stale copy.
    console.error(`org:${ctx.orgId} request:${ctx.requestId ?? "-"} could not clear the settings cache`);
  }
  return settings;
}
