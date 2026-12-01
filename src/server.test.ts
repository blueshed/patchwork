import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getIconLibrary } from "@awesome.me/webawesome/dist/components/icon/library.js";
import { Home } from "lucide";
import {
  applyPatchToElement,
  isSafeAttrName,
  parseDocRef,
  resolveItemTag,
  setJsonAttribute,
  toKebabCase,
  type DomElementLike,
} from "./core/client/dom-patch.ts";
import {
  createDomSyncClient,
  type DocPatchedEventDetail,
  type DocPatchEventDetail,
} from "./core/client/dom-sync.ts";
import {
  iconNodeToSvg,
  registerLucideIcons,
  resolveLucideIcon,
} from "./core/client/icons.ts";
import {
  applyPatch,
  diffJson,
  isJsonPatch,
  type JsonPatchOperation,
} from "./core/json-patch.ts";
import { runStdioBridge } from "./core/mcp.ts";
import {
  authorizeWrite,
  deriveSealKey,
  generateToken,
  hashToken,
  sealToken,
  unsealToken,
} from "./core/auth.ts";
import { createServer } from "./server.ts";
import { SqliteCollection } from "./core/sqlite-collection.ts";
import { JsonDocumentStore } from "./core/store.ts";

class FakeElement extends EventTarget implements DomElementLike {
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  textContent: string | null = "";
  private attrs = new Map<string, string>();
  readonly ownerDocument = {
    createElement: (tagName: string) => new FakeElement(tagName),
  };

  constructor(tagName: string) {
    super();
    this.tagName = tagName.toUpperCase();
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  appendChild<T extends DomElementLike>(node: T): T {
    const child = node as unknown as FakeElement;
    child.remove();
    child.parent = this;
    this.children.push(child);
    return node;
  }

  insertBefore<T extends DomElementLike>(
    node: T,
    ref: DomElementLike | null,
  ): T {
    const child = node as unknown as FakeElement;
    child.remove();
    child.parent = this;
    if (ref === null) {
      this.children.push(child);
      return node;
    }
    const idx = this.children.indexOf(ref as unknown as FakeElement);
    if (idx === -1) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    return node;
  }

  remove(): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx !== -1) this.parent.children.splice(idx, 1);
    this.parent = null;
  }
}

function openSocket(baseUrl: URL, cookie?: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const url = new URL("/ws", baseUrl);
    url.protocol = "ws:";
    const ws = cookie
      ? new (WebSocket as unknown as new (
          u: string,
          o: { headers: Record<string, string> },
        ) => WebSocket)(url.toString(), { headers: { cookie } })
      : new WebSocket(url.toString());
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket error")), {
      once: true,
    });
  });
}

function nextMessage(
  ws: WebSocket,
  predicate?: (msg: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (predicate && !predicate(parsed)) return;
      cleanup();
      resolve(parsed);
    };
    const onError = () => {
      cleanup();
      reject(new Error("WebSocket error"));
    };
    const cleanup = () => {
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
  });
}

async function mcpPost(
  baseUrl: URL,
  body: unknown,
  cookieOrAuth?: { cookie?: string; token?: string },
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookieOrAuth?.cookie) headers.cookie = cookieOrAuth.cookie;
  if (cookieOrAuth?.token) headers.authorization = `Bearer ${cookieOrAuth.token}`;
  const res = await fetch(new URL("/mcp", baseUrl), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

describe("json-patch", () => {
  test("applies add, replace, remove, copy, move, and test operations", () => {
    const initial: Record<string, unknown> = {
      count: 0,
      items: ["a", "x"],
      meta: { "a/b": "tilde~val", nested: [1, { k: "v" }] },
    };
    const patch: JsonPatchOperation[] = [
      { op: "test", path: "/count", value: 0 },
      { op: "test", path: "/meta/nested", value: [1, { k: "v" }] },
      { op: "replace", path: "/count", value: 1 },
      { op: "replace", path: "/items/1", value: "z" },
      { op: "add", path: "/items/-", value: "b" },
      { op: "copy", from: "/meta/a~1b", path: "/copied" },
      { op: "move", from: "/copied", path: "/moved" },
      { op: "remove", path: "/items/0" },
      { op: "remove", path: "/meta/a~1b" },
    ];

    const updated = applyPatch(initial, patch);
    expect(updated).toEqual({
      count: 1,
      items: ["z", "b"],
      meta: { nested: [1, { k: "v" }] },
      moved: "tilde~val",
    });
    expect(initial.count).toBe(0);
  });

  test("diffs arbitrary JSON documents into minimal RFC 6902 patches", () => {
    const prev: Record<string, unknown> = {
      done: 1,
      total: 3,
      allDone: false,
      stale: "remove-me",
      tags: ["a", "b", "c"],
      "a/b": 1,
    };
    const next = {
      done: 2,
      total: 3,
      allDone: false,
      added: true,
      tags: ["a", "B"],
      "a/b": 2,
    };

    const patch = diffJson(prev, next);
    expect(patch).toEqual([
      { op: "remove", path: "/stale" },
      { op: "replace", path: "/done", value: 2 },
      { op: "add", path: "/added", value: true },
      { op: "replace", path: "/tags/1", value: "B" },
      { op: "remove", path: "/tags/2" },
      { op: "replace", path: "/a~1b", value: 2 },
    ]);
    expect(applyPatch(prev, patch)).toEqual(next);
    expect(diffJson(next, next)).toEqual([]);

    const grown = diffJson([1], [1, 2, 3]);
    expect(applyPatch([1], grown)).toEqual([1, 2, 3]);
  });

  test("supports root add/replace and validates all patch shapes", () => {
    const patch: JsonPatchOperation[] = [
      { op: "replace", path: "", value: { greeting: "Hi" } },
      { op: "add", path: "", value: { greeting: "Added" } },
    ];
    expect(isJsonPatch(patch)).toBe(true);
    expect(isJsonPatch([{ op: "remove", path: "/a" }])).toBe(true);
    expect(isJsonPatch([{ op: "move", from: "/a", path: "/b" }])).toBe(true);
    expect(isJsonPatch([{ op: "copy", from: "/a", path: "/b" }])).toBe(true);
    expect(isJsonPatch([{ op: "unknown", path: "/a" }])).toBe(false);
    expect(isJsonPatch([{ op: "add", path: "/a" }])).toBe(false);
    expect(isJsonPatch([{ op: "move", path: "/a" }])).toBe(false);
    expect(isJsonPatch([null])).toBe(false);
    expect(isJsonPatch({ op: "replace", path: "/a", value: 1 })).toBe(false);
    expect(applyPatch({ greeting: "Old" }, patch)).toEqual({
      greeting: "Added",
    });
  });

  test("handles pointer traversal and error cases without mutating input", () => {
    const doc = { count: 1, list: ["a"], nested: { ok: true }, scalar: 5 };

    expect(() =>
      applyPatch(doc, [{ op: "replace", path: "no-slash", value: 2 }]),
    ).toThrow("Invalid JSON Pointer");
    expect(() =>
      applyPatch(doc, [{ op: "remove", path: "" }]),
    ).toThrow("Cannot remove root");
    expect(() =>
      applyPatch(doc, [{ op: "replace", path: "/list/abc", value: "b" }]),
    ).toThrow("Invalid array index");
    expect(() =>
      applyPatch(doc, [{ op: "replace", path: "/list/5", value: "b" }]),
    ).toThrow("out of bounds");
    expect(() =>
      applyPatch(doc, [{ op: "add", path: "/missing/child", value: 1 }]),
    ).toThrow('Path segment "missing" does not exist');
    expect(() =>
      applyPatch(doc, [{ op: "add", path: "/scalar/child", value: 1 }]),
    ).toThrow("not an object or array");
    expect(() =>
      applyPatch(doc, [{ op: "remove", path: "/missing" }]),
    ).toThrow('Path "/missing" does not exist');
    expect(() =>
      applyPatch(doc, [{ op: "test", path: "/missing/key", value: 1 }]),
    ).toThrow('Path "/missing/key" does not exist');
    expect(() =>
      applyPatch(doc, [{ op: "test", path: "/list/0", value: "wrong" }]),
    ).toThrow("Test operation failed");
    expect(() =>
      applyPatch(doc, [
        { op: "test", path: "/nested", value: { ok: true, extra: 1 } },
      ]),
    ).toThrow("Test operation failed");
    expect(() =>
      applyPatch(doc, [{ op: "test", path: "/nested", value: null }]),
    ).toThrow("Test operation failed");
    expect(() =>
      applyPatch(doc, [{ op: "add", path: "/list/0/sub", value: 1 }]),
    ).toThrow("not an object or array");

    expect(doc.count).toBe(1);
  });
});

describe("dom-patch", () => {
  test("parses doc refs, resolves item tags, and maps JSON primitives to HTML attributes", () => {
    expect(toKebabCase("toastCount")).toBe("toast-count");
    expect(parseDocRef("doc://checklist")).toBe("checklist");
    expect(parseDocRef("doc://../bad")).toBeNull();
    expect(parseDocRef("https://example.com")).toBeNull();

    const el = new FakeElement("hello-greeting");
    expect(resolveItemTag(el, "cards", { tag: "checklist-card" })).toBe(
      "checklist-card",
    );
    expect(resolveItemTag(el, "cards", { tag: "bad tag!" })).toBe("div");
    expect(resolveItemTag(el, "cards", { tag: "script" })).toBe("div");
    expect(resolveItemTag(el, "cards", { tag: "iframe" })).toBe("div");
    expect(resolveItemTag(el, "cards", { tag: "img" })).toBe("div");
    expect(resolveItemTag(el, "cards", { tag: "span" })).toBe("span");
    expect(isSafeAttrName("onclick")).toBe(false);
    expect(isSafeAttrName("onerror")).toBe(false);
    expect(isSafeAttrName("srcdoc")).toBe(false);
    expect(isSafeAttrName("online")).toBe(true);
    setJsonAttribute(el, "onclick", "alert(1)");
    setJsonAttribute(el, "onerror", "alert(1)");
    expect(el.hasAttribute("onclick")).toBe(false);
    expect(el.hasAttribute("onerror")).toBe(false);

    setJsonAttribute(el, "toastCount", 7);
    setJsonAttribute(el, "active", true);
    setJsonAttribute(el, "tag", "ignored");
    expect(el.getAttribute("toast-count")).toBe("7");
    expect(el.getAttribute("active")).toBe("");
    expect(el.hasAttribute("tag")).toBe(false);

    setJsonAttribute(el, "active", false);
    setJsonAttribute(el, "toastCount", null);
    expect(el.hasAttribute("active")).toBe(false);
    expect(el.hasAttribute("toast-count")).toBe(false);
  });

  test("supports data-field text bindings on standard HTML elements", () => {
    const titleEl = new FakeElement("title");
    titleEl.setAttribute("data-doc", "welcome");
    titleEl.setAttribute("data-field", "greeting");

    applyPatchToElement(titleEl, [
      { op: "replace", path: "", value: { greeting: "Hello!", toastCount: 1 } },
    ]);
    expect(titleEl.textContent).toBe("Hello!");
    expect(titleEl.hasAttribute("toast-count")).toBe(false);

    applyPatchToElement(titleEl, [
      { op: "replace", path: "/greeting", value: "Updated!" },
    ]);
    expect(titleEl.textContent).toBe("Updated!");

    applyPatchToElement(titleEl, [{ op: "remove", path: "/greeting" }]);
    expect(titleEl.textContent).toBe("");
  });

  test("applies root snapshots, field patches, and slotted child operations in Light DOM", () => {
    const root = new FakeElement("checklist-card");
    root.setAttribute("data-doc", "checklist");
    root.setAttribute("data-item-tag", "checklist-item");
    root.setAttribute("data-tags-tag", "tag-chip");
    root.setAttribute("stale-attr", "remove-me");

    applyPatchToElement(root, [
      {
        op: "replace",
        path: "",
        value: {
          title: "Launch",
          icon: "check",
          featured: true,
          items: [
            { id: "1", text: "One", done: false },
            { id: "2", text: "Two", done: true },
          ],
          tags: ["alpha"],
        },
      },
    ]);

    expect(root.getAttribute("data-doc")).toBe("checklist");
    expect(root.getAttribute("title")).toBe("Launch");
    expect(root.getAttribute("featured")).toBe("");
    expect(root.hasAttribute("stale-attr")).toBe(false);
    expect(root.children.length).toBe(3);

    const first = root.children[0]!;
    const second = root.children[1]!;
    const chip = root.children[2]!;
    expect(first.tagName).toBe("CHECKLIST-ITEM");
    expect(first.getAttribute("slot")).toBe("items");
    expect(first.getAttribute("text")).toBe("One");
    expect(first.hasAttribute("done")).toBe(false);
    expect(second.hasAttribute("done")).toBe(true);
    expect(chip.tagName).toBe("TAG-CHIP");
    expect(chip.getAttribute("value")).toBe("alpha");

    applyPatchToElement(root, [
      { op: "replace", path: "/items/0/done", value: true },
      { op: "remove", path: "/items/1/done" },
      {
        op: "add",
        path: "/items/-",
        value: { id: "3", text: "Three", done: false },
      },
      {
        op: "add",
        path: "/items/0",
        value: { id: "0", text: "Zero", done: false },
      },
      { op: "copy", from: "/items/0", path: "/items/-" },
      { op: "move", from: "/items/1", path: "/items/0" },
      {
        op: "replace",
        path: "/items/2",
        value: { id: "2b", text: "Two B", done: true },
      },
      { op: "replace", path: "/tags/0", value: "beta" },
      { op: "remove", path: "/featured" },
      { op: "remove", path: "/tags" },
    ]);

    expect(root.hasAttribute("featured")).toBe(false);
    const items = root.children.filter((c) => c.getAttribute("slot") === "items");
    expect(items[0]).toBe(first);
    expect(items.map((c) => c.getAttribute("text"))).toEqual([
      "One",
      "Zero",
      "Two B",
      "Three",
      "Zero",
    ]);
    expect(items[0]!.hasAttribute("done")).toBe(true);
    expect(items[2]!.hasAttribute("done")).toBe(true);
    expect(
      root.children.filter((c) => c.getAttribute("slot") === "tags"),
    ).toHaveLength(0);

    applyPatchToElement(root, [
      {
        op: "replace",
        path: "",
        value: {
          title: "Trimmed",
          items: [{ id: "1", text: "Updated In Place", done: false }],
        },
      },
    ]);
    expect(root.children.length).toBe(1);
    expect(root.children[0]).toBe(first);
    expect(first.getAttribute("text")).toBe("Updated In Place");
    expect(first.hasAttribute("done")).toBe(false);

    applyPatchToElement(root, [
      { op: "replace", path: "/items", value: ["x", "y"] },
      { op: "remove", path: "/items/1" },
    ]);
    expect(root.children.length).toBe(1);
    expect(root.children[0]!.getAttribute("value")).toBe("x");

    expect(() =>
      applyPatchToElement(root, [{ op: "replace", path: "bad", value: 1 }]),
    ).toThrow("Invalid JSON Pointer");
    expect(() =>
      applyPatchToElement(root, [{ op: "remove", path: "/items/abc" }]),
    ).toThrow("Invalid array index");
    expect(() =>
      applyPatchToElement(root, [{ op: "remove", path: "/items/99" }]),
    ).toThrow("out of bounds");
  });

  test("maps doc:// links to [data-doc] children without clobbering linked state", () => {
    const board = new FakeElement("main");
    board.setAttribute("data-doc", "workspace");

    applyPatchToElement(board, [
      {
        op: "replace",
        path: "",
        value: {
          cards: [
            { tag: "hello-greeting", ref: "doc://welcome" },
            {
              tag: "checklist-card",
              ref: "doc://checklist",
              dataItemTag: "checklist-item",
            },
          ],
        },
      },
    ]);

    expect(board.children.length).toBe(2);
    const greeting = board.children[0]!;
    const checklist = board.children[1]!;
    expect(greeting.tagName).toBe("HELLO-GREETING");
    expect(greeting.getAttribute("data-doc")).toBe("welcome");
    expect(checklist.tagName).toBe("CHECKLIST-CARD");
    expect(checklist.getAttribute("data-doc")).toBe("checklist");
    expect(checklist.getAttribute("data-item-tag")).toBe("checklist-item");

    applyPatchToElement(checklist, [
      {
        op: "replace",
        path: "",
        value: { title: "Hydrated", items: [{ id: "1", text: "A", done: true }] },
      },
    ]);
    expect(checklist.getAttribute("title")).toBe("Hydrated");
    expect(checklist.children.length).toBe(1);

    applyPatchToElement(board, [
      {
        op: "replace",
        path: "",
        value: {
          cards: [
            { tag: "hello-greeting", ref: "doc://welcome" },
            {
              tag: "checklist-card",
              ref: "doc://checklist",
              dataItemTag: "checklist-item",
            },
          ],
        },
      },
    ]);
    expect(checklist.getAttribute("title")).toBe("Hydrated");
    expect(checklist.children.length).toBe(1);

    applyPatchToElement(board, [
      { op: "copy", from: "/cards/1", path: "/cards/-" },
      { op: "replace", path: "/cards/2/ref", value: "doc://other" },
      {
        op: "replace",
        path: "/cards/0",
        value: { tag: "summary-bar", ref: "doc://summary" },
      },
      { op: "remove", path: "/cards/2/ref" },
    ]);
    expect(board.children[0]!.tagName).toBe("SUMMARY-BAR");
    expect(board.children[0]!.getAttribute("data-doc")).toBe("summary");
    expect(board.children[2]!.getAttribute("data-item-tag")).toBe("checklist-item");
    expect(board.children[2]!.hasAttribute("data-doc")).toBe(false);
  });
});

describe("icons", () => {
  test("serializes a Lucide IconNode to valid SVG markup", () => {
    const svg = iconNodeToSvg(Home);
    expect(svg).toStartWith("<svg ");
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain('stroke="currentColor"');
    expect(svg).toContain("<path ");
    expect(svg).toEndWith("</svg>");
  });

  test("resolves registered Lucide icons to SVG data URIs", () => {
    const uri = resolveLucideIcon("home");
    expect(uri).toStartWith("data:image/svg+xml,");
    expect(decodeURIComponent(uri)).toContain("<svg ");
    expect(resolveLucideIcon("sparkles")).toStartWith("data:image/svg+xml,");
    expect(resolveLucideIcon("trash-2")).toStartWith("data:image/svg+xml,");
  });

  test("returns an empty string for unknown icon names", () => {
    expect(resolveLucideIcon("nonexistent-icon")).toBe("");
  });

  test("registers Lucide as Web Awesome default icon library with mutator", () => {
    registerLucideIcons();
    const lib = getIconLibrary("default");
    expect(lib).toBeDefined();
    expect(lib?.resolver("home", "", "", false)).toStartWith(
      "data:image/svg+xml,",
    );

    const attrs = new Map<string, string>();
    const fakeSvg = {
      setAttribute(k: string, v: string) {
        attrs.set(k, v);
      },
    } as unknown as SVGElement;
    lib?.mutator?.(fakeSvg);
    expect(attrs.get("fill")).toBe("none");
    expect(attrs.get("stroke")).toBe("currentColor");
  });
});

describe("store", () => {
  test("validates names, supports chained derived views with diffs, and rejects cycles & view writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hello-store-"));
    try {
      const store = new JsonDocumentStore(dir);
      await expect(store.get("../etc/passwd")).rejects.toThrow(
        "Invalid document name",
      );
      await expect(store.get("does-not-exist-xyz")).rejects.toThrow(
        'Document "does-not-exist-xyz" not found',
      );
      await store.create("counter", { count: 1 });
      await expect(store.create("counter", { count: 2 })).rejects.toThrow(
        'Document "counter" already exists',
      );

      store.defineView({
        name: "doubled",
        deps: ["counter"],
        compute: ({ counter }) => ({
          value: (counter as { count: number }).count * 2,
        }),
      });
      store.defineView({
        name: "label",
        deps: ["doubled"],
        compute: ({ doubled }) => ({
          text: `Value: ${(doubled as { value: number }).value}`,
        }),
      });

      expect(() =>
        store.defineView({ name: "doubled", deps: ["counter"], compute: () => ({}) }),
      ).toThrow("already defined");
      expect(() =>
        store.defineView({ name: "self", deps: ["self"], compute: () => ({}) }),
      ).toThrow("Circular view dependency");
      store.defineView({ name: "a", deps: ["b"], compute: () => ({}) });
      expect(() =>
        store.defineView({ name: "b", deps: ["a"], compute: () => ({}) }),
      ).toThrow("Circular view dependency");

      expect(store.isView("doubled")).toBe(true);
      expect(store.isView("counter")).toBe(false);
      expect(await store.get("label")).toEqual({ text: "Value: 2" });

      await expect(
        store.patch("doubled", [{ op: "replace", path: "/value", value: 9 }]),
      ).rejects.toThrow("read-only derived view");
      await expect(store.create("doubled", { value: 9 })).rejects.toThrow(
        "read-only derived view",
      );

      const events: Array<{ doc: string; patch: JsonPatchOperation[] }> = [];
      const unsubscribe = store.subscribe((doc, patch) => {
        events.push({ doc, patch });
      });
      await store.patch("counter", [{ op: "replace", path: "/count", value: 5 }]);
      unsubscribe();

      expect(events).toEqual([
        { doc: "counter", patch: [{ op: "replace", path: "/count", value: 5 }] },
        { doc: "doubled", patch: [{ op: "replace", path: "/value", value: 10 }] },
        { doc: "label", patch: [{ op: "replace", path: "/text", value: "Value: 10" }] },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("server", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "hello-data-"));
  const initialWelcome = {
    greeting: "Hello from JSON!",
    status: "Loaded from welcome.json.",
    icon: "home",
    buttonLabel: "Notify",
    toastCount: 3,
  };
  const initialChecklist = {
    title: "Test Checklist",
    icon: "check",
    items: [
      { id: "1", text: "First item", done: false },
      { id: "2", text: 'Done & "quoted"', done: true },
    ],
  };
  const initialWorkspace = {
    cards: [
      { tag: "hello-greeting", ref: "doc://welcome" },
      { tag: "summary-bar", ref: "doc://summary" },
      {
        tag: "checklist-card",
        ref: "doc://checklist",
        dataItemTag: "checklist-item",
      },
    ],
  };

  await Bun.write(
    join(dataDir, "welcome.json"),
    `${JSON.stringify(initialWelcome, null, 2)}\n`,
  );
  await Bun.write(
    join(dataDir, "checklist.json"),
    `${JSON.stringify(initialChecklist, null, 2)}\n`,
  );
  await Bun.write(
    join(dataDir, "workspace.json"),
    `${JSON.stringify(initialWorkspace, null, 2)}\n`,
  );

  const ROOT_TOKEN = "test-root-token-bdfl";
  const devServer = createServer({
    port: 0,
    development: true,
    dataDir,
    rootToken: ROOT_TOKEN,
  });
  const prodServer = createServer({
    port: 0,
    development: false,
    dataDir,
    rootToken: ROOT_TOKEN,
  });

  const signIn = async (baseUrl: URL, token = ROOT_TOKEN): Promise<string> => {
    const res = await fetch(new URL(`/auth/${token}`, baseUrl), {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    const setCookie = res.headers.get("set-cookie") ?? "";
    return setCookie.split(";")[0]!;
  };

  const bdflCookie = await signIn(devServer.url);

  afterAll(async () => {
    devServer.stop(true);
    prodServer.stop(true);
    await rm(dataDir, { recursive: true, force: true });
  });

  test("renders linked documents and derived views recursively into Light DOM SSR", async () => {
    const res = await fetch(devServer.url, { headers: { cookie: bdflCookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");

    const html = await res.text();
    expect(html).toContain(
      '<title data-doc="welcome" data-field="greeting" data-rev="1">Hello from JSON!</title>',
    );
    expect(html).toContain('<main data-doc="workspace" data-rev="1">');
    expect(html).toContain(
      '<hello-greeting slot="cards" data-doc="welcome" data-rev="1" greeting="Hello from JSON!"',
    );
    expect(html).toContain(
      '<summary-bar slot="cards" data-doc="summary" data-rev="1" title="Hello from JSON!" done="1" total="2" remaining="1" toast-count="3"></summary-bar>',
    );
    expect(html).toContain(
      '<checklist-card slot="cards" data-doc="checklist" data-item-tag="checklist-item" data-rev="1" title="Test Checklist" icon="check">',
    );
    expect(html).toContain(
      '<checklist-item slot="items" id="1" text="First item"></checklist-item>',
    );
    expect(html).toContain(
      '<checklist-item slot="items" id="2" text="Done &amp; &quot;quoted&quot;" done></checklist-item>',
    );
    expect(html).not.toContain('id="app-state"');
    expect(html).toContain("<wa-toast");
  });

  test("serves bundled CSS and JS assets", async () => {
    const html = await (await fetch(devServer.url, { headers: { cookie: bdflCookie } })).text();
    const assetUrls = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map(
      (match) => match[1]!,
    );

    expect(assetUrls.length).toBeGreaterThanOrEqual(2);

    for (const assetUrl of assetUrls) {
      const res = await fetch(new URL(assetUrl, devServer.url));
      expect(res.status).toBe(200);
      const contentType = res.headers.get("content-type") ?? "";
      expect(
        contentType.includes("text/css") ||
          contentType.includes("text/javascript"),
      ).toBe(true);
    }
  });

  test("returns 426 for non-WebSocket requests to /ws", async () => {
    expect((await fetch(new URL("/ws", devServer.url))).status).toBe(401);
    expect(
      (await fetch(new URL("/ws", devServer.url), { headers: { cookie: bdflCookie } })).status,
    ).toBe(426);
  });

  test("multiplexes subscriptions, broadcasts, derived view diffs, and errors over a single /ws socket per tab", async () => {
    const [tabA, tabB] = await Promise.all([
      openSocket(devServer.url, bdflCookie),
      openSocket(devServer.url, bdflCookie),
    ]);

    try {
      // Error on missing doc returns error frame without closing the socket
      const missingWait = nextMessage(tabA);
      tabA.send(JSON.stringify({ type: "subscribe", doc: "missing-doc" }));
      const missingErr = await missingWait;
      expect(missingErr.type).toBe("error");
      expect(missingErr.doc).toBe("missing-doc");
      expect(String(missingErr.error)).toContain("not found");

      // Subscribe tabA without rev (gets snapshots); tabB WITH matching SSR rev=1 (gets ZERO snapshot!)
      const snapWelcomeA = nextMessage(tabA, (m) => m.doc === "welcome");
      const snapChecklistA = nextMessage(tabA, (m) => m.doc === "checklist");
      const snapSummaryA = nextMessage(tabA, (m) => m.doc === "summary");

      tabA.send(JSON.stringify({ type: "subscribe", doc: "welcome" }));
      tabA.send(JSON.stringify({ type: "subscribe", doc: "checklist" }));
      tabA.send(JSON.stringify({ type: "subscribe", doc: "summary" }));
      tabB.send(JSON.stringify({ type: "subscribe", doc: "welcome", rev: 1 }));

      const welcomeSnapMsg = await snapWelcomeA;
      expect(welcomeSnapMsg.rev).toBe(1);
      expect(welcomeSnapMsg.patch).toEqual([
        { op: "replace", path: "", value: initialWelcome },
      ]);
      expect((await snapChecklistA).patch).toEqual([
        { op: "replace", path: "", value: initialChecklist },
      ]);
      expect((await snapSummaryA).patch).toEqual([
        {
          op: "replace",
          path: "",
          value: {
            title: "Hello from JSON!",
            done: 1,
            total: 2,
            remaining: 1,
            allDone: false,
            toastCount: 3,
          },
        },
      ]);

      // Patching welcome updates tabA, tabB, AND cascades summary diff on tabA
      const toastPatch: JsonPatchOperation[] = [
        { op: "replace", path: "/toastCount", value: 4 },
      ];
      const waitA = nextMessage(tabA, (m) => m.doc === "welcome");
      const waitB = nextMessage(tabB, (m) => m.doc === "welcome");
      const waitSummaryToast = nextMessage(tabA, (m) => m.doc === "summary");
      tabA.send(
        JSON.stringify({ type: "patch", doc: "welcome", patch: toastPatch }),
      );

      // tabB skipped the initial snapshot and its very first message is the live delta patch (rev 2)!
      const msgA = await waitA;
      const msgB = await waitB;
      expect(msgA.rev).toBe(2);
      expect(msgA.patch).toEqual(toastPatch);
      expect(msgB.rev).toBe(2);
      expect(msgB.patch).toEqual(toastPatch);
      expect((await waitSummaryToast).patch).toEqual([
        { op: "replace", path: "/toastCount", value: 4 },
      ]);

      // Patching checklist cascades minimal diff to summary (allDone -> true!)
      const checkPatch: JsonPatchOperation[] = [
        { op: "replace", path: "/items/0/done", value: true },
      ];
      const waitCheck = nextMessage(tabA, (m) => m.doc === "checklist");
      const waitSummaryDone = nextMessage(tabA, (m) => m.doc === "summary");
      tabA.send(
        JSON.stringify({ type: "patch", doc: "checklist", patch: checkPatch }),
      );
      expect((await waitCheck).patch).toEqual(checkPatch);
      expect((await waitSummaryDone).patch).toEqual([
        { op: "replace", path: "/done", value: 2 },
        { op: "replace", path: "/remaining", value: 0 },
        { op: "replace", path: "/allDone", value: true },
      ]);

      // Unsubscribe works cleanly
      tabB.send(JSON.stringify({ type: "unsubscribe", doc: "welcome" }));

      // Writing to read-only derived view returns error frame on same socket
      const readOnlyWait = nextMessage(tabA, (m) => m.type === "error");
      tabA.send(
        JSON.stringify({
          type: "patch",
          doc: "summary",
          patch: [{ op: "replace", path: "/done", value: 0 }],
        }),
      );
      expect(String((await readOnlyWait).error)).toContain(
        "read-only derived view",
      );

      // SSR immediately reflects both updated source docs and derived view
      const refreshedHtml = await (
        await fetch(devServer.url, { headers: { cookie: bdflCookie } })
      ).text();
      expect(refreshedHtml).toContain('toast-count="4"');
      expect(refreshedHtml).toContain(
        '<summary-bar slot="cards" data-doc="summary" data-rev="3" title="Hello from JSON!" done="2" total="2" remaining="0" all-done toast-count="4"></summary-bar>',
      );

      // Protocol error frames: invalid JSON, invalid envelope, unknown type, bad patch, failing patch
      const badJsonWait = nextMessage(tabA, (m) => m.type === "error");
      tabA.send("{not-json");
      expect(String((await badJsonWait).error)).toContain("Invalid JSON");

      const badEnvWait = nextMessage(tabA, (m) => m.type === "error");
      tabA.send(JSON.stringify({ foo: "bar" }));
      expect(String((await badEnvWait).error)).toContain("Expected");

      const unknownTypeWait = nextMessage(tabA, (m) => m.type === "error");
      tabA.send(JSON.stringify({ type: "bogus", doc: "welcome" }));
      expect(String((await unknownTypeWait).error)).toContain("Unknown message");

      const nonPatchWait = nextMessage(tabA, (m) => m.type === "error");
      tabA.send(
        JSON.stringify({ type: "patch", doc: "welcome", patch: { op: "replace" } }),
      );
      expect(String((await nonPatchWait).error)).toContain("RFC 6902");

      const errWait = nextMessage(tabA, (m) => m.type === "error");
      tabA.send(
        JSON.stringify({
          type: "patch",
          doc: "welcome",
          patch: [{ op: "replace", path: "/missing", value: 1 }],
        }),
      );
      expect(String((await errWait).error)).toContain("/missing");
    } finally {
      tabA.close();
      tabB.close();
    }
  });

  test("createDomSyncClient multiplexes multiple elements and docs over exactly 1 WebSocket", async () => {
    const wsUrl = new URL("/ws", devServer.url);
    wsUrl.protocol = "ws:";

    // Simulate SSR-rendered welcome elements already at rev=2 (should receive ZERO initial snapshot!)
    const titleEl = new FakeElement("title");
    titleEl.setAttribute("data-doc", "welcome");
    titleEl.setAttribute("data-field", "greeting");
    titleEl.setAttribute("data-rev", "2");
    titleEl.textContent = "Hello from JSON!";

    const greetingEl = new FakeElement("hello-greeting");
    greetingEl.setAttribute("data-doc", "welcome");
    greetingEl.setAttribute("data-rev", "2");
    greetingEl.setAttribute("greeting", "Hello from JSON!");

    let welcomeSnapshots = 0;
    greetingEl.addEventListener("doc-patched", (event) => {
      if ((event as CustomEvent<DocPatchedEventDetail>).detail.isSnapshot) {
        welcomeSnapshots++;
      }
    });

    const cardEl = new FakeElement("checklist-card");
    cardEl.setAttribute("data-doc", "checklist");
    cardEl.setAttribute("data-item-tag", "checklist-item");

    const summaryEl = new FakeElement("summary-bar");
    summaryEl.setAttribute("data-doc", "summary");

    const errors: Array<{ message: string; doc?: string }> = [];

    let resolveAdded!: () => void;
    const addedPromise = new Promise<void>((r) => {
      resolveAdded = r;
    });
    let resolveSummaryUpdated!: () => void;
    const summaryUpdatedPromise = new Promise<void>((r) => {
      resolveSummaryUpdated = r;
    });
    let resolveErr!: () => void;
    const errPromise = new Promise<void>((r) => {
      resolveErr = r;
    });

    cardEl.addEventListener("doc-patched", (event) => {
      const detail = (event as CustomEvent<DocPatchedEventDetail>).detail;
      if (!detail.isSnapshot && cardEl.children.length === 3) {
        resolveAdded();
      }
    });

    summaryEl.addEventListener("doc-patched", (event) => {
      const detail = (event as CustomEvent<DocPatchedEventDetail>).detail;
      if (!detail.isSnapshot && summaryEl.getAttribute("total") === "3") {
        resolveSummaryUpdated();
      }
    });

    const client = createDomSyncClient(wsUrl.toString(), {
      headers: { cookie: bdflCookie },
      onError(message, doc) {
        errors.push({ message, doc });
        resolveErr();
      },
    });

    try {
      client.attach(titleEl, "welcome");
      client.attach(greetingEl, "welcome");
      client.attach(cardEl, "checklist");
      client.attach(summaryEl, "summary");

      // Dispatch a queued doc-patch event on checklist before socket opens
      cardEl.dispatchEvent(
        new CustomEvent<DocPatchEventDetail>("doc-patch", {
          detail: {
            patch: [
              {
                op: "add",
                path: "/items/-",
                value: { id: "3", text: "From multiplexed DOM sync", done: false },
              },
            ],
          },
        }),
      );

      await Promise.all([addedPromise, summaryUpdatedPromise]);

      // Exactly 1 WebSocket handles all 4 elements, and SSR-hydrated welcome received ZERO redundant snapshots!
      expect(devServer.pendingWebSockets).toBe(1);
      expect(welcomeSnapshots).toBe(0);
      expect(titleEl.textContent).toBe("Hello from JSON!");
      expect(greetingEl.getAttribute("greeting")).toBe("Hello from JSON!");
      expect(cardEl.getAttribute("data-rev")).toBe("3");
      expect(summaryEl.getAttribute("data-rev")).toBe("4");
      expect(cardEl.children.length).toBe(3);
      expect(cardEl.children[2]!.getAttribute("text")).toBe(
        "From multiplexed DOM sync",
      );
      expect(summaryEl.getAttribute("total")).toBe("3");
      expect(summaryEl.hasAttribute("all-done")).toBe(false);

      // Re-attaching a second element dynamically hydrates it immediately on the same socket
      const extraTitle = new FakeElement("span");
      extraTitle.setAttribute("data-field", "greeting");
      const extraHydrated = new Promise<void>((r) => {
        extraTitle.addEventListener("doc-patched", () => r(), { once: true });
      });
      client.attach(extraTitle, "welcome");
      await extraHydrated;
      expect(extraTitle.textContent).toBe("Hello from JSON!");
      expect(devServer.pendingWebSockets).toBe(1);

      // Errors on read-only view report doc + error without killing the socket
      client.sendPatch("summary", [{ op: "replace", path: "/done", value: 9 }]);
      await errPromise;
      expect(errors[0]?.doc).toBe("summary");
      expect(errors[0]?.message).toContain("read-only derived view");

      client.detach(extraTitle);
      client.detach(titleEl);
      client.detach(greetingEl);
    } finally {
      client.close();
    }
  });

  test("exposes generic MCP server at /mcp covering documents, views, errors, and stdio bridge", async () => {
    expect((await fetch(new URL("/mcp", devServer.url))).status).toBe(405);
    expect(
      (await fetch(new URL("/mcp", devServer.url), { method: "DELETE" })).status,
    ).toBe(204);
    const badParse = await fetch(new URL("/mcp", devServer.url), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bdflCookie },
      body: "{bad",
    });
    expect(badParse.status).toBe(400);

    const init = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    });
    expect(init.status).toBe(200);
    expect(
      (init.json?.result as { serverInfo?: { name: string } })?.serverInfo?.name,
    ).toBe("patchwork-mcp");

    expect(
      (
        await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
          jsonrpc: "2.0",
          method: "notifications/initialized",
        })
      ).status,
    ).toBe(202);

    expect(
      (await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( { jsonrpc: "2.0", id: 2, method: "ping" }))
        .json?.result,
    ).toEqual({});

    expect(
      (await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( "not-an-object")).json?.error,
    ).toBeDefined();
    expect(
      (await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( { jsonrpc: "1.0", id: 3 })).json?.error,
    ).toBeDefined();
    expect(
      (
        await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
          jsonrpc: "2.0",
          id: 4,
          method: "unknown/method",
        })
      ).json?.error,
    ).toBeDefined();

    const toolsRes = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/list",
    });
    const tools = (toolsRes.json?.result as { tools: { name: string }[] }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "list_documents",
      "get_document",
      "create_document",
      "patch_document",
    ]);

    const listCall = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "list_documents", arguments: {} },
    });
    const listed = JSON.parse(
      (listCall.json?.result as { content: { text: string }[] }).content[0]!.text,
    ) as {
      documents: Array<{
        name: string;
        kind: string;
        readOnly: boolean;
        deps?: string[];
      }>;
    };
    expect(listed.documents.find((d) => d.name === "summary")).toEqual({
      name: "summary",
      kind: "view",
      readOnly: true,
      deps: ["welcome", "checklist"],
    });
    expect(listed.documents.find((d) => d.name === "workspace")?.kind).toBe(
      "document",
    );

    const createCall = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 61,
      method: "tools/call",
      params: {
        name: "create_document",
        arguments: { doc: "notes", data: { heading: "Scratchpad" } },
      },
    });
    expect(
      (createCall.json?.result as { content: { text: string }[] }).content[0]!
        .text,
    ).toContain("Scratchpad");

    const badCreate = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 62,
      method: "tools/call",
      params: { name: "create_document", arguments: {} },
    });
    expect((badCreate.json?.result as { isError?: boolean }).isError).toBe(true);

    const missingDocGet = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 63,
      method: "tools/call",
      params: { name: "get_document", arguments: {} },
    });
    expect((missingDocGet.json?.result as { isError?: boolean }).isError).toBe(
      true,
    );

    const getView = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "get_document", arguments: { doc: "summary" } },
    });
    expect(
      JSON.parse(
        (getView.json?.result as { content: { text: string }[] }).content[0]!.text,
      ).total,
    ).toBe(3);

    const patchViewErr = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 71,
      method: "tools/call",
      params: {
        name: "patch_document",
        arguments: {
          doc: "summary",
          patch: [{ op: "replace", path: "/done", value: 99 }],
        },
      },
    });
    expect((patchViewErr.json?.result as { isError?: boolean }).isError).toBe(
      true,
    );

    expect(
      (
        await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {},
        })
      ).json?.error,
    ).toBeDefined();

    const unknownTool = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "nope" },
    });
    expect((unknownTool.json?.result as { isError?: boolean }).isError).toBe(
      true,
    );

    const missingPatchDoc = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "patch_document", arguments: { patch: [] } },
    });
    expect((missingPatchDoc.json?.result as { isError?: boolean }).isError).toBe(
      true,
    );

    const invalidPatchTool = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "patch_document",
        arguments: { doc: "welcome", patch: "bad" },
      },
    });
    expect(
      (invalidPatchTool.json?.result as { isError?: boolean }).isError,
    ).toBe(true);

    const badResource = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 11,
      method: "resources/read",
      params: { uri: "http://invalid" },
    });
    expect(badResource.json?.error).toBeDefined();

    const missingResource = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 12,
      method: "resources/read",
      params: { uri: "doc://missing" },
    });
    expect(missingResource.json?.error).toBeDefined();

    const resourcesRes = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
      jsonrpc: "2.0",
      id: 13,
      method: "resources/list",
    });
    const resources = (
      resourcesRes.json?.result as { resources: { uri: string }[] }
    ).resources;
    expect(resources.map((r) => r.uri)).toContain("doc://welcome");
    expect(resources.map((r) => r.uri)).toContain("doc://checklist");
    expect(resources.map((r) => r.uri)).toContain("doc://workspace");
    expect(resources.map((r) => r.uri)).toContain("doc://summary");
    expect(resources.map((r) => r.uri)).toContain("doc://notes");

    // Live multiplexed WebSocket broadcasts from MCP patch_document
    const ws = await openSocket(devServer.url, bdflCookie);
    try {
      const snapCheck = nextMessage(ws, (m) => m.doc === "checklist");
      const snapSummary = nextMessage(ws, (m) => m.doc === "summary");
      ws.send(JSON.stringify({ type: "subscribe", doc: "checklist" }));
      ws.send(JSON.stringify({ type: "subscribe", doc: "summary" }));
      await Promise.all([snapCheck, snapSummary]);

      const checklistBroadcast = nextMessage(ws, (m) => m.doc === "checklist");
      const summaryBroadcast = nextMessage(ws, (m) => m.doc === "summary");
      await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "checklist",
            patch: [
              {
                op: "add",
                path: "/items/-",
                value: { id: "4", text: "Added via MCP", done: true },
              },
            ],
          },
        },
      });
      expect((await checklistBroadcast).patch).toEqual([
        {
          op: "add",
          path: "/items/-",
          value: { id: "4", text: "Added via MCP", done: true },
        },
      ]);
      expect((await summaryBroadcast).patch).toEqual([
        { op: "replace", path: "/done", value: 3 },
        { op: "replace", path: "/total", value: 4 },
      ]);

      const readRes = await ((body: unknown) => mcpPost(devServer.url, body, { cookie: bdflCookie }))( {
        jsonrpc: "2.0",
        id: 16,
        method: "resources/read",
        params: { uri: "doc://summary" },
      });
      const contents = (
        readRes.json?.result as { contents: { text: string }[] }
      ).contents;
      const summary = JSON.parse(contents[0]!.text) as {
        done: number;
        total: number;
      };
      expect(summary.done).toBe(3);
      expect(summary.total).toBe(4);
    } finally {
      ws.close();
    }

    // Stdio bridge happy path + connection failure path
    const encoder = new TextEncoder();
    const stdioOut: string[] = [];
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n` +
              `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
          ),
        );
        controller.close();
      },
    });
    await runStdioBridge({
      endpoint: new URL("/mcp", devServer.url).toString(),
      token: ROOT_TOKEN,
      input,
      write: (chunk) => stdioOut.push(chunk),
    });
    expect(stdioOut.length).toBe(1);
    expect(JSON.parse(stdioOut[0]!).result).toEqual({});

    const errOut: string[] = [];
    const failInput = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\n`,
          ),
        );
        controller.close();
      },
    });
    await runStdioBridge({
      endpoint: "http://127.0.0.1:1/mcp",
      input: failInput,
      write: (chunk) => errOut.push(chunk),
    });
    expect(JSON.parse(errOut[0]!).error.code).toBe(-32000);
  });

  test("production mode serves minified page and assets", async () => {
    const prodCookie = await signIn(prodServer.url);
    const res = await fetch(prodServer.url, { headers: { cookie: prodCookie } });
    expect(res.status).toBe(200);

    const html = await res.text();
    expect(html).not.toContain("data-bun-dev-server-script");

    const jsMatch = html.match(/src="([^"]+\.js)"/);
    expect(jsMatch?.[1]).toBeDefined();

    const jsRes = await fetch(new URL(jsMatch![1]!, prodServer.url));
    expect(jsRes.status).toBe(200);
    const jsBody = await jsRes.text();
    expect(jsBody.length).toBeGreaterThan(0);
  });
});

describe("auth & trust rules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hello-auth-"));
  const ROOT_TOKEN = "bdfl-secret-root-token-128bit";

  await Bun.write(
    join(dir, "welcome.json"),
    JSON.stringify({ greeting: "Hi" }, null, 2),
  );
  await Bun.write(
    join(dir, "checklist.json"),
    JSON.stringify({ title: "Tasks", items: [] }, null, 2),
  );
  await Bun.write(
    join(dir, "workspace.json"),
    JSON.stringify(
      {
        cards: [
          { tag: "hello-greeting", ref: "doc://welcome" },
          { tag: "members-card", ref: "doc://members" },
        ],
      },
      null,
      2,
    ),
  );

  const server = createServer({
    port: 0,
    development: true,
    dataDir: dir,
    rootToken: ROOT_TOKEN,
  });

  afterAll(async () => {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  async function signInLink(
    linkOrToken: string,
  ): Promise<{ res: Response; cookie: string }> {
    const path = linkOrToken.startsWith("/auth/")
      ? linkOrToken
      : `/auth/${linkOrToken}`;
    const res = await fetch(new URL(path, server.url), { redirect: "manual" });
    const setCookie = res.headers.get("set-cookie") ?? "";
    return { res, cookie: setCookie.split(";")[0] ?? "" };
  }

  async function action(
    cookie: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(new URL("/auth/action", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function readMembersView(cookie: string): Promise<Record<string, unknown>> {
    const res = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_document", arguments: { doc: "members" } },
      },
      { cookie },
    );
    const text = (
      res.json?.result as { content: Array<{ text: string }> }
    ).content[0]!.text;
    return JSON.parse(text) as Record<string, unknown>;
  }

  test("seals 128-bit tokens with AES-GCM derived from ROOT_TOKEN and fails with wrong key", () => {
    const token = generateToken();
    expect(Buffer.from(token, "base64url").length).toBe(16);
    expect(hashToken(token)).toHaveLength(64);

    const key = deriveSealKey(ROOT_TOKEN);
    const wrongKey = deriveSealKey("other-secret");
    const sealed = sealToken(token, key);
    expect(sealed).not.toContain(token);
    expect(unsealToken(sealed, key)).toBe(token);
    expect(() => unsealToken(sealed, wrongKey)).toThrow();
    expect(() => unsealToken("short", key)).toThrow("Invalid sealed token");
  });

  test("rejects unauthenticated requests with short note and enforces cookie attributes on sign-in", async () => {
    const home = await fetch(server.url);
    expect(home.status).toBe(401);
    const homeHtml = await home.text();
    expect(homeHtml).toContain("sign-in link");
    expect(homeHtml).not.toContain("hello-greeting");
    expect(homeHtml).not.toContain("workspace");

    expect((await fetch(new URL("/ws", server.url))).status).toBe(401);
    expect(
      (await mcpPost(server.url, { jsonrpc: "2.0", id: 1, method: "ping" }))
        .status,
    ).toBe(401);
    expect((await action("", { kind: "invite", name: "Eve" })).status).toBe(401);

    // Sign in as BDFL via ROOT_TOKEN
    const bdflSignIn = await signInLink(ROOT_TOKEN);
    expect(bdflSignIn.res.status).toBe(302);
    expect(bdflSignIn.res.headers.get("location")).toBe("/");
    const setCookie = bdflSignIn.res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=31536000");

    // POST /auth/logout clears the cookie without invalidating the link
    const logoutRes = await fetch(new URL("/auth/logout", server.url), {
      method: "POST",
      headers: { cookie: bdflSignIn.cookie },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await signInLink(ROOT_TOKEN)).res.status).toBe(302);

    // Verify ROOT_TOKEN is NEVER stored on disk in data/members.json
    const diskText = await Bun.file(join(dir, "members.json")).text();
    expect(diskText).not.toContain(ROOT_TOKEN);
    expect(diskText).not.toContain(hashToken(ROOT_TOKEN));
  });

  test("enforces invites, link visibility, read-only rules, BDFL precedence, link replacement, and removal lifecycle", async () => {
    const { cookie: bdflCookie } = await signInLink(ROOT_TOKEN);

    // BDFL invites Alice and Dave
    const invAlice = await action(bdflCookie, { kind: "invite", name: "Alice" });
    expect(invAlice.status).toBe(200);
    const aliceId = String(invAlice.json.id);
    const aliceLink = String(invAlice.json.link);
    const aliceToken = aliceLink.slice("/auth/".length);
    expect(Buffer.from(aliceToken, "base64url").length).toBe(16);

    const invDave = await action(bdflCookie, { kind: "invite", name: "Dave" });
    expect(invDave.status).toBe(200);
    const daveId = String(invDave.json.id);
    const daveLink = String(invDave.json.link);

    // Disk never stores raw tokens — only hash + sealed copy
    const diskText = await Bun.file(join(dir, "members.json")).text();
    expect(diskText).not.toContain(aliceToken);
    expect(diskText).toContain(hashToken(aliceToken));

    // Alice signs in and invites Bob
    const { cookie: aliceCookie } = await signInLink(aliceLink);
    const { cookie: daveCookie } = await signInLink(daveLink);

    const invBob = await action(aliceCookie, { kind: "invite", name: "Bob" });
    expect(invBob.status).toBe(200);
    const bobId = String(invBob.json.id);
    const bobLink = String(invBob.json.link);
    const { cookie: bobCookie } = await signInLink(bobLink);

    // Bob invites Carol
    const invCarol = await action(bobCookie, { kind: "invite", name: "Carol" });
    expect(invCarol.status).toBe(200);
    const carolId = String(invCarol.json.id);
    const carolLink = String(invCarol.json.link);
    const { cookie: carolCookie } = await signInLink(carolLink);

    // Link visibility:
    // Alice sees Alice + Bob, NOT BDFL, Dave, or Carol
    const aliceView = await readMembersView(aliceCookie);
    const aliceMembers = aliceView.members as Array<Record<string, unknown>>;
    expect(aliceMembers.find((m) => m.id === "bdfl")?.link).toBeUndefined();
    expect(aliceMembers.find((m) => m.id === aliceId)?.link).toBe(aliceLink);
    expect(aliceMembers.find((m) => m.id === bobId)?.link).toBe(bobLink);
    expect(aliceMembers.find((m) => m.id === daveId)?.link).toBeUndefined();
    expect(aliceMembers.find((m) => m.id === carolId)?.link).toBeUndefined();
    expect(JSON.stringify(aliceView)).not.toContain("tokenHash");
    expect(JSON.stringify(aliceView)).not.toContain("tokenSealed");

    // BDFL sees everyone including BDFL
    const bdflView = await readMembersView(bdflCookie);
    const bdflMembers = bdflView.members as Array<Record<string, unknown>>;
    expect(bdflMembers.find((m) => m.id === "bdfl")?.link).toBe(`/auth/${ROOT_TOKEN}`);
    expect(bdflMembers.find((m) => m.id === aliceId)?.link).toBe(aliceLink);
    expect(bdflMembers.find((m) => m.id === bobId)?.link).toBe(bobLink);
    expect(bdflMembers.find((m) => m.id === carolId)?.link).toBe(carolLink);

    // Direct raw JSON Patch to "members" is blocked by the single trust function
    const rawMembersPatch = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "members",
            patch: [{ op: "replace", path: "/members/0/name", value: "Hacked" }],
          },
        },
      },
      { cookie: bdflCookie },
    );
    expect((rawMembersPatch.json?.result as { isError?: boolean }).isError).toBe(true);

    // Read-only rules:
    expect(
      (await action(aliceCookie, { kind: "set-readonly", targetId: bobId, reason: "  " })).status,
    ).toBe(403);
    expect(
      (await action(aliceCookie, { kind: "set-readonly", targetId: daveId, reason: "nope" })).status,
    ).toBe(403);
    expect(
      (await action(bdflCookie, { kind: "set-readonly", targetId: "bdfl", reason: "nope" })).status,
    ).toBe(403);

    // Alice makes Bob read-only with a reason
    expect(
      (await action(aliceCookie, { kind: "set-readonly", targetId: bobId, reason: "Cooling off" })).status,
    ).toBe(200);

    // While read-only, Bob cannot patch docs over WS or invite anyone
    const bobWs = await openSocket(server.url, bobCookie);
    const bobErr = nextMessage(bobWs, (m) => m.type === "error");
    bobWs.send(
      JSON.stringify({
        type: "patch",
        doc: "welcome",
        patch: [{ op: "replace", path: "/greeting", value: "Blocked" }],
      }),
    );
    expect(String((await bobErr).error)).toContain("Cooling off");
    expect((await action(bobCookie, { kind: "invite", name: "Blocked" })).status).toBe(403);

    // Alice can undo her own read-only
    expect(
      (await action(aliceCookie, { kind: "clear-readonly", targetId: bobId })).status,
    ).toBe(200);

    // Now BDFL makes Bob read-only — Alice CANNOT undo what BDFL did!
    expect(
      (await action(bdflCookie, { kind: "set-readonly", targetId: bobId, reason: "BDFL decree" })).status,
    ).toBe(200);
    const aliceUndoBdfl = await action(aliceCookie, {
      kind: "clear-readonly",
      targetId: bobId,
    });
    expect(aliceUndoBdfl.status).toBe(403);
    expect(String(aliceUndoBdfl.json.error)).toContain("Only the BDFL");
    expect(
      (await action(bdflCookie, { kind: "clear-readonly", targetId: bobId })).status,
    ).toBe(200);

    // Replace link rules
    expect(
      (await action(daveCookie, { kind: "replace-link", targetId: bobId })).status,
    ).toBe(403);
    expect(
      (await action(bdflCookie, { kind: "replace-link", targetId: "bdfl" })).status,
    ).toBe(403);

    // Subscribe Bob on old socket, then Alice replaces Bob link -> old socket told & closed without leaking new link!
    bobWs.send(JSON.stringify({ type: "subscribe", doc: "members" }));
    await nextMessage(bobWs, (m) => m.doc === "members");

    const receivedBeforeClose: Array<Record<string, unknown>> = [];
    bobWs.addEventListener("message", (event) => {
      receivedBeforeClose.push(
        JSON.parse(String(event.data)) as Record<string, unknown>,
      );
    });
    const bobRevokedMsg = nextMessage(bobWs, (m) => m.type === "revoked");
    const bobClosed = new Promise<number>((resolve) => {
      bobWs.addEventListener("close", (e) => resolve(e.code), { once: true });
    });

    const replacedBob = await action(aliceCookie, {
      kind: "replace-link",
      targetId: bobId,
    });
    expect(replacedBob.status).toBe(200);
    const bobNewLink = String(replacedBob.json.link);
    expect(bobNewLink).not.toBe(bobLink);

    expect(String((await bobRevokedMsg).reason)).toContain("replaced");
    expect(await bobClosed).toBe(4001);
    expect(JSON.stringify(receivedBeforeClose)).not.toContain(bobNewLink);

    // Old link no longer opens; new link works!
    expect((await signInLink(bobLink)).res.status).toBe(401);
    const { cookie: bobNewCookie, res: bobNewRes } = await signInLink(bobNewLink);
    expect(bobNewRes.status).toBe(302);

    // Removal rules
    expect(
      (await action(aliceCookie, { kind: "remove-member", targetId: aliceId, reason: "self" })).status,
    ).toBe(403);
    expect(
      (await action(bdflCookie, { kind: "remove-member", targetId: "bdfl", reason: "bdfl" })).status,
    ).toBe(403);
    expect(
      (await action(aliceCookie, { kind: "remove-member", targetId: bobId, reason: "" })).status,
    ).toBe(403);
    expect(
      (await action(daveCookie, { kind: "remove-member", targetId: bobId, reason: "not mine" })).status,
    ).toBe(403);

    // Open a socket as Bob, then Alice removes Bob with a reason
    const bobWs2 = await openSocket(server.url, bobNewCookie);
    const bobKickMsg = nextMessage(bobWs2, (m) => m.type === "revoked");
    const bobKickClose = new Promise<number>((resolve) => {
      bobWs2.addEventListener("close", (e) => resolve(e.code), { once: true });
    });

    const removeBob = await action(aliceCookie, {
      kind: "remove-member",
      targetId: bobId,
      reason: "Thanks for helping out — project wrapped.",
    });
    expect(removeBob.status).toBe(200);

    // Open page told why and closed
    expect((await bobKickMsg).reason).toBe(
      "Thanks for helping out — project wrapped.",
    );
    expect(await bobKickClose).toBe(4001);

    // Carol (Bob invitee) moved up to Alice (Bob inviter)!
    const aliceAfter = await readMembersView(aliceCookie);
    const carolEntry = (
      aliceAfter.members as Array<Record<string, unknown>>
    ).find((m) => m.id === carolId);
    expect(carolEntry?.invitedBy).toBe(aliceId);
    expect(carolEntry?.link).toBe(carolLink);

    // Bob key is deleted from members.json
    const diskAfterRemove = JSON.parse(
      await Bun.file(join(dir, "members.json")).text(),
    ) as { members: Array<{ id: string }> };
    expect(diskAfterRemove.members.some((m) => m.id === bobId)).toBe(false);

    // Bob old link shows those words ONCE, then NEVER opens again!
    const firstOpen = await fetch(new URL(bobNewLink, server.url), {
      redirect: "manual",
    });
    expect(firstOpen.status).toBe(410);
    expect(await firstOpen.text()).toContain(
      "Thanks for helping out — project wrapped.",
    );

    const secondOpen = await fetch(new URL(bobNewLink, server.url), {
      redirect: "manual",
    });
    expect(secondOpen.status).toBe(401);
    const secondText = await secondOpen.text();
    expect(secondText).not.toContain("project wrapped");
    expect(secondText).toContain("sign-in link");

    // Carol can still sign in & replace her own link
    const carolSelfReplace = await action(carolCookie, {
      kind: "replace-link",
      targetId: carolId,
    });
    expect(carolSelfReplace.status).toBe(200);
  });

  test("supports up to 10 labelled agent links that act as the member, cannot change the group, and can be revoked", async () => {
    const { cookie: bdflCookie } = await signInLink(ROOT_TOKEN);
    const inv = await action(bdflCookie, { kind: "invite", name: "AgentOwner" });
    const ownerId = String(inv.json.id);
    const { cookie: ownerCookie } = await signInLink(String(inv.json.link));

    // Create 10 labelled agent links — 11th is rejected
    const agentLinks: Array<{ id: string; link: string; token: string }> = [];
    for (let i = 1; i <= 10; i++) {
      const created = await action(ownerCookie, {
        kind: "create-agent",
        label: `Bot ${i}`,
      });
      expect(created.status).toBe(200);
      const link = String(created.json.link);
      agentLinks.push({
        id: String(created.json.id),
        link,
        token: link.slice("/auth/".length),
      });
    }
    const eleventh = await action(ownerCookie, {
      kind: "create-agent",
      label: "Bot 11",
    });
    expect(eleventh.status).toBe(403);
    expect(String(eleventh.json.error)).toContain("Maximum of 10");

    // Agent link signs in and acts as the member on normal docs (WS & MCP)
    const bot1 = agentLinks[0]!;
    const { cookie: botCookie, res: botSignIn } = await signInLink(bot1.link);
    expect(botSignIn.status).toBe(302);

    const botPatchWelcome = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "welcome",
            patch: [{ op: "replace", path: "/greeting", value: "Updated by Bot 1" }],
          },
        },
      },
      { token: bot1.token },
    );
    expect((botPatchWelcome.json?.result as { isError?: boolean }).isError).toBeUndefined();

    // Agent link CANNOT change the group or see secret links
    expect(
      (await action(botCookie, { kind: "invite", name: "Sneaky" })).status,
    ).toBe(403);
    expect(
      (await action(botCookie, { kind: "create-agent", label: "Sub-bot" })).status,
    ).toBe(403);
    expect(
      (await action(botCookie, { kind: "revoke-agent", agentId: bot1.id })).status,
    ).toBe(403);
    const botMembersView = await readMembersView(botCookie);
    expect(botMembersView.viewerIsAgent).toBe(true);
    expect(botMembersView.agents).toEqual([]);
    for (const m of botMembersView.members as Array<Record<string, unknown>>) {
      expect(m.link).toBeUndefined();
    }

    // When owner is made read-only, agent link is also blocked from writing
    await action(bdflCookie, {
      kind: "set-readonly",
      targetId: ownerId,
      reason: "Paused",
    });
    const blockedBotPatch = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "welcome",
            patch: [{ op: "replace", path: "/greeting", value: "Should fail" }],
          },
        },
      },
      { token: bot1.token },
    );
    expect((blockedBotPatch.json?.result as { isError?: boolean }).isError).toBe(true);
    await action(bdflCookie, { kind: "clear-readonly", targetId: ownerId });

    // Taking back (revoking) an agent link closes its open pages and stops it working
    const botWs = await openSocket(server.url, botCookie);
    const botRevoked = nextMessage(botWs, (m) => m.type === "revoked");
    const botClosed = new Promise<number>((resolve) => {
      botWs.addEventListener("close", (e) => resolve(e.code), { once: true });
    });

    const revoked = await action(ownerCookie, {
      kind: "revoke-agent",
      agentId: bot1.id,
    });
    expect(revoked.status).toBe(200);
    expect(String((await botRevoked).reason)).toContain("revoked");
    expect(await botClosed).toBe(4001);
    expect((await signInLink(bot1.link)).res.status).toBe(401);

    // Direct trust function check for unauthenticated actor
    expect(() =>
      authorizeWrite(null, { members: [], agents: [], revokedNotes: {} }, {
        kind: "doc-create",
        doc: "x",
      }),
    ).toThrow("Authentication required");
  });

  test("projects transient live presence onto members without persisting it to disk", async () => {
    const { cookie: bdflCookie } = await signInLink(ROOT_TOKEN);
    const inv = await action(bdflCookie, { kind: "invite", name: "PresenceAlice" });
    expect(inv.status).toBe(200);
    const aliceId = String(inv.json.id);
    const { cookie: aliceCookie } = await signInLink(String(inv.json.link));

    const agentCreated = await action(aliceCookie, {
      kind: "create-agent",
      label: "PresenceBot",
    });
    expect(agentCreated.status).toBe(200);
    const agentId = String(agentCreated.json.id);
    const { cookie: agentCookie } = await signInLink(String(agentCreated.json.link));

    // Before any WS connects, SSR & MCP show 0 online
    const ssrBefore = await fetch(server.url, {
      headers: { cookie: bdflCookie },
    });
    expect(await ssrBefore.text()).toContain('online-count="0"');

    // BDFL connects and subscribes to members -> sees self online (1 session)
    const bdflWs = await openSocket(server.url, bdflCookie);
    let aliceWs1: WebSocket | undefined;
    let aliceWs2: WebSocket | undefined;
    let agentWs: WebSocket | undefined;
    try {
      const initPromise = nextMessage(
        bdflWs,
        (m) => m.type === "patch" && m.doc === "members",
      );
      bdflWs.send(JSON.stringify({ type: "subscribe", doc: "members" }));
      const initMsg = await initPromise;
      const initPatch = initMsg.patch as Array<{ op: string; path: string; value: Record<string, unknown> }>;
      expect(initPatch[0]?.op).toBe("replace");
      expect(initPatch[0]?.path).toBe("");
      let state = initPatch[0]!.value;
      expect(state.onlineCount).toBe(1);
      const findMember = (s: Record<string, unknown>, id: string) =>
        (s.members as Array<Record<string, unknown>>).find((m) => m.id === id)!;
      const findAgent = (s: Record<string, unknown>, id: string) =>
        (s.agents as Array<Record<string, unknown>>).find((a) => a.id === id)!;

      expect(findMember(state, "bdfl").online).toBe(true);
      expect(findMember(state, "bdfl").sessions).toBe(1);
      expect(findMember(state, aliceId).online).toBe(false);
      expect(findMember(state, aliceId).sessions).toBe(0);

      // Alice opens 1st tab -> BDFL gets minimal RFC 6902 diff
      const aliceJoin1 = nextMessage(
        bdflWs,
        (m) => m.type === "patch" && m.doc === "members",
      );
      aliceWs1 = await openSocket(server.url, aliceCookie);
      state = applyPatch(state, (await aliceJoin1).patch as JsonPatchOperation[]) as Record<string, unknown>;
      expect(state.onlineCount).toBe(2);
      expect(findMember(state, aliceId).online).toBe(true);
      expect(findMember(state, aliceId).sessions).toBe(1);

      // Alice opens 2nd tab -> sessions increments to 2, onlineCount stays 2
      const aliceJoin2 = nextMessage(
        bdflWs,
        (m) => m.type === "patch" && m.doc === "members",
      );
      aliceWs2 = await openSocket(server.url, aliceCookie);
      state = applyPatch(state, (await aliceJoin2).patch as JsonPatchOperation[]) as Record<string, unknown>;
      expect(state.onlineCount).toBe(2);
      expect(findMember(state, aliceId).sessions).toBe(2);

      // Agent opens WS -> agent online=true, member onlineCount stays 2
      const agentJoin = nextMessage(
        bdflWs,
        (m) => m.type === "patch" && m.doc === "members",
      );
      agentWs = await openSocket(server.url, agentCookie);
      state = applyPatch(state, (await agentJoin).patch as JsonPatchOperation[]) as Record<string, unknown>;
      expect(state.onlineCount).toBe(2);
      expect(findAgent(state, agentId).online).toBe(true);
      expect(findAgent(state, agentId).sessions).toBe(1);

      // MCP view also reflects live transient presence
      const mcpView = await readMembersView(bdflCookie);
      expect(mcpView.onlineCount).toBe(2);
      expect(findMember(mcpView, aliceId).online).toBe(true);
      expect(findMember(mcpView, aliceId).sessions).toBe(2);
      expect(findAgent(mcpView, agentId).online).toBe(true);

      // Closing Alice's 2nd tab drops sessions to 1 (still online)
      const aliceLeave1 = nextMessage(
        bdflWs,
        (m) => m.type === "patch" && m.doc === "members",
      );
      aliceWs2.close();
      state = applyPatch(state, (await aliceLeave1).patch as JsonPatchOperation[]) as Record<string, unknown>;
      expect(state.onlineCount).toBe(2);
      expect(findMember(state, aliceId).online).toBe(true);
      expect(findMember(state, aliceId).sessions).toBe(1);

      // Closing Alice's 1st tab marks her offline and drops onlineCount to 1
      const aliceLeave2 = nextMessage(
        bdflWs,
        (m) => m.type === "patch" && m.doc === "members",
      );
      aliceWs1.close();
      state = applyPatch(state, (await aliceLeave2).patch as JsonPatchOperation[]) as Record<string, unknown>;
      expect(state.onlineCount).toBe(1);
      expect(findMember(state, aliceId).online).toBe(false);
      expect(findMember(state, aliceId).sessions).toBe(0);

      // Closing agent WS marks agent offline
      const agentLeave = nextMessage(
        bdflWs,
        (m) => m.type === "patch" && m.doc === "members",
      );
      agentWs.close();
      state = applyPatch(state, (await agentLeave).patch as JsonPatchOperation[]) as Record<string, unknown>;
      expect(findAgent(state, agentId).online).toBe(false);
      expect(findAgent(state, agentId).sessions).toBe(0);

      // Disk data/members.json remains completely free of transient presence fields
      const onDisk = JSON.parse(
        await Bun.file(join(dir, "members.json")).text(),
      ) as Record<string, unknown>;
      expect(onDisk.onlineCount).toBeUndefined();
      for (const m of onDisk.members as Array<Record<string, unknown>>) {
        expect(m.online).toBeUndefined();
        expect(m.sessions).toBeUndefined();
      }
      for (const a of onDisk.agents as Array<Record<string, unknown>>) {
        expect(a.online).toBeUndefined();
        expect(a.sessions).toBeUndefined();
      }
    } finally {
      aliceWs1?.close();
      aliceWs2?.close();
      agentWs?.close();
      bdflWs.close();
    }
  });

  test("runs completely open when ROOT_TOKEN is unset without leaking members.json", async () => {
    const openServer = createServer({
      port: 0,
      development: true,
      dataDir: dir,
      rootToken: null,
    });
    try {
      // GET / renders full app directly with no cookie and no viewer-id on members-card
      const homeRes = await fetch(openServer.url);
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();
      expect(html).toContain("<hello-greeting");
      expect(html).not.toContain("tokenHash");
      expect(html).not.toContain("tokenSealed");
      expect(html).not.toContain("viewer-id=");

      // /ws connects and patches normal docs without auth, while refusing raw members patches
      const ws = await openSocket(openServer.url);
      try {
        const snap = nextMessage(ws, (m) => m.doc === "welcome");
        ws.send(JSON.stringify({ type: "subscribe", doc: "welcome" }));
        expect((await snap).doc).toBe("welcome");

        const patched = nextMessage(ws, (m) => m.doc === "welcome");
        ws.send(
          JSON.stringify({
            type: "patch",
            doc: "welcome",
            patch: [{ op: "replace", path: "/greeting", value: "Open mode works!" }],
          }),
        );
        expect((await patched).patch).toEqual([
          { op: "replace", path: "/greeting", value: "Open mode works!" },
        ]);

        const memErr = nextMessage(ws, (m) => m.type === "error");
        ws.send(
          JSON.stringify({
            type: "patch",
            doc: "members",
            patch: [{ op: "replace", path: "/members/0/name", value: "Nope" }],
          }),
        );
        expect(String((await memErr).error)).toContain("ROOT_TOKEN");
      } finally {
        ws.close();
      }

      // /mcp works without auth, and get_document("members") returns { authEnabled: false }
      const mcpMem = await mcpPost(openServer.url, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_document", arguments: { doc: "members" } },
      });
      expect(mcpMem.status).toBe(200);
      expect(
        JSON.parse(
          (mcpMem.json?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ),
      ).toEqual({ authEnabled: false });

      // /auth/action returns 404 and /auth/:token redirects home
      const actRes = await fetch(new URL("/auth/action", openServer.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "invite", name: "X" }),
      });
      expect(actRes.status).toBe(404);
      const linkRes = await fetch(new URL("/auth/anything", openServer.url), {
        redirect: "manual",
      });
      expect(linkRes.status).toBe(302);
      expect(linkRes.headers.get("location")).toBe("/");
    } finally {
      openServer.stop(true);
    }
  });
});

describe("production hardening, audit log, paging, routing & policies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hello-v09-"));
  const ROOT_TOKEN = "v09-bdfl-secret";

  await Bun.write(
    join(dir, "welcome.json"),
    JSON.stringify({ greeting: "Hello v0.9", toastCount: 1 }, null, 2),
  );
  await Bun.write(
    join(dir, "checklist.json"),
    JSON.stringify(
      {
        title: "Roadmap",
        items: [
          { id: "a", text: "Alpha bun task", done: true },
          { id: "b", text: "Beta task", done: false },
          { id: "c", text: "Gamma bun task", done: false },
        ],
      },
      null,
      2,
    ),
  );
  await Bun.write(
    join(dir, "workspace.json"),
    JSON.stringify(
      {
        cards: [
          { tag: "hello-greeting", ref: "doc://welcome" },
          { tag: "div", ref: "doc://checklist-page?page=1&limit=2" },
        ],
      },
      null,
      2,
    ),
  );
  await Bun.write(
    join(dir, "board.json"),
    JSON.stringify(
      {
        cards: [{ tag: "hello-greeting", ref: "doc://welcome" }],
      },
      null,
      2,
    ),
  );
  await Bun.write(
    join(dir, "secret.json"),
    JSON.stringify({ note: "Top secret BDFL config" }, null, 2),
  );

  const server = createServer({
    port: 0,
    development: true,
    dataDir: dir,
    rootToken: ROOT_TOKEN,
    maxAuthFailuresPerMinute: 3,
    docPolicies: {
      secret: { read: "bdfl", write: "bdfl" },
    },
  });

  afterAll(async () => {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  const signIn = async (tokenOrLink: string): Promise<string> => {
    const path = tokenOrLink.startsWith("/auth/")
      ? tokenOrLink
      : `/auth/${tokenOrLink}`;
    const res = await fetch(new URL(path, server.url), { redirect: "manual" });
    expect(res.status).toBe(302);
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };

  const bdflCookie = await signIn(ROOT_TOKEN);

  // Invite a regular member (Alice)
  const invRes = await fetch(new URL("/auth/action", server.url), {
    method: "POST",
    headers: { "content-type": "application/json", cookie: bdflCookie },
    body: JSON.stringify({ kind: "invite", name: "Alice" }),
  });
  const aliceLink = String(((await invRes.json()) as { link: string }).link);
  const aliceCookie = await signIn(aliceLink);

  test("enforces same-origin Origin checks, /auth/:token rate limiting, and WS ping/pong (#23)", async () => {
    // Cross-origin blocked on /auth/action, /auth/logout, and /ws
    expect(
      (
        await fetch(new URL("/auth/action", server.url), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: bdflCookie,
            origin: "https://evil.example",
          },
          body: JSON.stringify({ kind: "invite", name: "CSRF" }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(new URL("/auth/logout", server.url), {
          method: "POST",
          headers: { cookie: bdflCookie, origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(new URL("/ws", server.url), {
          headers: { cookie: bdflCookie, origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);

    // WS ping -> pong keepalive
    const ws = await openSocket(server.url, bdflCookie);
    try {
      const pongWait = nextMessage(ws, (m) => m.type === "pong");
      ws.send(JSON.stringify({ type: "ping" }));
      expect((await pongWait).type).toBe("pong");
    } finally {
      ws.close();
    }

    // Rate limit after 3 failed /auth/:token attempts
    for (let i = 0; i < 3; i++) {
      const bad = await fetch(new URL(`/auth/wrong-${i}`, server.url), {
        redirect: "manual",
      });
      expect(bad.status).toBe(401);
    }
    const limited = await fetch(new URL("/auth/wrong-4", server.url), {
      redirect: "manual",
    });
    expect(limited.status).toBe(429);
  });

  test("validates schemas before atomic writes and auto-resyncs on test conflict (#24, #25)", async () => {
    // Invalid patch rejected by welcome validator without modifying file
    const badPatch = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "welcome",
            patch: [{ op: "replace", path: "/toastCount", value: "not-a-number" }],
          },
        },
      },
      { cookie: bdflCookie },
    );
    expect((badPatch.json?.result as { isError?: boolean }).isError).toBe(true);
    expect(
      (badPatch.json?.result as { content: Array<{ text: string }> }).content[0]!
        .text,
    ).toContain("toastCount must be a number");

    // Test guard failure rejects conflicting index write and triggers auto-resync in createDomSyncClient
    const wsUrl = new URL("/ws", server.url);
    wsUrl.protocol = "ws:";
    const cardEl = new FakeElement("checklist-card");
    cardEl.setAttribute("data-doc", "checklist");
    cardEl.setAttribute("data-item-tag", "checklist-item");

    let snapshotCount = 0;
    let resolveResync!: () => void;
    const resynced = new Promise<void>((r) => {
      resolveResync = r;
    });
    cardEl.addEventListener("doc-patched", (event) => {
      if ((event as CustomEvent<DocPatchedEventDetail>).detail.isSnapshot) {
        snapshotCount++;
        if (snapshotCount === 2) resolveResync();
      }
    });

    const errors: string[] = [];
    const client = createDomSyncClient(wsUrl.toString(), {
      headers: { cookie: bdflCookie },
      onError(msg) {
        errors.push(msg);
      },
    });
    try {
      client.attach(cardEl, "checklist");
      // Wait for initial snapshot
      await new Promise<void>((r) => {
        if (snapshotCount >= 1) r();
        else
          cardEl.addEventListener("doc-patched", () => r(), { once: true });
      });

      // Send stale index patch with test guard on wrong ID -> fails and triggers automatic resync snapshot!
      client.sendPatch("checklist", [
        { op: "test", path: "/items/0/id", value: "wrong-id" },
        { op: "replace", path: "/items/0/done", value: false },
      ]);
      await resynced;
      expect(snapshotCount).toBe(2);
      expect(errors[0]).toContain("Test operation failed");
    } finally {
      client.close();
    }
  });

  test("records audit activity view & JSONL log without leaking secrets (#26)", async () => {
    const ws = await openSocket(server.url, bdflCookie);
    try {
      const actSnap = nextMessage(ws, (m) => m.doc === "activity");
      ws.send(JSON.stringify({ type: "subscribe", doc: "activity" }));
      const initialAct = await actSnap;
      expect(initialAct.doc).toBe("activity");

      const actDelta = nextMessage(ws, (m) => m.doc === "activity");
      ws.send(
        JSON.stringify({
          type: "patch",
          doc: "welcome",
          patch: [{ op: "replace", path: "/greeting", value: "Audited!" }],
        }),
      );
      await actDelta;

      const logText = await Bun.file(join(dir, "activity.jsonl")).text();
      expect(logText).toContain("invite Alice");
      expect(logText).toContain("patched welcome");
      expect(logText).not.toContain(ROOT_TOKEN);
      expect(logText).not.toContain(aliceLink);
    } finally {
      ws.close();
    }
  });

  test("supports parameterized paged/filtered views on SSR, /ws, /mcp and SqliteCollection (#27)", async () => {
    // SSR pre-resolves doc://checklist-page?page=1&limit=2
    const html = await (
      await fetch(server.url, { headers: { cookie: bdflCookie } })
    ).text();
    expect(html).toContain('data-doc="checklist-page?page=1&amp;limit=2"');
    expect(html).toContain('total="3"');
    expect(html).toContain('total-pages="2"');

    // MCP query view filtering
    const mcpQuery = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "get_document",
          arguments: { doc: "checklist-page?q=bun&page=1&limit=1" },
        },
      },
      { cookie: bdflCookie },
    );
    const page1 = JSON.parse(
      (mcpQuery.json?.result as { content: Array<{ text: string }> }).content[0]!
        .text,
    ) as { total: number; totalPages: number; items: Array<{ id: string }> };
    expect(page1.total).toBe(2);
    expect(page1.totalPages).toBe(2);
    expect(page1.items.map((i) => i.id)).toEqual(["a"]);

    // Live /ws delta on parameterized query subscription when checklist changes
    const ws = await openSocket(server.url, bdflCookie);
    try {
      const target = "checklist-page?q=bun&page=1&limit=5";
      const snap = nextMessage(ws, (m) => m.doc === target);
      ws.send(JSON.stringify({ type: "subscribe", doc: target }));
      await snap;

      const delta = nextMessage(ws, (m) => m.doc === target);
      ws.send(
        JSON.stringify({
          type: "patch",
          doc: "checklist",
          patch: [
            {
              op: "add",
              path: "/items/-",
              value: { id: "d", text: "Delta bun item", done: false },
            },
          ],
        }),
      );
      const deltaMsg = await delta;
      expect(JSON.stringify(deltaMsg.patch)).toContain("Delta bun item");
      ws.send(JSON.stringify({ type: "unsubscribe", doc: target }));
    } finally {
      ws.close();
    }

    // SqliteCollection handles hundreds of rows with fast SQL LIMIT/OFFSET/WHERE
    const col = new SqliteCollection<{ id: string; title: string; tag: string }>();
    try {
      const batch = Array.from({ length: 250 }, (_, i) => ({
        id: `row-${i + 1}`,
        title: i % 10 === 0 ? `Priority item ${i + 1}` : `Regular item ${i + 1}`,
        tag: i % 2 === 0 ? "even" : "odd",
      }));
      col.upsertMany(batch);
      expect(col.count()).toBe(250);
      expect(col.get("row-1")?.title).toBe("Priority item 1");

      const p2 = col.queryPage(new URLSearchParams("page=2&limit=10&q=priority"));
      expect(p2.total).toBe(25);
      expect(p2.totalPages).toBe(3);
      expect(p2.page).toBe(2);
      expect(p2.items).toHaveLength(10);
      expect(p2.items[0]!.id).toBe("row-101");

      expect(col.delete("row-1")).toBe(true);
      expect(col.count()).toBe(249);
    } finally {
      col.close();
    }
  });

  test("supports multi-page SSR routing (/p/:page) and per-document policies (#28, #29)", async () => {
    // /p/board renders board.json recursively
    const boardRes = await fetch(new URL("/p/board", server.url), {
      headers: { cookie: aliceCookie },
    });
    expect(boardRes.status).toBe(200);
    const boardHtml = await boardRes.text();
    expect(boardHtml).toContain('<main data-doc="board"');
    expect(boardHtml).toContain('greeting="Audited!"');

    // Missing page & /p/members return 404
    expect(
      (await fetch(new URL("/p/nope", server.url), { headers: { cookie: aliceCookie } }))
        .status,
    ).toBe(404);
    expect(
      (
        await fetch(new URL("/p/members", server.url), {
          headers: { cookie: bdflCookie },
        })
      ).status,
    ).toBe(404);

    // Per-doc policy: BDFL can read & write "secret", Alice cannot via /p/secret, /ws, or /mcp
    expect(
      (
        await fetch(new URL("/p/secret", server.url), {
          headers: { cookie: bdflCookie },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(new URL("/p/secret", server.url), {
          headers: { cookie: aliceCookie },
        })
      ).status,
    ).toBe(403);

    const aliceMcpRead = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_document", arguments: { doc: "secret" } },
      },
      { cookie: aliceCookie },
    );
    expect((aliceMcpRead.json?.result as { isError?: boolean }).isError).toBe(true);

    const aliceMcpWrite = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "secret",
            patch: [{ op: "replace", path: "/note", value: "Leaked" }],
          },
        },
      },
      { cookie: aliceCookie },
    );
    expect((aliceMcpWrite.json?.result as { isError?: boolean }).isError).toBe(true);

    const bdflMcpWrite = await mcpPost(
      server.url,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: {
            doc: "secret",
            patch: [{ op: "replace", path: "/note", value: "Updated by BDFL" }],
          },
        },
      },
      { cookie: bdflCookie },
    );
    expect((bdflMcpWrite.json?.result as { isError?: boolean }).isError).toBeUndefined();

    // Alice also blocked on /ws subscribe to "secret"
    const aliceWs = await openSocket(server.url, aliceCookie);
    try {
      const errWait = nextMessage(aliceWs, (m) => m.type === "error");
      aliceWs.send(JSON.stringify({ type: "subscribe", doc: "secret" }));
      expect(String((await errWait).error)).toContain("Read access denied");
    } finally {
      aliceWs.close();
    }
  });

  test("serves unauthenticated GET /health and seeds missing docs into an empty volume without overwriting or copying members.json", async () => {
    const healthRes = await fetch(new URL("/health", server.url));
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      auth: boolean;
      uptime: number;
    };
    expect(health.ok).toBe(true);
    expect(health.auth).toBe(true);
    expect(typeof health.uptime).toBe("number");

    const seedDir = await mkdtemp(join(tmpdir(), "hello-seed-"));
    const volumeDir = await mkdtemp(join(tmpdir(), "hello-vol-"));
    try {
      await Bun.write(
        join(seedDir, "welcome.json"),
        JSON.stringify({ greeting: "From Seed", status: "Seeded", icon: "home", buttonLabel: "Hi", toastCount: 0 }),
      );
      await Bun.write(
        join(seedDir, "workspace.json"),
        JSON.stringify({ cards: [{ tag: "hello-greeting", ref: "doc://welcome" }] }),
      );
      await Bun.write(
        join(seedDir, "members.json"),
        JSON.stringify({ members: [{ id: "leaked", name: "Leaked", invitedBy: null }], agents: [], revokedNotes: {} }),
      );
      // Pre-existing file in volume should NOT be overwritten
      await Bun.write(
        join(volumeDir, "welcome.json"),
        JSON.stringify({ greeting: "Existing Volume", status: "Kept", icon: "home", buttonLabel: "Hi", toastCount: 5 }),
      );

      const seededServer = createServer({
        port: 0,
        development: false,
        dataDir: volumeDir,
        seedDir,
        rootToken: null,
      });
      try {
        const res = await fetch(new URL("/health", seededServer.url));
        const body = (await res.json()) as { ok: boolean; auth: boolean };
        expect(body.ok).toBe(true);
        expect(body.auth).toBe(false);

        const keptWelcome = JSON.parse(
          await Bun.file(join(volumeDir, "welcome.json")).text(),
        ) as { greeting: string };
        expect(keptWelcome.greeting).toBe("Existing Volume");

        expect(await Bun.file(join(volumeDir, "workspace.json")).exists()).toBe(true);
        expect(await Bun.file(join(volumeDir, "members.json")).exists()).toBe(false);
      } finally {
        await seededServer.stop(true);
      }
    } finally {
      await rm(seedDir, { recursive: true, force: true });
      await rm(volumeDir, { recursive: true, force: true });
    }
  });
});
