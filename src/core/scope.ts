import type { AccessContext, AccessRule } from "./access.ts";
import type { Actor, MembersDocument } from "./auth.ts";
import { isRecord, VALID_DOC_NAME } from "./json-patch.ts";
import type { DocumentSchema, DocumentSchemas, FieldSchema } from "./schema-types.ts";

export interface ScopedAccessRule {
  /** Document holding the membership (or ownership) collection, e.g. "book-members" or "books". */
  doc: string;
  /** Collection key inside `doc`, e.g. "items". */
  collection: string;
  /** Field on the target item identifying the scope (defaults to `scopeField`; use "$id" for the item's own collection key). */
  itemField?: string;
  /** Field on the membership row matching the scope value (use "$id" for the row's own key, e.g. `books.items.<bookId>.ownerId`). */
  scopeField: string;
  /** Field on the membership row holding the member ID (e.g. "memberId" or "ownerId"). */
  memberField: string;
  /** Optional role field on the membership row (defaults to "role" when `roles` is set). */
  roleField?: string;
  /** Optional allowed role names (if omitted, any matching row grants access). */
  roles?: string[];
  /** Optional: reject agent tokens ("Software can pencil; only a human in this book can ink"). */
  humanOnly?: boolean;
}

function getCollectionEntries(
  doc: unknown,
  collectionName: string,
): Array<[string, Record<string, unknown>]> {
  if (!isRecord(doc)) return [];
  const colVal = Object.hasOwn(doc, collectionName) ? doc[collectionName] : undefined;
  if (Array.isArray(colVal)) {
    return colVal.filter(isRecord).map((v, i) => [String(i), v]);
  }
  if (isRecord(colVal)) {
    return Object.entries(colVal).filter((e): e is [string, Record<string, unknown>] =>
      isRecord(e[1]),
    );
  }
  return [];
}

function readFieldOrId(
  rowKey: string,
  row: Record<string, unknown>,
  field: string,
): string | null {
  const val = field === "$id" ? rowKey : Object.hasOwn(row, field) ? row[field] : undefined;
  return typeof val === "string" && val.trim().length > 0 ? val : null;
}

function rowMatchesRoles(
  row: Record<string, unknown>,
  roleField: string,
  allowedRoles: string[],
): boolean {
  const val = Object.hasOwn(row, roleField) ? row[roleField] : undefined;
  if (typeof val === "string") return allowedRoles.includes(val.trim());
  if (Array.isArray(val)) {
    return val.some((r) => typeof r === "string" && allowedRoles.includes(r.trim()));
  }
  return false;
}

/**
 * Evaluates a `{ scope: ScopedAccessRule }` strictly (no implicit BDFL bypass).
 * Rejects capability actors and (when `humanOnly: true`) agent tokens.
 */
export function matchesScopedRule(
  rule: ScopedAccessRule,
  actor: Actor,
  ctx: AccessContext,
): boolean {
  if (actor.capability) return false;
  if (rule.humanOnly && actor.isAgent) return false;

  const itemField = rule.itemField ?? rule.scopeField;
  let scopeVal: unknown;
  if (itemField === "$id") {
    scopeVal = ctx.itemId;
  } else if (ctx.item && Object.hasOwn(ctx.item, itemField)) {
    scopeVal = ctx.item[itemField];
  }
  if (typeof scopeVal !== "string" || !scopeVal.trim()) return false;

  const scopeDoc = ctx.docs && Object.hasOwn(ctx.docs, rule.doc) ? ctx.docs[rule.doc] : undefined;
  if (!scopeDoc) return false;

  const roleField = rule.roleField ?? "role";
  const checkRoles = Boolean(rule.roles && rule.roles.length > 0);

  for (const [rowKey, row] of getCollectionEntries(scopeDoc, rule.collection)) {
    const rowScope = readFieldOrId(rowKey, row, rule.scopeField);
    if (rowScope !== scopeVal) continue;
    const rowMember = readFieldOrId(rowKey, row, rule.memberField);
    if (rowMember !== actor.memberId) continue;
    if (checkRoles && !rowMatchesRoles(row, roleField, rule.roles!)) continue;
    return true;
  }
  return false;
}

/** Recursively extracts every `ScopedAccessRule` referenced inside an `AccessRule`. */
export function extractScopeRules(
  rule: AccessRule | undefined,
  out: ScopedAccessRule[] = [],
): ScopedAccessRule[] {
  if (!rule || typeof rule === "string" || Array.isArray(rule)) return out;
  if ("scope" in rule) {
    out.push(rule.scope);
    return out;
  }
  if ("any" in rule) {
    for (const sub of rule.any) extractScopeRules(sub, out);
  } else if ("all" in rule) {
    for (const sub of rule.all) extractScopeRules(sub, out);
  }
  return out;
}

export function ruleUsesScope(rule: AccessRule | undefined): boolean {
  return extractScopeRules(rule).length > 0;
}

export function collectScopeDocsFromRule(
  rule: AccessRule | undefined,
  names = new Set<string>(),
): Set<string> {
  for (const s of extractScopeRules(rule)) names.add(s.doc);
  return names;
}

/** Collects every `ScopedAccessRule` declared anywhere inside a `DocumentSchema`. */
export function collectSchemaScopeRules(schema: DocumentSchema | undefined): ScopedAccessRule[] {
  if (!schema) return [];
  const out: ScopedAccessRule[] = [];
  extractScopeRules(schema.read, out);
  extractScopeRules(schema.write, out);
  const scanFields = (fields: Record<string, FieldSchema>) => {
    for (const field of Object.values(fields)) {
      extractScopeRules(field.read, out);
      extractScopeRules(field.write, out);
      for (const move of field.moves ?? []) extractScopeRules(move.by, out);
    }
  };
  if (schema.fields) scanFields(schema.fields);
  for (const col of Object.values(schema.collections ?? {})) {
    extractScopeRules(col.readItem, out);
    extractScopeRules(col.add, out);
    extractScopeRules(col.remove, out);
    extractScopeRules(col.write, out);
    scanFields(col.fields);
    for (const nested of Object.values(col.nested ?? {})) scanFields(nested.fields);
  }
  return out;
}

/** Collects deduplicated `{ doc, collection, scopeField, memberField, itemField }` rules across all schemas. */
export function collectAllScopeRules(schemas: DocumentSchemas | undefined): ScopedAccessRule[] {
  if (!schemas) return [];
  const seen = new Set<string>();
  const out: ScopedAccessRule[] = [];
  for (const schema of Object.values(schemas)) {
    for (const s of collectSchemaScopeRules(schema)) {
      const key = `${s.doc}\0${s.collection}\0${s.scopeField}\0${s.memberField}\0${s.itemField ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}

/** Boot-time self-check verifying `{ scope }` references exist on declared schemas. */
export function assertScopeRulesValid(
  rule: AccessRule | undefined,
  fields: Record<string, FieldSchema>,
  schemas: DocumentSchemas,
  context: string,
  allowItemId = false,
): void {
  for (const s of extractScopeRules(rule)) {
    if (!VALID_DOC_NAME.test(s.doc)) {
      throw new Error(`Schema ${context}: { scope } has invalid document name "${s.doc}"`);
    }
    if (!s.collection || !s.collection.trim()) {
      throw new Error(`Schema ${context}: { scope } requires a collection name`);
    }
    const itemField = s.itemField ?? s.scopeField;
    if (itemField === "$id") {
      if (!allowItemId) {
        throw new Error(`Schema ${context}: { scope } itemField "$id" is only valid on collection items`);
      }
    } else if (!(itemField in fields)) {
      throw new Error(`Schema ${context}: { scope } itemField "${itemField}" does not exist`);
    }
    const targetSchema = schemas[s.doc];
    if (!targetSchema) continue;
    const scopeCol = targetSchema.collections?.[s.collection];
    if (!scopeCol) {
      throw new Error(`Schema ${context}: { scope } collection "${s.doc}/${s.collection}" not found`);
    }
    if (s.scopeField !== "$id" && !(s.scopeField in scopeCol.fields)) {
      throw new Error(
        `Schema ${context}: { scope } scopeField "${s.scopeField}" not found in "${s.doc}/${s.collection}"`,
      );
    }
    if (s.memberField !== "$id" && !(s.memberField in scopeCol.fields)) {
      throw new Error(
        `Schema ${context}: { scope } memberField "${s.memberField}" not found in "${s.doc}/${s.collection}"`,
      );
    }
    if (s.roleField && !(s.roleField in scopeCol.fields)) {
      throw new Error(
        `Schema ${context}: { scope } roleField "${s.roleField}" not found in "${s.doc}/${s.collection}"`,
      );
    }
    if (s.roles?.length && !s.roleField && !("role" in scopeCol.fields)) {
      throw new Error(
        `Schema ${context}: { scope } roles requires roleField or "role" field in "${s.doc}/${s.collection}"`,
      );
    }
  }
}

/**
 * Computes the visible member IDs for `membersVisibility: "circle"`:
 * - BDFL sees everyone.
 * - Everyone else sees: self, who invited them, everyone they invited, and anyone sharing
 *   a scope value with them across declared `{ scope }` collections.
 */
export function computeVisibleCircleMemberIds(
  viewerId: string,
  membersDoc: MembersDocument,
  scopeRules: ScopedAccessRule[],
  docs: Record<string, unknown>,
): Set<string> {
  const viewer = membersDoc.members.find((m) => m.id === viewerId);
  if (viewer && viewer.invitedBy === null) {
    return new Set(membersDoc.members.map((m) => m.id));
  }

  const visible = new Set<string>([viewerId]);
  if (viewer?.invitedBy) visible.add(viewer.invitedBy);
  for (const m of membersDoc.members) {
    if (m.invitedBy === viewerId) visible.add(m.id);
  }

  // Group scope memberships by logical scope namespace (e.g. "bookId") so ownership rows
  // (`books.items.$id.ownerId`) and membership rows (`book-members.items.bookId.memberId`) link cleanly.
  const scopeToMembers = new Map<string, Set<string>>();
  for (const s of scopeRules) {
    const ns =
      s.scopeField !== "$id"
        ? s.scopeField
        : s.itemField && s.itemField !== "$id"
          ? s.itemField
          : `${s.doc}/${s.collection}`;
    const doc = Object.hasOwn(docs, s.doc) ? docs[s.doc] : undefined;
    for (const [rowKey, row] of getCollectionEntries(doc, s.collection)) {
      const scopeVal = readFieldOrId(rowKey, row, s.scopeField);
      const memberId = readFieldOrId(rowKey, row, s.memberField);
      if (!scopeVal || !memberId) continue;
      const key = `${ns}\0${scopeVal}`;
      let set = scopeToMembers.get(key);
      if (!set) {
        set = new Set();
        scopeToMembers.set(key, set);
      }
      set.add(memberId);
    }
  }

  for (const members of scopeToMembers.values()) {
    if (members.has(viewerId)) {
      for (const id of members) visible.add(id);
    }
  }
  return visible;
}
