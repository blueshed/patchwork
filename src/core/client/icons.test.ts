import { describe, expect, test } from "bun:test";
import { AVAILABLE_ICONS, resolveLucideIcon } from "./icons.ts";

describe("Lucide icon resolver", () => {
  test("resolves registered Lucide icons to SVG data URIs and returns empty string for unknown icons", () => {
    expect(AVAILABLE_ICONS).toContain("sparkles");
    const uri = resolveLucideIcon("sparkles");
    expect(uri.startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodeURIComponent(uri)).toContain("<svg");
    expect(resolveLucideIcon("definitely-not-a-real-lucide-icon")).toBe("");
  });
});
