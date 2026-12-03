import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RolesSource } from "./access.ts";
import { hashToken, type Actor } from "./auth.ts";
import {
  createCollectionView,
  validateCollectionViews,
  type CollectionViewDefinition,
} from "./collection-views.ts";
import type { DocumentSchemas } from "./schema.ts";
import { createAppServer } from "./server.ts";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof createAppServer>> = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true);
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-cviews-"));
  tempDirs.push(dir);
  return dir;
}

const ROLES_SOURCE: RolesSource = { doc: "team", collection: "members", memberField: "memberId", rolesField: "roles" };

const SCHEMAS: DocumentSchemas = {
  workspace: { read: "all", write: "bdfl", fields: { title: { type: "string" } } },
  team: {
    read: "all",
    write: "bdfl",
    collections: {
      members: {
        kind: "keyed",
        fields: {
          memberId: { type: "string", required: true },
          name: { type: "string", required: true },
          roles: { type: "string" },
        },
      },
    },
  },
  supplies: {
    read: { any: [{ role: "buyer" }, { role: "supplier" }] },
    write: { any: [{ role: "buyer" }, { role: "supplier" }] },
    collections: {
      items: {
        kind: "keyed",
        readItem: { any: [{ role: "buyer" }, { party: "supplier" }] },
        fields: {
          supplier: { type: "string", required: true },
          item: { type: "string", required: true },
          qty: { type: "number", required: true, min: 1 },
          urgent: { type: "boolean" },
          status: { type: "string", enum: ["ordered", "delivered", "cancelled"], required: true },
          note: { type: "string" },
        },
      },
    },
  },
  orders: {
    read: { any: [{ role: "till" }, "holder"] },
    write: { role: "till" },
    collections: {
      items: {
        kind: "keyed",
        capabilityField: "code",
        readItem: { any: [{ role: "till" }, "holder"] },
        fields: {
          customer: { type: "string", required: true },
          total: { type: "number", required: true, min: 0 },
          status: { type: "string", enum: ["placed", "served"], required: true },
          code: { type: "string" },
        },
      },
    },
  },
};

describe("Track 2 (#59): declarative collection views and rollups", () => {
  test("filters, searches, sorts, paginates, and computes pre-pagination rollups", () => {
    const def: CollectionViewDefinition = {
      name: "supply-board",
      from: "supplies",
      collection: "items",
      where: { status: { not: "cancelled" } },
      filterParams: { status: "status", urgent: "urgent", qty: "qty" },
      searchFields: ["item", "note"],
      sortBy: [
        { field: "qty", direction: "desc" },
        { field: "item", direction: "asc" },
      ],
      paginate: { defaultLimit: 2, maxLimit: 5 },
      rollups: {
        totalQty: { op: "sum", field: "qty" },
        deliveredCount: { op: "count", where: { status: "delivered" } },
        deliveredQty: { op: "sum", field: "qty", where: { status: "delivered" } },
      },
    };
    validateCollectionViews([def], SCHEMAS);
    const view = createCollectionView(def, SCHEMAS);

    expect(view.deps).toEqual(["supplies"]);
    expect(view.parameterized).toBe(true);
    expect(view.viewerScoped).toBe(true);
    expect(view.read).toEqual(SCHEMAS.supplies!.read);
    expect(view.capability).toBe(false);

    const docs = {
      supplies: {
        items: {
          s1: { supplier: "nick", item: "Croissant", qty: 20, urgent: true, status: "delivered", note: "Morning batch" },
          s2: { supplier: "nick", item: "Espresso Beans", qty: 10, urgent: false, status: "ordered", note: "Dark roast" },
          s3: { supplier: "sam", item: "Milk", qty: 20, urgent: false, status: "delivered", note: "Oat and whole" },
          s4: { supplier: "sam", item: "Sugar", qty: 2, urgent: false, status: "cancelled", note: "Excluded by where" },
          s5: { supplier: "nick", item: "Bagels", qty: 15, urgent: true, status: "ordered", note: "Morning sesame" },
        },
      },
    };

    // Page 1 (open mode / no actor): 4 rows pass where (s4 excluded), sorted qty desc then item asc
    const p1 = view.compute(docs, new URLSearchParams()) as {
      items: Array<{ id: string; item: string; qty: number }>;
      total: number;
      page: number;
      limit: number;
      totalPages: number;
      q: string;
      totalQty: number;
      deliveredCount: number;
      deliveredQty: number;
    };
    expect(p1.total).toBe(4);
    expect(p1.page).toBe(1);
    expect(p1.limit).toBe(2);
    expect(p1.totalPages).toBe(2);
    expect(p1.items.map((r) => r.id)).toEqual(["s1", "s3"]);
    // Rollups reflect ALL 4 matched rows, not just page 1
    expect(p1.totalQty).toBe(65);
    expect(p1.deliveredCount).toBe(2);
    expect(p1.deliveredQty).toBe(40);

    // Page 2
    const p2 = view.compute(docs, new URLSearchParams("page=2&limit=2")) as typeof p1;
    expect(p2.page).toBe(2);
    expect(p2.items.map((r) => r.id)).toEqual(["s5", "s2"]);

    // Search (?q=morning) + boolean filter (?urgent=true)
    const searched = view.compute(docs, new URLSearchParams("q=morning&urgent=true")) as typeof p1;
    expect(searched.q).toBe("morning");
    expect(searched.total).toBe(2);
    expect(searched.items.map((r) => r.id)).toEqual(["s1", "s5"]);
    expect(searched.totalQty).toBe(35);
    expect(searched.deliveredCount).toBe(1);

    // Number filterParam coercion (?qty=10)
    const byQty = view.compute(docs, new URLSearchParams("qty=10")) as typeof p1;
    expect(byQty.items.map((r) => r.id)).toEqual(["s2"]);

    // Viewer-scoped inheritance: Nick only sees his own supplies (s1, s2, s5) and his own rollups!
    const nick: Actor = { memberId: "nick", isBdfl: false, isAgent: false, tokenHash: hashToken("nick") };
    const forNick = view.compute(docs, new URLSearchParams("limit=5"), {
      actor: nick,
      roles: new Set(["supplier"]),
      authEnabled: true,
    }) as typeof p1;
    expect(forNick.items.map((r) => r.id)).toEqual(["s1", "s5", "s2"]);
    expect(forNick.total).toBe(3);
    expect(forNick.totalQty).toBe(45);
    expect(forNick.deliveredQty).toBe(20);
  });

  test("validateCollectionViews() catches typos, non-numeric sums, collisions, and bad pagination at boot", () => {
    expect(() =>
      validateCollectionViews([{ name: "bad name!", from: "supplies", collection: "items" }], SCHEMAS),
    ).toThrow(/invalid name/);

    expect(() =>
      validateCollectionViews([{ name: "v1", from: "missing", collection: "items" }], SCHEMAS),
    ).toThrow(/unknown source document "missing"/);

    expect(() =>
      validateCollectionViews([{ name: "v1", from: "supplies", collection: "rows" }], SCHEMAS),
    ).toThrow(/unknown collection "rows"/);

    expect(() =>
      validateCollectionViews(
        [{ name: "v1", from: "supplies", collection: "items", where: { bogus: "x" } }],
        SCHEMAS,
      ),
    ).toThrow(/unknown field "bogus"/);

    expect(() =>
      validateCollectionViews(
        [{ name: "v1", from: "supplies", collection: "items", rollups: { badSum: { op: "sum", field: "item" } } }],
        SCHEMAS,
      ),
    ).toThrow(/must be type "number"/);

    expect(() =>
      validateCollectionViews(
        [{ name: "v1", from: "supplies", collection: "items", rollups: { total: { op: "count" } } }],
        SCHEMAS,
      ),
    ).toThrow(/collides with reserved field "total"/);

    expect(() =>
      validateCollectionViews(
        [{ name: "v1", from: "supplies", collection: "items", paginate: { defaultLimit: 10, maxLimit: 5 } }],
        SCHEMAS,
      ),
    ).toThrow(/maxLimit must be >= defaultLimit/);
  });

  test("Story: collectionViews inherit read, readItem, and capabilityField across SSR, /ws (live), and /mcp", async () => {
    const dir = makeTempDir();
    const ROOT = "root-cviews-story";

    writeFileSync(join(dir, "workspace.json"), JSON.stringify({ title: "Cafe" }));
    writeFileSync(
      join(dir, "team.json"),
      JSON.stringify({
        members: {
          bdfl: { memberId: "bdfl", name: "Peter", roles: "buyer, till" },
        },
      }),
    );
    writeFileSync(join(dir, "supplies.json"), JSON.stringify({ items: {} }));
    writeFileSync(
      join(dir, "orders.json"),
      JSON.stringify({
        items: {
          o1: { customer: "Ann", total: 11.5, status: "placed", code: "ann-secret-code-1234" },
          o2: { customer: "Bob", total: 8.0, status: "served", code: "bob-secret-code-5678" },
        },
      }),
    );

    const collectionViews: CollectionViewDefinition[] = [
      {
        name: "my-supplies",
        from: "supplies",
        collection: "items",
        filterParams: { status: "status" },
        searchFields: ["item", "note"],
        sortBy: { field: "qty", direction: "desc" },
        rollups: {
          totalQty: { op: "sum", field: "qty" },
          deliveredQty: { op: "sum", field: "qty", where: { status: "delivered" } },
        },
      },
      {
        name: "order-feed",
        from: "orders",
        collection: "items",
        sortBy: { field: "total", direction: "desc" },
        rollups: {
          revenue: { op: "sum", field: "total" },
        },
      },
    ];

    const server = createAppServer({
      html: (await import("../app/index.html")).default,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken: ROOT,
      schemas: SCHEMAS,
      rolesSource: ROLES_SOURCE,
      collectionViews,
    });
    servers.push(server);

    const baseUrl = server.url.toString().replace(/\/$/, "");
    const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws";
    const BunWs = WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket;

    const mcpCall = async (headers: Record<string, string>, name: string, args: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const parseToolText = (body: Record<string, unknown>) => {
      const result = body.result as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: Boolean(result.isError), text: result.content[0]!.text };
    };

    // Invite Nick & Sam via real /auth/action and assign supplier roles + seed supplies
    const invite = async (name: string) => {
      const res = await fetch(`${baseUrl}/auth/action`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ROOT}` },
        body: JSON.stringify({ kind: "invite", name }),
      });
      const body = (await res.json()) as { id: string; link: string };
      return { id: body.id, token: body.link.replace("/auth/", "") };
    };
    const nick = await invite("Nick");
    const sam = await invite("Sam");

    await mcpCall({ authorization: `Bearer ${ROOT}` }, "patch_document", {
      doc: "team",
      patch: [
        { op: "add", path: "/members/nick", value: { memberId: nick.id, name: "Nick", roles: "supplier" } },
        { op: "add", path: "/members/sam", value: { memberId: sam.id, name: "Sam", roles: "supplier" } },
      ],
    });
    await mcpCall({ authorization: `Bearer ${ROOT}` }, "patch_document", {
      doc: "supplies",
      patch: [
        { op: "add", path: "/items/s1", value: { supplier: nick.id, item: "Croissant", qty: 20, status: "ordered", note: "Fresh" } },
        { op: "add", path: "/items/s2", value: { supplier: nick.id, item: "Muffin", qty: 10, status: "delivered", note: "Blueberry" } },
        { op: "add", path: "/items/s3", value: { supplier: sam.id, item: "Milk", qty: 30, status: "delivered", note: "Whole" } },
      ],
    });

    // 1. Unauthenticated SSR & MCP are denied (401)
    const anonSsr = await fetch(`${baseUrl}/p/my-supplies`);
    expect(anonSsr.status).toBe(401);
    const anonMcp = await mcpCall({}, "get_document", { doc: "my-supplies" });
    expect(anonMcp.status).toBe(401);

    // 2. Peter (buyer) sees all 3 supplies (totalQty=60, deliveredQty=40) via MCP
    const peterRes = parseToolText((await mcpCall({ authorization: `Bearer ${ROOT}` }, "get_document", { doc: "my-supplies" })).body);
    expect(peterRes.isError).toBe(false);
    const peterView = JSON.parse(peterRes.text) as { total: number; totalQty: number; deliveredQty: number; items: Array<{ id: string }> };
    expect(peterView.total).toBe(3);
    expect(peterView.totalQty).toBe(60);
    expect(peterView.deliveredQty).toBe(40);

    // 3. Nick (supplier) sees ONLY Nick's supplies (s1, s2; totalQty=30, deliveredQty=10) via MCP
    const nickRes = parseToolText((await mcpCall({ authorization: `Bearer ${nick.token}` }, "get_document", { doc: "my-supplies" })).body);
    const nickView = JSON.parse(nickRes.text) as typeof peterView;
    expect(nickView.items.map((r) => r.id)).toEqual(["s1", "s2"]);
    expect(nickView.totalQty).toBe(30);
    expect(nickView.deliveredQty).toBe(10);

    // Nick is denied order-feed (no till role, not a capability holder)
    const nickOrderRes = parseToolText((await mcpCall({ authorization: `Bearer ${nick.token}` }, "get_document", { doc: "order-feed" })).body);
    expect(nickOrderRes.isError).toBe(true);
    expect(nickOrderRes.text).toMatch(/Read access denied/);

    // 4. Ann (capability holder on o1) sees ONLY o1 in order-feed over SSR & MCP, and is denied my-supplies!
    const annOrderRes = parseToolText(
      (await mcpCall({ "x-capability-code": "ann-secret-code-1234" }, "get_document", { doc: "order-feed" })).body,
    );
    expect(annOrderRes.isError).toBe(false);
    const annOrders = JSON.parse(annOrderRes.text) as { total: number; revenue: number; items: Array<{ id: string; customer: string }> };
    expect(annOrders.total).toBe(1);
    expect(annOrders.revenue).toBe(11.5);
    expect(annOrders.items[0]!.customer).toBe("Ann");

    const annSsrOk = await fetch(`${baseUrl}/p/order-feed?code=ann-secret-code-1234`);
    expect(annSsrOk.status).toBe(200);
    const annHtml = await annSsrOk.text();
    expect(annHtml).toContain("Ann");
    expect(annHtml).not.toContain("Bob");

    const annSuppliesDenied = await fetch(`${baseUrl}/p/my-supplies?code=ann-secret-code-1234`);
    expect(annSuppliesDenied.status).toBe(403);

    // 5. Live /ws: Nick subscribes to my-supplies?status=delivered; when Peter marks s1 delivered, Nick receives live rollup update (10 -> 30)
    const nickMsgs: Array<Record<string, unknown>> = [];
    const nickWs = new BunWs(wsUrl, {
      headers: { origin: server.url.origin, authorization: `Bearer ${nick.token}` },
    });
    await new Promise<void>((resolve, reject) => {
      nickWs.onopen = () => resolve();
      nickWs.onerror = () => reject(new Error("Nick WS failed"));
    });
    nickWs.onmessage = (ev) => {
      nickMsgs.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    nickWs.send(JSON.stringify({ type: "subscribe", doc: "my-supplies?status=delivered" }));

    const waitNick = (pred: (m: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const hit = nickMsgs.find(pred);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error("Timed out waiting for Nick WS message")), 2500);
        const prev = nickWs.onmessage;
        nickWs.onmessage = (ev) => {
          prev?.call(nickWs, ev);
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (pred(parsed)) {
            clearTimeout(timer);
            nickWs.onmessage = prev;
            resolve(parsed);
          }
        };
      });

    const initMsg = await waitNick((m) => m.type === "patch" && m.doc === "my-supplies?status=delivered");
    const initData = (initMsg.patch as Array<{ value: { total: number; deliveredQty: number; items: Array<{ id: string }> } }>)[0]!.value;
    expect(initData.items.map((r) => r.id)).toEqual(["s2"]);
    expect(initData.deliveredQty).toBe(10);

    // Mark s1 delivered -> Nick's filtered view live-updates to include s1 and deliveredQty=30 (never Sam's s3!)
    nickMsgs.length = 0;
    const patchRes = await mcpCall({ authorization: `Bearer ${ROOT}` }, "patch_document", {
      doc: "supplies",
      patch: [{ op: "replace", path: "/items/s1/status", value: "delivered" }],
    });
    expect(patchRes.status).toBe(200);

    const livePatch = await waitNick(
      (m) =>
        m.type === "patch" &&
        m.doc === "my-supplies?status=delivered" &&
        Array.isArray(m.patch) &&
        (m.patch as Array<{ op: string; path: string; value?: unknown }>).some(
          (op) => op.path === "/deliveredQty" && op.value === 30,
        ),
    );
    const ops = livePatch.patch as Array<{ op: string; path: string; value?: unknown }>;
    expect(ops).toContainEqual({ op: "replace", path: "/deliveredQty", value: 30 });
    expect(ops).toContainEqual({ op: "replace", path: "/total", value: 2 });

    nickWs.close();
  });
});
