import { afterEach, describe, expect, test } from "bun:test";
import { createAppHarness, type AppHarness } from "../test-harness.ts";
import { createDomSyncClient, type DocErrorEventDetail, type SyncState, type SyncTarget } from "./dom-sync.ts";
import { emitDocPatch, getItemKey, readAffordances } from "./helpers.ts";

class MockElement extends EventTarget {
  readonly tagName = "div";
  readonly attrs = new Map<string, string>();
  readonly children: MockElement[] = [];
  textContent: string | null = null;
  readonly ownerDocument = { createElement: () => new MockElement() };
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  getAttributeNames(): string[] { return [...this.attrs.keys()]; }
  appendChild<T>(node: T): T { this.children.push(node as unknown as MockElement); return node; }
  insertBefore<T>(node: T): T { this.children.push(node as unknown as MockElement); return node; }
  remove(): void { /* noop */ }
}

const harnesses: AppHarness[] = [];
afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()!.stop();
});

describe("Track 3 (#64): client DX helpers, sync state, and targeted doc-error", () => {
  test("emitDocPatch, readAffordances, and getItemKey work purely on Light DOM elements", () => {
    const el = new MockElement();
    el.setAttribute("data-key", "o1");
    el.setAttribute("allowed-moves", "making, cancelled");
    el.setAttribute("editable-fields", "notes, terms");
    el.setAttribute("can-remove", "");

    expect(getItemKey(el)).toBe("o1");
    const aff = readAffordances(el);
    expect(aff.allowedMoves).toEqual(["making", "cancelled"]);
    expect(aff.editableFields).toEqual(["notes", "terms"]);
    expect(aff.canRemove).toBe(true);
    expect(aff.canAddItems).toBe(false);
    expect(aff.canMoveTo("making")).toBe(true);
    expect(aff.canMoveTo("ready")).toBe(false);
    expect(aff.canEdit("notes")).toBe(true);
    expect(aff.canEdit("status")).toBe(false);

    let captured: unknown = null;
    el.addEventListener("doc-patch", (ev) => {
      captured = (ev as CustomEvent).detail;
    });
    emitDocPatch(el, [{ op: "replace", path: "/items/o1/notes", value: "hot" }], "orders");
    expect(captured).toEqual({
      doc: "orders",
      patch: [{ op: "replace", path: "/items/o1/notes", value: "hot" }],
    });
  });

  test("tracks sync state transitions and dispatches targeted doc-error events on [data-doc] elements", async () => {
    const h = createAppHarness({
      rootToken: null,
      schemas: {
        menu: {
          read: "all",
          write: "all",
          fields: { title: { type: "string", required: true } },
        },
      },
      docs: {
        menu: { title: "Cafe Menu" },
      },
    });
    harnesses.push(h);

    const states: SyncState[] = [];
    const wsUrl = `${h.url.replace(/^http/, "ws")}/ws`;
    const menuEl = new MockElement();
    const errors: DocErrorEventDetail[] = [];
    menuEl.addEventListener("doc-error", (ev) => {
      errors.push((ev as CustomEvent<DocErrorEventDetail>).detail);
    });

    const client = createDomSyncClient(wsUrl, {
      headers: { origin: h.server.url.origin },
      onStateChange: (s) => states.push(s),
    });
    client.attach(menuEl as unknown as SyncTarget, "menu");

    // Wait for connection and initial patch
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for connected state")), 2000);
      const check = () => {
        if (client.getState() === "connected") { clearTimeout(timer); resolve(); }
        else setTimeout(check, 15);
      };
      check();
    });
    expect(states).toContain("connecting");
    expect(states).toContain("connected");

    // Send invalid patch -> targeted doc-error fires on menuEl!
    emitDocPatch(menuEl, [{ op: "add", path: "/undeclared", value: 123 }]);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for doc-error")), 2000);
      const check = () => {
        if (errors.length > 0) { clearTimeout(timer); resolve(); }
        else setTimeout(check, 15);
      };
      check();
    });
    expect(errors[0]!.doc).toBe("menu");
    expect(errors[0]!.message).toContain("/undeclared");

    client.close();
    expect(client.getState()).toBe("offline");
    expect(states[states.length - 1]).toBe("offline");
  });
});
