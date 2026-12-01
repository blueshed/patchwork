import { describe, expect, test } from "bun:test";
import {
  isCapabilityActor,
  matchesAccessRule,
  resolveActorRoles,
  resolveCapabilityActor,
  type AccessRule,
  type RolesSource,
} from "./access.ts";
import type { Actor } from "./auth.ts";
import { hashToken } from "./crypto.ts";
import type { DocumentSchemas } from "./schema.ts";

const peterBdfl: Actor = {
  memberId: "bdfl",
  isBdfl: true,
  isAgent: false,
  tokenHash: hashToken("peter-root"),
};

const nickSupplier: Actor = {
  memberId: "nick",
  isBdfl: false,
  isAgent: false,
  tokenHash: hashToken("nick-token"),
};

const annHolder: Actor = {
  memberId: "holder:orders:o1",
  isBdfl: false,
  isAgent: false,
  tokenHash: hashToken("secret-o1"),
  capability: { doc: "orders", collection: "items", itemId: "o1", code: "secret-o1" },
};

describe("Strict access rules, dynamic roles, and capability actors", () => {
  test("BDFL does NOT implicitly bypass strict { role } or { party } rules", () => {
    const peterRoles = new Set(["manager", "buyer"]);
    const supplyItem = { buyer: "bdfl", supplier: "nick", terms: "Net 14" };

    // Peter is BDFL and buyer, NOT supplier or kitchen
    expect(matchesAccessRule({ role: "manager" }, peterBdfl, { roles: peterRoles })).toBe(true);
    expect(matchesAccessRule({ role: "kitchen" }, peterBdfl, { roles: peterRoles })).toBe(false);
    expect(matchesAccessRule({ party: "buyer" }, peterBdfl, { item: supplyItem })).toBe(true);
    expect(matchesAccessRule({ party: "supplier" }, peterBdfl, { item: supplyItem })).toBe(false);

    // Nick is the supplier on this item, so { party: "supplier" } passes for Nick
    expect(matchesAccessRule({ party: "supplier" }, nickSupplier, { item: supplyItem })).toBe(true);

    // Explicit "bdfl" still grants BDFL-only power
    expect(matchesAccessRule("bdfl", peterBdfl)).toBe(true);
    expect(matchesAccessRule("bdfl", nickSupplier)).toBe(false);
  });

  test("capability actors only satisfy 'holder' on their exact item and 'public', never 'all' or roles", () => {
    expect(isCapabilityActor(annHolder)).toBe(true);
    expect(isCapabilityActor(peterBdfl)).toBe(false);

    // Public is open to everyone including unauthenticated visitors and holders
    expect(matchesAccessRule("public", null)).toBe(true);
    expect(matchesAccessRule("public", annHolder)).toBe(true);

    // Capability holder NEVER satisfies all, bdfl, role, party, or member arrays
    expect(matchesAccessRule("all", annHolder)).toBe(false);
    expect(matchesAccessRule("bdfl", annHolder)).toBe(false);
    expect(matchesAccessRule({ role: "till" }, annHolder, { roles: new Set(["till"]) })).toBe(false);
    expect(matchesAccessRule({ party: "customer" }, annHolder, { item: { customer: "holder:orders:o1" } })).toBe(false);
    expect(matchesAccessRule(["holder:orders:o1"], annHolder)).toBe(false);

    // Matches "holder" ONLY for (orders, items, o1)
    expect(matchesAccessRule("holder", annHolder, { doc: "orders", collection: "items", itemId: "o1" })).toBe(true);
    expect(matchesAccessRule("holder", annHolder, { doc: "orders", collection: "items", itemId: "o2" })).toBe(false);
    expect(matchesAccessRule("holder", annHolder, { doc: "supplies", collection: "items", itemId: "o1" })).toBe(false);
    expect(matchesAccessRule("holder", nickSupplier, { doc: "orders", collection: "items", itemId: "o1" })).toBe(false);

    // { any: [...] } combines roles and holder cleanly
    const rule: AccessRule = { any: [{ role: "kitchen" }, "holder"] };
    expect(matchesAccessRule(rule, annHolder, { doc: "orders", collection: "items", itemId: "o1" })).toBe(true);
    expect(matchesAccessRule(rule, annHolder, { doc: "orders", collection: "items", itemId: "o2" })).toBe(false);
  });

  test("resolves dynamic roles from a configured RolesSource document", () => {
    const source: RolesSource = {
      doc: "staff",
      collection: "jobs",
      memberField: "memberId",
      roleField: "job",
      rolesField: "roles",
    };

    const staffDoc = {
      jobs: {
        j1: { memberId: "bdfl", job: "manager", roles: "buyer, books" },
        j2: { memberId: "nora", roles: ["till", "kitchen"] },
      },
    };

    expect([...resolveActorRoles(peterBdfl, staffDoc, source)].sort()).toEqual(["books", "buyer", "manager"]);
    expect([...resolveActorRoles({ ...nickSupplier, memberId: "nora" }, staffDoc, source)].sort()).toEqual(["kitchen", "till"]);
    expect([...resolveActorRoles(annHolder, staffDoc, source)]).toEqual([]);
  });

  test("resolves a secret capability code to a single narrow capability actor", () => {
    const schemas: DocumentSchemas = {
      orders: {
        collections: {
          items: {
            kind: "keyed",
            capabilityField: "code",
            fields: {
              code: { type: "string", required: true },
              status: { type: "string", required: true },
            },
          },
        },
      },
    };
    const docs = {
      orders: {
        items: {
          o1: { code: "ann-secret-123", status: "placed" },
          o2: { code: "jo-secret-456", status: "placed" },
        },
      },
    };

    const resolved = resolveCapabilityActor("ann-secret-123", schemas, docs);
    expect(resolved?.capability).toEqual({
      doc: "orders",
      collection: "items",
      itemId: "o1",
      code: "ann-secret-123",
    });
    expect(resolveCapabilityActor("wrong-code", schemas, docs)).toBeNull();
    expect(resolveCapabilityActor("   ", schemas, docs)).toBeNull();
  });
});
