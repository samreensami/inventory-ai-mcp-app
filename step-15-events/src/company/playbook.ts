import { z } from "zod";
import { type TenantScope, forTenant } from "../db/tenant";
import type { TenantContext } from "../tenant/context";

// Each company's playbook (migration 0010): sales targets, terms for particular
// products, and the sign-off steps an order goes through. It is DATA that a
// company admin enters, and it ends up in a skill the model reads, so it is
// held to tight limits and to plain one-line text:
//
//   * no control characters or line breaks, so an entry can't start a new
//     markdown heading or list item of its own;
//   * no backticks, so an entry can't close the fenced block it is quoted in
//     (src/skills/company-playbook.ts) and continue as if it were the skill.
//
// That doesn't make the text trustworthy: it is still whatever an admin typed.
// The skill quotes it as data and says so; the limits only keep it in its box.

/** One line of plain text: no control characters (so no line breaks) and no backticks. */
const PLAIN_LINE = /^[^\u0000-\u001f\u007f`]+$/;

function plainText(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(PLAIN_LINE, "one line of plain text, without line breaks, control characters or backticks");
}

export const METRICS = ["revenue", "orders", "average_order_value"] as const;
export const PERIODS = ["month", "quarter", "fiscal_year"] as const;

export const salesTargetSchema = z.strictObject({
  metric: z.enum(METRICS).describe("What the target measures: revenue or average_order_value in the company's currency, or a count of orders."),
  period: z.enum(PERIODS).describe("The period the target is for: each month, each quarter, or the fiscal year."),
  amount: z.number().positive().max(1_000_000_000_000).describe("The target amount for that period."),
});

export const productTermSchema = z.strictObject({
  product: plainText(100).describe("The product's name, as the company's product list has it."),
  terms: plainText(300).describe("The company's terms for that product, such as a minimum order or a delivery rule."),
});

export const signoffStepSchema = plainText(200).describe("One sign-off step, such as who must approve which orders.");

export const LIMITS = { salesTargets: 6, productTerms: 20, signoffSteps: 8 } as const;

export const playbookSchema = z.object({
  sales_targets: z.array(salesTargetSchema).max(LIMITS.salesTargets),
  product_terms: z.array(productTermSchema).max(LIMITS.productTerms),
  signoff_steps: z.array(signoffStepSchema).max(LIMITS.signoffSteps),
});

export type Playbook = z.infer<typeof playbookSchema>;

export const EMPTY_PLAYBOOK: Playbook = { sales_targets: [], product_terms: [], signoff_steps: [] };

/** A playbook as stored, with when it last changed (null: never set). */
export interface StoredPlaybook {
  playbook: Playbook;
  updatedAt: string | null;
}

type PlaybookRow = {
  sales_targets: unknown;
  product_terms: unknown;
  signoff_steps: unknown;
  updated_at: Date;
};

function fromRow(row: PlaybookRow | undefined): StoredPlaybook {
  if (!row) return { playbook: EMPTY_PLAYBOOK, updatedAt: null };
  // Parsed again on the way out: the database checks shape and size, the schema checks every entry.
  const playbook = playbookSchema.parse({ sales_targets: row.sales_targets, product_terms: row.product_terms, signoff_steps: row.signoff_steps });
  return { playbook, updatedAt: row.updated_at.toISOString() };
}

/** The caller's company's playbook, from its own database. Every member may read it. */
export async function getPlaybook(ctx: TenantScope): Promise<StoredPlaybook> {
  return forTenant(ctx, async (db) => {
    const [row] = await db.query<PlaybookRow>(
      `SELECT sales_targets, product_terms, signoff_steps, updated_at FROM company_playbooks WHERE org_id = $1`,
      [db.orgId],
    );
    return fromRow(row);
  });
}

/**
 * Replaces some of the caller's company's playbook lists: each list given
 * replaces the stored one, and lists left out stay as they are. Whoever calls
 * this has already checked the admin role: the database only knows the company.
 */
export async function updatePlaybook(
  ctx: TenantScope & Pick<TenantContext, "userId">,
  changes: Partial<Playbook>,
): Promise<StoredPlaybook> {
  return forTenant(ctx, async (db) => {
    const [row] = await db.query<PlaybookRow>(
      `SELECT sales_targets, product_terms, signoff_steps, updated_at FROM company_playbooks WHERE org_id = $1 FOR UPDATE`,
      [db.orgId],
    );
    const next = playbookSchema.parse({ ...fromRow(row).playbook, ...changes });
    const [saved] = await db.query<PlaybookRow>(
      `INSERT INTO company_playbooks (org_id, sales_targets, product_terms, signoff_steps, updated_at, updated_by)
       VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, now(), $5)
       ON CONFLICT (org_id) DO UPDATE SET sales_targets = EXCLUDED.sales_targets, product_terms = EXCLUDED.product_terms,
         signoff_steps = EXCLUDED.signoff_steps, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
       RETURNING sales_targets, product_terms, signoff_steps, updated_at`,
      [db.orgId, JSON.stringify(next.sales_targets), JSON.stringify(next.product_terms), JSON.stringify(next.signoff_steps), ctx.userId],
    );
    return fromRow(saved);
  });
}
