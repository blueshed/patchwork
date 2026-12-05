import {
  isCapabilityActor,
  matchesAccessRule,
  resolveMemberNameFromRolesDoc,
  resolveMemberRoles,
  type AccessContext,
  type RolesSource,
} from "./access.ts";
import type { Actor } from "./auth.ts";
import { isForbiddenKey, isRecord } from "./json-patch.ts";
import { collectSchemaScopeRules } from "./scope.ts";
import type {
  CollectionSchema,
  DocumentSchema,
  FieldPredicate,
  FieldSchema,
  RemoveGuard,
  ScalarValue,
  WhereFilter,
} from "./schema-types.ts";

export interface FieldCheckContext {
  docs: Record<string, unknown>;
  rolesSource?: RolesSource;
  memberNames?: ReadonlyMap<string, string>;
}

function formatTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? vars[key]! : match,
  );
}

function scalarFieldsOf(record: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return out;
}

function matchesScalarOrList(expected: ScalarValue | ReadonlyArray<ScalarValue>, actual: unknown): boolean {
  return Array.isArray(expected) ? (expected as ReadonlyArray<unknown>).includes(actual) : actual === expected;
}

function isValuePresent(actual: unknown): boolean {
  if (actual === undefined || actual === null) return false;
  if (typeof actual === "string") return actual.trim().length > 0;
  return true;
}

function matchesPredicate(predicate: FieldPredicate, actual: unknown): boolean {
  if (typeof predicate === "object" && predicate !== null) {
    if ("present" in predicate) return predicate.present ? isValuePresent(actual) : !isValuePresent(actual);
    if ("not" in predicate) return !matchesScalarOrList(predicate.not, actual);
  }
  return matchesScalarOrList(predicate as ScalarValue | ReadonlyArray<ScalarValue>, actual);
}

export function matchesWhere(where: WhereFilter | undefined, item: Record<string, unknown>): boolean {
  if (!where) return true;
  for (const [key, predicate] of Object.entries(where)) {
    if (!matchesPredicate(predicate, Object.hasOwn(item, key) ? item[key] : undefined)) return false;
  }
  return true;
}

function getCollectionItems(doc: unknown, collectionName: string): Record<string, unknown>[] {
  if (!isRecord(doc)) return [];
  const colVal = Object.hasOwn(doc, collectionName) ? doc[collectionName] : undefined;
  if (Array.isArray(colVal)) return colVal.filter(isRecord);
  if (isRecord(colVal)) return Object.values(colVal).filter(isRecord);
  return [];
}

/** Counts how many matching items in `guard.doc/guard.collection` match `guard` (and `itemKey` if `keyField` is set). */
export function countGuardReferences(
  guard: RemoveGuard,
  itemKey: string,
  docs: Record<string, unknown>,
): number {
  const items = getCollectionItems(docs[guard.doc], guard.collection);
  let count = 0;
  for (const refItem of items) {
    if (!matchesWhere(guard.where, refItem)) continue;
    if (!guard.keyField) {
      if (guard.forEach) {
        const rows = Array.isArray(refItem[guard.forEach]) ? (refItem[guard.forEach] as unknown[]) : [];
        if (rows.length > 0) count += 1;
      } else {
        count += 1;
      }
      continue;
    }
    const rows = guard.forEach
      ? (Array.isArray(refItem[guard.forEach]) ? (refItem[guard.forEach] as unknown[]) : []).filter(isRecord)
      : [refItem];
    if (rows.some((row) => row[guard.keyField!] === itemKey)) count += 1;
  }
  return count;
}

/** Throws if any guard in `guards` currently matches `itemKey` / `docs`. */
export function checkPreventGuards(
  guards: RemoveGuard[] | undefined,
  itemKey: string,
  item: Record<string, unknown> | undefined,
  docs: Record<string, unknown>,
  actionLabel = "remove",
): void {
  for (const guard of guards ?? []) {
    const count = countGuardReferences(guard, itemKey, docs);
    if (count === 0) continue;
    const vars: Record<string, string> = { ...scalarFieldsOf(item), id: itemKey, count: String(count) };
    const msg = guard.message
      ? formatTemplate(guard.message, vars)
      : `Cannot ${actionLabel} "${itemKey}": blocked by ${count} item(s) in "${guard.doc}/${guard.collection}"`;
    throw new Error(msg);
  }
}

/** Throws if any `preventRemoveWhen` guard currently matches `itemKey`. */
export function checkRemoveGuards(
  col: CollectionSchema,
  itemKey: string,
  item: Record<string, unknown> | undefined,
  docs: Record<string, unknown>,
): void {
  checkPreventGuards(col.preventRemoveWhen, itemKey, item, docs, "remove");
}

/** Returns true if any guard in `guards` currently blocks `itemKey`. */
export function isBlockedByGuards(
  guards: RemoveGuard[] | undefined,
  itemKey: string,
  docs: Record<string, unknown> | undefined,
): boolean {
  if (!guards?.length || !docs) return false;
  return guards.some((guard) => {
    if (guard.keyField && !itemKey) return false;
    return countGuardReferences(guard, itemKey, docs) > 0;
  });
}

/** Returns true when removing `itemKey` would be refused by a `preventRemoveWhen` guard. */
export function isItemBlockedFromRemoval(
  col: CollectionSchema,
  itemKey: string,
  docs: Record<string, unknown> | undefined,
): boolean {
  return isBlockedByGuards(col.preventRemoveWhen, itemKey, docs);
}

/** Returns true if `fieldName` is server-stamped by any move rule (`stampField` or `stampActor`). */
export function isServerStampedField(col: CollectionSchema, fieldName: string): boolean {
  for (const field of Object.values(col.fields)) {
    for (const move of field.moves ?? []) {
      if (move.stampField === fieldName || move.stampActor === fieldName) return true;
    }
  }
  return false;
}

/** Collects unique document names needed to evaluate `{ scope }`, `canRemove`, and `allowedMoves` affordances. */
export function collectGuardDocs(schema: DocumentSchema | undefined): string[] {
  if (!schema) return [];
  const names = new Set<string>();
  for (const s of collectSchemaScopeRules(schema)) names.add(s.doc);
  for (const col of Object.values(schema.collections ?? {})) {
    for (const guard of col.preventRemoveWhen ?? []) names.add(guard.doc);
    for (const field of Object.values(col.fields)) {
      for (const move of field.moves ?? []) {
        for (const guard of move.preventWhen ?? []) names.add(guard.doc);
      }
    }
    for (const effect of col.effects ?? []) {
      if (effect.on === "move" || effect.on === "remove") names.add(effect.targetDoc);
    }
  }
  return [...names].sort();
}

/** Validates cross-document `ref` (including `sameField`/`matchFields`) and `hasRole` rules on a single field value. */
export function validateFieldRules(
  fieldName: string,
  field: FieldSchema,
  value: unknown,
  ctx: FieldCheckContext,
  sourceItem?: Record<string, unknown>,
  parentItem?: Record<string, unknown>,
): void {
  if (value === undefined) return;

  if (field.ref) {
    const ref = field.ref;
    if (typeof value !== "string" || !value.trim()) {
      const msg = ref.missingMessage
        ? formatTemplate(ref.missingMessage, { value: String(value ?? ""), field: fieldName, doc: ref.doc, collection: ref.collection })
        : `Unknown ${fieldName} "${String(value ?? "")}"`;
      throw new Error(msg);
    }
    const targetDoc = Object.hasOwn(ctx.docs, ref.doc) ? ctx.docs[ref.doc] : undefined;
    const targetCol = isRecord(targetDoc) && Object.hasOwn(targetDoc, ref.collection) ? targetDoc[ref.collection] : undefined;
    const target = !isForbiddenKey(value) && isRecord(targetCol) && Object.hasOwn(targetCol, value) ? targetCol[value] : undefined;
    if (!isRecord(target)) {
      const msg = ref.missingMessage
        ? formatTemplate(ref.missingMessage, { value, field: fieldName, doc: ref.doc, collection: ref.collection })
        : `Unknown ${fieldName} "${value}"`;
      throw new Error(msg);
    }
    const vars: Record<string, string> = { ...scalarFieldsOf(target), id: value, value, field: fieldName };
    if (ref.where && !matchesWhere(ref.where, target)) {
      throw new Error(ref.message ? formatTemplate(ref.message, vars) : `Referenced ${fieldName} "${value}" is not available`);
    }
    const pairs: Array<[string, string]> = [];
    if (ref.sameField) {
      for (const sf of Array.isArray(ref.sameField) ? ref.sameField : [ref.sameField]) pairs.push([sf, sf]);
    }
    for (const [srcF, tgtF] of Object.entries(ref.matchFields ?? {})) pairs.push([srcF, tgtF]);
    for (const [srcF, tgtF] of pairs) {
      const srcVal =
        sourceItem && Object.hasOwn(sourceItem, srcF)
          ? sourceItem[srcF]
          : parentItem && Object.hasOwn(parentItem, srcF)
            ? parentItem[srcF]
            : undefined;
      const tgtVal = tgtF === "$id" ? value : Object.hasOwn(target, tgtF) ? target[tgtF] : undefined;
      if (srcVal === undefined || tgtVal === undefined || srcVal !== tgtVal) {
        throw new Error(ref.message ? formatTemplate(ref.message, vars) : `Referenced ${fieldName} "${value}" does not match ${srcF}`);
      }
    }
  }

  if (field.hasRole) {
    const rule = typeof field.hasRole === "string" ? { role: field.hasRole } : field.hasRole;
    if (!ctx.rolesSource) {
      throw new Error(`Cannot verify role "${rule.role}" for "${fieldName}": no rolesSource configured`);
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Field "${fieldName}" must reference a member with role "${rule.role}"`);
    }
    const rolesDoc = ctx.docs[ctx.rolesSource.doc];
    const held = resolveMemberRoles(value, rolesDoc, ctx.rolesSource);
    if (!held.has(rule.role)) {
      const name =
        ctx.memberNames?.get(value) ??
        resolveMemberNameFromRolesDoc(value, rolesDoc, ctx.rolesSource) ??
        value;
      const vars: Record<string, string> = { value, name, role: rule.role, field: fieldName };
      throw new Error(rule.message ? formatTemplate(rule.message, vars) : `${name} isn't a ${rule.role}`);
    }
  }
}

/** Validates `ref` and `hasRole` rules across an item's fields and nested arrays. */
export function validateItemFieldRules(
  col: CollectionSchema,
  item: Record<string, unknown>,
  ctx: FieldCheckContext,
): void {
  for (const [name, field] of Object.entries(col.fields)) {
    if ((field.ref || field.hasRole) && Object.hasOwn(item, name) && item[name] !== undefined) {
      validateFieldRules(name, field, item[name], ctx, item);
    }
  }
  for (const [nestedName, nested] of Object.entries(col.nested ?? {})) {
    const arr = Object.hasOwn(item, nestedName) ? item[nestedName] : undefined;
    if (!Array.isArray(arr)) continue;
    for (const el of arr) {
      if (!isRecord(el)) continue;
      for (const [name, field] of Object.entries(nested.fields)) {
        if ((field.ref || field.hasRole) && Object.hasOwn(el, name) && el[name] !== undefined) {
          validateFieldRules(name, field, el[name], ctx, el, item);
        }
      }
    }
  }
}

/** Returns true if any `ref` in `col` (or nested collections) matches on `fieldName` via `sameField`/`matchFields`. */
export function fieldUsedInRefMatch(col: CollectionSchema, fieldName: string): boolean {
  const check = (f: FieldSchema) => {
    if (!f.ref) return false;
    if (f.ref.sameField) {
      const list = Array.isArray(f.ref.sameField) ? f.ref.sameField : [f.ref.sameField];
      if (list.includes(fieldName)) return true;
    }
    return Boolean(f.ref.matchFields && Object.hasOwn(f.ref.matchFields, fieldName));
  };
  if (Object.values(col.fields).some(check)) return true;
  return Object.values(col.nested ?? {}).some((n) => Object.values(n.fields).some(check));
}

/** Ensures an actor is allowed to read a specific collection item (prevents test/copy/move read oracles). */
export function assertCanReadItem(
  col: CollectionSchema,
  docName: string,
  colName: string,
  itemKey: string,
  item: Record<string, unknown> | undefined,
  actor: Actor | null | undefined,
  roles: ReadonlySet<string> | undefined,
  pathLabel: string,
  docs?: Record<string, unknown>,
): void {
  if (actor === undefined) return;
  if (isCapabilityActor(actor)) {
    const cap = actor!.capability!;
    const matched = cap.doc === docName && cap.collection === colName && cap.itemId === itemKey;
    if (!matched && col.readItem !== "public") {
      throw new Error(`Access denied for path "${pathLabel}"`);
    }
  }
  if (col.readItem) {
    const ctx: AccessContext = { doc: docName, collection: colName, itemId: itemKey, item, roles, docs };
    if (!item || !matchesAccessRule(col.readItem, actor, ctx)) {
      throw new Error(`Access denied for path "${pathLabel}"`);
    }
  }
}

/** Returns true if editing `fieldName` on `item` would mutate inputs of an already-applied NumericEffect. */
export function isFieldLockedByNumericEffect(
  col: CollectionSchema,
  fieldName: string,
  item: Record<string, unknown>,
): boolean {
  for (const eff of col.effects ?? []) {
    const touches = eff.forEach
      ? eff.forEach === fieldName
      : eff.keyField === fieldName || (typeof eff.delta === "object" && eff.delta.field === fieldName);
    if (!touches) continue;
    if (eff.where && !matchesWhere(eff.where, item)) continue;
    if (eff.on === "add") return true;
    if (eff.on === "move" && eff.to !== undefined) {
      const statusField = eff.statusField ?? "status";
      const cur = Object.hasOwn(item, statusField) ? item[statusField] : undefined;
      if (Array.isArray(eff.to) ? eff.to.includes(String(cur)) : cur === eff.to) return true;
    }
  }
  return false;
}

/** Enforces per-field write rules, server-stamped fields, and initial move states on whole-item add. */
export function assertWholeItemAddRules(
  col: CollectionSchema,
  rawItem: Record<string, unknown>,
  actor: Actor | null | undefined,
  addCtx: AccessContext,
  basePath: string,
): void {
  for (const [k, field] of Object.entries(col.fields)) {
    if (!Object.hasOwn(rawItem, k) || rawItem[k] === undefined) continue;
    if (isServerStampedField(col, k)) {
      throw new Error(field.fillMessage ?? `${k} is the server's to stamp`);
    }
    if (!field.required && actor !== undefined && field.write && !matchesAccessRule(field.write, actor, addCtx)) {
      throw new Error(`Write access denied for path "${basePath}/${k}"`);
    }
    if (field.moves?.length && !field.fill) {
      const val = String(rawItem[k]);
      const validStart = field.moves.some((m) =>
        Array.isArray(m.from) ? m.from.includes(val) : m.from === "*" || m.from === val,
      );
      if (!validStart) {
        throw new Error(field.invalidMoveMessage ?? `Invalid initial state "${val}" for "${basePath}/${k}"`);
      }
    }
  }
}
