import { describe, expect, test } from "bun:test";
import { createInitialMembersDoc, type Actor } from "./auth.ts";
import {
  describeSchemasForMcp,
  policiesFromSchemas,
  validateDocumentWithSchema,
  validatePatchWithSchema,
  type DocumentSchema,
  type DocumentSchemas,
} from "./schema.ts";

const checklistSchema: DocumentSchema = {
  description: "Shared checklist",
  fields: {
    title: { type: "string", nonEmpty: true, write: "bdfl" },
    icon: { type: "string" },
  },
  collections: {
    items: {
      kind: "keyed",
      description: "Items keyed by id",
      fields: {
        text: { type: "string", required: true, nonEmpty: true },
        done: { type: "boolean", required: true },
        order: { type: "number", min: 0 },
      },
    },
  },
};

describe("Declarative document schemas", () => {
  test("refuses an undeclared root path before apply and names the path in the error", () => {
    expect(() =>
      validatePatchWithSchema("checklist", checklistSchema, [
        { op: "add", path: "/oncommand", value: "alert(1)" },
      ]),
    ).toThrow(/\/oncommand/);
  });

  test("refuses an undeclared item field before apply and names the path", () => {
    expect(() =>
      validatePatchWithSchema("checklist", checklistSchema, [
        { op: "add", path: "/items/a/style", value: "display:none" },
      ]),
    ).toThrow(/\/items\/a\/style/);

    expect(() =>
      validatePatchWithSchema("checklist", checklistSchema, [
        {
          op: "add",
          path: "/items/a",
          value: { text: "Buy milk", done: false, extraEvil: true },
        },
      ]),
    ).toThrow(/\/items\/a\/extraEvil/);
  });

  test("accepts declared keyed item edits and validates field types", () => {
    expect(() =>
      validatePatchWithSchema("checklist", checklistSchema, [
        { op: "add", path: "/items/milk", value: { text: "Buy milk", done: false, order: 1 } },
        { op: "replace", path: "/items/milk/done", value: true },
        { op: "replace", path: "/items/milk/order", value: 2 },
        { op: "remove", path: "/items/milk" },
      ]),
    ).not.toThrow();

    expect(() =>
      validatePatchWithSchema("checklist", checklistSchema, [
        { op: "replace", path: "/items/milk/done", value: "yes" },
      ]),
    ).toThrow(/boolean/);
  });

  test("enforces whole-document validation including required and nonEmpty fields", () => {
    expect(() =>
      validateDocumentWithSchema("checklist", checklistSchema, {
        title: "Errands",
        items: { a: { text: "Milk", done: false, order: 1 } },
      }),
    ).not.toThrow();

    expect(() =>
      validateDocumentWithSchema("checklist", checklistSchema, {
        title: "   ",
        items: {},
      }),
    ).toThrow(/non-empty/);

    expect(() =>
      validateDocumentWithSchema("checklist", checklistSchema, {
        title: "Errands",
        items: { a: { text: "Milk" } },
      }),
    ).toThrow(/\/items\/a\/done/);
  });

  test("enforces per-field write trust rules so only BDFL can rename a locked title", () => {
    const membersDoc = createInitialMembersDoc();
    membersDoc.members.push({ id: "alice", name: "Alice", invitedBy: "bdfl" });

    const bdfl: Actor = { memberId: "bdfl", isBdfl: true, isAgent: false, tokenHash: "h1" };
    const alice: Actor = { memberId: "alice", isBdfl: false, isAgent: false, tokenHash: "h2" };

    expect(() =>
      validatePatchWithSchema(
        "checklist",
        checklistSchema,
        [{ op: "replace", path: "/title", value: "Renamed" }],
        alice,
        membersDoc,
      ),
    ).toThrow(/Write access denied.*\/title/);

    expect(() =>
      validatePatchWithSchema(
        "checklist",
        checklistSchema,
        [{ op: "replace", path: "/title", value: "Renamed" }],
        bdfl,
        membersDoc,
      ),
    ).not.toThrow();

    expect(() =>
      validatePatchWithSchema(
        "checklist",
        checklistSchema,
        [{ op: "replace", path: "/items/a/done", value: true }],
        alice,
        membersDoc,
      ),
    ).not.toThrow();
  });

  test("derives docPolicies and MCP path descriptions from the same schema map", () => {
    const schemas: DocumentSchemas = {
      checklist: checklistSchema,
      secret: { read: "bdfl", write: "bdfl", fields: { note: { type: "string" } } },
    };

    const policies = policiesFromSchemas(schemas);
    expect(policies?.secret).toEqual({ read: "bdfl", write: "bdfl" });

    const mcpText = describeSchemasForMcp(schemas);
    expect(mcpText).toContain("checklist — Shared checklist:");
    expect(mcpText).toContain("/title (string)");
    expect(mcpText).toContain("/items/<id> { text:string, done:boolean, order:number }");
  });
});
