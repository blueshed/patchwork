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

    // A fresh store reading the same folder sees the persisted change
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

    // Views are read-only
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
});
