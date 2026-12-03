import {
  encodePointerSegment,
  isRecord,
  parseArrayIndex,
  parsePointer,
  type JsonPatchOperation,
} from "../json-patch.ts";
import {
  isReservedAttribute,
  isSafeAttrName,
  keyedMarkerAttr,
  parseDocRef,
  resolveItemTag,
  setJsonAttribute,
  toKebabCase,
  type DomElementLike,
} from "./dom-attrs.ts";

export {
  isSafeAttrName,
  parseDocRef,
  resolveItemTag,
  setJsonAttribute,
  toKebabCase,
  type DomElementLike,
} from "./dom-attrs.ts";

function isKeyedSlot(
  root: DomElementLike,
  slotName: string,
  items: DomElementLike[],
  keyOrIndex: string,
): boolean {
  const marker = keyedMarkerAttr(slotName);
  if (marker && root.getAttribute(marker) !== null) return true;
  if (items.some((c) => c.getAttribute("data-key") !== null)) return true;
  return keyOrIndex !== "-" && !/^(?:0|[1-9][0-9]*)$/.test(keyOrIndex);
}

function getSlotChildren(root: DomElementLike, slotName: string): DomElementLike[] {
  const matched: DomElementLike[] = [];
  for (let i = 0; i < root.children.length; i++) {
    const child = root.children[i]!;
    if (child.getAttribute("slot") === slotName) matched.push(child);
  }
  return matched;
}

function getNumericOrder(el: DomElementLike): number | null {
  const raw = el.getAttribute("order");
  if (raw === null || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function insertByOrder(root: DomElementLike, slotName: string, itemEl: DomElementLike): void {
  const myOrder = getNumericOrder(itemEl);
  const myKey = itemEl.getAttribute("data-key") ?? "";
  const allSlot = getSlotChildren(root, slotName);
  const siblings = allSlot.filter((c) => c !== itemEl);

  let ref: DomElementLike | null = null;
  for (const sib of siblings) {
    const sibOrder = getNumericOrder(sib);
    const sibKey = sib.getAttribute("data-key") ?? "";
    const before =
      myOrder !== null
        ? sibOrder === null ||
          myOrder < sibOrder ||
          (myOrder === sibOrder && myKey.localeCompare(sibKey) < 0)
        : sibOrder === null && myKey.localeCompare(sibKey) < 0;
    if (before) {
      ref = sib;
      break;
    }
  }

  const curIdx = allSlot.indexOf(itemEl);
  if (ref) {
    if (curIdx !== -1 && allSlot[curIdx + 1] === ref) return;
    root.insertBefore(itemEl, ref);
  } else {
    if (curIdx !== -1 && curIdx === allSlot.length - 1) return;
    root.appendChild(itemEl);
  }
}

function syncElementFields(
  el: DomElementLike,
  data: Record<string, unknown>,
  isChildItem = false,
  itemKey?: string,
): void {
  const isDocLink = isChildItem && parseDocRef(data.ref) !== null;
  const desiredAttrs = new Set<string>();
  const desiredSlots = new Set<string>();

  if (itemKey !== undefined) {
    el.setAttribute("data-key", itemKey);
    if (data.id === undefined) {
      el.setAttribute("id", itemKey);
      desiredAttrs.add("id");
    }
  }

  for (const [key, value] of Object.entries(data)) {
    if (key === "tag") continue;
    if (Array.isArray(value)) {
      if (isDocLink) continue;
      desiredSlots.add(key);
      syncSlotArray(el, key, value);
    } else if (!isChildItem && isRecord(value)) {
      if (isDocLink) continue;
      desiredSlots.add(key);
      syncSlotMap(el, key, value);
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const attr = key === "ref" && parseDocRef(value) ? "data-doc" : toKebabCase(key);
      if (isSafeAttrName(attr) && value !== false) desiredAttrs.add(attr);
      setJsonAttribute(el, key, value);
    }
  }

  if (isDocLink) return;

  for (const existing of el.getAttributeNames()) {
    if (isReservedAttribute(existing)) continue;
    if (!desiredAttrs.has(existing)) el.removeAttribute(existing);
  }

  if (!isChildItem) {
    const toRemove: DomElementLike[] = [];
    for (let i = 0; i < el.children.length; i++) {
      const child = el.children[i]!;
      const slot = child.getAttribute("slot");
      if (slot && !desiredSlots.has(slot)) toRemove.push(child);
    }
    for (const child of toRemove) child.remove();
  }
}

function createItemElement(
  root: DomElementLike,
  slotName: string,
  value: unknown,
  itemKey?: string,
): DomElementLike {
  const el = root.ownerDocument.createElement(resolveItemTag(root, slotName, value));
  el.setAttribute("slot", slotName);
  if (isRecord(value)) {
    syncElementFields(el, value, true, itemKey);
  } else {
    if (itemKey !== undefined) {
      el.setAttribute("data-key", itemKey);
      el.setAttribute("id", itemKey);
    }
    setJsonAttribute(el, "value", value);
  }
  return el;
}

function syncSlotArray(root: DomElementLike, slotName: string, values: unknown[]): void {
  const marker = keyedMarkerAttr(slotName);
  if (marker) root.removeAttribute(marker);
  const existing = getSlotChildren(root, slotName);

  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    const current = existing[i];
    const desiredTag = resolveItemTag(root, slotName, value);
    if (current && current.tagName.toLowerCase() === desiredTag) {
      if (isRecord(value)) syncElementFields(current, value, true);
      else setJsonAttribute(current, "value", value);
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

  for (let i = values.length; i < existing.length; i++) existing[i]!.remove();
}

function syncSlotMap(root: DomElementLike, slotName: string, map: Record<string, unknown>): void {
  const marker = keyedMarkerAttr(slotName);
  if (marker) root.setAttribute(marker, "");
  const byKey = new Map<string, DomElementLike>();
  for (const child of getSlotChildren(root, slotName)) {
    const k = child.getAttribute("data-key");
    if (k !== null) byKey.set(k, child);
    else child.remove();
  }

  const entries = Object.entries(map).sort(([ka, va], [kb, vb]) => {
    const oa = isRecord(va) && typeof va.order === "number" ? va.order : null;
    const ob = isRecord(vb) && typeof vb.order === "number" ? vb.order : null;
    if (oa !== null && ob !== null && oa !== ob) return oa - ob;
    if (oa !== null && ob === null) return -1;
    if (oa === null && ob !== null) return 1;
    return ka.localeCompare(kb);
  });

  const keep = new Set<string>();
  const ordered: DomElementLike[] = [];
  for (const [key, value] of entries) {
    keep.add(key);
    const existing = byKey.get(key);
    const desiredTag = resolveItemTag(root, slotName, value);
    let el: DomElementLike;
    if (existing && existing.tagName.toLowerCase() === desiredTag) {
      if (isRecord(value)) syncElementFields(existing, value, true, key);
      else setJsonAttribute(existing, "value", value);
      el = existing;
    } else {
      if (existing) existing.remove();
      el = createItemElement(root, slotName, value, key);
    }
    ordered.push(el);
  }

  for (const [key, child] of byKey) {
    if (!keep.has(key)) child.remove();
  }

  const current = getSlotChildren(root, slotName);
  for (let i = 0; i < ordered.length; i++) {
    const el = ordered[i]!;
    if (current[i] === el) continue;
    const ref = current[i];
    const oldIdx = current.indexOf(el);
    if (oldIdx !== -1) current.splice(oldIdx, 1);
    if (ref) {
      root.insertBefore(el, ref);
      current.splice(i, 0, el);
    } else {
      root.appendChild(el);
      current.push(el);
    }
  }
}

function readElementAsJson(el: DomElementLike): Record<string, unknown> {
  const result: Record<string, unknown> = { tag: el.tagName.toLowerCase() };
  const linkedDoc = el.getAttribute("data-doc");
  if (linkedDoc) {
    result.ref = `doc://${linkedDoc}`;
    for (const name of el.getAttributeNames()) {
      if (name === "data-doc" || name === "data-rev" || name === "data-epoch" || !name.startsWith("data-")) continue;
      const raw = el.getAttribute(name);
      if (raw !== null) result[name] = raw;
    }
    return result;
  }
  for (const name of el.getAttributeNames()) {
    if (isReservedAttribute(name)) continue;
    const raw = el.getAttribute(name);
    if (raw !== null) result[name] = raw === "" ? true : raw;
  }
  return result;
}

function applySingleOp(root: DomElementLike, op: JsonPatchOperation): void {
  const segments = parsePointer(op.path);
  const boundField = root.getAttribute("data-field");

  if (boundField) {
    if (segments.length === 0 && (op.op === "replace" || op.op === "add") && isRecord(op.value)) {
      const value = op.value[boundField];
      root.textContent = value === null || value === undefined ? "" : String(value);
    } else if (segments.length === 1 && segments[0] === boundField) {
      if (op.op === "add" || op.op === "replace") {
        root.textContent = op.value === null || op.value === undefined ? "" : String(op.value);
      } else if (op.op === "remove") {
        root.textContent = "";
      }
    }
    return;
  }

  if (segments.length === 0) {
    if ((op.op === "replace" || op.op === "add") && isRecord(op.value)) {
      syncElementFields(root, op.value);
    }
    return;
  }

  if (segments.length === 1) {
    const field = segments[0]!;
    if (op.op === "add" || op.op === "replace") {
      if (Array.isArray(op.value)) syncSlotArray(root, field, op.value);
      else if (isRecord(op.value)) syncSlotMap(root, field, op.value);
      else setJsonAttribute(root, field, op.value);
    } else if (op.op === "remove") {
      root.removeAttribute(toKebabCase(field));
      for (const child of getSlotChildren(root, field)) child.remove();
    }
    return;
  }

  if (segments.length === 2) {
    const [slotName, keySeg] = segments as [string, string];
    const items = getSlotChildren(root, slotName);

    if (isKeyedSlot(root, slotName, items, keySeg)) {
      const existing = items.find((c) => c.getAttribute("data-key") === keySeg);
      if (op.op === "add" || op.op === "replace") {
        const desiredTag = resolveItemTag(root, slotName, op.value);
        let el: DomElementLike;
        if (existing && existing.tagName.toLowerCase() === desiredTag) {
          if (isRecord(op.value)) syncElementFields(existing, op.value, true, keySeg);
          else setJsonAttribute(existing, "value", op.value);
          el = existing;
        } else {
          if (existing) existing.remove();
          el = createItemElement(root, slotName, op.value, keySeg);
        }
        insertByOrder(root, slotName, el);
      } else if (op.op === "remove") {
        existing?.remove();
      }
      return;
    }

    if (op.op === "add") {
      const idx = parseArrayIndex(keySeg, items.length, true);
      const itemEl = createItemElement(root, slotName, op.value);
      if (idx >= items.length) root.appendChild(itemEl);
      else root.insertBefore(itemEl, items[idx]!);
    } else if (op.op === "remove") {
      items[parseArrayIndex(keySeg, items.length, false)]!.remove();
    } else if (op.op === "replace") {
      const target = items[parseArrayIndex(keySeg, items.length, false)]!;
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
        const source = fromItems[parseArrayIndex(fromIdxSeg, fromItems.length, false)]!;
        if (op.op === "move") {
          source.setAttribute("slot", slotName);
          source.remove();
          const updated = getSlotChildren(root, slotName);
          const idx = parseArrayIndex(keySeg, updated.length, true);
          if (idx >= updated.length) root.appendChild(source);
          else root.insertBefore(source, updated[idx]!);
        } else {
          applySingleOp(root, { op: "add", path: op.path, value: readElementAsJson(source) });
        }
      }
    }
    return;
  }

  if (segments.length >= 3) {
    const [slotName, keySeg, field] = segments as [string, string, string];
    const items = getSlotChildren(root, slotName);
    const keyed = isKeyedSlot(root, slotName, items, keySeg);
    const target = keyed
      ? items.find((c) => c.getAttribute("data-key") === keySeg)
      : items[parseArrayIndex(keySeg, items.length, false)];
    if (!target) return;

    if (segments.length > 3) {
      const subPath = "/" + segments.slice(2).map(encodePointerSegment).join("/");
      applySingleOp(target, { ...op, path: subPath } as JsonPatchOperation);
      return;
    }

    if (op.op === "add" || op.op === "replace") {
      if (Array.isArray(op.value)) syncSlotArray(target, field, op.value);
      else setJsonAttribute(target, field, op.value);
      if (keyed && field === "order") insertByOrder(root, slotName, target);
    } else if (op.op === "remove") {
      if (field === "ref") {
        target.removeAttribute("data-doc");
        target.removeAttribute("data-rev");
        target.removeAttribute("data-epoch");
      }
      for (const child of getSlotChildren(target, field)) child.remove();
      target.removeAttribute(toKebabCase(field));
    }
  }
}

export function applyPatchToElement(root: DomElementLike, patch: JsonPatchOperation[]): void {
  for (const op of patch) applySingleOp(root, op);
}
