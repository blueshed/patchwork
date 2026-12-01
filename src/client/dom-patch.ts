import {
  isRecord,
  parseArrayIndex,
  parsePointer,
  VALID_DOC_NAME,
  type JsonPatchOperation,
} from "../json-patch.ts";

const CUSTOM_ELEMENT_TAG_RE = /^[a-z][a-z0-9]*-[a-z0-9-]*$/i;
const SAFE_BUILTIN_TAGS = new Set(["div", "span", "li"]);
const VALID_ATTR_RE = /^[a-z][a-z0-9:-]*$/i;
const UNSAFE_EVENT_ATTR_RE =
  /^on(?:abort|animation|auxclick|before|blur|cancel|canplay|change|click|close|context|copy|cue|cut|dblclick|drag|drop|duration|emptied|ended|error|focus|form|gotpointer|hash|input|invalid|key|load|lostpointer|message|mouse|offline|online|page|paste|pause|play|pointer|popstate|progress|ratechange|reset|resize|scroll|security|seek|select|slot|stalled|storage|submit|suspend|timeupdate|toggle|touch|transition|unload|volume|waiting|wheel)/i;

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

export function isSafeAttrName(name: string): boolean {
  if (!VALID_ATTR_RE.test(name)) return false;
  if (name.toLowerCase() === "srcdoc") return false;
  if (UNSAFE_EVENT_ATTR_RE.test(name)) return false;
  return true;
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
  const raw =
    (isRecord(value) && typeof value.tag === "string" ? value.tag : null) ??
    root.getAttribute(`data-${toKebabCase(slotName)}-tag`) ??
    root.getAttribute("data-item-tag") ??
    "div";
  const lower = raw.toLowerCase();
  return CUSTOM_ELEMENT_TAG_RE.test(lower) || SAFE_BUILTIN_TAGS.has(lower)
    ? lower
    : "div";
}

function isReservedAttribute(name: string): boolean {
  return name === "slot" || name.startsWith("data-");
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

function getSlotChildren(
  root: DomElementLike,
  slotName: string,
): DomElementLike[] {
  const matched: DomElementLike[] = [];
  for (let i = 0; i < root.children.length; i++) {
    const child = root.children[i]!;
    if (child.getAttribute("slot") === slotName) {
      matched.push(child);
    }
  }
  return matched;
}

function syncElementFields(
  el: DomElementLike,
  data: Record<string, unknown>,
  isChildItem = false,
): void {
  const isDocLink = isChildItem && parseDocRef(data.ref) !== null;
  const desiredAttrs = new Set<string>();
  const desiredSlots = new Set<string>();

  for (const [key, value] of Object.entries(data)) {
    if (key === "tag") continue;
    if (Array.isArray(value)) {
      if (isDocLink) continue;
      desiredSlots.add(key);
      syncSlotArray(el, key, value);
    } else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      const attr =
        key === "ref" && parseDocRef(value) ? "data-doc" : toKebabCase(key);
      if (isSafeAttrName(attr) && value !== false) {
        desiredAttrs.add(attr);
      }
      setJsonAttribute(el, key, value);
    }
  }

  // Linked child elements own their own attributes/children via their [data-doc] stream
  if (isDocLink) return;

  for (const existing of el.getAttributeNames()) {
    if (isReservedAttribute(existing)) continue;
    if (!desiredAttrs.has(existing)) {
      el.removeAttribute(existing);
    }
  }

  if (!isChildItem) {
    const toRemove: DomElementLike[] = [];
    for (let i = 0; i < el.children.length; i++) {
      const child = el.children[i]!;
      const slot = child.getAttribute("slot");
      if (slot && !desiredSlots.has(slot)) {
        toRemove.push(child);
      }
    }
    for (const child of toRemove) {
      child.remove();
    }
  }
}

function createItemElement(
  root: DomElementLike,
  slotName: string,
  value: unknown,
): DomElementLike {
  const el = root.ownerDocument.createElement(
    resolveItemTag(root, slotName, value),
  );
  el.setAttribute("slot", slotName);
  if (isRecord(value)) {
    syncElementFields(el, value, true);
  } else {
    setJsonAttribute(el, "value", value);
  }
  return el;
}

function syncSlotArray(
  root: DomElementLike,
  slotName: string,
  values: unknown[],
): void {
  const existing = getSlotChildren(root, slotName);

  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    const current = existing[i];
    const desiredTag = resolveItemTag(root, slotName, value);
    if (current && current.tagName.toLowerCase() === desiredTag) {
      if (isRecord(value)) {
        syncElementFields(current, value, true);
      } else {
        setJsonAttribute(current, "value", value);
      }
    } else {
      const created = createItemElement(root, slotName, value);
      if (current) {
        root.insertBefore(created, current);
        current.remove();
      } else {
        root.appendChild(created);
      }
    }
  }

  for (let i = values.length; i < existing.length; i++) {
    existing[i]!.remove();
  }
}

function readElementAsJson(el: DomElementLike): Record<string, unknown> {
  const result: Record<string, unknown> = {
    tag: el.tagName.toLowerCase(),
  };
  const linkedDoc = el.getAttribute("data-doc");
  if (linkedDoc) {
    result.ref = `doc://${linkedDoc}`;
    for (const name of el.getAttributeNames()) {
      if (name === "data-doc" || name === "data-rev" || !name.startsWith("data-")) {
        continue;
      }
      const raw = el.getAttribute(name);
      if (raw !== null) result[name] = raw;
    }
    return result;
  }

  for (const name of el.getAttributeNames()) {
    if (isReservedAttribute(name)) continue;
    const raw = el.getAttribute(name);
    if (raw !== null) {
      result[name] = raw === "" ? true : raw;
    }
  }
  return result;
}

function applySingleOp(
  root: DomElementLike,
  op: JsonPatchOperation,
): void {
  const segments = parsePointer(op.path);

  // Single-field text binding (e.g. <title data-doc="welcome" data-field="greeting">)
  const boundField = root.getAttribute("data-field");
  if (boundField) {
    if (
      segments.length === 0 &&
      (op.op === "replace" || op.op === "add") &&
      isRecord(op.value)
    ) {
      const value = op.value[boundField];
      root.textContent =
        value === null || value === undefined ? "" : String(value);
    } else if (segments.length === 1 && segments[0] === boundField) {
      if (op.op === "add" || op.op === "replace") {
        root.textContent =
          op.value === null || op.value === undefined ? "" : String(op.value);
      } else if (op.op === "remove") {
        root.textContent = "";
      }
    }
    return;
  }

  // Root-level snapshot replace/add
  if (segments.length === 0) {
    if ((op.op === "replace" || op.op === "add") && isRecord(op.value)) {
      syncElementFields(root, op.value);
    }
    return;
  }

  // Top-level property: /<field>
  if (segments.length === 1) {
    const field = segments[0]!;
    if (op.op === "add" || op.op === "replace") {
      if (Array.isArray(op.value)) {
        syncSlotArray(root, field, op.value);
      } else {
        setJsonAttribute(root, field, op.value);
      }
    } else if (op.op === "remove") {
      root.removeAttribute(toKebabCase(field));
      for (const child of getSlotChildren(root, field)) {
        child.remove();
      }
    }
    return;
  }

  // Array item: /<slot>/<index>
  if (segments.length === 2) {
    const [slotName, indexSeg] = segments as [string, string];
    const items = getSlotChildren(root, slotName);

    if (op.op === "add") {
      const idx = parseArrayIndex(indexSeg, items.length, true);
      const itemEl = createItemElement(root, slotName, op.value);
      if (idx >= items.length) {
        root.appendChild(itemEl);
      } else {
        root.insertBefore(itemEl, items[idx]!);
      }
    } else if (op.op === "remove") {
      const idx = parseArrayIndex(indexSeg, items.length, false);
      items[idx]!.remove();
    } else if (op.op === "replace") {
      const idx = parseArrayIndex(indexSeg, items.length, false);
      const target = items[idx]!;
      const desiredTag = resolveItemTag(root, slotName, op.value);
      if (target.tagName.toLowerCase() !== desiredTag) {
        const replacement = createItemElement(root, slotName, op.value);
        root.insertBefore(replacement, target);
        target.remove();
      } else if (isRecord(op.value)) {
        syncElementFields(target, op.value, true);
      } else {
        setJsonAttribute(target, "value", op.value);
      }
    } else if (op.op === "move" || op.op === "copy") {
      const fromSegs = parsePointer(op.from);
      if (fromSegs.length === 2) {
        const [fromSlot, fromIdxSeg] = fromSegs as [string, string];
        const fromItems = getSlotChildren(root, fromSlot);
        const fromIdx = parseArrayIndex(fromIdxSeg, fromItems.length, false);
        const source = fromItems[fromIdx]!;
        if (op.op === "move") {
          source.setAttribute("slot", slotName);
          source.remove();
          const updatedItems = getSlotChildren(root, slotName);
          const idx = parseArrayIndex(indexSeg, updatedItems.length, true);
          if (idx >= updatedItems.length) {
            root.appendChild(source);
          } else {
            root.insertBefore(source, updatedItems[idx]!);
          }
        } else {
          const data = readElementAsJson(source);
          applySingleOp(root, { op: "add", path: op.path, value: data });
        }
      }
    }
    return;
  }

  // Array item field: /<slot>/<index>/<field>
  if (segments.length === 3) {
    const [slotName, indexSeg, field] = segments as [string, string, string];
    const items = getSlotChildren(root, slotName);
    const idx = parseArrayIndex(indexSeg, items.length, false);
    const target = items[idx]!;

    if (op.op === "add" || op.op === "replace") {
      setJsonAttribute(target, field, op.value);
    } else if (op.op === "remove") {
      if (field === "ref") {
        target.removeAttribute("data-doc");
        target.removeAttribute("data-rev");
      }
      target.removeAttribute(toKebabCase(field));
    }
  }
}

export function applyPatchToElement(
  root: DomElementLike,
  patch: JsonPatchOperation[],
): void {
  for (const op of patch) {
    applySingleOp(root, op);
  }
}
