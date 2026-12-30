/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import workflow from "../../.github/workflows/step-18.yml?raw";
import { ENVIRONMENTS } from "../environments";
import { buildProblems, liveProblems, needsDeploy, whyNotRelease } from "../scripts/release-lib";

// Step 18, instruction 4: the pipeline's own decisions. A mistake here would
// skip a deploy that matters, or put the wrong code in production.

const step = (path: string) => `step-18-deploy-and-test/${path}`;

describe("what starts a deploy", () => {
  it("not notes, plans, pictures or results", () => {
    expect(needsDeploy([step("NOTES.md"), step("plan.md"), step("claude.png"), step("evals/CHECKLIST.md"), step("verification/oracle.md")])).toBe(false);
    expect(needsDeploy([])).toBe(false);
    expect(needsDeploy(["step-17-testing-and-observability/src/index.ts", "README.md"])).toBe(false);
  });

  it("anything the Worker or the pipeline uses, even among notes", () => {
    for (const file of ["src/index.ts", "src/skills/monthly-sales-review/SKILL.md", "policies/northwind/discounts.md", "package-lock.json", "environments.ts", "evals/retrieval.json"]) {
      expect(needsDeploy([step("NOTES.md"), step(file)]), file).toBe(true);
    }
    expect(needsDeploy([".github/workflows/step-18.yml"])).toBe(true);
  });
});

describe("what may go to production", () => {
  const sha = "a".repeat(40);
  it("only the commit staging is running, once its deploy worked", () => {
    expect(whyNotRelease(sha, { sha, state: "success" })).toBeNull();
    expect(whyNotRelease(sha, null)).toContain("Nothing has been deployed");
    expect(whyNotRelease(sha, { sha: "b".repeat(40), state: "success" })).toContain("bbbbbbb");
    for (const state of ["failure", "in_progress", "pending"]) expect(whyNotRelease(sha, { sha, state })).toContain(state);
  });
});

describe("the build check", () => {
  /** A worker.config.json with an environment's names and IDs, as cf writes it. */
  const build = (name: "staging" | "production") => {
    const e = ENVIRONMENTS[name];
    return {
      name: e.worker,
      env: {
        BETTER_AUTH_URL: { type: "text", value: e.url },
        BETTER_AUTH_SECRET: { type: "secret" } as Record<string, string>,
        AUTH_DB: { type: "d1", id: e.authDb.id },
        CONFIG: { type: "kv", id: e.config.id },
        HYPERDRIVE: { type: "hyperdrive", id: e.hyperdrive.id },
        HYPERDRIVE_TENANT_NORTHWIND: { type: "hyperdrive", id: e.hyperdriveNorthwind.id },
        ORDER_IMPORTS: { type: "queue", name: e.importQueue },
      },
    };
  };

  it("passes each environment's own build", () => {
    for (const name of ["staging", "production"] as const) expect(buildProblems(name, name, build(name))).toEqual([]);
  });

  it("refuses the other environment's build, and one that mixes them", () => {
    expect(buildProblems("production", "staging", build("staging")).length).toBeGreaterThan(3);
    const mixed = build("staging");
    mixed.env.HYPERDRIVE.id = ENVIRONMENTS.production.hyperdrive.id;
    expect(buildProblems("staging", "staging", mixed).join()).toContain(ENVIRONMENTS.production.hyperdrive.id);
  });

  it("refuses a build that carries a secret's value, without repeating it", () => {
    const leaky = build("staging");
    leaky.env.BETTER_AUTH_SECRET.value = "do-not-print-me";
    const problems = buildProblems("staging", "staging", leaky).join();
    expect(problems).toContain("BETTER_AUTH_SECRET");
    expect(problems).not.toContain("do-not-print-me");
  });
});

describe("the live check", () => {
  const url = "https://server.example";
  /** A healthy server, with some answers replaced. */
  const server = (changes: Record<string, Response | Error> = {}) => async (address: string) => {
    const path = address.slice(url.length);
    const changed = changes[path];
    if (changed instanceof Error) throw changed;
    if (changed) return changed.clone();
    if (path === "/mcp") return new Response(null, { status: 401 });
    if (path === "/sign-in") return new Response("page");
    if (path.startsWith("/api/auth/organization/")) return new Response(null, { status: 404 });
    if (path.includes("protected-resource")) return Response.json({ resource: `${url}/mcp` });
    return Response.json({ issuer: `${url}/api/auth` });
  };

  it("passes a healthy server", async () => {
    expect(await liveProblems(url, server())).toEqual([]);
  });

  it("names an open door, a wrong address, a crash and no answer", async () => {
    expect((await liveProblems(url, server({ "/mcp": Response.json({}) }))).length).toBe(2);
    expect(await liveProblems(url, server({ "/api/auth/organization/remove-member": new Response(null, { status: 401 }) }))).toHaveLength(1);
    expect((await liveProblems(url, server({ "/.well-known/oauth-protected-resource/mcp": Response.json({ resource: "https://other.example/mcp" }) }))).join()).toContain("isn't");
    expect((await liveProblems(url, server({ "/sign-in": new Response(null, { status: 500 }) }))).join()).toContain("500");
    expect((await liveProblems(url, server({ "/sign-in": new Error("offline") }))).join()).toContain("no answer");
  });
});

describe("the workflow", () => {
  /** Each job's text, by name. */
  const jobs = Object.fromEntries(
    workflow.replaceAll("\r\n", "\n").split(/^jobs:\n/m)[1]!.split(/^ {2}(?=[a-z]+:\n)/m).slice(1).map((text) => [text.slice(0, text.indexOf(":")), text]),
  );

  it("deploys only from main, after the tests, and production only through its environment", () => {
    expect(Object.keys(jobs)).toEqual(["architecture", "test", "changes", "build", "staging", "production"]);
    expect(jobs.changes).toContain("needs: [architecture, test]");
    expect(jobs.changes).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(jobs.build).toContain("needs: changes");
    expect(jobs.staging).toContain("needs: build");
    expect(jobs.production).toContain("needs: staging");
    expect(jobs.production).toContain("name: step-18-production");
    expect(jobs.production!.indexOf("release-gate.ts release")).toBeLessThan(jobs.production!.indexOf("deploy:prebuilt"));
  });

  it("gives a Cloudflare token to the two deploy steps and nothing else", () => {
    for (const [name, text] of Object.entries(jobs)) {
      const withToken = text.split(/^ {6}- /m).filter((part) => part.includes("{{ secrets."));
      expect(withToken.length, name).toBe(name === "staging" || name === "production" ? 1 : 0);
      for (const part of withToken) expect(part).toContain("npm run deploy:prebuilt");
    }
    expect(workflow).not.toContain("pull_request_target");
  });

  it("pins every action to an exact commit", () => {
    const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((match) => match[1]);
    expect(uses.length).toBeGreaterThan(8);
    for (const action of uses) expect(action).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
  });
});
