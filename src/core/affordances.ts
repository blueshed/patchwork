import { isCapabilityActor, matchesAccessRule, type AccessContext } from "./access.ts";
import type { Actor } from "./auth.ts";
import { isRecord } from "./json-patch.ts";
import { isBlockedByGuards, isItemBlockedFromRemoval, isServerStampedField, matchesWhere } from "./rules-checks.ts";
import { canApplyNumericEffects } from "./rules-effects.ts";
import { collectSchemaScopeRules } from "./scope.ts";
import type {
  CollectionSchema,
  DocumentSchema,
  EditableWhenRule,
  FieldSchema,
} from "./schema-types.ts";

export interface ItemAffordances {
  allowedMoves: string[];
  canRemove: boolean;
  editableFields: string[];
}

export function matchesEditableWhen(
  rule: EditableWhenRule,
  item: Record<string, unknown>,
): boolean {
  if ("where" in rule) return matchesWhere(rule.where, item);
  const current = Object.hasOwn(item, rule.field) ? item[rule.field] : undefined;
  if (rule.equals !== undefined) return current === rule.equals;
  if (rule.in !== undefined) return rule.in.includes(current as string | number | boolean);
  return true;
}

export function moveMatchesFrom(from: string | string[], current: unknown): boolean {
  if (typeof current !== "string") return false;
  return Array.isArray(from) ? from.includes("*") || from.includes(current) : from === "*" || from === current;
}

export function schemaUsesAffordances(schema: DocumentSchema): boolean {
  if (schema.affordances === false) return false;
  if (schema.affordances === true) return true;
  for (const col of Object.values(schema.collections ?? {})) {
    if (
      col.add ||
      col.remove ||
      col.removableWhen ||
      col.readItem ||
      col.preventRemoveWhen?.length ||
      col.effects?.some((e) => e.on === "remove") ||
      Object.values(col.nested ?? {}).some((n) => Boolean(n.editableWhen))
    ) {
      return true;
    }
    for (const field of Object.values(col.fields)) {
      if (field.moves?.length || field.editableWhen || field.write) return true;
    }
  }
  return false;
}

function capitalize(name: string): string {
  return name.length > 0 ? name[0]!.toUpperCase() + name.slice(1) : name;
}

function colHasMoves(col: CollectionSchema): boolean {
  return Object.values(col.fields).some((f) => Boolean(f.moves?.length));
}

function colHasEditableMeta(col: CollectionSchema): boolean {
  return (
    Object.values(col.fields).some((f) => Boolean(f.editableWhen || f.write)) ||
    Object.values(col.nested ?? {}).some((n) => Boolean(n.editableWhen))
  );
}

export function computeItemAffordances(
  schema: DocumentSchema,
  col: CollectionSchema,
  item: Record<string, unknown>,
  actor: Actor | null,
  ctx: AccessContext,
  docs?: Record<string, unknown>,
): ItemAffordances {
  const itemCtx: AccessContext = { ...ctx, item, docs: ctx.docs ?? docs };
  const allowedMoves: string[] = [];
  const editableFields: string[] = [];

  for (const [fieldName, field] of Object.entries(col.fields)) {
    if (field.moves?.length) {
      const currentVal = item[fieldName];
      for (const move of field.moves) {
        if (
          moveMatchesFrom(move.from, currentVal) &&
          matchesAccessRule(move.by, actor, itemCtx) &&
          (!move.where || matchesWhere(move.where, item)) &&
          !isBlockedByGuards(move.preventWhen, ctx.itemId ?? "", docs) &&
          !allowedMoves.includes(move.to) &&
          canApplyNumericEffects(
            col,
            { kind: "move", statusField: fieldName, from: String(currentVal), to: move.to },
            item,
            docs,
          )
        ) {
          allowedMoves.push(move.to);
        }
      }
      continue;
    }

    if (
      !isServerStampedField(col, fieldName) &&
      isFieldCurrentlyEditable(schema, col, field, item, actor, itemCtx)
    ) {
      editableFields.push(fieldName);
    }
  }

  for (const [nestedName, nested] of Object.entries(col.nested ?? {})) {
    if (nested.immutable) continue;
    if (nested.editableWhen && !matchesEditableWhen(nested.editableWhen, item)) continue;
    if (matchesAccessRule(col.write ?? schema.write, actor, itemCtx)) {
      editableFields.push(nestedName);
    }
  }

  const canRemove =
    col.allowRemove !== false &&
    (!col.removableWhen || matchesEditableWhen(col.removableWhen, item)) &&
    matchesAccessRule(isCapabilityActor(actor) ? col.remove : (col.remove ?? col.write ?? schema.write), actor, itemCtx) &&
    !isItemBlockedFromRemoval(col, ctx.itemId ?? "", docs) &&
    canApplyNumericEffects(col, { kind: "remove" }, item, docs);

  return { allowedMoves, canRemove, editableFields };
}

function isFieldCurrentlyEditable(
  schema: DocumentSchema,
  col: CollectionSchema,
  field: FieldSchema,
  item: Record<string, unknown>,
  actor: Actor | null,
  itemCtx: AccessContext,
): boolean {
  if (field.fill || field.immutable) return false;
  if (field.editableWhen && !matchesEditableWhen(field.editableWhen, item)) return false;
  return matchesAccessRule(field.write ?? col.write ?? schema.write, actor, itemCtx);
}

/**
 * Projects scalar viewer-specific affordances onto a cloned/projected document snapshot.
 * Scalar primitives (`string`, `boolean`) map directly to Light DOM attributes in dom-patch.ts
 * and are never persisted to disk.
 */
export function attachDocumentAffordances(
  docName: string,
  schema: DocumentSchema,
  doc: unknown,
  actor: Actor | null,
  roles?: ReadonlySet<string>,
  docs?: Record<string, unknown>,
): unknown {
  if (!isRecord(doc) || !schemaUsesAffordances(schema)) return doc;
  const out: Record<string, unknown> = { ...doc };
  const collections = schema.collections ?? {};

  const isCap = isCapabilityActor(actor);
  for (const [colName, col] of Object.entries(collections)) {
    if (isCap && !Object.hasOwn(out, colName)) continue;
    const colCtx: AccessContext = { doc: docName, collection: colName, roles, docs };
    if (col.add !== undefined || col.allowAdd === false || schema.affordances === true) {
      const addKey = `canAdd${capitalize(colName)}`;
      if (!Object.hasOwn(schema.fields ?? {}, addKey) && !Object.hasOwn(collections, addKey)) {
        out[addKey] =
          !isCap &&
          col.allowAdd !== false &&
          matchesAccessRule(col.add ?? col.write ?? schema.write, actor, colCtx);
      }
    }

    const rawCol = out[colName];
    const emitMoves = colHasMoves(col);
    const emitRemove =
      col.remove !== undefined ||
      col.removableWhen !== undefined ||
      col.allowRemove === false ||
      Boolean(col.preventRemoveWhen?.length) ||
      Boolean(col.effects?.some((e) => e.on === "remove"));
    const emitEditable = colHasEditableMeta(col) || schema.affordances === true;
    if (!emitMoves && !emitRemove && !emitEditable) continue;

    const enrichItem = (itemId: string, item: unknown): unknown => {
      if (!isRecord(item)) return item;
      const aff = computeItemAffordances(schema, col, item, actor, { ...colCtx, itemId }, docs);
      const enriched: Record<string, unknown> = { ...item };
      if (emitMoves && !Object.hasOwn(col.fields, "allowedMoves")) {
        enriched.allowedMoves = aff.allowedMoves.join(",");
      }
      if (emitRemove && !Object.hasOwn(col.fields, "canRemove")) {
        enriched.canRemove = aff.canRemove;
      }
      if (emitEditable && !Object.hasOwn(col.fields, "editableFields")) {
        enriched.editableFields = aff.editableFields.join(",");
      }
      return enriched;
    };

    if (col.kind === "keyed" && isRecord(rawCol)) {
      const nextCol: Record<string, unknown> = {};
      for (const [itemId, item] of Object.entries(rawCol)) {
        nextCol[itemId] = enrichItem(itemId, item);
      }
      out[colName] = nextCol;
    } else if (col.kind === "array" && Array.isArray(rawCol)) {
      out[colName] = rawCol.map((item, idx) => enrichItem(String(idx), item));
    }
  }

  return out;
}

export function schemaNeedsPerSocketProjection(schema: DocumentSchema | undefined): boolean {
  if (!schema) return false;
  if (schemaUsesAffordances(schema)) return true;
  if (collectSchemaScopeRules(schema).length > 0) return true;
  return Object.values(schema.collections ?? {}).some((col) => Boolean(col.readItem || col.capabilityField));
}

/**
 * Projects a document for a specific viewer: strips rows hidden by `readItem` or
 * capability scope, then attaches viewer-specific UI affordances when enabled.
 */
export function projectDocumentForActor(
  docName: string,
  schema: DocumentSchema | undefined,
  doc: unknown,
  actor: Actor | null,
  roles?: ReadonlySet<string>,
  docs?: Record<string, unknown>,
): unknown {
  if (!schema || !isRecord(doc)) return doc;
  const isCap = isCapabilityActor(actor);
  const collections = schema.collections ?? {};
  const fields = schema.fields ?? {};
  const filtered: Record<string, unknown> = isCap ? {} : { ...doc };

  const docIsPublic = schema.read === "public";
  if (isCap) {
    for (const [key, val] of Object.entries(doc)) {
      if (Object.hasOwn(collections, key)) continue;
      if (docIsPublic) {
        filtered[key] = val;
      } else if (Object.hasOwn(fields, key) && fields[key]!.read) {
        if (matchesAccessRule(fields[key]!.read, actor, { doc: docName, roles, item: doc, docs })) {
          filtered[key] = val;
        }
      }
    }
  }

  for (const [colName, col] of Object.entries(collections)) {
    const rawCol = Object.hasOwn(doc, colName) ? doc[colName] : undefined;
    const capMatchesCol = actor?.capability?.doc === docName && actor.capability.collection === colName;
    if (!col.readItem && !capMatchesCol) { if (isCap && docIsPublic && rawCol !== undefined) filtered[colName] = rawCol; continue; }

    const allowRow = (itemId: string, item: unknown): boolean => {
      if (!isRecord(item)) return false;
      if (col.readItem) {
        return matchesAccessRule(col.readItem, actor, { doc: docName, collection: colName, itemId, item, roles, docs });
      }
      return capMatchesCol && actor?.capability?.itemId === itemId;
    };

    if (col.kind === "keyed" && isRecord(rawCol)) {
      const nextCol: Record<string, unknown> = {};
      for (const [itemId, item] of Object.entries(rawCol)) {
        if (allowRow(itemId, item)) nextCol[itemId] = item;
      }
      if (!isCap || capMatchesCol || Object.keys(nextCol).length > 0) filtered[colName] = nextCol;
    } else if (col.kind === "array" && Array.isArray(rawCol)) {
      const nextArr = rawCol.filter((item, idx) => allowRow(String(idx), item));
      if (!isCap || capMatchesCol || nextArr.length > 0) filtered[colName] = nextArr;
    }
  }

  return attachDocumentAffordances(docName, schema, filtered, actor, roles, docs);
}
