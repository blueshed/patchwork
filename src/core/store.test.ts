import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonPatchOperation } from "./json-patch.ts";
import { JsonDocumentStore, parseDocTarget } from "./store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("JsonDocumentStore", () => {
  test("creates, reads, and atomically patches documents on disk", async () => {
    const dir = makeTempDir();
    const store = new JsonDocumentStore(dir);

    await store.create("notes", { title: "Ideas", count: 0 });
    expect(await store.list()).toEqual(["notes"]);

    const events: Array<{ doc: string; rev: number; patch: JsonPatchOperation[] }> = [];
    store.subscribe((doc, patch, _val, rev) => events.push({ doc, rev, patch }));

    const updated = await store.patch<{ title: string; count: number }>("notes", [
      { op: "replace", path: "/count", value: 3 },
    ]);

    expect(updated.count).toBe(3);
    expect(events).toHaveLength(1);
    expect(events[0]!.rev).toBe(2);

    const fresh = new JsonDocumentStore(dir);
    expect(await fresh.get("notes")).toEqual({ title: "Ideas", count: 3 });
  });

  test("recomputes derived views and emits only the minimal diff", async () => {
    const dir = makeTempDir();
    const store = new JsonDocumentStore(dir, [
      {
        name: "summary",
        deps: ["tasks"],
        compute({ tasks }) {
          const items = Object.values((tasks as { items: Record<string, { done: boolean }> }).items);
          return {
            total: items.length,
            done: items.filter((i) => i.done).length,
          };
        },
      },
    ]);

    await store.create("tasks", { items: { a: { done: false }, b: { done: false } } });
    expect(await store.get("summary")).toEqual({ total: 2, done: 0 });

    const viewPatches: JsonPatchOperation[][] = [];
    store.subscribe((doc, patch) => {
      if (doc === "summary") viewPatches.push(patch);
    });

    await store.patch("tasks", [{ op: "replace", path: "/items/a/done", value: true }]);
    expect(viewPatches).toEqual([[{ op: "replace", path: "/done", value: 1 }]]);

    await expect(store.patch("summary", [{ op: "replace", path: "/done", value: 9 }])).rejects.toThrow(/read-only/);
  });

  test("supports parameterized views and rejects query params on plain documents", async () => {
    const dir = makeTempDir();
    const store = new JsonDocumentStore(dir, [
      {
        name: "search",
        deps: ["tasks"],
        parameterized: true,
        compute({ tasks }, params) {
          const q = (params.get("q") ?? "").toLowerCase();
          const list = (tasks as { list: string[] }).list;
          return { matches: list.filter((s) => s.toLowerCase().includes(q)) };
        },
      },
    ]);

    await store.create("tasks", { list: ["Buy milk", "Walk dog", "Buy bread"] });
    expect(await store.get("search?q=buy")).toEqual({ matches: ["Buy milk", "Buy bread"] });
    await expect(store.get("tasks?q=buy")).rejects.toThrow(/query parameters/);
    expect(parseDocTarget("search?b=2&a=1").canonical).toBe("search?a=1&b=2");
  });

  test("rejects invalid document names and circular view dependencies", () => {
    const dir = makeTempDir();
    const store = new JsonDocumentStore(dir);

    expect(() => store.defineView({ name: "../escape", deps: [], compute: () => ({}) })).toThrow(/Invalid document name/);
    store.defineView({ name: "v1", deps: ["v2"], compute: () => ({}) });
    expect(() => store.defineView({ name: "v2", deps: ["v1"], compute: () => ({}) })).toThrow(/Circular/);
  });

  test("serializes concurrent multi-doc transactions deadlock-free with zero oversell", async () => {
    const dir = makeTempDir();
    const store = new JsonDocumentStore(dir);

    await store.create("menu", { stock: 1 });
    await store.create("orders", { count: 0 });

    const takeLast = (docOrder: string[], buyer: string) =>
      store.transaction(docOrder, async (tx) => {
        const menu = await tx.get<{ stock: number }>("menu");
        const orders = await tx.get<{ count: number }>("orders");
        await Bun.sleep(10); // force interleaving if locks were not held
        if (menu.stock < 1) throw new Error(`Out of stock for ${buyer}`);
        tx.set("menu", { stock: menu.stock - 1 });
        tx.set("orders", { count: orders.count + 1 });
        return buyer;
      });

    // Opposite docName ordering must NOT deadlock, and exactly one buyer wins
    const results = await Promise.allSettled([
      takeLast(["orders", "menu"], "Ann"),
      takeLast(["menu", "orders"], "Jo"),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(await store.get("menu")).toEqual({ stock: 0 });
    expect(await store.get("orders")).toEqual({ count: 1 });
  });

  test("supports viewer-scoped views without leaking across viewers in viewCache", async () => {
    const dir = makeTempDir();
    const store = new JsonDocumentStore(dir, [
      {
        name: "my-feed",
        deps: ["ledger"],
        viewerScoped: true,
        compute({ ledger }, _params, ctx) {
          const rows = (ledger as { rows: Array<{ owner: string; amount: number }> }).rows;
          const id = ctx?.actor?.memberId;
          return { rows: rows.filter((r) => r.owner === id), hasRole: Boolean(ctx?.roles?.has("books")) };
        },
      },
    ]);

    await store.create("ledger", {
      rows: [
        { owner: "alice", amount: 10 },
        { owner: "bob", amount: 25 },
      ],
    });

    const aliceView = await store.get("my-feed", {
      actor: { memberId: "alice", isBdfl: false, isAgent: false, tokenHash: "a" },
      roles: new Set(["books"]),
    });
    const bobView = await store.get("my-feed", {
      actor: { memberId: "bob", isBdfl: false, isAgent: false, tokenHash: "b" },
      roles: new Set(),
    });

    expect(aliceView).toEqual({ rows: [{ owner: "alice", amount: 10 }], hasRole: true });
    expect(bobView).toEqual({ rows: [{ owner: "bob", amount: 25 }], hasRole: false });
  });
});
