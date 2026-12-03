import { describe, expect, test } from "bun:test";
import type { Actor } from "./auth.ts";
import { evaluateSchemaPatch } from "./rules-eval.ts";
import {
  describeSchemasForMcp,
  policiesFromSchemas,
  validateDocumentWithSchema,
  validateSchemas,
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

const baseChecklist = () => ({
  title: "Errands",
  items: { a: { text: "Buy bread", done: false, order: 1 } },
});

describe("Declarative document schemas", () => {
  test("refuses an undeclared root path before apply and names the path in the error", () => {
    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [{ op: "add", path: "/oncommand", value: "alert(1)" }],
      }),
    ).toThrow(/\/oncommand/);
  });

  test("refuses an undeclared item field before apply and names the path", () => {
    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [{ op: "add", path: "/items/a/style", value: "display:none" }],
      }),
    ).toThrow(/\/items\/a\/style/);

    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [
          {
            op: "add",
            path: "/items/b",
            value: { text: "Buy milk", done: false, extraEvil: true },
          },
        ],
      }),
    ).toThrow(/\/items\/b\/extraEvil/);
  });

  test("accepts declared keyed item edits and validates field types", () => {
    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [
          { op: "add", path: "/items/milk", value: { text: "Buy milk", done: false, order: 1 } },
          { op: "replace", path: "/items/milk/done", value: true },
          { op: "replace", path: "/items/milk/order", value: 2 },
          { op: "remove", path: "/items/milk" },
        ],
      }),
    ).not.toThrow();

    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [{ op: "replace", path: "/items/a/done", value: "yes" }],
      }),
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

  test("enforces per-field write trust rules and { party } rules through the unified evaluator", () => {
    const bdfl: Actor = { memberId: "bdfl", isBdfl: true, isAgent: false, tokenHash: "h1" };
    const alice: Actor = { memberId: "alice", isBdfl: false, isAgent: false, tokenHash: "h2" };
    const bob: Actor = { memberId: "bob", isBdfl: false, isAgent: false, tokenHash: "h3" };

    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [{ op: "replace", path: "/title", value: "Renamed" }],
        actor: alice,
      }),
    ).toThrow(/Write access denied.*\/title/);

    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [{ op: "replace", path: "/title", value: "Renamed" }],
        actor: bdfl,
      }),
    ).not.toThrow();

    expect(() =>
      evaluateSchemaPatch({
        docName: "checklist",
        schema: checklistSchema,
        docs: { checklist: baseChecklist() },
        patch: [{ op: "replace", path: "/items/a/done", value: true }],
        actor: alice,
      }),
    ).not.toThrow();

    // Schema with ONLY col.write: { party: "owner" } (no moves/fills/readItem) must evaluate against live item
    const notesSchema: DocumentSchema = {
      read: "all",
      collections: {
        items: {
          kind: "keyed",
          write: { party: "owner" },
          fields: {
            owner: { type: "string", required: true },
            body: { type: "string", required: true },
          },
        },
      },
    };
    const notesDoc = { items: { n1: { owner: "alice", body: "Draft" } } };

    expect(() =>
      evaluateSchemaPatch({
        docName: "notes",
        schema: notesSchema,
        docs: { notes: notesDoc },
        patch: [{ op: "replace", path: "/items/n1/body", value: "Updated" }],
        actor: alice,
      }),
    ).not.toThrow();

    expect(() =>
      evaluateSchemaPatch({
        docName: "notes",
        schema: notesSchema,
        docs: { notes: notesDoc },
        patch: [{ op: "replace", path: "/items/n1/body", value: "Hijacked" }],
        actor: bob,
      }),
    ).toThrow(/Write access denied/);
  });

  test("boot-time validateSchemas() catches typos and misconfigurations early", () => {
    const valid: DocumentSchemas = {
      staff: {
        collections: {
          jobs: { kind: "keyed", fields: { memberId: { type: "string" }, roles: { type: "string" } } },
        },
      },
      menu: {
        collections: {
          items: {
            kind: "keyed",
            preventRemoveWhen: [{ doc: "orders", collection: "items", keyField: "itemId", where: { status: "open" } }],
            fields: { name: { type: "string", required: true }, stock: { type: "number", min: 0 } },
          },
        },
      },
      orders: {
        collections: {
          items: {
            kind: "keyed",
            capabilityField: "code",
            fields: {
              itemId: { type: "string", ref: { doc: "menu", collection: "items" } },
              supplier: { type: "string", hasRole: "supplier" },
              code: { type: "string", fill: { kind: "secret" } },
              status: {
                type: "string",
                enum: ["open", "done"],
                fill: { kind: "initial", value: "open" },
                moves: [{ from: "open", to: "done", by: "all" }],
              },
            },
          },
        },
      },
    };
    const rolesSource = { doc: "staff", collection: "jobs", memberField: "memberId", rolesField: "roles" };
    expect(() => validateSchemas(valid, rolesSource)).not.toThrow();

    // hasRole without rolesSource
    expect(() => validateSchemas(valid)).toThrow(/rolesSource/);

    // unknown { party } field
    expect(() =>
      validateSchemas({
        notes: {
          collections: {
            items: { kind: "keyed", write: { party: "typoOwner" }, fields: { owner: { type: "string" } } },
          },
        },
      }),
    ).toThrow(/typoOwner/);

    // invalid move destination not in enum
    expect(() =>
      validateSchemas({
        tasks: {
          collections: {
            items: {
              kind: "keyed",
              fields: {
                status: {
                  type: "string",
                  enum: ["open", "done"],
                  moves: [{ from: "open", to: "archived", by: "all" }],
                },
              },
            },
          },
        },
      }),
    ).toThrow(/archived/);

    // preventRemoveWhen referencing missing keyField
    expect(() =>
      validateSchemas({
        menu: {
          collections: {
            items: {
              kind: "keyed",
              preventRemoveWhen: [{ doc: "orders", collection: "items", keyField: "missingKey" }],
              fields: { name: { type: "string" } },
            },
          },
        },
        orders: {
          collections: { items: { kind: "keyed", fields: { itemId: { type: "string" } } } },
        },
      }),
    ).toThrow(/missingKey/);

    // capabilityField on array collection
    expect(() =>
      validateSchemas({
        orders: {
          collections: {
            items: { kind: "array", capabilityField: "code", fields: { code: { type: "string" } } },
          },
        },
      }),
    ).toThrow(/keyed/);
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
