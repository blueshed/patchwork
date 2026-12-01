import type { AccessRule, Actor, DocPolicies, MembersDocument } from "./auth.ts";
import {
  isRecord,
  parsePointer,
  type JsonPatchOperation,
} from "./json-patch.ts";
import type { DocumentValidator } from "./store.ts";

export type FieldType = "string" | "number" | "boolean";
export type PatchOp = JsonPatchOperation["op"];

export interface FieldSchema {
  type: FieldType;
  required?: boolean;
  nonEmpty?: boolean;
  min?: number;
  ops?: PatchOp[];
  write?: AccessRule;
  description?: string;
}

export interface CollectionSchema {
  kind: "array" | "keyed";
  fields: Record<string, FieldSchema>;
  allowAdd?: boolean;
  allowRemove?: boolean;
  allowMove?: boolean;
  write?: AccessRule;
  description?: string;
}

export interface DocumentSchema {
  description?: string;
  read?: AccessRule;
  write?: AccessRule;
  fields?: Record<string, FieldSchema>;
  collections?: Record<string, CollectionSchema>;
}

export type DocumentSchemas = Record<string, DocumentSchema>;

function matchesRule(
  rule: AccessRule | undefined,
  actor: Actor | null,
): boolean {
  if (!rule || rule === "all") return true;
  if (!actor) return false;
  if (rule === "bdfl") return actor.isBdfl;
  return actor.isBdfl || rule.includes(actor.memberId);
}

function checkWriteRule(
  rule: AccessRule | undefined,
  actor: Actor | null | undefined,
  pathLabel: string,
): void {
  if (actor === undefined) return;
  if (!matchesRule(rule, actor)) {
    throw new Error(`Write access denied for path "${pathLabel}"`);
  }
}

function validateFieldValue(
  path: string,
  field: FieldSchema,
  value: unknown,
): void {
  if (typeof value !== field.type) {
    throw new Error(
      `Field "${path}" must be a ${field.type}`,
    );
  }
  if (field.type === "string" && field.nonEmpty) {
    if ((value as string).trim().length === 0) {
      throw new Error(`Field "${path}" must be a non-empty string`);
    }
  }
  if (field.type === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new Error(`Field "${path}" must be a finite number`);
    }
    if (field.min !== undefined && num < field.min) {
      throw new Error(`Field "${path}" must be >= ${field.min}`);
    }
  }
}

function validateItemObject(
  basePath: string,
  fields: Record<string, FieldSchema>,
  item: unknown,
): void {
  if (!isRecord(item)) {
    throw new Error(`Item at "${basePath}" must be an object`);
  }
  for (const key of Object.keys(item)) {
    if (!(key in fields)) {
      throw new Error(
        `Path "${basePath}/${key}" is not declared in schema`,
      );
    }
  }
  for (const [key, field] of Object.entries(fields)) {
    const val = item[key];
    if (val === undefined) {
      if (field.required) {
        throw new Error(`Missing required field "${basePath}/${key}"`);
      }
      continue;
    }
    validateFieldValue(`${basePath}/${key}`, field, val);
  }
}

export function validateDocumentWithSchema(
  docName: string,
  schema: DocumentSchema,
  value: unknown,
): void {
  if (!isRecord(value)) {
    throw new Error(`Document "${docName}" must be an object`);
  }
  const fields = schema.fields ?? {};
  const collections = schema.collections ?? {};

  for (const key of Object.keys(value)) {
    if (!(key in fields) && !(key in collections)) {
      throw new Error(
        `Path "/${key}" is not declared in schema for "${docName}"`,
      );
    }
  }

  for (const [key, field] of Object.entries(fields)) {
    const val = value[key];
    if (val === undefined) {
      if (field.required) {
        throw new Error(
          `Document "${docName}" is missing required field "/${key}"`,
        );
      }
      continue;
    }
    validateFieldValue(`/${key}`, field, val);
  }

  for (const [key, col] of Object.entries(collections)) {
    const val = value[key];
    if (val === undefined) continue;
    if (col.kind === "array") {
      if (!Array.isArray(val)) {
        throw new Error(`Collection "/${key}" in "${docName}" must be an array`);
      }
      for (let i = 0; i < val.length; i++) {
        validateItemObject(`/${key}/${i}`, col.fields, val[i]);
      }
    } else {
      if (!isRecord(val)) {
        throw new Error(
          `Collection "/${key}" in "${docName}" must be an object keyed by id`,
        );
      }
      for (const [itemId, item] of Object.entries(val)) {
        if (!itemId.trim()) {
          throw new Error(`Collection "/${key}" contains an empty id`);
        }
        validateItemObject(`/${key}/${itemId}`, col.fields, item);
      }
    }
  }
}

export function validatorFromSchema(
  docName: string,
  schema: DocumentSchema,
): DocumentValidator {
  return (value) => validateDocumentWithSchema(docName, schema, value);
}

export function validatePatchWithSchema(
  docName: string,
  schema: DocumentSchema,
  patch: JsonPatchOperation[],
  actor?: Actor | null,
  _membersDoc?: MembersDocument | null,
): void {
  const fields = schema.fields ?? {};
  const collections = schema.collections ?? {};

  for (const op of patch) {
    const tokens = parsePointer(op.path);
    if (tokens.length === 0) {
      throw new Error(
        `Root "${op.op}" at "" is not allowed on schema-declared document "${docName}"`,
      );
    }

    const top = tokens[0]!;

    // Top-level scalar field: /<field>
    if (top in fields) {
      if (tokens.length !== 1) {
        throw new Error(
          `Path "${op.path}" is not declared in schema for "${docName}"`,
        );
      }
      const field = fields[top]!;
      const allowedOps =
        field.ops ??
        (field.required
          ? (["add", "replace", "test"] as PatchOp[])
          : (["add", "replace", "remove", "test"] as PatchOp[]));
      if (!allowedOps.includes(op.op)) {
        throw new Error(
          `Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`,
        );
      }
      checkWriteRule(field.write ?? schema.write, actor, op.path);
      if (op.op === "add" || op.op === "replace" || op.op === "test") {
        validateFieldValue(op.path, field, op.value);
      }
      continue;
    }

    // Collection: /<collection>/...
    if (top in collections) {
      const col = collections[top]!;
      if (tokens.length === 1) {
        throw new Error(
          `Replacing whole collection "${op.path}" is not allowed in "${docName}"`,
        );
      }

      const itemKey = tokens[1]!;
      if (col.kind === "array" && itemKey !== "-" && !/^(?:0|[1-9][0-9]*)$/.test(itemKey)) {
        throw new Error(`Invalid array index "${itemKey}" in path "${op.path}"`);
      }

      // Whole item: /<collection>/<key>
      if (tokens.length === 2) {
        checkWriteRule(col.write ?? schema.write, actor, op.path);
        if (op.op === "add") {
          if (col.allowAdd === false) {
            throw new Error(
              `Adding items at "${op.path}" is not allowed in "${docName}"`,
            );
          }
          validateItemObject(op.path, col.fields, op.value);
        } else if (op.op === "replace") {
          validateItemObject(op.path, col.fields, op.value);
        } else if (op.op === "remove") {
          if (col.allowRemove === false) {
            throw new Error(
              `Removing items at "${op.path}" is not allowed in "${docName}"`,
            );
          }
        } else if (op.op === "move") {
          if (col.kind !== "array" || col.allowMove === false) {
            throw new Error(
              `Operation "move" is not allowed on "${op.path}" in "${docName}"`,
            );
          }
          const fromTokens = parsePointer(op.from);
          if (fromTokens.length !== 2 || fromTokens[0] !== top) {
            throw new Error(
              `Cannot move from "${op.from}" into "${op.path}" in "${docName}"`,
            );
          }
        } else if (op.op === "test") {
          validateItemObject(op.path, col.fields, op.value);
        } else {
          throw new Error(
            `Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`,
          );
        }
        continue;
      }

      // Item field: /<collection>/<key>/<field>
      if (tokens.length === 3) {
        const fieldName = tokens[2]!;
        if (!(fieldName in col.fields)) {
          throw new Error(
            `Path "${op.path}" is not declared in schema for "${docName}"`,
          );
        }
        const field = col.fields[fieldName]!;
        const allowedOps =
          field.ops ??
          (field.required
            ? (["add", "replace", "test"] as PatchOp[])
            : (["add", "replace", "remove", "test"] as PatchOp[]));
        if (!allowedOps.includes(op.op)) {
          throw new Error(
            `Operation "${op.op}" is not allowed on path "${op.path}" in "${docName}"`,
          );
        }
        checkWriteRule(field.write ?? col.write ?? schema.write, actor, op.path);
        if (op.op === "add" || op.op === "replace" || op.op === "test") {
          validateFieldValue(op.path, field, op.value);
        }
        continue;
      }

      throw new Error(
        `Path "${op.path}" is not declared in schema for "${docName}"`,
      );
    }

    throw new Error(
      `Path "${op.path}" is not declared in schema for "${docName}"`,
    );
  }
}

export function policiesFromSchemas(
  schemas: DocumentSchemas,
  extra?: DocPolicies,
): DocPolicies | undefined {
  const merged: DocPolicies = {};
  for (const [doc, schema] of Object.entries(schemas)) {
    if (schema.read || schema.write) {
      merged[doc] = {
        ...(schema.read ? { read: schema.read } : {}),
        ...(schema.write ? { write: schema.write } : {}),
      };
    }
  }
  if (extra) {
    for (const [doc, policy] of Object.entries(extra)) {
      merged[doc] = { ...merged[doc], ...policy };
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function describeSchemasForMcp(schemas: DocumentSchemas): string {
  const entries = Object.entries(schemas);
  if (entries.length === 0) return "";

  const lines: string[] = ["Declared documents and editable paths:"];
  for (const [docName, schema] of entries) {
    const parts: string[] = [];
    for (const [name, f] of Object.entries(schema.fields ?? {})) {
      parts.push(`/${name} (${f.type}${f.required ? ", required" : ""})`);
    }
    for (const [name, c] of Object.entries(schema.collections ?? {})) {
      const itemFields = Object.entries(c.fields)
        .map(([k, f]) => `${k}:${f.type}`)
        .join(", ");
      const seg = c.kind === "keyed" ? "<id>" : "<index>";
      parts.push(`/${name}/${seg} { ${itemFields} }`);
    }
    const desc = schema.description ? ` — ${schema.description}` : "";
    lines.push(`- ${docName}${desc}: ${parts.join("; ")}`);
  }
  return lines.join("\n");
}
