import { describe, expect, test } from "bun:test";
import { Sparkles } from "lucide";
import {
  addLucideIcons,
  CORE_ICONS,
  getAvailableIcons,
  resolveLucideIcon,
} from "./icons.ts";

describe("Lucide icon resolver", () => {
  test("resolves built-in core icons, supports extensible addLucideIcons, and returns empty string for unknown icons", () => {
    expect(Object.keys(CORE_ICONS)).toContain("users");
    expect(Object.keys(CORE_ICONS)).toContain("terminal");
    const coreUri = resolveLucideIcon("users");
    expect(coreUri.startsWith("data:image/svg+xml,")).toBe(true);
    expect(decodeURIComponent(coreUri)).toContain("<svg");

    // Custom app icons can be added at runtime without editing patchwork core
    expect(resolveLucideIcon("custom-sparkle")).toBe("");
    addLucideIcons({ "custom-sparkle": Sparkles });
    expect(getAvailableIcons()).toContain("custom-sparkle");
    expect(resolveLucideIcon("custom-sparkle").startsWith("data:image/svg+xml,")).toBe(true);

    expect(resolveLucideIcon("definitely-not-a-real-lucide-icon")).toBe("");
  });
});
