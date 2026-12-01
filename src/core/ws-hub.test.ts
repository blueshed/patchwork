import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import indexHtml from "../app/index.html";
import { APP_SCHEMAS, APP_VIEWS } from "../app/views.ts";
import { createDomSyncClient, type SyncTarget } from "./client/dom-sync.ts";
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

function startTestServer() {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-ws-"));
  writeFileSync(
    join(dir, "welcome.json"),
    JSON.stringify({ greeting: "Hello", status: "Ready", toastCount: 0 }),
  );
  writeFileSync(
    join(dir, "checklist.json"),
    JSON.stringify({ title: "Tasks", items: { a: { text: "First", done: false, order: 1 } } }),
  );
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ cards: [] }));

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
    rmSync(dir, { recursive: true, force: true });
  });

  return server;
}

describe("WebSocket hub and dom-sync client", () => {
  test("skips redundant snapshot when client already has the current SSR revision", async () => {
    const server = startTestServer();
    const wsUrl = server.url.toString().replace(/^http/, "ws") + "ws";

    // First fetch SSR so rev=1 is established
    const ssrRes = await fetch(server.url);
    expect(ssrRes.status).toBe(200);

    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(wsUrl);
    cleanups.push(() => ws.close());

    await new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
    ws.onmessage = (e) => received.push(JSON.parse(String(e.data)) as Record<string, unknown>);

    // Subscribe with matching rev=1 — should NOT resend snapshot; ping/pong confirms silence
    ws.send(JSON.stringify({ type: "subscribe", doc: "welcome", rev: 1 }));
    ws.send(JSON.stringify({ type: "ping" }));
    await Bun.sleep(50);

    expect(received).toEqual([{ type: "pong" }]);

    // Subscribe with stale rev=0 — DOES send fresh snapshot
    ws.send(JSON.stringify({ type: "subscribe", doc: "welcome", rev: 0 }));
    await Bun.sleep(50);

    expect(received.some((m) => m.type === "patch" && m.doc === "welcome")).toBe(true);
  });

  test("syncs two browser clients live over a single multiplexed socket", async () => {
    const server = startTestServer();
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

    // Alice bumps toastCount; Bob's greeting AND derived summary update live
    alice.sendPatch("welcome", [{ op: "replace", path: "/toastCount", value: 1 }]);
    await Bun.sleep(80);

    expect(bobCard.getAttribute("toast-count")).toBe("1");
    expect(bobSummary.getAttribute("toast-count")).toBe("1");
  });

  test("blocks cross-origin WebSocket upgrades with 403", async () => {
    const server = startTestServer();
    const res = await fetch(new URL("/ws", server.url), {
      headers: {
        origin: "https://evil.example",
        upgrade: "websocket",
        connection: "Upgrade",
      },
    });
    expect(res.status).toBe(403);
  });
});
