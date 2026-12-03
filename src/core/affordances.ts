import { matchesAccessRule, type AccessContext } from "./access.ts";
import type { Actor } from "./auth.ts";
import { isRecord } from "./json-patch.ts";
import { isItemBlockedFromRemoval, matchesWhere } from "./rules-checks.ts";
import { canApplyNumericEffects } from "./rules-effects.ts";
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
  const current = item[rule.field];
  if (rule.equals !== undefined) return current === rule.equals;
  if (rule.in !== undefined) return rule.in.includes(current as string | number | boolean);
  return true;
}

export function moveMatchesFrom(from: string | string[], current: unknown): boolean {
  if (typeof current !== "string") return false;
  return Array.isArray(from) ? from.includes(current) : from === current;
}

export function schemaUsesAffordances(schema: DocumentSchema): boolean {
  if (schema.affordances === false) return false;
  if (schema.affordances === true) return true;
  for (const col of Object.values(schema.collections ?? {})) {
    if (
      col.add ||
      col.remove ||
      col.readItem ||
      col.preventRemoveWhen?.length ||
      col.effects?.some((e) => e.on === "remove")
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
  return Object.values(col.fields).some((f) => Boolean(f.editableWhen || f.write));
}

export function computeItemAffordances(
  schema: DocumentSchema,
  col: CollectionSchema,
  item: Record<string, unknown>,
  actor: Actor | null,
  ctx: AccessContext,
  docs?: Record<string, unknown>,
): ItemAffordances {
  const itemCtx: AccessContext = { ...ctx, item };
  const allowedMoves: string[] = [];
  const editableFields: string[] = [];

  for (const [fieldName, field] of Object.entries(col.fields)) {
    if (field.moves?.length) {
      const currentVal = item[fieldName];
      for (const move of field.moves) {
        if (
          moveMatchesFrom(move.from, currentVal) &&
          matchesAccessRule(move.by, actor, itemCtx) &&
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

    if (isFieldCurrentlyEditable(schema, col, field, item, actor, itemCtx)) {
      editableFields.push(fieldName);
    }
  }

  const canRemove =
    col.allowRemove !== false &&
    matchesAccessRule(col.remove ?? col.write ?? schema.write, actor, itemCtx) &&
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

  for (const [colName, col] of Object.entries(collections)) {
    const colCtx: AccessContext = { doc: docName, collection: colName, roles };
    if (col.add !== undefined || col.allowAdd === false || schema.affordances === true) {
      const addKey = `canAdd${capitalize(colName)}`;
      if (!(addKey in (schema.fields ?? {})) && !(addKey in collections)) {
        out[addKey] =
          col.allowAdd !== false &&
          matchesAccessRule(col.add ?? col.write ?? schema.write, actor, colCtx);
      }
    }

    const rawCol = out[colName];
    const emitMoves = colHasMoves(col);
    const emitRemove =
      col.remove !== undefined ||
      col.allowRemove === false ||
      Boolean(col.preventRemoveWhen?.length) ||
      Boolean(col.effects?.some((e) => e.on === "remove"));
    const emitEditable = colHasEditableMeta(col) || schema.affordances === true;
    if (!emitMoves && !emitRemove && !emitEditable) continue;

    const enrichItem = (itemId: string, item: unknown): unknown => {
      if (!isRecord(item)) return item;
      const aff = computeItemAffordances(schema, col, item, actor, { ...colCtx, itemId }, docs);
      const enriched: Record<string, unknown> = { ...item };
      if (emitMoves && !("allowedMoves" in col.fields)) {
        enriched.allowedMoves = aff.allowedMoves.join(",");
      }
      if (emitRemove && !("canRemove" in col.fields)) {
        enriched.canRemove = aff.canRemove;
      }
      if (emitEditable && !("editableFields" in col.fields)) {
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
