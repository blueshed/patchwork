import { describe, expect, test } from "bun:test";
import {
  applyPatchToElement,
  isSafeAttrName,
  parseDocRef,
  resolveItemTag,
  toKebabCase,
  type DomElementLike,
} from "./dom-patch.ts";

class FakeElement implements DomElementLike {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parent: FakeElement | null = null;
  textContent: string | null = null;
  appendCalls = 0;
  insertBeforeCalls = 0;
  readonly ownerDocument = {
    createElement: (tagName: string) => new FakeElement(tagName),
  };

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  getAttributeNames(): string[] { return [...this.attrs.keys()]; }

  appendChild<T extends DomElementLike>(node: T): T {
    this.appendCalls += 1;
    const child = node as unknown as FakeElement;
    child.remove();
    child.parent = this;
    this.children.push(child);
    return node;
  }

  insertBefore<T extends DomElementLike>(node: T, ref: DomElementLike | null): T {
    this.insertBeforeCalls += 1;
    const child = node as unknown as FakeElement;
    child.remove();
    child.parent = this;
    const idx = ref ? this.children.indexOf(ref as unknown as FakeElement) : -1;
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

describe("DOM Patch engine", () => {
  test("refuses every on* attribute and dangerous attributes while keeping safe ones", () => {
    for (const bad of [
      "onclick",
      "onload",
      "oncontentvisibilityautostatechange",
      "oncommand",
      "onfullscreenchange",
      "onwebkitanimationend",
      "ONMOUSEOVER",
      "style",
      "srcdoc",
      "src",
      "href",
      "xlink:href",
      "action",
      "formaction",
      "is",
    ]) {
      expect(isSafeAttrName(bad)).toBe(false);
    }

    for (const good of ["online", "on-hold", "one-off", "is-online", "active-count", "title", "done", "data-doc", "aria-label"]) {
      expect(isSafeAttrName(good)).toBe(true);
    }
  });

  test("maps camelCase fields, booleans, and doc:// refs onto attributes", () => {
    expect(toKebabCase("buttonLabel")).toBe("button-label");
    expect(parseDocRef("doc://checklist")).toBe("checklist");
    expect(parseDocRef("doc://../secret")).toBeNull();

    const root = new FakeElement("hello-greeting");
    applyPatchToElement(root, [
      {
        op: "replace",
        path: "",
        value: {
          greeting: "Hello",
          buttonLabel: "Send",
          allDone: true,
          hiddenFlag: false,
          oncommand: "alert(1)",
          style: "color:red",
        },
      },
    ]);

    expect(root.getAttribute("greeting")).toBe("Hello");
    expect(root.getAttribute("button-label")).toBe("Send");
    expect(root.getAttribute("all-done")).toBe("");
    expect(root.getAttribute("hidden-flag")).toBeNull();
    expect(root.getAttribute("oncommand")).toBeNull();
    expect(root.getAttribute("style")).toBeNull();
  });

  test("renders keyed collections sorted by order and repositions live on order change", () => {
    const card = new FakeElement("checklist-card");
    card.setAttribute("data-item-tag", "checklist-item");

    applyPatchToElement(card, [
      {
        op: "replace",
        path: "",
        value: {
          title: "Tasks",
          items: {
            b: { text: "Second", done: false, order: 2 },
            a: { text: "First", done: true, order: 1 },
            c: { text: "Third", done: false, order: 3 },
          },
        },
      },
    ]);

    expect(card.getAttribute("data-items-keyed")).toBe("");
    expect(card.children.map((c) => c.getAttribute("data-key"))).toEqual(["a", "b", "c"]);
    expect(card.children[0]!.tagName).toBe("checklist-item");
    expect(card.children[0]!.getAttribute("done")).toBe("");

    // Toggle item "b" and move item "c" to the top using keyed pointers — zero array indexes
    applyPatchToElement(card, [
      { op: "replace", path: "/items/b/done", value: true },
      { op: "replace", path: "/items/c/order", value: 0 },
    ]);

    expect(card.children.map((c) => c.getAttribute("data-key"))).toEqual(["c", "a", "b"]);
    expect(card.children[2]!.getAttribute("done")).toBe("");

    // Remove item "a" by key
    applyPatchToElement(card, [{ op: "remove", path: "/items/a" }]);
    expect(card.children.map((c) => c.getAttribute("data-key"))).toEqual(["c", "b"]);
  });

  test("avoids destructive DOM re-appends when keyed item order is unchanged", () => {
    const card = new FakeElement("checklist-card");
    card.setAttribute("data-item-tag", "checklist-item");

    applyPatchToElement(card, [
      {
        op: "replace",
        path: "",
        value: {
          title: "Tasks",
          items: {
            a: { text: "First", done: false, order: 1 },
            b: { text: "Second", done: false, order: 2 },
            c: { text: "Third", done: false, order: 3 },
          },
        },
      },
    ]);
    const [elA, elB, elC] = card.children;
    card.appendCalls = 0;
    card.insertBeforeCalls = 0;

    // Re-applying a full snapshot with updated text but unchanged order performs ZERO DOM moves
    applyPatchToElement(card, [
      {
        op: "replace",
        path: "",
        value: {
          title: "Tasks",
          items: {
            a: { text: "First edited", done: true, order: 1 },
            b: { text: "Second", done: false, order: 2 },
            c: { text: "Third edited", done: false, order: 3 },
          },
        },
      },
    ]);
    expect(card.appendCalls).toBe(0);
    expect(card.insertBeforeCalls).toBe(0);
    expect(card.children).toEqual([elA!, elB!, elC!]);
    expect(elA!.getAttribute("text")).toBe("First edited");

    // Replacing a single keyed item with the same order performs ZERO DOM moves
    applyPatchToElement(card, [
      { op: "replace", path: "/items/b", value: { text: "Second edited", done: true, order: 2 } },
      { op: "replace", path: "/items/c/order", value: 3 },
    ]);
    expect(card.appendCalls).toBe(0);
    expect(card.insertBeforeCalls).toBe(0);
    expect(card.children).toEqual([elA!, elB!, elC!]);
    expect(elB!.getAttribute("text")).toBe("Second edited");

    // Inserting a new item at the front performs a single insertBefore without touching existing siblings
    applyPatchToElement(card, [
      { op: "add", path: "/items/z", value: { text: "Zero", done: false, order: 0 } },
    ]);
    expect(card.insertBeforeCalls).toBe(1);
    expect(card.appendCalls).toBe(0);
    expect(card.children.map((c) => c.getAttribute("data-key"))).toEqual(["z", "a", "b", "c"]);
    expect(card.children[1]).toBe(elA);
    expect(card.children[2]).toBe(elB);
    expect(card.children[3]).toBe(elC);
  });

  test("resolves per-slot custom element tags and falls back to div for unsafe tags", () => {
    const el = new FakeElement("members-card");
    el.setAttribute("data-members-tag", "member-row");
    expect(resolveItemTag(el, "members")).toBe("member-row");
    expect(resolveItemTag(el, "members", { tag: "script" })).toBe("div");
    expect(resolveItemTag(el, "members", { tag: "iframe" })).toBe("div");
  });
});
