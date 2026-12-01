import { describe, expect, test } from "bun:test";
import {
  applyPatch,
  diffJson,
  encodePointerSegment,
  parsePointer,
} from "./json-patch.ts";

describe("RFC 6902 JSON Patch", () => {
  test("applies add, replace, move, copy, remove, and test ops cleanly", () => {
    const start: Record<string, unknown> = { greeting: "Hello", tags: ["a", "b"], count: 1 };
    const next = applyPatch(start, [
      { op: "test", path: "/count", value: 1 },
      { op: "replace", path: "/greeting", value: "Hi" },
      { op: "add", path: "/tags/-", value: "c" },
      { op: "move", from: "/tags/0", path: "/tags/2" },
      { op: "copy", from: "/greeting", path: "/backup" },
      { op: "remove", path: "/count" },
    ]);

    expect(next).toEqual({
      greeting: "Hi",
      tags: ["b", "c", "a"],
      backup: "Hi",
    });
    expect(start.greeting).toBe("Hello");
    expect(start.tags).toEqual(["a", "b"]);
  });

  test("rolls back the whole patch if any operation fails", () => {
    const doc = { count: 1, title: "Before" };
    expect(() =>
      applyPatch(doc, [
        { op: "replace", path: "/title", value: "After" },
        { op: "test", path: "/count", value: 99 },
      ]),
    ).toThrow(/Test operation failed/);
    expect(doc).toEqual({ count: 1, title: "Before" });
  });

  test("escapes and unescapes slashes and tildes in pointer segments", () => {
    const seg = encodePointerSegment("a/b~c");
    expect(seg).toBe("a~1b~0c");
    expect(parsePointer(`/${seg}`)).toEqual(["a/b~c"]);

    const patched = applyPatch({} as Record<string, unknown>, [
      { op: "add", path: `/${seg}`, value: 42 },
    ]);
    expect(patched["a/b~c"]).toBe(42);
  });

  test("diffJson produces a minimal patch that round-trips back to the target", () => {
    const before: Record<string, unknown> = {
      title: "List",
      items: {
        a: { text: "Milk", done: false, order: 1 },
        b: { text: "Bread", done: false, order: 2 },
      },
    };
    const after: Record<string, unknown> = {
      title: "List",
      items: {
        a: { text: "Milk", done: true, order: 1 },
        c: { text: "Eggs", done: false, order: 3 },
      },
    };

    const patch = diffJson(before, after);
    expect(patch.some((op) => op.path === "/items/a/done")).toBe(true);
    expect(patch.some((op) => op.op === "remove" && op.path === "/items/b")).toBe(true);
    expect(patch.some((op) => op.op === "add" && op.path === "/items/c")).toBe(true);
    expect(applyPatch(before, patch)).toEqual(after);
  });
});
