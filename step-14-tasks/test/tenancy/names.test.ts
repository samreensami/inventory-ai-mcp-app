import { describe, expect, it } from "vitest";
import { TenantNameError, companyObjectName, envelopeFor, tenantKey, tenantObjectName } from "../../src/tenant/names";

// Unit tests for the tenant-scoped names (TENANCY.md section 6). The rule:
// every name starts with the company, and nothing a caller passes can make
// it start with a different one.

const A = { orgId: "orgA", userId: "user1", requestId: "4c1f7c1e-6f2a-4d39-9a43-2b1f5c0e9d11" };
const B = { orgId: "orgB", userId: "user1", requestId: "0d9a0c7e-1b2c-4e5f-8a9b-1c2d3e4f5a6b" };

describe("tenantKey", () => {
  it("prefixes every key with the company", () => {
    expect(tenantKey(A, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(A, "cache", "sales", "2026-12")).toBe("org:orgA:cache:sales:2026-12");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });

  it("refuses a part that could forge another company's prefix", () => {
    expect(() => tenantKey(A, "x:org:orgB:settings")).toThrow(TenantNameError);
    expect(() => tenantKey(A, "settings:")).toThrow(TenantNameError);
  });

  it("refuses empty, blank or control-character parts, and no parts at all", () => {
    expect(() => tenantKey(A)).toThrow(TenantNameError);
    expect(() => tenantKey(A, "")).toThrow(TenantNameError);
    expect(() => tenantKey(A, "a b")).toThrow(TenantNameError);
    expect(() => tenantKey(A, "a\u0000b")).toThrow(TenantNameError);
    expect(() => tenantKey(A, "x".repeat(201))).toThrow(TenantNameError);
  });

  it("refuses a context whose company is empty or contains a colon", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(TenantNameError);
    expect(() => tenantKey({ orgId: "orgA:orgB" }, "settings")).toThrow(TenantNameError);
  });
});

describe("Durable Object names", () => {
  it("names a person's object by company and user", () => {
    expect(tenantObjectName(A)).toBe("org:orgA:user:user1");
  });

  it("gives the same user different objects in different companies", () => {
    expect(tenantObjectName(A)).not.toBe(tenantObjectName(B));
  });

  it("names a company-wide object by the company alone", () => {
    expect(companyObjectName(A)).toBe("org:orgA");
  });

  it("refuses IDs that contain a colon", () => {
    expect(() => tenantObjectName({ orgId: "orgA", userId: "u:1" })).toThrow(TenantNameError);
  });
});

describe("TenantEnvelope", () => {
  it("carries exactly the company, the user and the request", () => {
    expect(envelopeFor({ ...A, role: "admin", tier: "shared", scopes: [] } as never)).toEqual(A);
  });

  it("can't be changed after it is built", () => {
    const envelope = envelopeFor(A);
    expect(Object.isFrozen(envelope)).toBe(true);
    expect(() => {
      (envelope as { orgId: string }).orgId = "orgB";
    }).toThrow(TypeError);
  });

  it("refuses a missing company, user or request ID", () => {
    expect(() => envelopeFor({ ...A, orgId: "" })).toThrow(TenantNameError);
    expect(() => envelopeFor({ ...A, userId: "" })).toThrow(TenantNameError);
    expect(() => envelopeFor({ ...A, requestId: "" })).toThrow(TenantNameError);
  });
});
