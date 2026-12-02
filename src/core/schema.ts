import { matchesAccessRule, type AccessContext, type AccessRule, type DocPolicies } from "./access.ts";
import type { Actor, MembersDocument } from "./auth.ts";
import { isRecord, parsePointer, type JsonPatchOperation } from "./json-patch.ts";
import type {
  DocumentSchema,
  DocumentSchemas,
  FieldSchema,
  NestedCollectionSchema,
  PatchOp,
} from "./schema-types.ts";
import type { DocumentValidator } from "./store.ts";

export type {
  CollectionSchema,
  DocumentSchema,
  DocumentSchemas,
  EditableWhenRule,
  FieldFill,
  FieldPredicate,
  FieldRefRule,
  FieldRoleRule,
  FieldSchema,
  FieldType,
  MoveRule,
  NestedCollectionSchema,
  NumericEffect,
  PatchOp,
  RemoveGuard,
  ScalarValue,
  WhereFilter,
} from "./schema-types.ts";

function checkWriteRule(
  rule: AccessRule | undefined,
  actor: Actor | null | undefined,
  ctx: AccessContext,
  pathLabel: string,
): void {
  if (actor !== undefined && !matchesAccessRule(rule, actor, ctx)) {
    throw new Error(`Write access denied for path "${pathLabel}"`);
  }
}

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

function validateNestedArray(
  basePath: string,
  nested: NestedCollectionSchema,
  value: unknown,
  skipFilled = false,
): void {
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
    if (!(key in fields) && !(key in nestedSchemas)) {
      throw new Error(`Path "${basePath}/${key}" is not declared in schema`);
    }
  }
  for (const [key, field] of Object.entries(fields)) {
    const val = item[key];
    if (val === undefined) {
      if (field.required && !(skipFilled && field.fill)) {
        throw new Error(`Missing required field "${basePath}/${key}"`);
      }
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
    if (!(key in fields) && !(key in collections)) {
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
      for (let i = 0; i < val.length; i++) {
        validateItemObject(`/${key}/${i}`, col.fields, val[i], col.nested);
      }
    } else {
      if (!isRecord(val)) throw new Error(`Collection "/${key}" in "${docName}" must be an object keyed by id`);
      for (const [itemId, item] of Object.entries(val)) {
        if (!itemId.trim()) throw new Error(`Collection "/${key}" contains an empty id`);
        validateItemObject(`/${key}/${itemId}`, col.fields, item, col.nested);
      }
    }
  }
}

export function validatorFromSchema(docName: string, schema: DocumentSchema): DocumentValidator {
  return (value) => validateDocumentWithSchema(docName, schema, value);
}

function fieldHasStatefulRule(field: FieldSchema): boolean {
  return Boolean(
    field.immutable ||
      field.editableWhen ||
      field.fill ||
      field.moves?.length ||
      field.ref ||
      field.hasRole,
  );
}

export function hasStatefulRules(schema: DocumentSchema): boolean {
  for (const field of Object.values(schema.fields ?? {})) {
    if (fieldHasStatefulRule(field)) return true;
  }
  for (const col of Object.values(schema.collections ?? {})) {
    if (
      col.add ||
      col.remove ||
      col.readItem ||
      col.capabilityField ||
      col.effects?.length ||
      col.preventRemoveWhen?.length ||
      col.nested
    ) {
      return true;
    }
    for (const field of Object.values(col.fields)) {
      if (fieldHasStatefulRule(field)) return true;
    }
  }
  return false;
}

export function validatePatchWithSchema(
  docName: string,
  schema: DocumentSchema,
  patch: JsonPatchOperation[],
  actor?: Actor | null,
  _membersDoc?: MembersDocument | null,
  ctx: AccessContext = {},
): void {
  const fields = schema.fields ?? {};
  const collections = schema.collections ?? {};

  for (const op of patch) {
    const tokens = parsePointer(op.path);
    if (tokens.length === 0) {
      throw new Error(`Root "${op.op}" at "" is not allowed on schema-declared document "${docName}"`);
    }
    const top = tokens[0]!;

    // Top-level scalar field: /<field>
    if (top in fields) {
      if (tokens.length !== 1) throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
      const field = fields[top]!;
      const allowedOps =
        field.ops ?? (field.required ? (["add", "replace", "test"] as PatchOp[]) : (["add", "replace", "remove", "test"] as PatchOp[]));
      if (!allowedOps.includes(op.op)) {
        throw new Error(`Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`);
      }
      checkWriteRule(field.write ?? schema.write, actor, { ...ctx, doc: docName }, op.path);
      if (op.op === "add" || op.op === "replace" || op.op === "test") validateFieldValue(op.path, field, op.value);
      continue;
    }

    // Collection: /<collection>/...
    if (top in collections) {
      const col = collections[top]!;
      if (tokens.length === 1) throw new Error(`Replacing whole collection "${op.path}" is not allowed in "${docName}"`);
      const itemKey = tokens[1]!;
      if (col.kind === "array" && itemKey !== "-" && !/^(?:0|[1-9][0-9]*)$/.test(itemKey)) {
        throw new Error(`Invalid array index "${itemKey}" in path "${op.path}"`);
      }
      const itemCtx: AccessContext = { ...ctx, doc: docName, collection: top, itemId: itemKey };

      // Whole item: /<collection>/<key>
      if (tokens.length === 2) {
        if (op.op === "add") {
          checkWriteRule(col.add ?? col.write ?? schema.write, actor, itemCtx, op.path);
          if (col.allowAdd === false) throw new Error(`Adding items at "${op.path}" is not allowed in "${docName}"`);
          validateItemObject(op.path, col.fields, op.value, col.nested);
        } else if (op.op === "replace") {
          checkWriteRule(col.write ?? schema.write, actor, itemCtx, op.path);
          validateItemObject(op.path, col.fields, op.value, col.nested);
        } else if (op.op === "remove") {
          checkWriteRule(col.remove ?? col.write ?? schema.write, actor, itemCtx, op.path);
          if (col.allowRemove === false) throw new Error(`Removing items at "${op.path}" is not allowed in "${docName}"`);
        } else if (op.op === "move") {
          checkWriteRule(col.write ?? schema.write, actor, itemCtx, op.path);
          if (col.kind !== "array" || col.allowMove === false) {
            throw new Error(`Operation "move" is not allowed on "${op.path}" in "${docName}"`);
          }
          const fromTokens = parsePointer(op.from);
          if (fromTokens.length !== 2 || fromTokens[0] !== top) {
            throw new Error(`Cannot move from "${op.from}" into "${op.path}" in "${docName}"`);
          }
        } else if (op.op === "test") {
          validateItemObject(op.path, col.fields, op.value, col.nested);
        } else {
          throw new Error(`Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`);
        }
        continue;
      }

      // Item field: /<collection>/<key>/<field>
      if (tokens.length === 3) {
        const fieldName = tokens[2]!;
        if (col.nested && fieldName in col.nested) {
          const nestedSchema = col.nested[fieldName]!;
          if (nestedSchema.immutable) {
            throw new Error(typeof nestedSchema.immutable === "string" ? nestedSchema.immutable : `Nested collection "${op.path}" cannot be changed`);
          }
          checkWriteRule(col.write ?? schema.write, actor, itemCtx, op.path);
          if (op.op === "add" || op.op === "replace" || op.op === "test") {
            validateNestedArray(op.path, nestedSchema, op.value);
          }
          continue;
        }
        if (!(fieldName in col.fields)) throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
        const field = col.fields[fieldName]!;
        const allowedOps =
          field.ops ?? (field.required ? (["add", "replace", "test"] as PatchOp[]) : (["add", "replace", "remove", "test"] as PatchOp[]));
        if (!allowedOps.includes(op.op)) {
          throw new Error(`Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`);
        }
        checkWriteRule(field.write ?? col.write ?? schema.write, actor, itemCtx, op.path);
        if (op.op === "add" || op.op === "replace" || op.op === "test") validateFieldValue(op.path, field, op.value);
        continue;
      }

      throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
    }

    throw new Error(`Path "${op.path}" is not declared in schema for "${docName}"`);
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

export function describeSchemasForMcp(schemas: DocumentSchemas, allowedDocs?: ReadonlySet<string>): string {
  const entries = Object.entries(schemas).filter(([docName]) => !allowedDocs || allowedDocs.has(docName));
  if (entries.length === 0) return "";

  const lines: string[] = ["Declared documents and editable paths:"];
  for (const [docName, schema] of entries) {
    const parts: string[] = [];
    for (const [name, f] of Object.entries(schema.fields ?? {})) {
      parts.push(`/${name} (${f.type}${f.required ? ", required" : ""})`);
    }
    for (const [name, c] of Object.entries(schema.collections ?? {})) {
      const itemFields = Object.entries(c.fields)
        .filter(([, f]) => !f.fill)
        .map(([k, f]) => `${k}:${f.enum ? f.enum.join("|") : f.type}`);
      for (const [nk, n] of Object.entries(c.nested ?? {})) {
        const nf = Object.entries(n.fields).filter(([, f]) => !f.fill).map(([k, f]) => `${k}:${f.type}`).join(", ");
        itemFields.push(`${nk}:[{ ${nf} }]`);
      }
      const seg = c.kind === "keyed" ? "<id>" : "<index>";
      parts.push(`/${name}/${seg} { ${itemFields.join(", ")} }`);
    }
    const desc = schema.description ? ` — ${schema.description}` : "";
    lines.push(`- ${docName}${desc}: ${parts.join("; ")}`);
  }
  return lines.join("\n");
}
