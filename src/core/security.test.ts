import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesAccessRule } from "./access.ts";
import { authorizeWrite, type Actor } from "./auth.ts";
import { parseCookie } from "./crypto.ts";
import { applyPatchToElement, type DomElementLike } from "./client/dom-patch.ts";
import { projectMembersForActor } from "./presence.ts";
import { validateSchemas } from "./schema.ts";
import { keyedMarkerAttr } from "./client/dom-attrs.ts";
import { applyPatch, VALID_DOC_NAME } from "./json-patch.ts";
import { evaluateSchemaPatch, projectDocumentForActor } from "./rules-eval.ts";
import type { DocumentSchemas } from "./schema-types.ts";
import { createAppServer } from "./server.ts";
import { renderDocumentsHtml } from "./ssr.ts";
import { JsonDocumentStore } from "./store.ts";

const tempDirs: string[] = [];
function makeDataDir(docs: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-sec-"));
  tempDirs.push(dir);
  for (const [name, data] of Object.entries(docs)) {
    writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  // Ensure Object.prototype is never polluted by any test
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

const SHELL_HTML = `<!doctype html><html><body><main data-doc="workspace"></main></body></html>`;

describe("Phase 1 Security (#70–#74)", () => {
  test("#70: blocks prototype pollution in JSON Patch pointers, payloads, and rule lookups", async () => {
    expect(() =>
      applyPatch({}, [{ op: "add", path: "/__proto__/polluted", value: true }]),
    ).toThrow(/Forbidden pointer segment/);
    expect(() =>
      applyPatch({}, [{ op: "add", path: "/constructor/prototype/polluted", value: true }]),
    ).toThrow(/Forbidden pointer segment/);
    expect(() =>
      applyPatch({}, [{ op: "add", path: "/prototype/polluted", value: true }]),
    ).toThrow(/Forbidden pointer segment/);
    expect(() =>
      applyPatch({ a: 1 }, [{ op: "copy", from: "/__proto__", path: "/a" }]),
    ).toThrow(/Forbidden pointer segment/);
    expect(() =>
      applyPatch({ a: 1 }, [{ op: "move", from: "/constructor", path: "/a" }]),
    ).toThrow(/Forbidden pointer segment/);

    // Payload with own __proto__ key via JSON.parse
    const evilPayload = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    expect(() =>
      applyPatch({}, [{ op: "add", path: "/nested", value: evilPayload }]),
    ).toThrow(/Forbidden property key/);

    // Inherited Object.prototype keys cannot be removed, replaced, or tested as own properties
    expect(() =>
      applyPatch({}, [{ op: "remove", path: "/toString" }]),
    ).toThrow(/does not exist/);
    expect(() =>
      applyPatch({}, [{ op: "replace", path: "/toString", value: "hacked" }]),
    ).toThrow(/does not exist/);
    expect(() =>
      applyPatch({}, [{ op: "test", path: "/toString", value: Object.prototype.toString }]),
    ).toThrow(/does not exist/);

    // store.create rejects forbidden keys
    const store = new JsonDocumentStore(makeDataDir());
    await expect(store.create("evil", evilPayload)).rejects.toThrow(/Forbidden property key/);

    // Rule engine rejects prototype keys in collection paths, refs, and copy fills
    const schemas: DocumentSchemas = {
      menu: {
        collections: {
          items: { kind: "keyed", fields: { name: { type: "string", required: true }, price: { type: "number", required: true } } },
        },
      },
      orders: {
        collections: {
          items: {
            kind: "keyed",
            fields: {
              menuId: { type: "string", required: true, ref: { doc: "menu", collection: "items" } },
              unitPrice: {
                type: "number",
                required: true,
                fill: { kind: "copy", fromDoc: "menu", fromCollection: "items", keyField: "menuId", fromField: "price" },
              },
            },
          },
        },
      },
    };
    const docs = { menu: { items: { m1: { name: "Bun", price: 3 } } }, orders: { items: {} } };
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "add", path: "/items/__proto__", value: { menuId: "m1" } }],
        docs,
        schemas,
      }),
    ).toThrow(/Forbidden pointer segment/);
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "add", path: "/items/o1", value: { menuId: "toString" } }],
        docs,
        schemas,
      }),
    ).toThrow(/Unknown menuId/);
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "add", path: "/items/o1", value: { menuId: "constructor" } }],
        docs,
        schemas,
      }),
    ).toThrow(/Unknown menuId/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("#71: blocks stored XSS via malicious keyed-slot attribute names during SSR", async () => {
    const evilSlot = 'foo"><script>alert(1)</script><div x="';
    expect(keyedMarkerAttr(evilSlot)).toBeNull();
    expect(keyedMarkerAttr("todoItems")).toBe("data-todo-items-keyed");

    const docs = {
      workspace: {
        title: "Safe",
        [evilSlot]: { k1: { label: "Hello" } },
      },
    };
    const res = renderDocumentsHtml(
      new Response(SHELL_HTML, { headers: { "content-type": "text/html" } }),
      docs,
      () => 1,
      "workspace",
    );
    const html = await res.text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("alert(1)</script>");
    expect(html).toContain('title="Safe"');
  });

  test("#72: rejects mixed-case document names across store, routes, MCP, and boot scan", async () => {
    expect(VALID_DOC_NAME.test("members")).toBe(true);
    expect(VALID_DOC_NAME.test("Members")).toBe(false);
    expect(VALID_DOC_NAME.test("MEMBERS")).toBe(false);
    expect(VALID_DOC_NAME.test("Welcome")).toBe(false);

    // Boot rejects pre-existing mixed-case .json file in dataDir
    const mixedDir = makeDataDir({ workspace: { title: "Hi" } });
    writeFileSync(join(mixedDir, "MixedCase.json"), '{"a":1}\n');
    expect(() => new JsonDocumentStore(mixedDir)).toThrow(/Mixed-case document file/);

    // Live server rejects /p/Members and MCP get_document("Members")
    const dir = makeDataDir({ workspace: { title: "Hi" } });
    const server = createAppServer({
      html: SHELL_HTML,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken: "root-secret",
    });
    try {
      const pageRes = await fetch(new URL("/p/Members", server.url));
      expect(pageRes.status).toBe(404);

      const mcpRes = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer root-secret" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_document", arguments: { doc: "Members" } },
        }),
      });
      const rpc = (await mcpRes.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      expect(rpc.result?.isError).toBe(true);
    } finally {
      void server.stop(true);
    }
  });

  test("#73: enforces same-origin CSRF checks and Content-Type: application/json on /mcp", async () => {
    const dir = makeDataDir({ workspace: { title: "Hi" } });
    const server = createAppServer({
      html: SHELL_HTML,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken: "root-secret",
    });
    try {
      const initBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });

      // Cross-origin POST -> 403
      const evilPost = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example.com",
          authorization: "Bearer root-secret",
        },
        body: initBody,
      });
      expect(evilPost.status).toBe(403);

      // Origin: null -> 403
      const nullOrigin = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "null",
          authorization: "Bearer root-secret",
        },
        body: initBody,
      });
      expect(nullOrigin.status).toBe(403);

      // Cross-origin GET & DELETE -> 403
      const evilGet = await fetch(new URL("/mcp", server.url), {
        method: "GET",
        headers: { origin: "https://evil.example.com", authorization: "Bearer root-secret" },
      });
      expect(evilGet.status).toBe(403);

      const evilDelete = await fetch(new URL("/mcp", server.url), {
        method: "DELETE",
        headers: { origin: "https://evil.example.com", authorization: "Bearer root-secret" },
      });
      expect(evilDelete.status).toBe(403);

      // text/plain POST -> 415
      const textPlain = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          authorization: "Bearer root-secret",
        },
        body: initBody,
      });
      expect(textPlain.status).toBe(415);

      // Same-origin application/json; charset=utf-8 -> 200
      const goodSameOrigin = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          origin: server.url.origin,
          authorization: "Bearer root-secret",
        },
        body: initBody,
      });
      expect(goodSameOrigin.status).toBe(200);

      // Non-browser (no Origin) application/json -> 200
      const goodNoOrigin = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer root-secret",
        },
        body: initBody,
      });
      expect(goodNoOrigin.status).toBe(200);
    } finally {
      void server.stop(true);
    }
  });

  test("#74: default-denies capability holders outside their matched item on reads and writes", () => {
    const capActor: Actor = {
      memberId: "holder:orders:o1",
      isBdfl: false,
      isAgent: false,
      tokenHash: "h",
      capability: { doc: "orders", collection: "items", itemId: "o1", code: "secret-o1" },
    };
    const memberActor: Actor = {
      memberId: "alice",
      isBdfl: false,
      isAgent: false,
      tokenHash: "h2",
    };

    // Undefined rule denies capability actors but allows regular members
    expect(matchesAccessRule(undefined, capActor, { doc: "orders" })).toBe(false);
    expect(matchesAccessRule(undefined, memberActor, { doc: "orders" })).toBe(true);

    // Capability actor cannot write to another document even if policies omit write
    expect(() =>
      authorizeWrite(capActor, null, { kind: "doc-patch", doc: "workspace", patch: [] }, { workspace: { write: "public" } }),
    ).toThrow(/Write access denied/);

    const schemas: DocumentSchemas = {
      workspace: {
        read: "public",
        fields: { title: { type: "string" } },
        collections: { links: { kind: "array", fields: { label: { type: "string" } } } },
      },
      orders: {
        read: { any: ["all", "holder"] },
        write: { any: ["all", "holder"] },
        fields: {
          secretRevenue: { type: "number" },
          publicNote: { type: "string", read: "holder", write: "holder" },
        },
        collections: {
          items: {
            kind: "keyed",
            capabilityField: "code",
            readItem: { any: ["all", "holder"] },
            fields: {
              code: { type: "string", required: true, immutable: true },
              note: { type: "string" },
              status: {
                type: "string",
                required: true,
                enum: ["placed", "cancelled"],
                moves: [{ from: "placed", to: "cancelled", by: { any: ["all", "holder"] } }],
              },
            },
          },
          auditLogs: {
            kind: "keyed",
            fields: { msg: { type: "string", required: true } },
          },
        },
      },
      strict_orders: {
        read: { any: ["all", "holder"] },
        collections: {
          items: {
            kind: "keyed",
            capabilityField: "code",
            fields: {
              code: { type: "string", required: true },
              note: { type: "string" },
            },
          },
        },
      },
    };

    const ordersDoc = {
      secretRevenue: 99999,
      publicNote: "Welcome",
      items: {
        o1: { code: "secret-o1", note: "mine", status: "placed" },
        o2: { code: "secret-o2", note: "other", status: "placed" },
      },
      auditLogs: { a1: { msg: "internal audit" } },
    };

    // Read projection strips top-level undeclared-read fields, sibling collections, and other items
    const projected = projectDocumentForActor("orders", schemas.orders, ordersDoc, capActor) as Record<string, unknown>;
    expect(projected.secretRevenue).toBeUndefined();
    expect(projected.publicNote).toBe("Welcome");
    expect(projected.auditLogs).toBeUndefined();
    expect(projected.canAddAuditLogs).toBeUndefined();
    expect(Object.keys(projected.items as Record<string, unknown>)).toEqual(["o1"]);

    // Public document remains readable by capability holder including its collections
    const pubProj = projectDocumentForActor(
      "workspace",
      schemas.workspace,
      { title: "Shop", links: [{ label: "Home" }] },
      capActor,
    ) as Record<string, unknown>;
    expect(pubProj.title).toBe("Shop");
    expect(pubProj.links).toEqual([{ label: "Home" }]);

    // Write restrictions for capability holder
    // 1. Cannot edit top-level field without explicit field.write: "holder"
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "replace", path: "/secretRevenue", value: 0 }],
        docs: { orders: ordersDoc },
        actor: capActor,
      }),
    ).toThrow(/Write access denied/);

    // 2. CAN edit top-level field explicitly granted write: "holder"
    const noteRes = evaluateSchemaPatch({
      docName: "orders",
      schema: schemas.orders!,
      patch: [{ op: "replace", path: "/publicNote", value: "Updated" }],
      docs: { orders: ordersDoc },
      actor: capActor,
    });
    expect((noteRes.updatedDocs.orders as { publicNote: string }).publicNote).toBe("Updated");

    // 3. Cannot edit sibling collection
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "replace", path: "/auditLogs/a1/msg", value: "tampered" }],
        docs: { orders: ordersDoc },
        actor: capActor,
      }),
    ).toThrow(/Write access denied/);

    // 4. Cannot edit another item in same collection
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "replace", path: "/items/o2/note", value: "stolen" }],
        docs: { orders: ordersDoc },
        actor: capActor,
      }),
    ).toThrow(/Write access denied/);

    // 5. Cannot add a new item or remove own item when col.add / col.remove omit "holder"
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "add", path: "/items/o3", value: { code: "c3", status: "placed" } }],
        docs: { orders: ordersDoc },
        actor: capActor,
      }),
    ).toThrow(/Write access denied/);
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "remove", path: "/items/o1" }],
        docs: { orders: ordersDoc },
        actor: capActor,
      }),
    ).toThrow(/Write access denied/);

    // 6. CAN edit own item's allowed field and execute allowed move
    const ownEdit = evaluateSchemaPatch({
      docName: "orders",
      schema: schemas.orders!,
      patch: [
        { op: "replace", path: "/items/o1/note", value: "no onions" },
        { op: "replace", path: "/items/o1/status", value: "cancelled" },
      ],
      docs: { orders: ordersDoc },
      actor: capActor,
    });
    const updatedO1 = (ownEdit.updatedDocs.orders as { items: { o1: { note: string; status: string } } }).items.o1;
    expect(updatedO1.note).toBe("no onions");
    expect(updatedO1.status).toBe("cancelled");

    // 7. When schema.write/col.write/field.write are all undefined, holder is denied even on own item
    const strictCap: Actor = {
      ...capActor,
      capability: { doc: "strict_orders", collection: "items", itemId: "o1", code: "c1" },
    };
    expect(() =>
      evaluateSchemaPatch({
        docName: "strict_orders",
        schema: schemas.strict_orders!,
        patch: [{ op: "replace", path: "/items/o1/note", value: "blocked" }],
        docs: { strict_orders: { items: { o1: { code: "c1", note: "init" } } } },
        actor: strictCap,
      }),
    ).toThrow(/Write access denied/);
  });
});

describe("Batch A & B Hardening & Correctness (#75–#100)", () => {
  test("#75, #78, #79, #80, #100: rule-engine soundness on add/replace, test oracle, NumericEffect lock, copy/move, and wildcard from", () => {
    const memberA: Actor = { memberId: "alice", isBdfl: false, isAgent: false, tokenHash: "a" };
    const memberB: Actor = { memberId: "bob", isBdfl: false, isAgent: false, tokenHash: "b" };

    const schemas: DocumentSchemas = {
      menu: {
        collections: {
          items: { kind: "keyed", fields: { stock: { type: "number", required: true } } },
        },
      },
      orders: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            readItem: { party: "owner" },
            fields: {
              owner: { type: "string", required: true, fill: { kind: "actor" } },
              menuId: { type: "string", required: true },
              qty: { type: "number", required: true, min: 1 },
              discount: { type: "number", write: "bdfl" },
              status: {
                type: "string",
                required: true,
                enum: ["open", "done", "void"],
                moves: [
                  { from: "open", to: "done", by: "all" },
                  { from: "*", to: "void", by: "all" },
                ],
              },
            },
            effects: [
              { on: "add", targetDoc: "menu", targetCollection: "items", keyField: "menuId", targetField: "stock", delta: { field: "qty", sign: -1 }, min: 0 },
            ],
          },
        },
      },
    };
    const docs = {
      menu: { items: { bun: { stock: 10 } } },
      orders: { items: { o1: { owner: "alice", menuId: "bun", qty: 2, status: "open" } } },
    };

    // #75: cannot overwrite existing keyed item with op:"add"
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "add", path: "/items/o1", value: { menuId: "bun", qty: 1, status: "open" } }],
        docs,
        actor: memberA,
      }),
    ).toThrow(/already exists/);

    // #75: cannot smuggle optional field.write ("bdfl") field on add
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "add", path: "/items/o2", value: { menuId: "bun", qty: 1, discount: 99, status: "open" } }],
        docs,
        actor: memberA,
      }),
    ).toThrow(/Write access denied/);

    // #78: Bob cannot probe Alice's hidden row via RFC 6902 test op
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "test", path: "/items/o1/qty", value: 2 }],
        docs,
        actor: memberB,
      }),
    ).toThrow(/Access denied/);

    // #79: cannot edit qty after on:"add" NumericEffect already deducted stock
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "replace", path: "/items/o1/qty", value: 100 }],
        docs,
        actor: memberA,
      }),
    ).toThrow(/numeric effect/);

    // #80: copy/move disallowed on schema item fields
    expect(() =>
      evaluateSchemaPatch({
        docName: "orders",
        schema: schemas.orders!,
        patch: [{ op: "copy", from: "/items/o1/owner", path: "/items/o1/menuId" }],
        docs,
        actor: memberA,
      }),
    ).toThrow(/not allowed/);

    // #100: move.from: "*" wildcard works from any state (e.g. "done" -> "void")
    const wild = evaluateSchemaPatch({
      docName: "orders",
      schema: schemas.orders!,
      patch: [
        { op: "replace", path: "/items/o1/status", value: "done" },
        { op: "replace", path: "/items/o1/status", value: "void" },
      ],
      docs,
      actor: memberA,
    });
    expect((wild.updatedDocs.orders as { items: { o1: { status: string } } }).items.o1.status).toBe("void");
  });

  test("#77, #81, #82, #84, #85, #87, #88, #90, #98: HTTP/MCP/Auth/Activity/View security hardening", async () => {
    // #87: malformed percent-encoded cookie does not throw URIError
    expect(parseCookie("auth=%E0%A4%A", "auth")).toBeNull();
    expect(parseCookie("auth=good%20token", "auth")).toBe("good token");

    // #85: projectMembersForActor never leaks plaintext ROOT_TOKEN in BDFL entry
    const membersProj = projectMembersForActor(
      { members: [{ id: "bdfl", name: "Owner", invitedBy: null, tokenHash: "h" }], agents: [], revokedNotes: {} },
      { memberId: "bdfl", isBdfl: true, isAgent: false, tokenHash: "h" },
      "super-secret-root",
      Buffer.alloc(32, 1),
    ) as { members: Array<{ id: string; link?: string }> };
    expect(membersProj.members[0]!.link).toBeUndefined();

    const dir = makeDataDir({
      workspace: { title: "Shop" },
      secret: { note: "top-secret" },
      inbox: { items: {} },
    });
    const schemas: DocumentSchemas = {
      workspace: { read: "public", write: "bdfl", fields: { title: { type: "string" } } },
      secret: { read: "bdfl", write: "bdfl", fields: { note: { type: "string" } } },
      inbox: {
        read: "bdfl",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            fields: { text: { type: "string", required: true }, seq: { type: "number", fill: { kind: "sequence" } } },
          },
        },
      },
    };

    const server = createAppServer({
      html: SHELL_HTML,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken: "root-secret",
      schemas,
      views: [
        // Plain derived view with NO explicit read rule — must inherit dep "secret" read rule (#82)
        { name: "secret_copy", deps: ["secret"], compute: ({ secret }) => ({ copy: secret }) },
      ],
    });

    try {
      // #88: security headers on HTML & /_shell not exposed
      const homeRes = await fetch(new URL("/", server.url));
      expect(homeRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(homeRes.headers.get("x-frame-options")).toBe("DENY");
      expect(homeRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect((await fetch(new URL("/_shell", server.url))).status).toBe(404);

      // Invite non-BDFL Alice
      const invRes = await fetch(new URL("/auth/action", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer root-secret" },
        body: JSON.stringify({ kind: "invite", name: "Alice" }),
      });
      const aliceToken = ((await invRes.json()) as { link: string }).link.replace("/auth/", "");

      const mcpCall = async (token: string, method: string, params?: unknown, extraHeaders: Record<string, string> = {}) => {
        const res = await fetch(new URL("/mcp", server.url), {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extraHeaders },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return { status: res.status, body: (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message: string } } };
      };

      // #77: non-BDFL cannot create arbitrary unconfigured doc
      const badCreate = await mcpCall(aliceToken, "tools/call", {
        name: "create_document",
        arguments: { doc: "rogue", data: { a: 1 } },
      });
      expect(badCreate.body.result?.isError).toBe(true);

      // #81: Alice can patch write-only "inbox", but response MUST NOT leak document contents
      const writeOnlyPatch = await mcpCall(aliceToken, "tools/call", {
        name: "patch_document",
        arguments: { doc: "inbox", patch: [{ op: "add", path: "/items/i1", value: { text: "hi" } }] },
      });
      expect(writeOnlyPatch.body.result?.isError).toBeUndefined();
      const patchText = writeOnlyPatch.body.result?.content?.[0]?.text ?? "";
      expect(patchText).not.toContain('"items"');

      // #82: Alice cannot read plain derived view depending on "secret"
      const leakedView = await mcpCall(aliceToken, "tools/call", {
        name: "get_document",
        arguments: { doc: "secret_copy" },
      });
      expect(leakedView.body.result?.isError).toBe(true);

      // #84: BDFL writes "secret"; Alice reading "activity" sees neither "secret" nor "members" entries
      await mcpCall("root-secret", "tools/call", {
        name: "patch_document",
        arguments: { doc: "secret", patch: [{ op: "replace", path: "/note", value: "classified" }] },
      });
      const aliceAct = await mcpCall(aliceToken, "tools/call", {
        name: "get_document",
        arguments: { doc: "activity" },
      });
      const actJson = JSON.parse(aliceAct.body.result!.content![0]!.text) as { entries: Array<{ doc: string }> };
      expect(actJson.entries.some((e) => e.doc === "secret" || e.doc === "members")).toBe(false);

      // #90: unknown Mcp-Session-Id returns 404
      const unknownSid = await mcpCall("root-secret", "tools/list", {}, { "mcp-session-id": "nonexistent-session" });
      expect(unknownSid.status).toBe(404);

      // #98: oversized body on /mcp returns 413
      const hugeRes = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer root-secret" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", pad: "x".repeat(1_100_000) }),
      });
      expect(hugeRes.status).toBe(413);
    } finally {
      void server.stop(true);
    }
  });

  test("#83 & #91 & #94 & #107: transitive viewerScoped, nested DOM patch depth >= 3, serialized create, and SKILL schema validity", async () => {
    // #83: transitive viewerScoped propagates through dependent views
    const store = new JsonDocumentStore(makeDataDir({ base: { n: 1 } }), [
      { name: "v1", deps: ["base"], viewerScoped: true, compute: (_d, _p, ctx) => ({ who: ctx?.actor?.memberId ?? "anon" }) },
      { name: "v2", deps: ["v1"], compute: ({ v1 }) => ({ wrapped: v1 }) },
    ]);
    expect(store.isViewerScopedView("v2")).toBe(true);
    const a = await store.get<{ wrapped: { who: string } }>("v2", { actor: { memberId: "alice", isBdfl: false, isAgent: false, tokenHash: "a" } });
    const b = await store.get<{ wrapped: { who: string } }>("v2", { actor: { memberId: "bob", isBdfl: false, isAgent: false, tokenHash: "b" } });
    expect(a.wrapped.who).toBe("alice");
    expect(b.wrapped.who).toBe("bob");

    // #94: concurrent store.create on same name succeeds once and rejects second
    const creates = await Promise.allSettled([store.create("race", { v: 1 }), store.create("race", { v: 2 })]);
    expect(creates.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(creates.filter((r) => r.status === "rejected").length).toBe(1);

    // #91: incremental DOM patches for nested arrays at depth 3 and depth 5
    const makeEl = (tag: string): DomElementLike => {
      const attrs = new Map<string, string>();
      const children: DomElementLike[] = [];
      let parent: DomElementLike | null = null;
      const el: DomElementLike = {
        tagName: tag.toUpperCase(),
        children,
        textContent: null,
        ownerDocument: { createElement: (t) => makeEl(t) },
        getAttribute: (n) => attrs.get(n) ?? null,
        setAttribute: (n, v) => { attrs.set(n, v); },
        removeAttribute: (n) => { attrs.delete(n); },
        getAttributeNames: () => [...attrs.keys()],
        appendChild<T extends DomElementLike>(node: T): T {
          node.remove();
          children.push(node);
          (node as unknown as { _p?: DomElementLike })._p = el;
          return node;
        },
        insertBefore<T extends DomElementLike>(node: T, ref: DomElementLike | null): T {
          node.remove();
          const idx = ref ? children.indexOf(ref) : -1;
          if (idx === -1) children.push(node);
          else children.splice(idx, 0, node);
          (node as unknown as { _p?: DomElementLike })._p = el;
          return node;
        },
        remove() {
          const p = (el as unknown as { _p?: DomElementLike })._p;
          if (!p) return;
          const idx = (p.children as DomElementLike[]).indexOf(el);
          if (idx !== -1) (p.children as DomElementLike[]).splice(idx, 1);
          (el as unknown as { _p?: DomElementLike })._p = undefined;
        },
      };
      return el;
    };
    const root = makeEl("div");
    applyPatchToElement(root, [
      { op: "replace", path: "", value: { items: { o1: { lines: [{ sku: "bun", qty: 1 }] } } } },
    ]);
    // Depth 5 incremental update: /items/o1/lines/0/qty
    applyPatchToElement(root, [{ op: "replace", path: "/items/o1/lines/0/qty", value: 4 }]);
    const o1El = root.children[0]!;
    const line0 = o1El.children[0]!;
    expect(line0.getAttribute("qty")).toBe("4");
    // Depth 3 nested array replacement: /items/o1/lines
    applyPatchToElement(root, [{ op: "replace", path: "/items/o1/lines", value: [{ sku: "bun", qty: 2 }, { sku: "pie", qty: 3 }] }]);
    expect(o1El.children.length).toBe(2);
    expect(o1El.children[1]!.getAttribute("sku")).toBe("pie");

    // #107: validateSchemas accepts the schema pattern documented in skills/patchwork/SKILL.md
    validateSchemas(
      {
        staff: { collections: { jobs: { kind: "keyed", fields: { memberId: { type: "string" }, role: { type: "string" } } } } },
        menu: { collections: { items: { kind: "keyed", fields: { name: { type: "string" }, active: { type: "boolean" }, price: { type: "number" }, stock: { type: "number" } } } } },
        orders: {
          read: { any: ["all", "holder"] },
          collections: {
            items: {
              kind: "keyed",
              capabilityField: "code",
              readItem: { any: [{ role: "kitchen" }, "holder"] },
              add: { role: "till" },
              remove: { role: "manager" },
              fields: {
                number: { type: "number", fill: { kind: "sequence", start: 1 } },
                code: { type: "string", fill: { kind: "secret" } },
                createdBy: { type: "string", fill: { kind: "actor" } },
                itemId: { type: "string", required: true, ref: { doc: "menu", collection: "items", where: { active: true } } },
                unitPrice: { type: "number", fill: { kind: "copy", fromDoc: "menu", fromCollection: "items", keyField: "itemId", fromField: "price" } },
                qty: { type: "number", required: true, min: 1, immutable: true },
                total: { type: "number", fill: { kind: "product", leftField: "unitPrice", rightField: "qty" } },
                assignee: { type: "string", hasRole: { role: "kitchen", message: "{name} isn't in kitchen" } },
                readySeq: { type: "number", integer: true, min: 0, fill: { kind: "initial", value: 0 } },
                status: {
                  type: "string",
                  enum: ["open", "ready", "cancelled"],
                  fill: { kind: "initial", value: "open" },
                  moves: [
                    { from: "open", to: "ready", by: { role: "kitchen" }, stampField: "readySeq" },
                    { from: "open", to: "cancelled", by: { any: ["holder", { role: "manager" }] } },
                  ],
                },
              },
              effects: [
                { on: "add", targetDoc: "menu", targetCollection: "items", keyField: "itemId", targetField: "stock", delta: { field: "qty", sign: -1 }, min: 0, message: "Not enough {name} in stock" },
              ],
            },
          },
        },
      },
      { doc: "staff", collection: "jobs", memberField: "memberId", roleField: "role" },
    );
  });
});
