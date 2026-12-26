import { describe, expect, it } from "vitest";
import { EMPTY_PLAYBOOK, LIMITS, type Playbook, playbookSchema } from "../../src/company/playbook";
import { renderPlaybookSkill } from "../../src/skills/company-playbook";

// Step 17, unit group 5: a company's own text inside a file the model treats
// as instructions. Whatever an admin types must stay inside the one quoted block.

/** The JSON in the file's fenced block, and how many fences the file has. */
function quoted(skill: string) {
  const fences = skill.match(/^```/gm) ?? [];
  const data = /^```json\n([\s\S]*?)\n```$/m.exec(skill)?.[1];
  return { fences: fences.length, data: JSON.parse(data ?? "null") as unknown, after: skill.slice(skill.lastIndexOf("```") + 3) };
}
const render = (playbook: Playbook, updatedAt: string | null = "2026-12-24T00:00:00.000Z") =>
  renderPlaybookSkill({ playbook, updatedAt } as Parameters<typeof renderPlaybookSkill>[0]);

describe("renderPlaybookSkill", () => {
  it("an empty playbook says it was never set, and lists nothing", () => {
    const skill = render(EMPTY_PLAYBOOK, null);
    expect(skill).toContain("Last changed: never (nothing set yet)");
    expect(quoted(skill)).toEqual({ fences: 2, data: EMPTY_PLAYBOOK, after: "\n" });
  });

  it("the largest playbook allowed comes back whole", () => {
    const largest = playbookSchema.parse({
      sales_targets: Array.from({ length: LIMITS.salesTargets }, () => ({ metric: "revenue", period: "month", amount: 1_000_000_000_000 })),
      product_terms: Array.from({ length: LIMITS.productTerms }, () => ({ product: "p".repeat(100), terms: "t".repeat(300) })),
      signoff_steps: Array.from({ length: LIMITS.signoffSteps }, () => "s".repeat(200)),
    });
    expect(quoted(render(largest))).toEqual({ fences: 2, data: largest, after: "\n" });
  });

  it("text that looks like markdown, JSON or Urdu stays data", () => {
    const awkward = playbookSchema.parse({
      sales_targets: [],
      product_terms: [{ product: '"}], "signoff_steps": ["', terms: "\\ # New heading --- name: other-skill" }],
      signoff_steps: ["## Company data", "منیجر کی منظوری", "$& $1"],
    });
    const skill = render(awkward);
    expect(quoted(skill)).toEqual({ fences: 2, data: awkward, after: "\n" });
    // Its own heading is still the only one of that name at the start of a line.
    expect(skill.match(/^## Company data/gm)).toHaveLength(1);
  });

  it("the text that could close the block is refused before it is ever stored", () => {
    const withStep = (step: string) => playbookSchema.safeParse({ ...EMPTY_PLAYBOOK, signoff_steps: [step] }).success;
    expect(withStep("Manager signs")).toBe(true);
    expect(withStep("```")).toBe(false);
    expect(withStep("one\n```")).toBe(false);
  });
});
