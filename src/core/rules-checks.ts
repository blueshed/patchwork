import {
  resolveMemberNameFromRolesDoc,
  resolveMemberRoles,
  type RolesSource,
} from "./access.ts";
import { isRecord } from "./json-patch.ts";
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
    key in vars ? vars[key]! : match,
  );
}

function scalarFieldsOf(record: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!record) return out;
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return out;
}

function matchesScalarOrList(
  expected: ScalarValue | ReadonlyArray<ScalarValue>,
  actual: unknown,
): boolean {
  if (Array.isArray(expected)) {
    return (expected as ReadonlyArray<unknown>).includes(actual);
  }
  return actual === expected;
}

function matchesPredicate(predicate: FieldPredicate, actual: unknown): boolean {
  if (typeof predicate === "object" && predicate !== null && "not" in predicate) {
    return !matchesScalarOrList(predicate.not, actual);
  }
  return matchesScalarOrList(predicate, actual);
}

export function matchesWhere(
  where: WhereFilter | undefined,
  item: Record<string, unknown>,
): boolean {
  if (!where) return true;
  for (const [key, predicate] of Object.entries(where)) {
    if (!matchesPredicate(predicate, item[key])) return false;
  }
  return true;
}

function getCollectionItems(doc: unknown, collectionName: string): Record<string, unknown>[] {
  if (!isRecord(doc)) return [];
  const colVal = doc[collectionName];
  if (Array.isArray(colVal)) return colVal.filter(isRecord);
  if (isRecord(colVal)) return Object.values(colVal).filter(isRecord);
  return [];
}

/** Counts how many matching items in `guard.doc/guard.collection` reference `itemKey`. */
export function countGuardReferences(
  guard: RemoveGuard,
  itemKey: string,
  docs: Record<string, unknown>,
): number {
  const items = getCollectionItems(docs[guard.doc], guard.collection);
  let count = 0;
  for (const refItem of items) {
    if (!matchesWhere(guard.where, refItem)) continue;
    const rows = guard.forEach
      ? (Array.isArray(refItem[guard.forEach]) ? (refItem[guard.forEach] as unknown[]) : []).filter(
          isRecord,
        )
      : [refItem];
    if (rows.some((row) => row[guard.keyField] === itemKey)) {
      count += 1;
    }
  }
  return count;
}

/** Throws if any `preventRemoveWhen` guard currently matches `itemKey`. */
export function checkRemoveGuards(
  col: CollectionSchema,
  itemKey: string,
  item: Record<string, unknown> | undefined,
  docs: Record<string, unknown>,
): void {
  for (const guard of col.preventRemoveWhen ?? []) {
    const count = countGuardReferences(guard, itemKey, docs);
    if (count === 0) continue;
    const vars: Record<string, string> = {
      ...scalarFieldsOf(item),
      id: itemKey,
      count: String(count),
    };
    const msg = guard.message
      ? formatTemplate(guard.message, vars)
      : `Cannot remove "${itemKey}": referenced by ${count} item(s) in "${guard.doc}/${guard.collection}"`;
    throw new Error(msg);
  }
}

/** Returns true when removing `itemKey` would be refused by a `preventRemoveWhen` guard. */
export function isItemBlockedFromRemoval(
  col: CollectionSchema,
  itemKey: string,
  docs: Record<string, unknown> | undefined,
): boolean {
  if (!col.preventRemoveWhen?.length || !docs || !itemKey) return false;
  return col.preventRemoveWhen.some((guard) => countGuardReferences(guard, itemKey, docs) > 0);
}

/** Collects unique document names needed to project truthful `canRemove` and `allowedMoves` affordances. */
export function collectGuardDocs(schema: DocumentSchema | undefined): string[] {
  if (!schema?.collections) return [];
  const names = new Set<string>();
  for (const col of Object.values(schema.collections)) {
    for (const guard of col.preventRemoveWhen ?? []) names.add(guard.doc);
    for (const effect of col.effects ?? []) {
      if (effect.on === "move" || effect.on === "remove") names.add(effect.targetDoc);
    }
  }
  return [...names].sort();
}

/** Validates cross-document `ref` and `hasRole` rules on a single field value. */
export function validateFieldRules(
  fieldName: string,
  field: FieldSchema,
  value: unknown,
  ctx: FieldCheckContext,
): void {
  if (value === undefined) return;

  if (field.ref) {
    const ref = field.ref;
    if (typeof value !== "string" || !value.trim()) {
      const msg = ref.missingMessage
        ? formatTemplate(ref.missingMessage, {
            value: String(value ?? ""),
            field: fieldName,
            doc: ref.doc,
            collection: ref.collection,
          })
        : `Unknown ${fieldName} "${String(value ?? "")}"`;
      throw new Error(msg);
    }
    const targetDoc = ctx.docs[ref.doc];
    const targetCol = isRecord(targetDoc) ? targetDoc[ref.collection] : undefined;
    const target = isRecord(targetCol) ? targetCol[value] : undefined;
    if (!isRecord(target)) {
      const msg = ref.missingMessage
        ? formatTemplate(ref.missingMessage, {
            value,
            field: fieldName,
            doc: ref.doc,
            collection: ref.collection,
          })
        : `Unknown ${fieldName} "${value}"`;
      throw new Error(msg);
    }
    if (ref.where && !matchesWhere(ref.where, target)) {
      const vars: Record<string, string> = {
        ...scalarFieldsOf(target),
        id: value,
        value,
        field: fieldName,
      };
      const msg = ref.message
        ? formatTemplate(ref.message, vars)
        : `Referenced ${fieldName} "${value}" is not available`;
      throw new Error(msg);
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
      const vars: Record<string, string> = {
        value,
        name,
        role: rule.role,
        field: fieldName,
      };
      const msg = rule.message
        ? formatTemplate(rule.message, vars)
        : `${name} isn't a ${rule.role}`;
      throw new Error(msg);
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
    if ((field.ref || field.hasRole) && item[name] !== undefined) {
      validateFieldRules(name, field, item[name], ctx);
    }
  }
  for (const [nestedName, nested] of Object.entries(col.nested ?? {})) {
    const arr = item[nestedName];
    if (!Array.isArray(arr)) continue;
    for (const el of arr) {
      if (!isRecord(el)) continue;
      for (const [name, field] of Object.entries(nested.fields)) {
        if ((field.ref || field.hasRole) && el[name] !== undefined) {
          validateFieldRules(name, field, el[name], ctx);
        }
      }
    }
  }
}
