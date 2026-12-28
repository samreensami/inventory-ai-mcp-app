/// <reference types="vite/client" />
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import configFile from "../cloudflare.config.ts?raw";
import { ENVIRONMENTS, environmentFor, idOf } from "../environments";
import worker from "../src/index";
import { IMPORT_DLQ, IMPORT_QUEUE } from "./helpers";
import { replaceBinding } from "./failures/outages";

// Step 18: staging is only worth having if a mistake there can't reach
// production, and if the Worker does the same job in both.

const { staging, production } = ENVIRONMENTS;

/** Every name, address, file and ID in an environment, however deep. */
const values = (part: unknown): string[] =>
  typeof part === "string" ? [part] : part && typeof part === "object" ? Object.values(part).flatMap(values) : [];

describe("staging and production", () => {
  it("share no name, address, ID or env file", () => {
    const inProduction = new Set(values(production));
    expect(inProduction.size).toBe(values(production).length);
    expect(values(staging).filter((value) => inProduction.has(value))).toEqual([]);
    // Names, address and files only: the count must not depend on which IDs exist yet.
    expect(values(staging).length).toBeGreaterThanOrEqual(11);
  });

  it("the config takes every name and ID from the table, never one written in place", () => {
    const code = configFile.replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/learn-mcp-step|workers\.dev|[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("picks by mode, and refuses a mode it doesn't know", () => {
    expect(environmentFor("staging")).toBe(staging);
    for (const mode of ["production", "development", "test", undefined]) expect(environmentFor(mode)).toBe(production);
    for (const mode of ["prod", "Staging", "stage", ""]) expect(() => environmentFor(mode)).toThrow("Unknown mode");
  });

  it("stops on a resource that hasn't been created", () => {
    expect(() => idOf({ name: "some-db", id: null })).toThrow("some-db has no ID");
  });
});

describe("the queue handler", () => {
  const undo: (() => void)[] = [];
  afterEach(() => {
    for (const restore of undo.splice(0)) restore();
    vi.restoreAllMocks();
  });

  /** A message nothing can read: a queue the Worker knows acks it, an unknown queue retries it. */
  async function deliver(queue: string): Promise<{ acked: boolean; retried: boolean }> {
    for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {});
    const batch = createMessageBatch(queue, [{ id: "m1", timestamp: new Date(), attempts: 1, body: "unreadable" }]) as MessageBatch;
    await worker.queue(batch);
    const result = await getQueueResult(batch, createExecutionContext());
    return { acked: result.explicitAcks.length === 1, retried: result.retryBatch.retry || result.retryMessages.length === 1 };
  }

  it("knows production's queues", async () => {
    expect([IMPORT_QUEUE, IMPORT_DLQ]).toEqual([production.importQueue, production.importDlq]);
    for (const queue of [IMPORT_QUEUE, IMPORT_DLQ]) expect(await deliver(queue)).toEqual({ acked: true, retried: false });
  });

  it("knows staging's queues when it runs as staging, and then not production's", async () => {
    undo.push(replaceBinding("IMPORT_QUEUE", staging.importQueue), replaceBinding("IMPORT_DLQ", staging.importDlq));
    for (const queue of [staging.importQueue, staging.importDlq]) expect(await deliver(queue)).toEqual({ acked: true, retried: false });
    expect(await deliver(production.importQueue)).toEqual({ acked: false, retried: true });
  });
});
