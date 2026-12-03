import type { JsonPatchOperation } from "../json-patch.ts";
import type { DocPatchEventDetail } from "./dom-sync.ts";

export interface ElementAffordances {
  allowedMoves: string[];
  editableFields: string[];
  canRemove: boolean;
  canAddItems: boolean;
  canMoveTo(to: string): boolean;
  canEdit(field: string): boolean;
}

function splitCsv(raw: string | null): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Dispatches a bubbling, composed `doc-patch` CustomEvent toward the nearest
 * ancestor `[data-doc]` element synced by `observeDomDocuments()`.
 */
export function emitDocPatch(
  target: EventTarget,
  patch: JsonPatchOperation[],
  doc?: string,
): boolean {
  const detail: DocPatchEventDetail = doc ? { doc, patch } : { patch };
  return target.dispatchEvent(
    new CustomEvent<DocPatchEventDetail>("doc-patch", {
      bubbles: true,
      composed: true,
      detail,
    }),
  );
}

/**
 * Parses server-projected affordance attributes (`allowed-moves`, `editable-fields`,
 * `can-remove`, `can-add-items`) on a Light DOM element into a typed object.
 */
export function readAffordances(
  el: Pick<Element, "getAttribute" | "hasAttribute">,
): ElementAffordances {
  const allowedMoves = splitCsv(el.getAttribute("allowed-moves"));
  const editableFields = splitCsv(el.getAttribute("editable-fields"));
  const canRemove = el.hasAttribute("can-remove");
  const canAddItems = el.hasAttribute("can-add-items");
  return {
    allowedMoves,
    editableFields,
    canRemove,
    canAddItems,
    canMoveTo: (to: string) => allowedMoves.includes(to),
    canEdit: (field: string) => editableFields.includes(field),
  };
}

/**
 * Returns the keyed collection item key (`data-key`, falling back to `id`) for a child element.
 */
export function getItemKey(el: Pick<Element, "getAttribute"> | null | undefined): string | null {
  const key = el?.getAttribute("data-key") ?? el?.getAttribute("id") ?? null;
  return key && key.trim() ? key : null;
}

/** Builds a ready-to-paste MCP client JSON snippet for an agent link. */
export function buildAgentMcpConfig(origin: string, link: string, label: string): string {
  const token = link.replace(/^\/auth\//, "");
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "patchwork";
  const serverKey = slug === "patchwork" ? "patchwork" : `patchwork-${slug}`;
  return JSON.stringify(
    {
      mcpServers: {
        [serverKey]: {
          command: "bunx",
          args: ["patchwork-mcp", "--url", `${origin.replace(/\/$/, "")}/mcp`, "--token", token],
        },
      },
    },
    null,
    2,
  );
}

export function renderClosedPage(reason: string, newLink?: string): void {
  const body = document.body;
  body.innerHTML = "";
  Object.assign(body.style, { margin: "0", minHeight: "100vh", display: "grid", placeItems: "center", padding: "1.5rem" });
  const box = document.createElement("div");
  box.setAttribute("data-session-closed", "");
  Object.assign(box.style, { maxWidth: "32rem", textAlign: "center", fontFamily: "system-ui, -apple-system, sans-serif", lineHeight: "1.6" });
  const msg = document.createElement("p");
  msg.textContent = reason;
  box.append(msg);
  if (newLink) {
    const linkRow = document.createElement("p");
    const anchor = document.createElement("a");
    anchor.href = newLink;
    anchor.textContent = new URL(newLink, location.origin).toString();
    linkRow.append("New sign-in link: ", anchor);
    box.append(linkRow);
  }
  body.append(box);
}

