import type { RolesSource } from "./access.ts";
import type { Actor } from "./auth.ts";
import { generateToken } from "./crypto.ts";
import { isForbiddenKey, isRecord } from "./json-patch.ts";
import { matchesWhere } from "./rules-checks.ts";
import { collectSchemaScopeRules } from "./scope.ts";
import type {
  CollectionSchema,
  DocumentSchema,
  FieldFill,
  FieldSchema,
  NestedCollectionSchema,
  NumericEffect,
} from "./schema-types.ts";

function roundNum(n: number): number {
  return Number.isInteger(n) ? n : Math.round(n * 1e6) / 1e6;
}

function matchesStatus(expected: string | string[] | undefined, actual: string): boolean {
  if (expected === undefined) return true;
  return Array.isArray(expected) ? expected.includes(actual) : expected === actual;
}

/** Collects every document name needed for a deadlock-free transaction on `docName`. */
export function collectRuleDocs(
  docName: string,
  schema: DocumentSchema | undefined,
  rolesSource?: RolesSource,
): string[] {
  const names = new Set<string>([docName]);
  if (!schema) return [docName];
  for (const s of collectSchemaScopeRules(schema)) names.add(s.doc);

  const scanFields = (fields: Record<string, FieldSchema>) => {
    for (const field of Object.values(fields)) {
      if (field.fill?.kind === "copy") names.add(field.fill.fromDoc);
      if (field.ref) names.add(field.ref.doc);
      if (field.hasRole && rolesSource) names.add(rolesSource.doc);
      for (const move of field.moves ?? []) {
        for (const guard of move.preventWhen ?? []) names.add(guard.doc);
      }
    }
  };

  if (schema.fields) scanFields(schema.fields);
  for (const col of Object.values(schema.collections ?? {})) {
    scanFields(col.fields);
    for (const nested of Object.values(col.nested ?? {})) scanFields(nested.fields);
    for (const effect of col.effects ?? []) names.add(effect.targetDoc);
    for (const guard of col.preventRemoveWhen ?? []) names.add(guard.doc);
  }

  return [...names].sort();
}

export function computeNextSequence(
  existingItems: Record<string, unknown>[],
  fieldName: string,
  start = 1,
): number {
  let max = start - 1;
  for (const item of existingItems) {
    const val = item[fieldName];
    if (typeof val === "number" && Number.isFinite(val) && val > max) {
      max = val;
    }
  }
  return max + 1;
}

function resolveCopyValue(
  fill: Extract<FieldFill, { kind: "copy" }>,
  row: Record<string, unknown>,
  docs: Record<string, unknown>,
): unknown {
  const key = Object.hasOwn(row, fill.keyField) ? row[fill.keyField] : undefined;
  if (typeof key !== "string" || !key.trim() || isForbiddenKey(key)) {
    throw new Error(fill.missingMessage ?? `Missing "${fill.keyField}" for lookup`);
  }
  const srcDoc = Object.hasOwn(docs, fill.fromDoc) ? docs[fill.fromDoc] : undefined;
  const srcCol = isRecord(srcDoc) && Object.hasOwn(srcDoc, fill.fromCollection) ? srcDoc[fill.fromCollection] : undefined;
  const target = isRecord(srcCol) && Object.hasOwn(srcCol, key) ? srcCol[key] : undefined;
  if (!isRecord(target) || !Object.hasOwn(target, fill.fromField) || target[fill.fromField] === undefined) {
    throw new Error(
      fill.missingMessage ??
        `Referenced "${key}" not found in "${fill.fromDoc}/${fill.fromCollection}"`,
    );
  }
  return structuredClone(target[fill.fromField]);
}

function refuseCallerFilledFields(
  fields: Record<string, FieldSchema>,
  raw: Record<string, unknown>,
): void {
  for (const [name, field] of Object.entries(fields)) {
    if (field.fill && Object.hasOwn(raw, name) && raw[name] !== undefined) {
      throw new Error(field.fillMessage ?? `${name} is the server's to fill`);
    }
  }
}

/** Recomputes `product` and `sum` derived fills on a row in place. */
export function recomputeRowComputedFills(
  fields: Record<string, FieldSchema>,
  row: Record<string, unknown>,
): void {
  for (const [name, field] of Object.entries(fields)) {
    const fill = field.fill;
    if (!fill) continue;
    if (fill.kind === "product") {
      const left = row[fill.leftField];
      const right = row[fill.rightField];
      if (typeof left !== "number" || typeof right !== "number") {
        throw new Error(`Cannot compute "${name}" from "${fill.leftField}" and "${fill.rightField}"`);
      }
      row[name] = roundNum(left * right);
    } else if (fill.kind === "sum") {
      const arr = row[fill.arrayField];
      if (!Array.isArray(arr)) {
        throw new Error(`Cannot sum "${fill.arrayField}" for "${name}"`);
      }
      let total = 0;
      for (const el of arr) {
        if (!isRecord(el) || typeof el[fill.itemField] !== "number") {
          throw new Error(`Invalid "${fill.itemField}" in "${fill.arrayField}" while computing "${name}"`);
        }
        total += el[fill.itemField] as number;
      }
      row[name] = roundNum(total);
    }
  }
}

/** Recomputes nested `product` fills and parent `product`/`sum` fills after an edit. */
export function recomputeDerivedFills(
  col: CollectionSchema,
  item: Record<string, unknown>,
): void {
  for (const [nestedName, nestedSchema] of Object.entries(col.nested ?? {})) {
    const arr = item[nestedName];
    if (!Array.isArray(arr)) continue;
    for (const el of arr) {
      if (isRecord(el)) recomputeRowComputedFills(nestedSchema.fields, el);
    }
  }
  recomputeRowComputedFills(col.fields, item);
}

function applyRowFills(
  fields: Record<string, FieldSchema>,
  row: Record<string, unknown>,
  existingItems: Record<string, unknown>[],
  docs: Record<string, unknown>,
  actor: Actor | null,
): void {
  for (const [name, field] of Object.entries(fields)) {
    const fill = field.fill;
    if (!fill) continue;
    switch (fill.kind) {
      case "initial":
        row[name] = fill.value;
        break;
      case "sequence":
        row[name] = computeNextSequence(existingItems, name, fill.start ?? 1);
        break;
      case "secret":
        row[name] = generateToken();
        break;
      case "actor":
        if (!actor?.memberId) {
          throw new Error(`Signed-in member required to fill "${name}"`);
        }
        row[name] = actor.memberId;
        break;
      case "copy":
        row[name] = resolveCopyValue(fill, row, docs);
        break;
      default:
        break;
    }
  }
  recomputeRowComputedFills(fields, row);
}

/** Validates and populates server-filled fields on a newly written nested array. */
export function applyNestedArrayFills(
  nestedSchema: NestedCollectionSchema,
  rawArray: unknown[],
  docs: Record<string, unknown>,
  actor: Actor | null,
): unknown[] {
  const cloned = structuredClone(rawArray);
  for (const el of cloned) {
    if (!isRecord(el)) continue;
    refuseCallerFilledFields(nestedSchema.fields, el);
    applyRowFills(nestedSchema.fields, el, [], docs, actor);
  }
  return cloned;
}

/** Validates caller omitted server-filled fields, then populates all fills on an added item. */
export function applyItemFills(
  col: CollectionSchema,
  existingItems: Record<string, unknown>[],
  rawItem: Record<string, unknown>,
  docs: Record<string, unknown>,
  actor: Actor | null,
): Record<string, unknown> {
  refuseCallerFilledFields(col.fields, rawItem);
  const item = structuredClone(rawItem);

  for (const [nestedName, nestedSchema] of Object.entries(col.nested ?? {})) {
    const rawArr = item[nestedName];
    if (!Array.isArray(rawArr)) continue;
    item[nestedName] = applyNestedArrayFills(nestedSchema, rawArr, docs, actor);
  }

  applyRowFills(col.fields, item, existingItems, docs, actor);
  return item;
}

export type EffectTrigger =
  | { kind: "add" }
  | { kind: "remove" }
  | { kind: "move"; statusField: string; from: string; to: string };

function formatEffectMessage(
  template: string,
  targetKey: string,
  targetItem: Record<string, unknown>,
  current: number,
  next: number,
  delta: number,
): string {
  const vars: Record<string, string> = {
    id: targetKey,
    current: String(current),
    next: String(next),
    delta: String(delta),
    need: String(Math.abs(delta)),
  };
  for (const [k, v] of Object.entries(targetItem)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      vars[k] = String(v);
    }
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? vars[key]! : match,
  );
}

function effectMatches(
  effect: NumericEffect,
  trigger: EffectTrigger,
  item: Record<string, unknown>,
): boolean {
  if (effect.on !== trigger.kind) return false;
  if (effect.where && !matchesWhere(effect.where, item)) return false;
  if (trigger.kind === "add" || trigger.kind === "remove") return true;
  if (effect.statusField && effect.statusField !== trigger.statusField) return false;
  return matchesStatus(effect.from, trigger.from) && matchesStatus(effect.to, trigger.to);
}

interface EffectDeltaUpdate {
  targetItem: Record<string, unknown>;
  targetField: string;
  next: number;
}

function resolveEffectUpdates(
  effect: NumericEffect,
  item: Record<string, unknown>,
  docs: Record<string, unknown>,
): EffectDeltaUpdate[] {
  const rows: Record<string, unknown>[] = effect.forEach
    ? (Array.isArray(item[effect.forEach]) ? (item[effect.forEach] as unknown[]) : []).filter(isRecord)
    : [item];

  const deltasByKey = new Map<string, number>();
  for (const row of rows) {
    const key = Object.hasOwn(row, effect.keyField) ? row[effect.keyField] : undefined;
    if (typeof key !== "string" || !key.trim() || isForbiddenKey(key)) {
      throw new Error(effect.missingMessage ?? `Missing "${effect.keyField}" for numeric effect`);
    }
    let delta: number;
    if (typeof effect.delta === "number") {
      delta = effect.delta;
    } else {
      const rawVal = row[effect.delta.field];
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
        throw new Error(`Invalid numeric field "${effect.delta.field}" for effect`);
      }
      delta = rawVal * (effect.delta.sign ?? 1);
    }
    deltasByKey.set(key, roundNum((deltasByKey.get(key) ?? 0) + delta));
  }

  const targetDoc = Object.hasOwn(docs, effect.targetDoc) ? docs[effect.targetDoc] : undefined;
  const targetCol = isRecord(targetDoc) && Object.hasOwn(targetDoc, effect.targetCollection) ? targetDoc[effect.targetCollection] : undefined;
  if (!isRecord(targetCol)) {
    throw new Error(
      effect.missingMessage ??
        `Target collection "${effect.targetDoc}/${effect.targetCollection}" not found`,
    );
  }

  const updates: EffectDeltaUpdate[] = [];
  for (const [targetKey, delta] of deltasByKey) {
    if (delta === 0) continue;
    const targetItem = !isForbiddenKey(targetKey) && Object.hasOwn(targetCol, targetKey) ? targetCol[targetKey] : undefined;
    if (!isRecord(targetItem)) {
      throw new Error(
        effect.missingMessage ??
          `Target "${targetKey}" not found in "${effect.targetDoc}/${effect.targetCollection}"`,
      );
    }
    const current = Object.hasOwn(targetItem, effect.targetField) ? targetItem[effect.targetField] : undefined;
    if (typeof current !== "number" || !Number.isFinite(current)) {
      throw new Error(
        `Target field "${effect.targetDoc}/${effect.targetCollection}/${targetKey}/${effect.targetField}" is not numeric`,
      );
    }
    const next = roundNum(current + delta);
    if (
      (effect.min !== undefined && next < effect.min) ||
      (effect.max !== undefined && next > effect.max)
    ) {
      const msg = effect.message
        ? formatEffectMessage(effect.message, targetKey, targetItem, current, next, delta)
        : `Effect on "${effect.targetDoc}/${effect.targetCollection}/${targetKey}/${effect.targetField}" out of bounds (${next})`;
      throw new Error(msg);
    }
    updates.push({ targetItem, targetField: effect.targetField, next });
  }
  return updates;
}

/**
 * Evaluates and applies cross-document numeric effects in place on cloned `docs`.
 * Aggregates deltas across duplicate line keys before checking min/max bounds.
 */
export function applyNumericEffects(
  col: CollectionSchema,
  trigger: EffectTrigger,
  item: Record<string, unknown>,
  docs: Record<string, unknown>,
  mutatedDocs: Set<string>,
): void {
  for (const effect of col.effects ?? []) {
    if (!effectMatches(effect, trigger, item)) continue;
    const updates = resolveEffectUpdates(effect, item, docs);
    for (const u of updates) {
      u.targetItem[u.targetField] = u.next;
      mutatedDocs.add(effect.targetDoc);
    }
  }
}

/** Non-mutating check whether all matching numeric effects currently satisfy their target bounds. */
export function canApplyNumericEffects(
  col: CollectionSchema,
  trigger: EffectTrigger,
  item: Record<string, unknown>,
  docs: Record<string, unknown> | undefined,
): boolean {
  if (!col.effects?.length || !docs) return true;
  for (const effect of col.effects) {
    if (!effectMatches(effect, trigger, item)) continue;
    if (!Object.hasOwn(docs, effect.targetDoc)) continue;
    try {
      resolveEffectUpdates(effect, item, docs);
    } catch {
      return false;
    }
  }
  return true;
}
