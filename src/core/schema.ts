import type { AccessRule, DocPolicies, RolesSource } from "./access.ts";
import { isSafeAttrName, toKebabCase } from "./client/dom-attrs.ts";
import { isForbiddenKey, isRecord, VALID_DOC_NAME } from "./json-patch.ts";
import { assertScopeRulesValid } from "./scope.ts";
import type {
  DocumentSchema,
  DocumentSchemas,
  EditableWhenRule,
  FieldSchema,
  NestedCollectionSchema,
  RemoveGuard,
} from "./schema-types.ts";
import type { DocumentValidator } from "./store.ts";

export type {
  CollectionSchema, DocumentSchema, DocumentSchemas, EditableWhenRule,
  FieldFill, FieldPredicate, FieldRefRule, FieldRoleRule, FieldSchema,
  FieldType, MoveRule, NestedCollectionSchema, NumericEffect, PatchOp,
  RemoveGuard, ScalarValue, WhereFilter,
} from "./schema-types.ts";

export function validateFieldValue(path: string, field: FieldSchema, value: unknown): void {
  if (typeof value !== field.type) throw new Error(`Field "${path}" must be a ${field.type}`);
  if (field.type === "string" && field.nonEmpty && (value as string).trim().length === 0) {
    throw new Error(`Field "${path}" must be a non-empty string`);
  }
  if (field.type === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) throw new Error(`Field "${path}" must be a finite number`);
    if (field.integer && !Number.isInteger(num)) throw new Error(`Field "${path}" must be an integer`);
    if (field.min !== undefined && num < field.min) throw new Error(`Field "${path}" must be >= ${field.min}`);
    if (field.max !== undefined && num > field.max) throw new Error(`Field "${path}" must be <= ${field.max}`);
  }
  if (field.enum && !field.enum.includes(value as string | number | boolean)) {
    throw new Error(`Field "${path}" must be one of: ${field.enum.join(", ")}`);
  }
}

function validateNestedArray(basePath: string, nested: NestedCollectionSchema, value: unknown, skipFilled = false): void {
  if (!Array.isArray(value)) throw new Error(`Nested collection "${basePath}" must be an array`);
  if (nested.minItems !== undefined && value.length < nested.minItems) {
    throw new Error(`Nested collection "${basePath}" must have at least ${nested.minItems} item(s)`);
  }
  if (nested.maxItems !== undefined && value.length > nested.maxItems) {
    throw new Error(`Nested collection "${basePath}" must have at most ${nested.maxItems} item(s)`);
  }
  for (let i = 0; i < value.length; i++) {
    validateItemObject(`${basePath}/${i}`, nested.fields, value[i], undefined, skipFilled);
  }
}

export function validateItemObject(
  basePath: string,
  fields: Record<string, FieldSchema>,
  item: unknown,
  nested?: Record<string, NestedCollectionSchema>,
  skipFilled = false,
): void {
  if (!isRecord(item)) throw new Error(`Item at "${basePath}" must be an object`);
  const nestedSchemas = nested ?? {};
  for (const key of Object.keys(item)) {
    if (isForbiddenKey(key) || (!Object.hasOwn(fields, key) && !Object.hasOwn(nestedSchemas, key))) {
      throw new Error(`Path "${basePath}/${key}" is not declared in schema`);
    }
  }
  for (const [key, field] of Object.entries(fields)) {
    const val = item[key];
    if (val === undefined) {
      if (field.required && !(skipFilled && field.fill)) throw new Error(`Missing required field "${basePath}/${key}"`);
      continue;
    }
    validateFieldValue(`${basePath}/${key}`, field, val);
  }
  for (const [key, nestedSchema] of Object.entries(nestedSchemas)) {
    const val = item[key];
    if (val === undefined) {
      if (nestedSchema.required) throw new Error(`Missing required nested collection "${basePath}/${key}"`);
      continue;
    }
    validateNestedArray(`${basePath}/${key}`, nestedSchema, val, skipFilled);
  }
}

export function validateDocumentWithSchema(docName: string, schema: DocumentSchema, value: unknown): void {
  if (!isRecord(value)) throw new Error(`Document "${docName}" must be an object`);
  const fields = schema.fields ?? {};
  const collections = schema.collections ?? {};
  for (const key of Object.keys(value)) {
    if (isForbiddenKey(key) || (!Object.hasOwn(fields, key) && !Object.hasOwn(collections, key))) {
      throw new Error(`Path "/${key}" is not declared in schema for "${docName}"`);
    }
  }
  for (const [key, field] of Object.entries(fields)) {
    const val = value[key];
    if (val === undefined) {
      if (field.required) throw new Error(`Document "${docName}" is missing required field "/${key}"`);
      continue;
    }
    validateFieldValue(`/${key}`, field, val);
  }
  for (const [key, col] of Object.entries(collections)) {
    const val = value[key];
    if (val === undefined) continue;
    if (col.kind === "array") {
      if (!Array.isArray(val)) throw new Error(`Collection "/${key}" in "${docName}" must be an array`);
      for (let i = 0; i < val.length; i++) validateItemObject(`/${key}/${i}`, col.fields, val[i], col.nested);
    } else {
      if (!isRecord(val)) throw new Error(`Collection "/${key}" in "${docName}" must be an object keyed by id`);
      for (const [itemId, item] of Object.entries(val)) {
        if (!itemId.trim() || isForbiddenKey(itemId)) throw new Error(`Collection "/${key}" contains an invalid id "${itemId}"`);
        validateItemObject(`/${key}/${itemId}`, col.fields, item, col.nested);
      }
    }
  }
}

export function validatorFromSchema(docName: string, schema: DocumentSchema): DocumentValidator {
  return (value) => validateDocumentWithSchema(docName, schema, value);
}

function assertPartyFieldsExist(rule: AccessRule | undefined, fields: Record<string, FieldSchema>, context: string): void {
  if (!rule || typeof rule === "string" || Array.isArray(rule)) return;
  if ("party" in rule) {
    if (!(rule.party in fields)) {
      throw new Error(`Schema ${context}: { party: "${rule.party}" } references unknown field "${rule.party}"`);
    }
    return;
  }
  if ("any" in rule) for (const sub of rule.any) assertPartyFieldsExist(sub, fields, context);
  if ("all" in rule) for (const sub of rule.all) assertPartyFieldsExist(sub, fields, context);
}

function assertAccessRuleValid(
  rule: AccessRule | undefined,
  fields: Record<string, FieldSchema>,
  schemas: DocumentSchemas,
  context: string,
  allowItemId = false,
): void {
  assertPartyFieldsExist(rule, fields, context);
  assertScopeRulesValid(rule, fields, schemas, context, allowItemId);
}

function assertEditableWhenFields(rule: EditableWhenRule | undefined, fields: Record<string, FieldSchema>, ctx: string, label: string): void {
  if (!rule) return;
  const keys = "where" in rule ? Object.keys(rule.where) : [rule.field];
  for (const k of keys) {
    if (!(k in fields)) throw new Error(`Schema ${ctx}: ${label} references unknown field "${k}"`);
  }
}

function validateGuardList(guards: RemoveGuard[] | undefined, schemas: DocumentSchemas, ctx: string, label: string): void {
  for (const guard of guards ?? []) {
    const refSchema = schemas[guard.doc];
    if (!refSchema) continue;
    const refCol = refSchema.collections?.[guard.collection];
    if (!refCol) throw new Error(`Schema ${ctx}: ${label} collection "${guard.doc}/${guard.collection}" not found`);
    if (guard.keyField) {
      const keySource = guard.forEach ? refCol.nested?.[guard.forEach]?.fields : refCol.fields;
      if (!keySource || !(guard.keyField in keySource)) {
        throw new Error(`Schema ${ctx}: ${label} keyField "${guard.keyField}" not found in "${guard.doc}/${guard.collection}"`);
      }
    }
    for (const wk of Object.keys(guard.where ?? {})) {
      if (!(wk in refCol.fields)) {
        throw new Error(`Schema ${ctx}: ${label} where field "${wk}" not found in "${guard.doc}/${guard.collection}"`);
      }
    }
  }
}

function checkFieldDefinition(
  docName: string,
  fieldName: string,
  path: string,
  field: FieldSchema,
  siblings: Record<string, FieldSchema>,
  nestedCols: Record<string, NestedCollectionSchema> | undefined,
  schemas: DocumentSchemas,
  rolesSource: RolesSource | undefined,
  allowItemId: boolean,
  parentFields?: Record<string, FieldSchema>,
): void {
  const ctx = `"${docName}" field "${path}"`;
  if (fieldName !== "tag" && fieldName !== "ref" && !isSafeAttrName(toKebabCase(fieldName))) {
    throw new Error(
      `Schema ${ctx}: field name "${fieldName}" maps to unsafe HTML attribute "${toKebabCase(fieldName)}" and cannot be projected into Light DOM (rename the field, e.g. prefix with "is" or use camelCase)`,
    );
  }
  if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
    throw new Error(`Schema ${ctx}: min (${field.min}) cannot exceed max (${field.max})`);
  }
  if (field.enum) {
    for (const v of field.enum) {
      if (typeof v !== field.type) throw new Error(`Schema ${ctx}: enum value "${String(v)}" does not match type "${field.type}"`);
    }
  }
  assertAccessRuleValid(field.read, siblings, schemas, ctx, allowItemId);
  assertAccessRuleValid(field.write, siblings, schemas, ctx, allowItemId);
  assertEditableWhenFields(field.editableWhen, siblings, ctx, "editableWhen");
  if (field.fill) {
    const f = field.fill;
    if (f.kind === "initial") {
      if (typeof f.value !== field.type) throw new Error(`Schema ${ctx}: initial fill value does not match type "${field.type}"`);
      if (field.enum && !field.enum.includes(f.value)) throw new Error(`Schema ${ctx}: initial fill "${String(f.value)}" is not in enum`);
    } else if (f.kind === "sequence" && field.type !== "number") {
      throw new Error(`Schema ${ctx}: sequence fill requires type "number"`);
    } else if ((f.kind === "secret" || f.kind === "actor") && field.type !== "string") {
      throw new Error(`Schema ${ctx}: ${f.kind} fill requires type "string"`);
    } else if (f.kind === "copy") {
      if (!(f.keyField in siblings)) throw new Error(`Schema ${ctx}: copy fill keyField "${f.keyField}" does not exist`);
      const srcSchema = schemas[f.fromDoc];
      if (srcSchema) {
        const srcCol = srcSchema.collections?.[f.fromCollection];
        if (!srcCol || srcCol.kind !== "keyed") {
          throw new Error(`Schema ${ctx}: copy fill target "${f.fromDoc}/${f.fromCollection}" must be a keyed collection`);
        }
        if (!(f.fromField in srcCol.fields)) {
          throw new Error(`Schema ${ctx}: copy fill fromField "${f.fromField}" not found in "${f.fromDoc}/${f.fromCollection}"`);
        }
      }
    } else if (f.kind === "sum") {
      if (field.type !== "number") throw new Error(`Schema ${ctx}: sum fill requires type "number"`);
      const targetNested = nestedCols?.[f.arrayField];
      if (!targetNested) throw new Error(`Schema ${ctx}: sum fill arrayField "${f.arrayField}" not found in nested collections`);
      if (targetNested.fields[f.itemField]?.type !== "number") {
        throw new Error(`Schema ${ctx}: sum fill itemField "${f.itemField}" must be a number field in "${f.arrayField}"`);
      }
    } else if (f.kind === "product") {
      if (field.type !== "number") throw new Error(`Schema ${ctx}: product fill requires type "number"`);
      if (siblings[f.leftField]?.type !== "number" || siblings[f.rightField]?.type !== "number") {
        throw new Error(`Schema ${ctx}: product fill requires numeric fields "${f.leftField}" and "${f.rightField}"`);
      }
    }
  }
  if (field.moves?.length) {
    if (field.type !== "string") throw new Error(`Schema ${ctx}: moves require type "string"`);
    for (const move of field.moves) {
      const mCtx = `${ctx} move to "${move.to}"`;
      assertAccessRuleValid(move.by, siblings, schemas, mCtx, allowItemId);
      if (field.enum) {
        if (!field.enum.includes(move.to)) throw new Error(`Schema ${ctx}: move destination "${move.to}" is not in enum`);
        for (const fromVal of Array.isArray(move.from) ? move.from : [move.from]) {
          if (fromVal !== "*" && !field.enum.includes(fromVal)) throw new Error(`Schema ${ctx}: move source "${fromVal}" is not in enum`);
        }
      }
      if (move.stampField && siblings[move.stampField]?.type !== "number") {
        throw new Error(`Schema ${ctx}: move stampField "${move.stampField}" must be a number field`);
      }
      if (move.stampActor && siblings[move.stampActor]?.type !== "string") {
        throw new Error(`Schema ${ctx}: move stampActor "${move.stampActor}" must be a string field`);
      }
      for (const wk of Object.keys(move.where ?? {})) {
        if (!(wk in siblings)) throw new Error(`Schema ${mCtx}: move where field "${wk}" does not exist`);
      }
      validateGuardList(move.preventWhen, schemas, mCtx, "preventWhen");
    }
  }
  if (field.ref) {
    if (field.type !== "string") throw new Error(`Schema ${ctx}: ref requires type "string"`);
    const refPairs: Array<[string, string]> = [];
    if (field.ref.sameField) {
      for (const sf of Array.isArray(field.ref.sameField) ? field.ref.sameField : [field.ref.sameField]) refPairs.push([sf, sf]);
    }
    for (const [srcF, tgtF] of Object.entries(field.ref.matchFields ?? {})) refPairs.push([srcF, tgtF]);
    for (const [srcF] of refPairs) {
      if (!(srcF in siblings) && !(parentFields && srcF in parentFields)) {
        throw new Error(`Schema ${ctx}: ref match field "${srcF}" does not exist on item`);
      }
    }
    const refSchema = schemas[field.ref.doc];
    if (refSchema) {
      const refCol = refSchema.collections?.[field.ref.collection];
      if (!refCol || refCol.kind !== "keyed") {
        throw new Error(`Schema ${ctx}: ref target "${field.ref.doc}/${field.ref.collection}" must be a keyed collection`);
      }
      for (const wk of Object.keys(field.ref.where ?? {})) {
        if (!(wk in refCol.fields)) {
          throw new Error(`Schema ${ctx}: ref where field "${wk}" not found in "${field.ref.doc}/${field.ref.collection}"`);
        }
      }
      for (const [, tgtF] of refPairs) {
        if (tgtF !== "$id" && !(tgtF in refCol.fields)) {
          throw new Error(`Schema ${ctx}: ref target match field "${tgtF}" not found in "${field.ref.doc}/${field.ref.collection}"`);
        }
      }
    }
  }
  if (field.hasRole) {
    if (field.type !== "string") throw new Error(`Schema ${ctx}: hasRole requires type "string"`);
    if (!rolesSource) throw new Error(`Schema ${ctx}: declares hasRole but no rolesSource is configured`);
  }
}

/** Boot-time self-check verifying internal and cross-document schema references. */
export function validateSchemas(schemas: DocumentSchemas, rolesSource?: RolesSource): void {
  if (rolesSource && rolesSource.doc in schemas) {
    const roleCol = schemas[rolesSource.doc]!.collections?.[rolesSource.collection];
    if (!roleCol) throw new Error(`rolesSource collection "${rolesSource.doc}/${rolesSource.collection}" not found in schemas`);
    for (const key of [rolesSource.memberField, rolesSource.roleField, rolesSource.rolesField]) {
      if (key && !(key in roleCol.fields)) {
        throw new Error(`rolesSource field "${key}" not found in "${rolesSource.doc}/${rolesSource.collection}"`);
      }
    }
  }

  for (const [docName, schema] of Object.entries(schemas)) {
    if (!VALID_DOC_NAME.test(docName)) throw new Error(`Invalid schema document name "${docName}"`);
    const topFields = schema.fields ?? {};
    assertAccessRuleValid(schema.write, topFields, schemas, `"${docName}"`, false);
    for (const [name, field] of Object.entries(topFields)) {
      checkFieldDefinition(docName, name, `/${name}`, field, topFields, undefined, schemas, rolesSource, false);
    }

    for (const [colName, col] of Object.entries(schema.collections ?? {})) {
      const colCtx = `"${docName}" collection "${colName}"`;
      if (col.capabilityField) {
        if (col.kind !== "keyed") throw new Error(`Schema ${colCtx}: capabilityField requires kind "keyed"`);
        if (col.fields[col.capabilityField]?.type !== "string") {
          throw new Error(`Schema ${colCtx}: capabilityField "${col.capabilityField}" must be a string field`);
        }
      }
      for (const rule of [col.write, col.add, col.remove, col.readItem]) {
        assertAccessRuleValid(rule, col.fields, schemas, colCtx, true);
      }
      assertEditableWhenFields(col.removableWhen, col.fields, colCtx, "removableWhen");
      for (const [fName, field] of Object.entries(col.fields)) {
        checkFieldDefinition(docName, fName, `/${colName}/*/${fName}`, field, col.fields, col.nested, schemas, rolesSource, true);
      }
      for (const [nName, nested] of Object.entries(col.nested ?? {})) {
        if (nested.minItems !== undefined && nested.maxItems !== undefined && nested.minItems > nested.maxItems) {
          throw new Error(`Schema ${colCtx} nested "${nName}": minItems cannot exceed maxItems`);
        }
        assertEditableWhenFields(nested.editableWhen, col.fields, `${colCtx} nested "${nName}"`, "editableWhen");
        for (const [nfName, nf] of Object.entries(nested.fields)) {
          checkFieldDefinition(docName, nfName, `/${colName}/*/${nName}/*/${nfName}`, nf, nested.fields, undefined, schemas, rolesSource, false, col.fields);
        }
      }
      for (const eff of col.effects ?? []) {
        const srcFields = eff.forEach ? col.nested?.[eff.forEach]?.fields : col.fields;
        if (!srcFields) throw new Error(`Schema ${colCtx}: effect forEach "${eff.forEach}" not found in nested collections`);
        if (!(eff.keyField in srcFields)) throw new Error(`Schema ${colCtx}: effect keyField "${eff.keyField}" does not exist`);
        if (typeof eff.delta === "object" && srcFields[eff.delta.field]?.type !== "number") {
          throw new Error(`Schema ${colCtx}: effect delta field "${eff.delta.field}" must be a number field`);
        }
        if (eff.on === "move" && eff.statusField && !(eff.statusField in col.fields)) {
          throw new Error(`Schema ${colCtx}: effect statusField "${eff.statusField}" does not exist`);
        }
        for (const wk of Object.keys(eff.where ?? {})) {
          if (!(wk in col.fields)) throw new Error(`Schema ${colCtx}: effect where field "${wk}" does not exist`);
        }
        if (eff.min !== undefined && eff.max !== undefined && eff.min > eff.max) {
          throw new Error(`Schema ${colCtx}: effect min (${eff.min}) cannot exceed max (${eff.max})`);
        }
        const targetSchema = schemas[eff.targetDoc];
        if (targetSchema) {
          const tCol = targetSchema.collections?.[eff.targetCollection];
          if (!tCol || tCol.kind !== "keyed") {
            throw new Error(`Schema ${colCtx}: effect target "${eff.targetDoc}/${eff.targetCollection}" must be a keyed collection`);
          }
          if (tCol.fields[eff.targetField]?.type !== "number") {
            throw new Error(`Schema ${colCtx}: effect targetField "${eff.targetField}" must be a number field in "${eff.targetDoc}/${eff.targetCollection}"`);
          }
        }
      }
      validateGuardList(col.preventRemoveWhen, schemas, colCtx, "preventRemoveWhen");
    }
  }
}

export function policiesFromSchemas(schemas: DocumentSchemas, extra?: DocPolicies): DocPolicies | undefined {
  const merged: DocPolicies = {};
  for (const [doc, schema] of Object.entries(schemas)) {
    if (schema.read || schema.write) {
      merged[doc] = { ...(schema.read ? { read: schema.read } : {}), ...(schema.write ? { write: schema.write } : {}) };
    }
  }
  if (extra) {
    for (const [doc, policy] of Object.entries(extra)) merged[doc] = { ...merged[doc], ...policy };
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export { describeSchemasForMcp } from "./schema-describe.ts";
