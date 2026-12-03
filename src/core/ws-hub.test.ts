import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import indexHtml from "../app/index.html";
import { APP_SCHEMAS, APP_VIEWS } from "../app/views.ts";
import { createDomSyncClient, type SyncTarget } from "./client/dom-sync.ts";
import type { DocumentSchemas } from "./schema.ts";
import { createAppServer } from "./server.ts";

class FakeSyncElement extends EventTarget {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeSyncElement[] = [];
  parent: FakeSyncElement | null = null;
  textContent: string | null = null;
  readonly ownerDocument = {
    createElement: (tagName: string) => new FakeSyncElement(tagName),
  };

  constructor(tagName: string) {
    super();
    this.tagName = tagName;
  }

  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  getAttributeNames(): string[] { return [...this.attrs.keys()]; }
  appendChild<T>(node: T): T {
    const child = node as unknown as FakeSyncElement;
    child.remove();
    child.parent = this;
    this.children.push(child);
    return node;
  }
  insertBefore<T>(node: T, ref: FakeSyncElement | null): T {
    const child = node as unknown as FakeSyncElement;
    child.remove();
    child.parent = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return node;
  }
  remove(): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx !== -1) this.parent.children.splice(idx, 1);
    this.parent = null;
  }
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function startTestServer(existingDir?: string) {
  const dir = existingDir ?? mkdtempSync(join(tmpdir(), "patchwork-ws-"));
  if (!existingDir) {
    writeFileSync(
      join(dir, "welcome.json"),
      JSON.stringify({ greeting: "Hello", status: "Ready", toastCount: 0 }),
    );
    writeFileSync(
      join(dir, "checklist.json"),
      JSON.stringify({ title: "Tasks", items: { a: { text: "First", done: false, order: 1 } } }),
    );
    writeFileSync(
      join(dir, "workspace.json"),
      JSON.stringify({ cards: [{ tag: "hello-greeting", ref: "doc://welcome" }] }),
    );
  }

  const server = createAppServer({
    html: indexHtml,
    port: 0,
    development: false,
    dataDir: dir,
    views: APP_VIEWS,
    schemas: APP_SCHEMAS,
    rootToken: null,
  });

  cleanups.push(() => {
    void server.stop(true);
    if (!existingDir) rmSync(dir, { recursive: true, force: true });
  });

  return { server, dir };
}

describe("WebSocket hub and dom-sync client", () => {
  test("skips redundant snapshot only when both SSR rev and serverEpoch match", async () => {
    const { server, dir } = startTestServer();
    const wsUrl = server.url.toString().replace(/^http/, "ws") + "ws";

    const ssrRes = await fetch(server.url);
    expect(ssrRes.status).toBe(200);
    const ssrHtml = await ssrRes.text();
    const epochMatch = ssrHtml.match(/data-epoch="([^"]+)"/);
    expect(epochMatch).not.toBeNull();
    const epoch1 = epochMatch![1]!;

    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
    ws.onmessage = (e) => received.push(JSON.parse(String(e.data)) as Record<string, unknown>);

    // Matching rev + epoch skips redundant snapshot
    ws.send(JSON.stringify({ type: "subscribe", doc: "welcome", rev: 1, epoch: epoch1 }));
    ws.send(JSON.stringify({ type: "ping" }));
    await Bun.sleep(50);
    expect(received).toEqual([{ type: "pong" }]);

    // Stale epoch (e.g. after server restart where rev reset to 1) MUST send a fresh snapshot
    received.length = 0;
    ws.send(JSON.stringify({ type: "subscribe", doc: "welcome", rev: 1, epoch: "old-epoch-000" }));
    await Bun.sleep(50);
    const snap = received.find((m) => m.type === "patch" && m.doc === "welcome");
    expect(snap).toBeDefined();
    expect(snap!.epoch).toBe(epoch1);

    // Simulate a server restart on the same dataDir with updated disk content
    writeFileSync(
      join(dir, "welcome.json"),
      JSON.stringify({ greeting: "After Restart", status: "Ready", toastCount: 5 }),
    );
    const { server: server2 } = startTestServer(dir);
    await fetch(server2.url); // warms rev=1 under new epoch2
    const ws2Url = server2.url.toString().replace(/^http/, "ws") + "ws";
    const card = new FakeSyncElement("hello-greeting");
    card.setAttribute("data-rev", "1");
    card.setAttribute("data-epoch", epoch1);

    const client2 = createDomSyncClient(ws2Url);
    cleanups.push(() => client2.close());
    client2.attach(card as unknown as SyncTarget, "welcome");
    await Bun.sleep(80);

    expect(card.getAttribute("greeting")).toBe("After Restart");
    expect(card.getAttribute("data-epoch")).not.toBe(epoch1);
  });

  test("syncs two browser clients live over a single multiplexed socket", async () => {
    const { server } = startTestServer();
    const wsUrl = server.url.toString().replace(/^http/, "ws") + "ws";

    const aliceCard = new FakeSyncElement("hello-greeting");
    const bobCard = new FakeSyncElement("hello-greeting");
    const bobSummary = new FakeSyncElement("summary-bar");

    const alice = createDomSyncClient(wsUrl);
    const bob = createDomSyncClient(wsUrl);
    cleanups.push(() => { alice.close(); bob.close(); });

    alice.attach(aliceCard as unknown as SyncTarget, "welcome");
    bob.attach(bobCard as unknown as SyncTarget, "welcome");
    bob.attach(bobSummary as unknown as SyncTarget, "summary");
    await Bun.sleep(80);

    expect(bobCard.getAttribute("greeting")).toBe("Hello");
    expect(bobSummary.getAttribute("toast-count")).toBe("0");

    alice.sendPatch("welcome", [{ op: "replace", path: "/toastCount", value: 1 }]);
    await Bun.sleep(80);

    expect(bobCard.getAttribute("toast-count")).toBe("1");
    expect(bobSummary.getAttribute("toast-count")).toBe("1");
  });

  test("reconnects via pong timeout watchdog when a half-open socket stops answering pings", async () => {
    let connections = 0;
    const silentServer = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("ok");
      },
      websocket: {
        open() { connections += 1; },
        message() { /* intentionally ignore ping to simulate half-open socket */ },
      },
    });
    cleanups.push(() => { void silentServer.stop(true); });

    const wsUrl = silentServer.url.toString().replace(/^http/, "ws");
    const client = createDomSyncClient(wsUrl, {
      pingIntervalMs: 25,
      pongTimeoutMs: 30,
      reconnectBaseMs: 25,
      reconnectMaxMs: 60,
    });
    cleanups.push(() => client.close());

    await Bun.sleep(160);
    expect(connections).toBeGreaterThanOrEqual(2);
  });

  test("blocks cross-origin WebSocket upgrades with 403", async () => {
    const { server } = startTestServer();
    const res = await fetch(new URL("/ws", server.url), {
      headers: {
        origin: "https://evil.example",
        upgrade: "websocket",
        connection: "Upgrade",
      },
    });
    expect(res.status).toBe(403);
  });

  test("Story: revokes active /ws subscriptions live on role removal, updates affordances live, and scopes capability links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "patchwork-ws-live-"));
    const rootToken = "cafe-root-secret";
    writeFileSync(
      join(dir, "workspace.json"),
      JSON.stringify({
        cards: [
          { tag: "orders-board", ref: "doc://orders" },
          { tag: "till-board", ref: "doc://till" },
        ],
      }),
    );
    writeFileSync(join(dir, "staff.json"), JSON.stringify({ jobs: {} }));
    writeFileSync(
      join(dir, "orders.json"),
      JSON.stringify({
        items: {
          o1: { customer: "Ann", code: "ann-secret-code", status: "placed" },
          o2: { customer: "Jo", code: "jo-secret-code", status: "placed" },
        },
      }),
    );

    const schemas: DocumentSchemas = {
      staff: {
        read: "all",
        write: "bdfl",
        collections: {
          jobs: {
            kind: "keyed",
            fields: {
              memberId: { type: "string", required: true },
              roles: { type: "string", required: true },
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
            readItem: { any: [{ role: "till" }, { role: "kitchen" }, "holder"] },
            fields: {
              customer: { type: "string", required: true },
              code: { type: "string", required: true, fill: { kind: "secret" } },
              status: {
                type: "string",
                required: true,
                enum: ["placed", "being-made", "cancelled"],
                fill: { kind: "initial", value: "placed" },
                moves: [
                  { from: "placed", to: "being-made", by: { role: "kitchen" } },
                  { from: "placed", to: "cancelled", by: { any: [{ role: "till" }, "holder"] } },
                ],
              },
            },
          },
        },
      },
    };

    const server = createAppServer({
      html: indexHtml,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken,
      rolesSource: { doc: "staff", collection: "jobs", memberField: "memberId", rolesField: "roles" },
      schemas,
      views: [
        {
          name: "till",
          deps: ["orders"],
          read: { role: "till" },
          compute: ({ orders }) => ({ count: Object.keys((orders as { items: Record<string, unknown> }).items).length }),
        },
        {
          name: "order",
          deps: ["orders"],
          viewerScoped: true,
          capability: true,
          read: "holder",
          compute: ({ orders }, _params, ctx) => {
            const itemId = ctx?.actor?.capability?.itemId;
            const item = itemId ? (orders as { items: Record<string, unknown> }).items[itemId] : null;
            return { itemId: itemId ?? "", status: (item as { status?: string } | null)?.status ?? "" };
          },
        },
      ],
    });

    cleanups.push(() => {
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    });

    const inviteRes = await fetch(new URL("/auth/action", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${rootToken}` },
      body: JSON.stringify({ kind: "invite", name: "Nora" }),
    });
    const invited = (await inviteRes.json()) as { id: string; link: string };
    const noraToken = invited.link.replace("/auth/", "");

    await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${rootToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "staff",
            patch: [{ op: "add", path: "/jobs/nora", value: { memberId: invited.id, roles: "till, kitchen" } }],
          },
        },
      }),
    });

    const wsUrl = server.url.toString().replace(/^http/, "ws") + "ws";
    const noraMsgs: Array<Record<string, unknown>> = [];
    const BunWs = WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket;
    const noraWs = new BunWs(wsUrl, {
      headers: { authorization: `Bearer ${noraToken}`, origin: server.url.origin },
    });
    cleanups.push(() => noraWs.close());

    await new Promise<void>((resolve) => { noraWs.onopen = () => resolve(); });
    noraWs.onmessage = (e) => noraMsgs.push(JSON.parse(String(e.data)) as Record<string, unknown>);

    noraWs.send(JSON.stringify({ type: "subscribe", doc: "till" }));
    noraWs.send(JSON.stringify({ type: "subscribe", doc: "orders" }));
    await Bun.sleep(80);

    const initialOrders = noraMsgs.find((m) => m.type === "patch" && m.doc === "orders") as {
      patch: Array<{ value: { canAddItems: boolean; items: { o1: { allowedMoves: string } } } }>;
    };
    expect(initialOrders.patch[0]!.value.canAddItems).toBe(true);
    expect(initialOrders.patch[0]!.value.items.o1.allowedMoves).toBe("being-made,cancelled");

    // BDFL removes Nora's "till" role (leaving only "kitchen")
    noraMsgs.length = 0;
    await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${rootToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "staff",
            patch: [{ op: "replace", path: "/jobs/nora/roles", value: "kitchen" }],
          },
        },
      }),
    });
    await Bun.sleep(80);

    expect(noraMsgs.some((m) => m.type === "revoked-doc" && m.doc === "till")).toBe(true);
    const ordersUpdate = noraMsgs.find((m) => m.type === "patch" && m.doc === "orders") as {
      patch: Array<{ op: string; path: string; value?: unknown }>;
    };
    expect(ordersUpdate).toBeDefined();
    expect(ordersUpdate.patch).toContainEqual({ op: "replace", path: "/canAddItems", value: false });
    expect(ordersUpdate.patch).toContainEqual({ op: "replace", path: "/items/o1/allowedMoves", value: "being-made" });

    // Workspace SSR filters out unreadable "till" card for Nora now
    const noraHome = await fetch(server.url, { headers: { authorization: `Bearer ${noraToken}` } });
    const noraHtml = await noraHome.text();
    expect(noraHtml).toContain('data-doc="orders"');
    expect(noraHtml).not.toContain('data-doc="till"');

    // Ann uses capability code ?code=ann-secret-code over SSR AND dom-sync backing-doc patch
    const annPage = await fetch(new URL("/p/order?code=ann-secret-code", server.url));
    expect(annPage.status).toBe(200);
    const annHtml = await annPage.text();
    expect(annHtml).toContain('item-id="o1"');
    expect(annHtml).not.toContain("Jo");

    const annViewEl = new FakeSyncElement("order-tracker");
    const annClient = createDomSyncClient(`${wsUrl}?code=ann-secret-code`, {
      headers: { origin: server.url.origin },
    });
    cleanups.push(() => annClient.close());
    annClient.attach(annViewEl as unknown as SyncTarget, "order");
    await Bun.sleep(80);
    expect(annViewEl.getAttribute("status")).toBe("placed");

    // Read-only view component patches backing "orders" doc via detail.doc
    annViewEl.dispatchEvent(
      new CustomEvent("doc-patch", {
        detail: {
          doc: "orders",
          patch: [{ op: "replace", path: "/items/o1/status", value: "cancelled" }],
        },
      }),
    );
    await Bun.sleep(80);
    expect(annViewEl.getAttribute("status")).toBe("cancelled");
  });

  test("Story: live WS canRemove affordances track preventRemoveWhen and hasRole resolves member names from members.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "patchwork-ws-guards-"));
    const rootToken = "guard-root-secret";
    writeFileSync(join(dir, "workspace.json"), JSON.stringify({ cards: [] }));
    writeFileSync(join(dir, "staff.json"), JSON.stringify({ jobs: {} }));
    writeFileSync(join(dir, "menu.json"), JSON.stringify({ items: { cro: { name: "Croissant", stock: 3 } } }));
    writeFileSync(join(dir, "orders.json"), JSON.stringify({ items: {} }));
    writeFileSync(join(dir, "supplies.json"), JSON.stringify({ items: {} }));

    const schemas: DocumentSchemas = {
      staff: {
        read: "all",
        write: "bdfl",
        collections: {
          jobs: {
            kind: "keyed",
            fields: { memberId: { type: "string", required: true }, roles: { type: "string", required: true } },
          },
        },
      },
      menu: {
        read: "public",
        write: "bdfl",
        collections: {
          items: {
            kind: "keyed",
            preventRemoveWhen: [
              {
                doc: "orders",
                collection: "items",
                keyField: "itemId",
                where: { status: "placed" },
                message: 'Cannot remove "{name}" while {count} open order(s) use it',
              },
            ],
            fields: {
              name: { type: "string", required: true },
              stock: { type: "number", required: true, integer: true, min: 0 },
            },
          },
        },
      },
      orders: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            fields: {
              itemId: { type: "string", required: true, ref: { doc: "menu", collection: "items" } },
              status: {
                type: "string",
                required: true,
                enum: ["placed", "cancelled"],
                fill: { kind: "initial", value: "placed" },
                moves: [{ from: "placed", to: "cancelled", by: "all" }],
              },
            },
          },
        },
      },
      supplies: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            fields: {
              itemId: { type: "string", required: true, ref: { doc: "menu", collection: "items" } },
              supplier: { type: "string", required: true, hasRole: "supplier" },
            },
          },
        },
      },
    };

    const server = createAppServer({
      html: indexHtml,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken,
      rolesSource: { doc: "staff", collection: "jobs", memberField: "memberId", rolesField: "roles" },
      schemas,
    });
    cleanups.push(() => {
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    });

    const invite = async (name: string) => {
      const res = await fetch(new URL("/auth/action", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${rootToken}` },
        body: JSON.stringify({ kind: "invite", name }),
      });
      return (await res.json()) as { id: string; link: string };
    };

    const nora = await invite("Nora");
    const nick = await invite("Nick");

    const callPatch = async (doc: string, patch: unknown[]) => {
      const res = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${rootToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "patch_document", arguments: { doc, patch } },
        }),
      });
      return (await res.json()) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
    };

    await callPatch("staff", [
      { op: "add", path: "/jobs/nick", value: { memberId: nick.id, roles: "supplier" } },
    ]);

    // hasRole resolves "Nora" from members.json even though Nora has no row in staff.json
    const badSupply = await callPatch("supplies", [
      { op: "add", path: "/items/s1", value: { itemId: "cro", supplier: nora.id } },
    ]);
    expect(badSupply.result?.isError).toBe(true);
    expect(badSupply.result?.content[0]?.text).toContain("Nora isn't a supplier");

    const goodSupply = await callPatch("supplies", [
      { op: "add", path: "/items/s1", value: { itemId: "cro", supplier: nick.id } },
    ]);
    expect(goodSupply.result?.isError).toBeFalsy();

    // BDFL subscribes to menu over /ws and watches canRemove flip live as orders open and cancel
    const wsUrl = server.url.toString().replace(/^http/, "ws") + "ws";
    const msgs: Array<Record<string, unknown>> = [];
    const BunWs = WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket;
    const ws = new BunWs(wsUrl, {
      headers: { authorization: `Bearer ${rootToken}`, origin: server.url.origin },
    });
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
    ws.onmessage = (e) => msgs.push(JSON.parse(String(e.data)) as Record<string, unknown>);
    ws.send(JSON.stringify({ type: "subscribe", doc: "menu" }));
    await Bun.sleep(60);

    const initMenu = msgs.find((m) => m.type === "patch" && m.doc === "menu") as {
      patch: Array<{ value: { items: { cro: { canRemove: boolean } } } }>;
    };
    expect(initMenu.patch[0]!.value.items.cro.canRemove).toBe(true);

    // Place an open order -> menu subscriber gets live patch canRemove: false
    msgs.length = 0;
    await callPatch("orders", [{ op: "add", path: "/items/o1", value: { itemId: "cro" } }]);
    await Bun.sleep(60);
    const blockedUpdate = msgs.find((m) => m.type === "patch" && m.doc === "menu") as {
      patch: Array<{ op: string; path: string; value?: unknown }>;
    };
    expect(blockedUpdate?.patch).toContainEqual({ op: "replace", path: "/items/cro/canRemove", value: false });

    // Cancel the order -> menu subscriber gets live patch canRemove: true
    msgs.length = 0;
    await callPatch("orders", [{ op: "replace", path: "/items/o1/status", value: "cancelled" }]);
    await Bun.sleep(60);
    const unblockedUpdate = msgs.find((m) => m.type === "patch" && m.doc === "menu") as {
      patch: Array<{ op: string; path: string; value?: unknown }>;
    };
    expect(unblockedUpdate?.patch).toContainEqual({ op: "replace", path: "/items/cro/canRemove", value: true });

    // Rapid burst of updates to projected "menu" stays strictly ordered and matches server state
    const menuEl = new FakeSyncElement("menu-card");
    const menuClient = createDomSyncClient(wsUrl, {
      headers: { authorization: `Bearer ${rootToken}`, origin: server.url.origin },
    });
    cleanups.push(() => menuClient.close());
    menuClient.attach(menuEl as unknown as SyncTarget, "menu");
    await Bun.sleep(60);

    for (const stock of [4, 5, 6, 7, 8, 9, 10]) {
      menuClient.sendPatch("menu", [{ op: "replace", path: "/items/cro/stock", value: stock }]);
    }
    await Bun.sleep(120);
    expect(menuEl.children[0]?.getAttribute("stock")).toBe("10");

    // Concurrent HTTP burst also converges to exact final server value with zero diff corruption
    await Promise.all(
      [11, 12, 13, 14, 15].map((stock) =>
        callPatch("menu", [{ op: "replace", path: "/items/cro/stock", value: stock }]),
      ),
    );
    await Bun.sleep(100);
    const readRes = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${rootToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_document", arguments: { doc: "menu" } },
      }),
    });
    const readBody = (await readRes.json()) as { result: { content: Array<{ text: string }> } };
    const serverMenu = JSON.parse(readBody.result.content[0]!.text) as { items: { cro: { stock: number } } };
    expect(menuEl.children[0]?.getAttribute("stock")).toBe(String(serverMenu.items.cro.stock));
  });
});
