import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashToken, type Actor } from "./auth.ts";
import { evaluateSchemaPatch, projectDocumentForActor } from "./rules-eval.ts";
import { validateSchemas, type DocumentSchemas } from "./schema.ts";
import { createAppServer } from "./server.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof createAppServer>> = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true);
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function actor(memberId: string, isBdfl = false): Actor {
  return { memberId, isBdfl, isAgent: false, tokenHash: hashToken(`tok-${memberId}`) };
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-rules-"));
  tempDirs.push(dir);
  return dir;
}

describe("Track 2 (#58): unified editableWhen, recomputed fills, on:'remove' effects, and truthful affordances", () => {
  test("supports WhereFilter in editableWhen and reflects it in editableFields", () => {
    const schemas: DocumentSchemas = {
      quotes: {
        read: "all",
        write: "all",
        affordances: true,
        collections: {
          items: {
            kind: "keyed",
            fields: {
              title: { type: "string", required: true },
              status: { type: "string", enum: ["draft", "sent"], fill: { kind: "initial", value: "draft" } },
              locked: { type: "boolean", fill: { kind: "initial", value: false } },
              notes: {
                type: "string",
                editableWhen: {
                  where: { status: "draft", locked: { not: true } },
                  message: "notes can only change on unlocked drafts",
                },
              },
            },
          },
        },
      },
    };
    validateSchemas(schemas);

    const peter = actor("peter", true);
    const docs = {
      quotes: {
        items: {
          q1: { title: "Open draft", status: "draft", locked: false, notes: "v1" },
          q2: { title: "Locked draft", status: "draft", locked: true, notes: "v1" },
          q3: { title: "Sent quote", status: "sent", locked: false, notes: "v1" },
        },
      },
    };

    // Allowed on q1 (draft & not locked)
    const ok = evaluateSchemaPatch({
      docName: "quotes",
      schema: schemas.quotes!,
      schemas,
      docs,
      actor: peter,
      patch: [{ op: "replace", path: "/items/q1/notes", value: "v2" }],
    });
    expect((ok.updatedDocs.quotes as { items: Record<string, { notes: string }> }).items.q1!.notes).toBe("v2");

    // Refused on q2 (locked: true) and q3 (status: sent)
    for (const id of ["q2", "q3"]) {
      expect(() =>
        evaluateSchemaPatch({
          docName: "quotes",
          schema: schemas.quotes!,
          schemas,
          docs,
          actor: peter,
          patch: [{ op: "replace", path: `/items/${id}/notes`, value: "nope" }],
        }),
      ).toThrow("notes can only change on unlocked drafts");
    }

    // Affordances match truth: only q1 includes "notes" alongside "title"
    const projected = projectDocumentForActor("quotes", schemas.quotes, docs.quotes, peter) as {
      items: Record<string, { editableFields: string }>;
    };
    expect(projected.items.q1!.editableFields).toBe("title,notes");
    expect(projected.items.q2!.editableFields).toBe("title");
    expect(projected.items.q3!.editableFields).toBe("title");
  });

  test("recomputes product and sum fills on field edits and nested array edits while keeping computed fields server-only", () => {
    const schemas: DocumentSchemas = {
      catalog: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            fields: {
              name: { type: "string", required: true },
              price: { type: "number", required: true, min: 0 },
            },
          },
        },
      },
      carts: {
        read: "all",
        write: "all",
        fields: {
          unitRate: { type: "number", min: 0 },
          hours: { type: "number", min: 0 },
          billable: { type: "number", fill: { kind: "product", leftField: "unitRate", rightField: "hours" } },
        },
        collections: {
          items: {
            kind: "keyed",
            fields: {
              qty: { type: "number", required: true, min: 1 },
              unitPrice: { type: "number", required: true, min: 0 },
              subtotal: { type: "number", fill: { kind: "product", leftField: "qty", rightField: "unitPrice" } },
              basketTotal: { type: "number", fill: { kind: "sum", arrayField: "lines", itemField: "lineTotal" } },
            },
            nested: {
              lines: {
                fields: {
                  itemId: { type: "string", required: true },
                  qty: { type: "number", required: true, min: 1 },
                  unitPrice: {
                    type: "number",
                    fill: {
                      kind: "copy",
                      fromDoc: "catalog",
                      fromCollection: "items",
                      keyField: "itemId",
                      fromField: "price",
                    },
                  },
                  lineTotal: { type: "number", fill: { kind: "product", leftField: "qty", rightField: "unitPrice" } },
                },
              },
            },
          },
        },
      },
    };
    validateSchemas(schemas);

    let docs: Record<string, unknown> = {
      catalog: {
        items: {
          esp: { name: "Espresso", price: 3.5 },
          cro: { name: "Croissant", price: 4.0 },
        },
      },
      carts: {
        unitRate: 50,
        hours: 2,
        billable: 100,
        items: {},
      },
    };

    // 1. Add cart item -> fills subtotal, nested unitPrice/lineTotal, and basketTotal
    const added = evaluateSchemaPatch({
      docName: "carts",
      schema: schemas.carts!,
      schemas,
      docs,
      patch: [
        {
          op: "add",
          path: "/items/c1",
          value: { qty: 2, unitPrice: 12.5, lines: [{ itemId: "esp", qty: 2 }] },
        },
      ],
    });
    docs = { ...docs, ...added.updatedDocs };
    const c1 = (docs.carts as { items: Record<string, Record<string, unknown>> }).items.c1!;
    expect(c1.subtotal).toBe(25);
    expect(c1.basketTotal).toBe(7);

    // 2. Editing qty recomputes subtotal automatically
    const editedQty = evaluateSchemaPatch({
      docName: "carts",
      schema: schemas.carts!,
      schemas,
      docs,
      patch: [{ op: "replace", path: "/items/c1/qty", value: 4 }],
    });
    docs = { ...docs, ...editedQty.updatedDocs };
    expect((docs.carts as { items: Record<string, { subtotal: number }> }).items.c1!.subtotal).toBe(50);

    // 3. Replacing nested lines array fills unitPrice/lineTotal and recomputes basketTotal
    const editedLines = evaluateSchemaPatch({
      docName: "carts",
      schema: schemas.carts!,
      schemas,
      docs,
      patch: [
        {
          op: "replace",
          path: "/items/c1/lines",
          value: [
            { itemId: "esp", qty: 1 },
            { itemId: "cro", qty: 3 },
          ],
        },
      ],
    });
    docs = { ...docs, ...editedLines.updatedDocs };
    const c1AfterLines = (docs.carts as { items: Record<string, Record<string, unknown>> }).items.c1!;
    expect(c1AfterLines.basketTotal).toBe(15.5);
    expect((c1AfterLines.lines as Array<Record<string, unknown>>)[1]).toEqual({
      itemId: "cro",
      qty: 3,
      unitPrice: 4,
      lineTotal: 12,
    });

    // 4. Editing top-level hours recomputes top-level billable
    const editedHours = evaluateSchemaPatch({
      docName: "carts",
      schema: schemas.carts!,
      schemas,
      docs,
      patch: [{ op: "replace", path: "/hours", value: 3.5 }],
    });
    expect((editedHours.updatedDocs.carts as { billable: number }).billable).toBe(175);

    // 5. Direct client edit to computed fields is refused
    expect(() =>
      evaluateSchemaPatch({
        docName: "carts",
        schema: schemas.carts!,
        schemas,
        docs,
        patch: [{ op: "replace", path: "/items/c1/subtotal", value: 999 }],
      }),
    ).toThrow("subtotal is the server's to fill");
    expect(() =>
      evaluateSchemaPatch({
        docName: "carts",
        schema: schemas.carts!,
        schemas,
        docs,
        patch: [{ op: "replace", path: "/billable", value: 0 }],
      }),
    ).toThrow("billable is the server's to fill");
  });

  test("applies NumericEffect on:'remove' with optional where filter, enforces min:0, and reflects bounds in canRemove & allowedMoves", () => {
    const schemas: DocumentSchemas = {
      menu: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            fields: {
              name: { type: "string", required: true },
              stock: { type: "number", required: true, min: 0 },
            },
          },
        },
      },
      supplies: {
        read: "all",
        write: "all",
        affordances: true,
        collections: {
          items: {
            kind: "keyed",
            fields: {
              itemId: { type: "string", required: true },
              qty: { type: "number", required: true, min: 1 },
              status: {
                type: "string",
                enum: ["ordered", "delivered"],
                fill: { kind: "initial", value: "ordered" },
                moves: [
                  { from: "ordered", to: "delivered", by: "all" },
                  { from: "delivered", to: "ordered", by: "all" },
                ],
              },
            },
            effects: [
              {
                on: "move",
                statusField: "status",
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
                statusField: "status",
                from: "delivered",
                to: "ordered",
                targetDoc: "menu",
                targetCollection: "items",
                keyField: "itemId",
                targetField: "stock",
                delta: { field: "qty", sign: -1 },
                min: 0,
                message: "Cannot reverse delivery: stock already used",
              },
              {
                on: "remove",
                where: { status: "delivered" },
                targetDoc: "menu",
                targetCollection: "items",
                keyField: "itemId",
                targetField: "stock",
                delta: { field: "qty", sign: -1 },
                min: 0,
                message: "Cannot delete delivered supply: stock already used",
              },
            ],
          },
        },
      },
    };
    validateSchemas(schemas);

    const peter = actor("peter", true);
    let docs: Record<string, unknown> = {
      menu: { items: { cro: { name: "Croissant", stock: 22 } } },
      supplies: {
        items: {
          s1: { itemId: "cro", qty: 20, status: "delivered" },
          s2: { itemId: "cro", qty: 10, status: "ordered" },
        },
      },
    };

    // With stock=22 >= 20: s1 can reverse ("ordered") and canRemove=true; s2 can move to "delivered" and canRemove=true
    const projPlenty = projectDocumentForActor("supplies", schemas.supplies, docs.supplies, peter, undefined, docs) as {
      items: Record<string, { allowedMoves: string; canRemove: boolean }>;
    };
    expect(projPlenty.items.s1!.allowedMoves).toBe("ordered");
    expect(projPlenty.items.s1!.canRemove).toBe(true);
    expect(projPlenty.items.s2!.allowedMoves).toBe("delivered");
    expect(projPlenty.items.s2!.canRemove).toBe(true);

    // Removing ordered s2 does NOT touch menu stock (where: { status: "delivered" } doesn't match)
    const removedOrdered = evaluateSchemaPatch({
      docName: "supplies",
      schema: schemas.supplies!,
      schemas,
      docs,
      actor: peter,
      patch: [{ op: "remove", path: "/items/s2" }],
    });
    expect(removedOrdered.updatedDocs.menu).toBeUndefined();

    // Kitchen uses 3 croissants: stock drops 22 -> 19 (< 20 delivered by s1)
    docs = {
      ...docs,
      menu: { items: { cro: { name: "Croissant", stock: 19 } } },
    };

    // Truthful affordances: s1 CANNOT reverse ("") AND CANNOT be removed (false)!
    const projShort = projectDocumentForActor("supplies", schemas.supplies, docs.supplies, peter, undefined, docs) as {
      items: Record<string, { allowedMoves: string; canRemove: boolean }>;
    };
    expect(projShort.items.s1!.allowedMoves).toBe("");
    expect(projShort.items.s1!.canRemove).toBe(false);

    // Attempting to remove delivered s1 is refused with clear message
    expect(() =>
      evaluateSchemaPatch({
        docName: "supplies",
        schema: schemas.supplies!,
        schemas,
        docs,
        actor: peter,
        patch: [{ op: "remove", path: "/items/s1" }],
      }),
    ).toThrow("Cannot delete delivered supply: stock already used");

    // Restock to 25 -> removing delivered s1 succeeds and deducts 20 -> stock becomes 5
    docs = {
      ...docs,
      menu: { items: { cro: { name: "Croissant", stock: 25 } } },
    };
    const removedDelivered = evaluateSchemaPatch({
      docName: "supplies",
      schema: schemas.supplies!,
      schemas,
      docs,
      actor: peter,
      patch: [{ op: "remove", path: "/items/s1" }],
    });
    expect((removedDelivered.updatedDocs.menu as { items: Record<string, { stock: number }> }).items.cro!.stock).toBe(5);
    expect((removedDelivered.updatedDocs.supplies as { items: Record<string, unknown> }).items.s1).toBeUndefined();
  });

  test("Story: live /ws pushes updated allowedMoves and canRemove on supplies when menu stock drops", async () => {
    const dir = makeTempDir();
    const ROOT = "root-rules-ws-test";
    const schemas: DocumentSchemas = {
      workspace: { read: "all", write: "bdfl", fields: { title: { type: "string" } } },
      menu: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            fields: {
              name: { type: "string", required: true },
              stock: { type: "number", required: true, min: 0 },
            },
          },
        },
      },
      supplies: {
        read: "all",
        write: "all",
        affordances: true,
        collections: {
          items: {
            kind: "keyed",
            fields: {
              itemId: { type: "string", required: true },
              qty: { type: "number", required: true, min: 1 },
              status: {
                type: "string",
                enum: ["ordered", "delivered"],
                moves: [
                  { from: "ordered", to: "delivered", by: "all" },
                  { from: "delivered", to: "ordered", by: "all" },
                ],
              },
            },
            effects: [
              {
                on: "move",
                statusField: "status",
                from: "delivered",
                to: "ordered",
                targetDoc: "menu",
                targetCollection: "items",
                keyField: "itemId",
                targetField: "stock",
                delta: { field: "qty", sign: -1 },
                min: 0,
              },
              {
                on: "remove",
                where: { status: "delivered" },
                targetDoc: "menu",
                targetCollection: "items",
                keyField: "itemId",
                targetField: "stock",
                delta: { field: "qty", sign: -1 },
                min: 0,
              },
            ],
          },
        },
      },
    };

    writeFileSync(join(dir, "workspace.json"), JSON.stringify({ title: "Cafe" }));
    writeFileSync(join(dir, "menu.json"), JSON.stringify({ items: { cro: { name: "Croissant", stock: 20 } } }));
    writeFileSync(
      join(dir, "supplies.json"),
      JSON.stringify({ items: { s1: { itemId: "cro", qty: 20, status: "delivered" } } }),
    );

    const server = createAppServer({
      html: (await import("../app/index.html")).default,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken: ROOT,
      schemas,
    });
    servers.push(server);

    const baseUrl = server.url.toString().replace(/\/$/, "");
    const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws";
    const BunWs = WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket;

    const messages: Array<Record<string, unknown>> = [];
    const ws = new BunWs(wsUrl, {
      headers: { origin: server.url.origin, authorization: `Bearer ${ROOT}` },
    });

    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WS failed"));
    });
    ws.onmessage = (ev) => {
      messages.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    ws.send(JSON.stringify({ type: "subscribe", doc: "supplies" }));

    const waitFor = (pred: (m: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const hit = messages.find(pred);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), 2500);
        const prevHandler = ws.onmessage;
        ws.onmessage = (ev) => {
          prevHandler?.call(ws, ev);
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (pred(parsed)) {
            clearTimeout(timer);
            ws.onmessage = prevHandler;
            resolve(parsed);
          }
        };
      });

    // Initial subscribe delivers full replace patch with allowedMoves="ordered" and canRemove=true
    const init = await waitFor((m) => m.type === "patch" && m.doc === "supplies");
    const initDoc = (init.patch as Array<{ value: { items: Record<string, { allowedMoves: string; canRemove: boolean }> } }>)[0]!.value;
    expect(initDoc.items.s1!.allowedMoves).toBe("ordered");
    expect(initDoc.items.s1!.canRemove).toBe(true);

    // Drop menu stock from 20 -> 19 via MCP; live /ws must push affordance flips on supplies!
    messages.length = 0;
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ROOT}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: { doc: "menu", patch: [{ op: "replace", path: "/items/cro/stock", value: 19 }] },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);

    const patchMsg = await waitFor(
      (m) =>
        m.type === "patch" &&
        m.doc === "supplies" &&
        Array.isArray(m.patch) &&
        (m.patch as Array<{ op: string; path: string; value?: unknown }>).some(
          (op) => op.path === "/items/s1/allowedMoves" && op.value === "",
        ),
    );
    const ops = patchMsg.patch as Array<{ op: string; path: string; value?: unknown }>;
    expect(ops).toContainEqual({ op: "replace", path: "/items/s1/allowedMoves", value: "" });
    expect(ops).toContainEqual({ op: "replace", path: "/items/s1/canRemove", value: false });

    ws.close();
  });
});
