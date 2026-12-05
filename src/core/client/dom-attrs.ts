import { isRecord, VALID_DOC_NAME } from "../json-patch.ts";

const CUSTOM_ELEMENT_TAG_RE = /^[a-z][a-z0-9]*-[a-z0-9-]*$/i;
const SAFE_BUILTIN_TAGS = new Set(["div", "span", "li"]);
const VALID_ATTR_RE = /^[a-z][a-z0-9:-]*$/i;
const UNSAFE_ATTR_NAMES = new Set([
  "style",
  "srcdoc",
  "src",
  "href",
  "xlink:href",
  "action",
  "formaction",
  "is",
]);
/** Common safe single-word fields starting with "on" that are NOT HTML event handlers. */
const SAFE_ON_ATTRS = new Set([
  "online",
  "once",
  "one",
  "only",
  "ongoing",
  "onset",
  "onto",
  "onward",
  "onwards",
  "onboarding",
]);

export interface DomElementLike {
  readonly tagName: string;
  readonly children: ArrayLike<DomElementLike>;
  readonly ownerDocument: {
    createElement(tagName: string): DomElementLike;
  };
  textContent: string | null;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getAttributeNames(): string[];
  appendChild<T extends DomElementLike>(node: T): T;
  insertBefore<T extends DomElementLike>(
    node: T,
    child: DomElementLike | null,
  ): T;
  remove(): void;
}

export function toKebabCase(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

export function isValidAttrName(name: string): boolean {
  return VALID_ATTR_RE.test(name);
}

export function isSafeAttrName(name: string): boolean {
  if (!VALID_ATTR_RE.test(name)) return false;
  const lower = name.toLowerCase();
  if (lower.startsWith("on") && !lower.includes("-") && !SAFE_ON_ATTRS.has(lower)) {
    return false;
  }
  if (UNSAFE_ATTR_NAMES.has(lower)) return false;
  return true;
}

export function keyedMarkerAttr(slotName: string): string | null {
  const attr = `data-${toKebabCase(slotName)}-keyed`;
  return isSafeAttrName(attr) ? attr : null;
}

export function parseDocRef(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("doc://")) return null;
  const target = value.slice("doc://".length);
  const qIdx = target.indexOf("?");
  const name = qIdx === -1 ? target : target.slice(0, qIdx);
  if (!VALID_DOC_NAME.test(name)) return null;
  if (qIdx !== -1 && /[\s<>"]/.test(target.slice(qIdx + 1))) return null;
  return target;
}

export function resolveItemTag(
  root: Pick<DomElementLike, "getAttribute">,
  slotName: string,
  value?: unknown,
): string {
  const slotTagAttr = `data-${toKebabCase(slotName)}-tag`;
  const raw =
    (isRecord(value) && typeof value.tag === "string" ? value.tag : null) ??
    (isSafeAttrName(slotTagAttr) ? root.getAttribute(slotTagAttr) : null) ??
    root.getAttribute("data-item-tag") ??
    "div";
  const lower = raw.toLowerCase();
  return CUSTOM_ELEMENT_TAG_RE.test(lower) || SAFE_BUILTIN_TAGS.has(lower)
    ? lower
    : "div";
}

export function isReservedAttribute(name: string): boolean {
  return name === "slot" || name === "inline" || name.startsWith("data-");
}

export function setJsonAttribute(
  el: DomElementLike,
  key: string,
  value: unknown,
): void {
  if (key === "tag") return;
  if (key === "ref") {
    const doc = parseDocRef(value);
    if (doc) {
      el.setAttribute("data-doc", doc);
      return;
    }
    if (value === null || value === undefined || value === false) {
      el.removeAttribute("data-doc");
      el.removeAttribute("ref");
      return;
    }
  }
  const attr = toKebabCase(key);
  if (!isSafeAttrName(attr)) return;
  if (value === null || value === undefined || value === false) {
    el.removeAttribute(attr);
  } else if (value === true) {
    el.setAttribute(attr, "");
  } else if (typeof value === "string" || typeof value === "number") {
    el.setAttribute(attr, String(value));
  }
}
