import { isCapabilityActor, matchesAccessRule, type AccessContext, type RolesSource } from "./access.ts";
import { matchesEditableWhen, moveMatchesFrom } from "./affordances.ts";
import type { Actor } from "./auth.ts";
import { applyPatch, isForbiddenKey, isRecord, parsePointer, type JsonPatchOperation } from "./json-patch.ts";
import {
  assertCanReadItem,
  assertWholeItemAddRules,
  checkPreventGuards,
  checkRemoveGuards,
  fieldUsedInRefMatch,
  isFieldLockedByNumericEffect,
  isServerStampedField,
  matchesWhere,
  validateFieldRules,
  validateItemFieldRules,
  type FieldCheckContext,
} from "./rules-checks.ts";
import {
  applyItemFills,
  applyNestedArrayFills,
  applyNumericEffects,
  computeNextSequence,
  recomputeDerivedFills,
  recomputeRowComputedFills,
} from "./rules-effects.ts";
import { validateDocumentWithSchema, validateFieldValue, validateItemObject } from "./schema.ts";
import { ruleUsesScope } from "./scope.ts";
import type { CollectionSchema, DocumentSchema, DocumentSchemas, FieldSchema, PatchOp } from "./schema-types.ts";

export interface EvaluatePatchInput {
  docName: string;
  schema: DocumentSchema;
  patch: JsonPatchOperation[];
  docs: Record<string, unknown>;
  /** Pass `undefined` in open mode (no auth) to skip access-rule checks. */
  actor?: Actor | null;
  roles?: ReadonlySet<string>;
  rolesSource?: RolesSource;
  memberNames?: ReadonlyMap<string, string>;
  schemas?: DocumentSchemas;
}

export interface EvaluatePatchResult {
  updatedDocs: Record<string, unknown>;
}

function getExistingItems(col: CollectionSchema, colVal: unknown): Record<string, unknown>[] {
  if (col.kind === "array" && Array.isArray(colVal)) return colVal.filter(isRecord);
  if (col.kind === "keyed" && isRecord(colVal)) return Object.values(colVal).filter(isRecord);
  return [];
}

function getItemByKey(col: CollectionSchema, colVal: unknown, itemKey: string): Record<string, unknown> | undefined {
  if (col.kind === "array" && Array.isArray(colVal)) {
    const idx = Number(itemKey);
    const val = Number.isInteger(idx) ? colVal[idx] : undefined;
    return isRecord(val) ? val : undefined;
  }
  if (col.kind === "keyed" && isRecord(colVal)) {
    if (isForbiddenKey(itemKey) || !Object.hasOwn(colVal, itemKey)) return undefined;
    const val = colVal[itemKey];
    return isRecord(val) ? val : undefined;
  }
  return undefined;
}

function colHasProtectedFields(col: CollectionSchema): boolean {
  if (col.capabilityField || col.removableWhen) return true;
  for (const field of Object.values(col.fields)) {
    if (field.fill || field.immutable || field.moves?.length || field.editableWhen || field.write) return true;
  }
  return Object.values(col.nested ?? {}).some((n) => Boolean(n.immutable || n.editableWhen));
}

function assertWrite(
  rule: Parameters<typeof matchesAccessRule>[0],
  actor: Actor | null | undefined,
  ctx: AccessContext,
  pathLabel: string,
): void {
  if (actor !== undefined && !matchesAccessRule(rule, actor, ctx)) {
    throw new Error(`Write access denied for path "${pathLabel}"`);
  }
}

function allowedOpsFor(field: FieldSchema): PatchOp[] {
  return field.ops ?? (field.required ? ["add", "replace", "test"] : ["add", "replace", "remove", "test"]);
}

function immutableMsg(imm: boolean | string, fallback: string): string {
  return typeof imm === "string" ? imm : fallback;
}

/**
 * Evaluates a JSON Patch against cloned document snapshots BEFORE writing anything.
 * Enforces access rules (including `{ scope }`), server fills, state moves + guards + stamps, immutability,
 * editableWhen, removableWhen, cross-doc ref/sameField/hasRole checks, remove guards, and atomic numeric effects.
 */
export function evaluateSchemaPatch(input: EvaluatePatchInput): EvaluatePatchResult {
  const { docName, schema, patch, actor, roles, rolesSource, memberNames, schemas } = input;
  const workDocs: Record<string, unknown> = structuredClone(input.docs);
  const mutatedDocs = new Set<string>([docName]);
  const fields = schema.fields ?? {};
  const collections = schema.collections ?? {};
  const fieldCheckCtx: FieldCheckContext = { docs: workDocs, rolesSource, memberNames };
  const pendingMoveChecks: Array<() => void> = [];

  for (const op of patch) {
    const rootDoc = workDocs[docName];
    if (!isRecord(rootDoc)) throw new Error(`Document "${docName}" must be an object`);
    const tokens = parsePointer(op.path);
    if (tokens.length === 0) {
      throw new Error(`Root "${op.op}" at "" is not allowed on schema-declared document "${docName}"`);
    }
    const top = tokens[0]!;

    // 1. Top-level scalar field: /<field>
    if (Object.hasOwn(fields, top)) {
      if (tokens.length !== 1) throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
      const field = fields[top]!;
      if (!allowedOpsFor(field).includes(op.op) || op.op === "copy" || op.op === "move") {
        throw new Error(`Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`);
      }
      const docCtx: AccessContext = { doc: docName, roles, item: rootDoc, docs: workDocs };
      if (op.op === "test" && actor !== undefined && isCapabilityActor(actor) && schema.read !== "public") {
        if (!field.read || !matchesAccessRule(field.read, actor, docCtx)) {
          throw new Error(`Access denied for path "${op.path}"`);
        }
      }
      if (op.op !== "test") {
        if (field.fill) throw new Error(field.fillMessage ?? `${top} is the server's to fill`);
        if (field.immutable && rootDoc[top] !== undefined) {
          throw new Error(immutableMsg(field.immutable, `Field "${op.path}" cannot be changed`));
        }
        if (field.editableWhen && !matchesEditableWhen(field.editableWhen, rootDoc)) {
          throw new Error(field.editableWhen.message ?? `Field "${top}" cannot be edited in the current state`);
        }
        assertWrite(isCapabilityActor(actor) ? field.write : (field.write ?? schema.write), actor, docCtx, op.path);
      }
      if (op.op === "add" || op.op === "replace" || op.op === "test") validateFieldValue(op.path, field, op.value);
      if (op.op === "add" || op.op === "replace") validateFieldRules(top, field, op.value, fieldCheckCtx, rootDoc);
      workDocs[docName] = applyPatch(rootDoc, [op]);
      if (op.op !== "test") recomputeRowComputedFills(fields, workDocs[docName] as Record<string, unknown>);
      continue;
    }

    // 2. Collection: /<collection>/...
    if (Object.hasOwn(collections, top)) {
      const col = collections[top]!;
      if (tokens.length === 1) throw new Error(`Replacing whole collection "${op.path}" is not allowed in "${docName}"`);
      const itemKey = tokens[1]!;
      if (col.kind === "array" && itemKey !== "-" && !/^(?:0|[1-9][0-9]*)$/.test(itemKey)) {
        throw new Error(`Invalid array index "${itemKey}" in path "${op.path}"`);
      }

      const colVal = rootDoc[top];
      const existingItems = getExistingItems(col, colVal);
      const existingItem = getItemByKey(col, colVal, itemKey);
      const itemCtx: AccessContext = { doc: docName, collection: top, itemId: itemKey, item: existingItem, roles, docs: workDocs };

      // 2a. Whole item: /<collection>/<key>
      if (tokens.length === 2) {
        if (op.op === "add") {
          if (col.allowAdd === false) throw new Error(`Adding items at "${op.path}" is not allowed in "${docName}"`);
          if (col.kind === "keyed" && existingItem !== undefined) {
            throw new Error(`Item "${itemKey}" already exists in "${docName}/${top}"`);
          }
          const addCtx: AccessContext = { ...itemCtx, item: isRecord(op.value) ? op.value : undefined };
          assertWrite(isCapabilityActor(actor) ? col.add : (col.add ?? col.write ?? schema.write), actor, addCtx, op.path);
          validateItemObject(op.path, col.fields, op.value, col.nested, true);
          assertWholeItemAddRules(col, op.value as Record<string, unknown>, actor, addCtx, op.path);
          validateItemFieldRules(col, op.value as Record<string, unknown>, fieldCheckCtx);
          const filledItem = applyItemFills(col, existingItems, op.value as Record<string, unknown>, workDocs, actor ?? null);
          validateItemObject(op.path, col.fields, filledItem, col.nested, false);
          validateItemFieldRules(col, filledItem, fieldCheckCtx);
          workDocs[docName] = applyPatch(rootDoc, [{ op: "add", path: op.path, value: filledItem }]);
          applyNumericEffects(col, { kind: "add" }, filledItem, workDocs, mutatedDocs);
        } else if (op.op === "replace") {
          if (colHasProtectedFields(col)) {
            throw new Error(`Whole-item replace is not allowed on "${op.path}"; patch individual fields instead`);
          }
          const replaceRule = col.write ?? schema.write;
          assertWrite(replaceRule, actor, itemCtx, op.path);
          if (isRecord(op.value)) assertWrite(replaceRule, actor, { ...itemCtx, item: op.value }, op.path);
          validateItemObject(op.path, col.fields, op.value, col.nested, false);
          validateItemFieldRules(col, op.value as Record<string, unknown>, fieldCheckCtx);
          workDocs[docName] = applyPatch(rootDoc, [op]);
        } else if (op.op === "remove") {
          if (col.allowRemove === false) throw new Error(`Removing items at "${op.path}" is not allowed in "${docName}"`);
          assertWrite(isCapabilityActor(actor) ? col.remove : (col.remove ?? col.write ?? schema.write), actor, itemCtx, op.path);
          if (col.removableWhen && existingItem && !matchesEditableWhen(col.removableWhen, existingItem)) {
            throw new Error(col.removableWhen.message ?? `Item "${itemKey}" cannot be removed in the current state`);
          }
          checkRemoveGuards(col, itemKey, existingItem, workDocs);
          if (existingItem) applyNumericEffects(col, { kind: "remove" }, existingItem, workDocs, mutatedDocs);
          workDocs[docName] = applyPatch(rootDoc, [op]);
        } else if (op.op === "move") {
          if (col.kind !== "array" || col.allowMove === false) {
            throw new Error(`Operation "move" is not allowed on "${op.path}" in "${docName}"`);
          }
          const fromTokens = parsePointer(op.from);
          if (fromTokens.length !== 2 || fromTokens[0] !== top) {
            throw new Error(`Cannot move from "${op.from}" into "${op.path}" in "${docName}"`);
          }
          const fromItem = getItemByKey(col, colVal, fromTokens[1]!);
          assertCanReadItem(col, docName, top, fromTokens[1]!, fromItem, actor, roles, op.from, workDocs);
          assertWrite(col.write ?? schema.write, actor, { ...itemCtx, item: fromItem ?? existingItem }, op.path);
          workDocs[docName] = applyPatch(rootDoc, [op]);
        } else if (op.op === "test") {
          assertCanReadItem(col, docName, top, itemKey, existingItem, actor, roles, op.path, workDocs);
          validateItemObject(op.path, col.fields, op.value, col.nested, false);
          workDocs[docName] = applyPatch(rootDoc, [op]);
        } else {
          throw new Error(`Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`);
        }
        continue;
      }

      // 2b. Item field: /<collection>/<key>/<field>
      if (tokens.length === 3) {
        if (op.op === "test") assertCanReadItem(col, docName, top, itemKey, existingItem, actor, roles, op.path, workDocs);
        if (!existingItem) throw new Error(`Item "${itemKey}" not found in "${docName}/${top}"`);
        const fieldName = tokens[2]!;
        if (op.op === "copy" || op.op === "move") {
          throw new Error(`Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`);
        }

        if (col.nested && Object.hasOwn(col.nested, fieldName)) {
          const nestedSchema = col.nested[fieldName]!;
          if (op.op !== "test" && nestedSchema.immutable) {
            throw new Error(immutableMsg(nestedSchema.immutable, `Nested collection "${fieldName}" cannot be changed`));
          }
          if (op.op !== "test" && nestedSchema.editableWhen && !matchesEditableWhen(nestedSchema.editableWhen, existingItem)) {
            throw new Error(nestedSchema.editableWhen.message ?? `Nested collection "${fieldName}" cannot be edited in the current state`);
          }
          if (op.op !== "test" && isFieldLockedByNumericEffect(col, fieldName, existingItem)) {
            throw new Error(`Nested collection "${fieldName}" cannot be changed after numeric effect applied`);
          }
          if (op.op !== "test") assertWrite(col.write ?? schema.write, actor, itemCtx, op.path);
          let nextOp: JsonPatchOperation = op;
          if ((op.op === "add" || op.op === "replace") && Array.isArray(op.value)) {
            const filledArr = applyNestedArrayFills(nestedSchema, op.value, workDocs, actor ?? null);
            for (const el of filledArr) {
              if (!isRecord(el)) continue;
              for (const [nfName, nf] of Object.entries(nestedSchema.fields)) {
                if ((nf.ref || nf.hasRole) && el[nfName] !== undefined) {
                  validateFieldRules(nfName, nf, el[nfName], fieldCheckCtx, el, existingItem);
                }
              }
            }
            nextOp = { op: op.op, path: op.path, value: filledArr };
          }
          workDocs[docName] = applyPatch(rootDoc, [nextOp]);
          if (op.op !== "test") {
            const updatedItem = getItemByKey(col, (workDocs[docName] as Record<string, unknown>)[top], itemKey);
            if (updatedItem) recomputeDerivedFills(col, updatedItem);
          }
          continue;
        }

        if (!Object.hasOwn(col.fields, fieldName)) {
          throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
        }
        const field = col.fields[fieldName]!;
        if (!allowedOpsFor(field).includes(op.op)) {
          throw new Error(`Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`);
        }
        if (op.op === "test") {
          validateFieldValue(op.path, field, op.value);
          workDocs[docName] = applyPatch(rootDoc, [op]);
          continue;
        }

        // State-machine move field
        if (field.moves?.length) {
          if (op.op !== "replace" && op.op !== "add") {
            throw new Error(`Operation "${op.op}" is not allowed on state field "${op.path}"`);
          }
          validateFieldValue(op.path, field, op.value);
          const currentVal = existingItem[fieldName];
          const nextVal = String(op.value);
          const candidates = field.moves.filter((m) => moveMatchesFrom(m.from, currentVal) && m.to === nextVal);
          if (candidates.length === 0) throw new Error(field.invalidMoveMessage ?? "that isn't a move you can make");
          const matched = candidates.find((m) => actor === undefined || matchesAccessRule(m.by, actor, itemCtx));
          if (!matched) {
            throw new Error(`Write access denied for move "${String(currentVal)}" -> "${nextVal}" on "${op.path}"`);
          }
          checkPreventGuards(matched.preventWhen, itemKey, existingItem, workDocs, `move to "${nextVal}"`);
          workDocs[docName] = applyPatch(rootDoc, [op]);
          const updatedItem = getItemByKey(col, (workDocs[docName] as Record<string, unknown>)[top], itemKey)!;
          if (matched.stampField) updatedItem[matched.stampField] = computeNextSequence(existingItems, matched.stampField, 1);
          if (matched.stampActor) updatedItem[matched.stampActor] = actor?.memberId ?? "anonymous";
          if (matched.where) {
            const whereRule = matched.where;
            const whereMsg = matched.whereMessage ?? `Move "${String(currentVal)}" -> "${nextVal}" on "${op.path}" requires preconditions to be met`;
            pendingMoveChecks.push(() => {
              const finalItem = getItemByKey(col, (workDocs[docName] as Record<string, unknown>)[top], itemKey);
              if (!finalItem || !matchesWhere(whereRule, finalItem)) throw new Error(whereMsg);
            });
          }
          applyNumericEffects(
            col,
            { kind: "move", statusField: fieldName, from: String(currentVal), to: nextVal },
            updatedItem,
            workDocs,
            mutatedDocs,
          );
          continue;
        }

        // Regular item field
        if (field.fill) throw new Error(field.fillMessage ?? `${fieldName} is the server's to fill`);
        if (isServerStampedField(col, fieldName)) throw new Error(field.fillMessage ?? `${fieldName} is the server's to stamp`);
        if (field.immutable) throw new Error(immutableMsg(field.immutable, `Field "${op.path}" cannot be changed`));
        if (isFieldLockedByNumericEffect(col, fieldName, existingItem)) {
          throw new Error(`Field "${op.path}" cannot be changed after numeric effect applied`);
        }
        if (field.editableWhen && !matchesEditableWhen(field.editableWhen, existingItem)) {
          throw new Error(field.editableWhen.message ?? `Field "${fieldName}" cannot be edited in the current state`);
        }
        const writeRule = field.write ?? col.write ?? schema.write;
        assertWrite(writeRule, actor, itemCtx, op.path);
        if ((op.op === "add" || op.op === "replace") && ruleUsesScope(writeRule)) {
          assertWrite(writeRule, actor, { ...itemCtx, item: { ...existingItem, [fieldName]: op.value } }, op.path);
        }
        if (op.op === "add" || op.op === "replace") {
          validateFieldValue(op.path, field, op.value);
          validateFieldRules(fieldName, field, op.value, fieldCheckCtx, existingItem);
        }
        workDocs[docName] = applyPatch(rootDoc, [op]);
        const updatedItem = getItemByKey(col, (workDocs[docName] as Record<string, unknown>)[top], itemKey);
        if (updatedItem) {
          recomputeDerivedFills(col, updatedItem);
          if (fieldUsedInRefMatch(col, fieldName)) validateItemFieldRules(col, updatedItem, fieldCheckCtx);
        }
        continue;
      }

      // 2c. Deeper nested path (e.g. /orders/o1/lines/0/qty)
      const nestedName = tokens[2]!;
      const nestedSchema = col.nested && Object.hasOwn(col.nested, nestedName) ? col.nested[nestedName] : undefined;
      if (nestedSchema?.immutable) {
        throw new Error(immutableMsg(nestedSchema.immutable, `Nested collection "${nestedName}" cannot be changed`));
      }
      if (nestedSchema?.editableWhen && existingItem && !matchesEditableWhen(nestedSchema.editableWhen, existingItem)) {
        throw new Error(nestedSchema.editableWhen.message ?? `Nested collection "${nestedName}" cannot be edited in the current state`);
      }
      throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
    }

    throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
  }

  for (const check of pendingMoveChecks) check();
  validateDocumentWithSchema(docName, schema, workDocs[docName]);
  const updatedDocs: Record<string, unknown> = { [docName]: workDocs[docName] };
  for (const name of mutatedDocs) {
    if (name === docName) continue;
    const otherSchema = schemas?.[name];
    if (otherSchema) validateDocumentWithSchema(name, otherSchema, workDocs[name]);
    updatedDocs[name] = workDocs[name];
  }
  return { updatedDocs };
}

export { projectDocumentForActor, schemaNeedsPerSocketProjection } from "./affordances.ts";
