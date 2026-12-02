import { describe, expect, test } from "bun:test";
import type { RolesSource } from "./access.ts";
import type { Actor } from "./auth.ts";
import { hashToken } from "./crypto.ts";
import { collectRuleDocs } from "./rules-effects.ts";
import { evaluateSchemaPatch, projectDocumentForActor } from "./rules-eval.ts";
import type { DocumentSchemas } from "./schema.ts";

const peter: Actor = { memberId: "peter", isBdfl: true, isAgent: false, tokenHash: hashToken("peter") };
const nora: Actor = { memberId: "nora", isBdfl: false, isAgent: false, tokenHash: hashToken("nora") };
const nick: Actor = { memberId: "nick", isBdfl: false, isAgent: false, tokenHash: hashToken("nick") };

const CAFE_ROLES: RolesSource = { doc: "staff", collection: "members", rolesField: "jobs" };

const CAFE_SCHEMAS: DocumentSchemas = {
  menu: {
    read: "public",
    collections: {
      items: {
        kind: "keyed",
        write: { role: "manager" },
        preventRemoveWhen: [
          {
            doc: "orders",
            collection: "items",
            forEach: "lines",
            keyField: "itemId",
            where: { status: ["placed", "being-made", "ready"] },
            message: 'Cannot remove "{name}" while {count} open order(s) use it',
          },
          {
            doc: "supplies",
            collection: "items",
            keyField: "itemId",
            where: { status: "ordered" },
            message: 'Cannot remove "{name}" while {count} undelivered supply order(s) use it',
          },
        ],
        fields: {
          name: { type: "string", required: true, nonEmpty: true },
          price: { type: "number", required: true, min: 0 },
          stock: { type: "number", required: true, integer: true, min: 0 },
          status: {
            type: "string",
            enum: ["active", "retired"],
            moves: [
              { from: "active", to: "retired", by: { role: "manager" } },
              { from: "retired", to: "active", by: { role: "manager" } },
            ],
          },
        },
      },
    },
  },
  orders: {
    read: { any: [{ role: "till" }, { role: "kitchen" }, "holder"] },
    collections: {
      items: {
        kind: "keyed",
        capabilityField: "code",
        add: { role: "till" },
        allowRemove: false,
        readItem: { any: [{ role: "till" }, { role: "kitchen" }, "holder"] },
        fields: {
          number: { type: "number", required: true, integer: true, fill: { kind: "sequence", start: 1 } },
          code: { type: "string", required: true, fill: { kind: "secret" } },
          placedBy: { type: "string", required: true, fill: { kind: "actor" } },
          customer: { type: "string", required: true, nonEmpty: true, immutable: "customer name cannot change" },
          status: {
            type: "string",
            required: true,
            enum: ["placed", "being-made", "ready", "cancelled"],
            fill: { kind: "initial", value: "placed" },
            moves: [
              { from: "placed", to: "being-made", by: { role: "kitchen" } },
              { from: "being-made", to: "ready", by: { role: "kitchen" }, stampField: "closedSeq" },
              { from: "placed", to: "cancelled", by: { any: [{ role: "till" }, "holder"] }, stampField: "closedSeq" },
            ],
            invalidMoveMessage: "that isn't a move you can make",
          },
          closedSeq: { type: "number", integer: true, min: 0, fill: { kind: "initial", value: 0 } },
          total: {
            type: "number",
            required: true,
            min: 0,
            fill: { kind: "sum", arrayField: "lines", itemField: "lineTotal" },
            fillMessage: "total is the server's to fill",
          },
        },
        nested: {
          lines: {
            required: true,
            minItems: 1,
            immutable: "an order's lines are set when it's placed",
            fields: {
              itemId: {
                type: "string",
                required: true,
                nonEmpty: true,
                ref: {
                  doc: "menu",
                  collection: "items",
                  where: { status: { not: "retired" } },
                  missingMessage: 'Unknown item "{value}"',
                  message: '"{name}" is no longer on the menu',
                },
              },
              qty: { type: "number", required: true, integer: true, min: 1 },
              unitPrice: {
                type: "number",
                required: true,
                fill: { kind: "copy", fromDoc: "menu", fromCollection: "items", keyField: "itemId", fromField: "price" },
              },
              lineTotal: {
                type: "number",
                required: true,
                fill: { kind: "product", leftField: "unitPrice", rightField: "qty" },
              },
            },
          },
        },
        effects: [
          {
            on: "add",
            forEach: "lines",
            targetDoc: "menu",
            targetCollection: "items",
            keyField: "itemId",
            targetField: "stock",
            delta: { field: "qty", sign: -1 },
            min: 0,
            message: "Only {current} of {name} left: not enough for {need}.",
          },
          {
            on: "move",
            from: "placed",
            to: "cancelled",
            forEach: "lines",
            targetDoc: "menu",
            targetCollection: "items",
            keyField: "itemId",
            targetField: "stock",
            delta: { field: "qty", sign: 1 },
          },
        ],
      },
    },
  },
  supplies: {
    read: { any: [{ role: "buyer" }, { role: "supplier" }] },
    collections: {
      items: {
        kind: "keyed",
        add: { role: "buyer" },
        readItem: { any: [{ party: "buyer" }, { party: "supplier" }] },
        fields: {
          itemId: {
            type: "string",
            required: true,
            immutable: true,
            ref: { doc: "menu", collection: "items", missingMessage: 'Unknown item "{value}"' },
          },
          qty: { type: "number", required: true, integer: true, min: 1, immutable: true },
          buyer: { type: "string", required: true, fill: { kind: "actor" } },
          supplier: {
            type: "string",
            required: true,
            immutable: true,
            hasRole: { role: "supplier", message: "{name} isn't a supplier" },
          },
          terms: {
            type: "string",
            required: true,
            write: { party: "supplier" },
            editableWhen: { field: "status", equals: "ordered", message: "terms are locked once delivered" },
          },
          status: {
            type: "string",
            required: true,
            enum: ["ordered", "delivered"],
            fill: { kind: "initial", value: "ordered" },
            moves: [
              { from: "ordered", to: "delivered", by: { party: "supplier" } },
              { from: "delivered", to: "ordered", by: { party: "supplier" } },
            ],
          },
        },
        effects: [
          {
            on: "move",
            from: "ordered",
            to: "delivered",
            targetDoc: "menu",
            targetCollection: "items",
            keyField: "itemId",
            targetField: "stock",
            delta: { field: "qty", sign: 1 },
          },
          {
            on: "move",
            from: "delivered",
            to: "ordered",
            targetDoc: "menu",
            targetCollection: "items",
            keyField: "itemId",
            targetField: "stock",
            delta: { field: "qty", sign: -1 },
            min: 0,
            message: "The kitchen has {current} of {name}: not enough to take {need}.",
          },
        ],
      },
    },
  },
};

function makeSeedDocs() {
  return {
    staff: {
      members: {
        peter: { name: "Peter", jobs: ["manager", "buyer"] },
        nora: { name: "Nora", jobs: ["till"] },
        nick: { name: "Nick", jobs: ["supplier"] },
      },
    },
    menu: {
      items: {
        esp: { name: "Espresso", price: 3.5, stock: 3, status: "active" },
        cro: { name: "Croissant", price: 4, stock: 2, status: "active" },
      },
    },
    orders: { items: {} },
    supplies: { items: {} },
  };
}

describe("Pre-apply stateful rule engine and projected affordances", () => {
  test("fills sequence, secret, actor, copied prices, products, sums, and takes stock atomically", () => {
    expect(collectRuleDocs("orders", CAFE_SCHEMAS.orders)).toEqual(["menu", "orders"]);
    expect(collectRuleDocs("menu", CAFE_SCHEMAS.menu)).toEqual(["menu", "orders", "supplies"]);
    expect(collectRuleDocs("supplies", CAFE_SCHEMAS.supplies, CAFE_ROLES)).toEqual([
      "menu",
      "staff",
      "supplies",
    ]);
    const docs = makeSeedDocs();

    // Refuses caller-supplied server-filled field
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: CAFE_SCHEMAS.orders!,
        schemas: CAFE_SCHEMAS,
        docs,
        actor: nora,
        roles: new Set(["till"]),
        patch: [
          {
            op: "add",
            path: "/items/o1",
            value: { customer: "Ann", total: 1, lines: [{ itemId: "esp", qty: 1 }] },
          },
        ],
      }),
    ).toThrow("total is the server's to fill");

    // Aggregates duplicate lines for the same item before checking stock (2 + 2 = 4 > 3)
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: CAFE_SCHEMAS.orders!,
        schemas: CAFE_SCHEMAS,
        docs,
        actor: nora,
        roles: new Set(["till"]),
        patch: [
          {
            op: "add",
            path: "/items/o1",
            value: {
              customer: "Ann",
              lines: [
                { itemId: "esp", qty: 2 },
                { itemId: "esp", qty: 2 },
              ],
            },
          },
        ],
      }),
    ).toThrow("Only 3 of Espresso left: not enough for 4.");

    // Valid order fills all server fields and deducts stock across menu + orders
    const { updatedDocs } = evaluateSchemaPatch({
      docName: "orders",
      schema: CAFE_SCHEMAS.orders!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: nora,
      roles: new Set(["till"]),
      patch: [
        {
          op: "add",
          path: "/items/o1",
          value: { customer: "Ann", lines: [{ itemId: "esp", qty: 2 }, { itemId: "cro", qty: 1 }] },
        },
      ],
    });

    const o1 = (updatedDocs.orders as { items: Record<string, Record<string, unknown>> }).items.o1!;
    expect(o1.number).toBe(1);
    expect(typeof o1.code).toBe("string");
    expect((o1.code as string).length).toBeGreaterThan(16);
    expect(o1.placedBy).toBe("nora");
    expect(o1.status).toBe("placed");
    expect(o1.total).toBe(11);
    expect((updatedDocs.menu as { items: Record<string, { stock: number }> }).items.esp!.stock).toBe(1);
    expect((updatedDocs.menu as { items: Record<string, { stock: number }> }).items.cro!.stock).toBe(1);

    // Nested lines and immutable customer field cannot be edited after placement
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: CAFE_SCHEMAS.orders!,
        schemas: CAFE_SCHEMAS,
        docs: updatedDocs,
        actor: nora,
        roles: new Set(["till"]),
        patch: [{ op: "replace", path: "/items/o1/lines/0/qty", value: 9 }],
      }),
    ).toThrow("an order's lines are set when it's placed");

    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: CAFE_SCHEMAS.orders!,
        schemas: CAFE_SCHEMAS,
        docs: updatedDocs,
        actor: nora,
        roles: new Set(["till"]),
        patch: [{ op: "replace", path: "/items/o1/customer", value: "Bob" }],
      }),
    ).toThrow("customer name cannot change");

    // Holder cancels placed order -> stamps closedSeq and restores stock
    const annHolder: Actor = {
      memberId: "holder:orders:o1",
      isBdfl: false,
      isAgent: false,
      tokenHash: hashToken(o1.code as string),
      capability: { doc: "orders", collection: "items", itemId: "o1", code: o1.code as string },
    };

    // Invalid jump placed -> ready is refused
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: CAFE_SCHEMAS.orders!,
        schemas: CAFE_SCHEMAS,
        docs: updatedDocs,
        actor: nora,
        roles: new Set(["kitchen"]),
        patch: [{ op: "replace", path: "/items/o1/status", value: "ready" }],
      }),
    ).toThrow("that isn't a move you can make");

    const cancelled = evaluateSchemaPatch({
      docName: "orders",
      schema: CAFE_SCHEMAS.orders!,
      schemas: CAFE_SCHEMAS,
      docs: updatedDocs,
      actor: annHolder,
      patch: [{ op: "replace", path: "/items/o1/status", value: "cancelled" }],
    });
    const o1After = (cancelled.updatedDocs.orders as { items: Record<string, Record<string, unknown>> }).items.o1!;
    expect(o1After.status).toBe("cancelled");
    expect(o1After.closedSeq).toBe(1);
    expect((cancelled.updatedDocs.menu as { items: Record<string, { stock: number }> }).items.esp!.stock).toBe(3);
  });

  test("enforces strict party rules, editableWhen, delivery stock, and reversal stock check", () => {
    const docs = makeSeedDocs();

    // Peter (BDFL + buyer) places supply order with Nick
    const placed = evaluateSchemaPatch({
      docName: "supplies",
      schema: CAFE_SCHEMAS.supplies!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: peter,
      roles: new Set(["manager", "buyer"]),
      rolesSource: CAFE_ROLES,
      patch: [
        { op: "add", path: "/items/s1", value: { itemId: "cro", qty: 20, supplier: "nick", terms: "Net 14" } },
      ],
    });

    // Even as BDFL, Peter CANNOT change Nick's terms or mark Nick's delivery delivered
    expect(() =>
      evaluateSchemaPatch({
        docName: "supplies",
        schema: CAFE_SCHEMAS.supplies!,
        schemas: CAFE_SCHEMAS,
        docs: { ...docs, ...placed.updatedDocs },
        actor: peter,
        roles: new Set(["manager", "buyer"]),
        rolesSource: CAFE_ROLES,
        patch: [{ op: "replace", path: "/items/s1/terms", value: "Free" }],
      }),
    ).toThrow(/Write access denied/);

    expect(() =>
      evaluateSchemaPatch({
        docName: "supplies",
        schema: CAFE_SCHEMAS.supplies!,
        schemas: CAFE_SCHEMAS,
        docs: { ...docs, ...placed.updatedDocs },
        actor: peter,
        roles: new Set(["manager", "buyer"]),
        rolesSource: CAFE_ROLES,
        patch: [{ op: "replace", path: "/items/s1/status", value: "delivered" }],
      }),
    ).toThrow(/Write access denied/);

    // Nick CAN update terms while ordered, then mark delivered (stock 2 -> 22)
    const termsUpdated = evaluateSchemaPatch({
      docName: "supplies",
      schema: CAFE_SCHEMAS.supplies!,
      schemas: CAFE_SCHEMAS,
      docs: { ...docs, ...placed.updatedDocs },
      actor: nick,
      roles: new Set(["supplier"]),
      rolesSource: CAFE_ROLES,
      patch: [{ op: "replace", path: "/items/s1/terms", value: "Net 30" }],
    });
    const delivered = evaluateSchemaPatch({
      docName: "supplies",
      schema: CAFE_SCHEMAS.supplies!,
      schemas: CAFE_SCHEMAS,
      docs: { ...docs, ...termsUpdated.updatedDocs },
      actor: nick,
      roles: new Set(["supplier"]),
      rolesSource: CAFE_ROLES,
      patch: [{ op: "replace", path: "/items/s1/status", value: "delivered" }],
    });
    expect((delivered.updatedDocs.menu as { items: Record<string, { stock: number }> }).items.cro!.stock).toBe(22);

    // Once delivered, editableWhen locks terms even for Nick
    expect(() =>
      evaluateSchemaPatch({
        docName: "supplies",
        schema: CAFE_SCHEMAS.supplies!,
        schemas: CAFE_SCHEMAS,
        docs: { ...docs, ...delivered.updatedDocs },
        actor: nick,
        roles: new Set(["supplier"]),
        rolesSource: CAFE_ROLES,
        patch: [{ op: "replace", path: "/items/s1/terms", value: "Net 7" }],
      }),
    ).toThrow("terms are locked once delivered");

    // Kitchen sells 3 croissants (22 -> 19); Nick tries to undo delivery of 20 -> refused!
    const afterSales = structuredClone({ ...docs, ...delivered.updatedDocs });
    (afterSales.menu as { items: Record<string, { stock: number }> }).items.cro!.stock = 19;
    expect(() =>
      evaluateSchemaPatch({
        docName: "supplies",
        schema: CAFE_SCHEMAS.supplies!,
        schemas: CAFE_SCHEMAS,
        docs: afterSales,
        actor: nick,
        roles: new Set(["supplier"]),
        rolesSource: CAFE_ROLES,
        patch: [{ op: "replace", path: "/items/s1/status", value: "ordered" }],
      }),
    ).toThrow("The kitchen has 19 of Croissant: not enough to take 20.");
  });

  test("Story: removing a menu item is refused while open orders or undelivered supplies use it, and stock is never stranded", () => {
    let docs: Record<string, unknown> = makeSeedDocs();

    // 1. Nora places Ann's order for 1 croissant (stock 2 -> 1)
    const placed = evaluateSchemaPatch({
      docName: "orders",
      schema: CAFE_SCHEMAS.orders!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: nora,
      roles: new Set(["till"]),
      patch: [{ op: "add", path: "/items/a", value: { customer: "Ann", lines: [{ itemId: "cro", qty: 1 }] } }],
    });
    docs = { ...docs, ...placed.updatedDocs };

    // Affordance immediately marks croissant canRemove=false for Peter, while espresso is canRemove=true
    const menuView = projectDocumentForActor(
      "menu",
      CAFE_SCHEMAS.menu,
      docs.menu,
      peter,
      new Set(["manager"]),
      docs,
    ) as { items: Record<string, { canRemove: boolean }> };
    expect(menuView.items.cro!.canRemove).toBe(false);
    expect(menuView.items.esp!.canRemove).toBe(true);

    // 2. Peter tries to remove croissants from menu -> refused in plain words
    expect(() =>
      evaluateSchemaPatch({
        docName: "menu",
        schema: CAFE_SCHEMAS.menu!,
        schemas: CAFE_SCHEMAS,
        docs,
        actor: peter,
        roles: new Set(["manager"]),
        patch: [{ op: "remove", path: "/items/cro" }],
      }),
    ).toThrow('Cannot remove "Croissant" while 1 open order(s) use it');

    // 3. Nora cancels Ann's order -> stock cleanly returns 1 -> 2
    const cancelled = evaluateSchemaPatch({
      docName: "orders",
      schema: CAFE_SCHEMAS.orders!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: nora,
      roles: new Set(["till"]),
      patch: [{ op: "replace", path: "/items/a/status", value: "cancelled" }],
    });
    docs = { ...docs, ...cancelled.updatedDocs };
    expect((docs.menu as { items: Record<string, { stock: number }> }).items.cro!.stock).toBe(2);

    // 4. An undelivered supply also blocks removal, until delivered
    const orderedSupply = evaluateSchemaPatch({
      docName: "supplies",
      schema: CAFE_SCHEMAS.supplies!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: peter,
      roles: new Set(["buyer"]),
      rolesSource: CAFE_ROLES,
      patch: [{ op: "add", path: "/items/s1", value: { itemId: "cro", qty: 5, supplier: "nick", terms: "Net 7" } }],
    });
    docs = { ...docs, ...orderedSupply.updatedDocs };

    expect(() =>
      evaluateSchemaPatch({
        docName: "menu",
        schema: CAFE_SCHEMAS.menu!,
        schemas: CAFE_SCHEMAS,
        docs,
        actor: peter,
        roles: new Set(["manager"]),
        patch: [{ op: "remove", path: "/items/cro" }],
      }),
    ).toThrow('Cannot remove "Croissant" while 1 undelivered supply order(s) use it');

    // Once delivered, no open orders or undelivered supplies reference croissant -> removal succeeds
    const deliveredSupply = evaluateSchemaPatch({
      docName: "supplies",
      schema: CAFE_SCHEMAS.supplies!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: nick,
      roles: new Set(["supplier"]),
      rolesSource: CAFE_ROLES,
      patch: [{ op: "replace", path: "/items/s1/status", value: "delivered" }],
    });
    docs = { ...docs, ...deliveredSupply.updatedDocs };

    const menuViewAfter = projectDocumentForActor(
      "menu",
      CAFE_SCHEMAS.menu,
      docs.menu,
      peter,
      new Set(["manager"]),
      docs,
    ) as { items: Record<string, { canRemove: boolean }> };
    expect(menuViewAfter.items.cro!.canRemove).toBe(true);

    const removed = evaluateSchemaPatch({
      docName: "menu",
      schema: CAFE_SCHEMAS.menu!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: peter,
      roles: new Set(["manager"]),
      patch: [{ op: "remove", path: "/items/cro" }],
    });
    expect((removed.updatedDocs.menu as { items: Record<string, unknown> }).items.cro).toBeUndefined();
  });

  test("Story: retiring a menu item via ref+where blocks new orders while existing orders still cancel cleanly", () => {
    let docs: Record<string, unknown> = makeSeedDocs();

    // 1. Nora places Ann's order for 1 croissant (stock 2 -> 1)
    const placed = evaluateSchemaPatch({
      docName: "orders",
      schema: CAFE_SCHEMAS.orders!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: nora,
      roles: new Set(["till"]),
      patch: [{ op: "add", path: "/items/a", value: { customer: "Ann", lines: [{ itemId: "cro", qty: 1 }] } }],
    });
    docs = { ...docs, ...placed.updatedDocs };

    // 2. Peter retires croissant instead of deleting it
    const retired = evaluateSchemaPatch({
      docName: "menu",
      schema: CAFE_SCHEMAS.menu!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: peter,
      roles: new Set(["manager"]),
      patch: [{ op: "replace", path: "/items/cro/status", value: "retired" }],
    });
    docs = { ...docs, ...retired.updatedDocs };

    // 3. New order for retired croissant is refused in plain words
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: CAFE_SCHEMAS.orders!,
        schemas: CAFE_SCHEMAS,
        docs,
        actor: nora,
        roles: new Set(["till"]),
        patch: [{ op: "add", path: "/items/b", value: { customer: "Bob", lines: [{ itemId: "cro", qty: 1 }] } }],
      }),
    ).toThrow('"Croissant" is no longer on the menu');

    // 4. Ann's existing open order still cancels cleanly and returns stock 1 -> 2
    const cancelled = evaluateSchemaPatch({
      docName: "orders",
      schema: CAFE_SCHEMAS.orders!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: nora,
      roles: new Set(["till"]),
      patch: [{ op: "replace", path: "/items/a/status", value: "cancelled" }],
    });
    expect((cancelled.updatedDocs.menu as { items: Record<string, { stock: number }> }).items.cro!.stock).toBe(2);
  });

  test("Story: buyer cannot order supplies from Nora (no supplier role) and can order from Nick", () => {
    const docs = makeSeedDocs();

    // Peter tries to add a supply with Nora as supplier -> refused with Nora's name
    expect(() =>
      evaluateSchemaPatch({
        docName: "supplies",
        schema: CAFE_SCHEMAS.supplies!,
        schemas: CAFE_SCHEMAS,
        docs,
        actor: peter,
        roles: new Set(["buyer"]),
        rolesSource: CAFE_ROLES,
        patch: [
          { op: "add", path: "/items/s1", value: { itemId: "cro", qty: 10, supplier: "nora", terms: "Net 7" } },
        ],
      }),
    ).toThrow("Nora isn't a supplier");

    // Unknown member id is also refused
    expect(() =>
      evaluateSchemaPatch({
        docName: "supplies",
        schema: CAFE_SCHEMAS.supplies!,
        schemas: CAFE_SCHEMAS,
        docs,
        actor: peter,
        roles: new Set(["buyer"]),
        rolesSource: CAFE_ROLES,
        patch: [
          { op: "add", path: "/items/s1", value: { itemId: "cro", qty: 10, supplier: "stranger", terms: "Net 7" } },
        ],
      }),
    ).toThrow("stranger isn't a supplier");

    // Peter CAN order from Nick (who holds the supplier role)
    const ok = evaluateSchemaPatch({
      docName: "supplies",
      schema: CAFE_SCHEMAS.supplies!,
      schemas: CAFE_SCHEMAS,
      docs,
      actor: peter,
      roles: new Set(["buyer"]),
      rolesSource: CAFE_ROLES,
      patch: [
        { op: "add", path: "/items/s1", value: { itemId: "cro", qty: 10, supplier: "nick", terms: "Net 7" } },
      ],
    });
    const s1 = (ok.updatedDocs.supplies as { items: Record<string, Record<string, unknown>> }).items.s1!;
    expect(s1.supplier).toBe("nick");
    expect(s1.buyer).toBe("peter");
  });

  test("projects viewer-specific rows and UI affordances (allowedMoves, editableFields, canAddItems)", () => {
    const suppliesDoc = {
      items: {
        s1: { itemId: "cro", qty: 10, buyer: "peter", supplier: "nick", terms: "Net 14", status: "ordered" },
        s2: { itemId: "esp", qty: 5, buyer: "nora", supplier: "nick", terms: "Net 7", status: "delivered" },
      },
    };

    // Peter sees only s1 (not Nora's s2), canAddItems=true, allowedMoves="", editableFields=""
    const forPeter = projectDocumentForActor(
      "supplies",
      CAFE_SCHEMAS.supplies,
      suppliesDoc,
      peter,
      new Set(["buyer"]),
    ) as { canAddItems: boolean; items: Record<string, Record<string, unknown>> };
    expect(forPeter.canAddItems).toBe(true);
    expect(Object.keys(forPeter.items)).toEqual(["s1"]);
    expect(forPeter.items.s1!.allowedMoves).toBe("");
    expect(forPeter.items.s1!.editableFields).toBe("");

    // Nick sees both s1 and s2; s1 (ordered) has allowedMoves="delivered" & editableFields="terms";
    // s2 (delivered) has allowedMoves="ordered" & editableFields=""
    const forNick = projectDocumentForActor(
      "supplies",
      CAFE_SCHEMAS.supplies,
      suppliesDoc,
      nick,
      new Set(["supplier"]),
    ) as { canAddItems: boolean; items: Record<string, Record<string, unknown>> };
    expect(forNick.canAddItems).toBe(false);
    expect(Object.keys(forNick.items).sort()).toEqual(["s1", "s2"]);
    expect(forNick.items.s1!.allowedMoves).toBe("delivered");
    expect(forNick.items.s1!.editableFields).toBe("terms");
    expect(forNick.items.s2!.allowedMoves).toBe("ordered");
    expect(forNick.items.s2!.editableFields).toBe("");
  });
});
