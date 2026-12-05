import { hashesEqual, hashToken } from "./crypto.ts";
import { isRecord } from "./json-patch.ts";
import type { Actor } from "./auth.ts";
import { matchesScopedRule, type ScopedAccessRule } from "./scope.ts";

export type { ScopedAccessRule } from "./scope.ts";

export interface CapabilityScope {
  doc: string;
  collection: string;
  itemId: string;
  code: string;
}

export interface CapabilityDocSchema {
  collections?: Record<string, { capabilityField?: string }>;
}

export interface RolesSource {
  /** Document storing role assignments (e.g. "staff"). */
  doc: string;
  /** Collection within that document (e.g. "jobs" or "assignments"). */
  collection: string;
  /** Field holding the member id (defaults to "memberId"; if omitted on keyed map, item key is used). */
  memberField?: string;
  /** Field holding a single role name (e.g. "job" or "role"). */
  roleField?: string;
  /** Optional field holding an array or comma-separated list of role names. */
  rolesField?: string;
}

export type AccessRule =
  | "public"
  | "all"
  | "human"
  | "bdfl"
  | "holder"
  | string[]
  | { role: string; humanOnly?: boolean }
  | { party: string; humanOnly?: boolean }
  | { scope: ScopedAccessRule }
  | { any: AccessRule[] }
  | { all: AccessRule[] };

export interface AccessContext {
  roles?: ReadonlySet<string>;
  doc?: string;
  collection?: string;
  itemId?: string;
  item?: Record<string, unknown>;
  /** Loaded guard/scope documents for evaluating `{ scope: ScopedAccessRule }` rules. */
  docs?: Record<string, unknown>;
  /** Optional invite restriction checked during `invite` member actions. */
  inviteRule?: AccessRule;
}

export interface DocPolicy {
  read?: AccessRule;
  write?: AccessRule;
}

export type DocPolicies = Record<string, DocPolicy>;

export function isCapabilityActor(actor: Actor | null | undefined): boolean {
  return Boolean(actor?.capability);
}

/**
 * Evaluates an AccessRule strictly:
 * - "public": anyone (including unauthenticated / capability holders)
 * - "all": any signed-in member or agent (never capability holders)
 * - "human": any signed-in human member (never AI agents or capability holders)
 * - "bdfl": only BDFL (never capability holders)
 * - "holder": only a capability actor whose scope matches the target item
 * - { role, humanOnly? }: strict role membership (NO implicit BDFL bypass)
 * - { party, humanOnly? }: actor.memberId === item[party] (NO implicit BDFL bypass)
 * - { scope }: strict cross-doc scoped membership / role lookup (NO implicit BDFL bypass)
 * - { any }: at least one sub-rule matches
 * - { all }: every sub-rule matches
 * - string[]: memberId in list (or BDFL for legacy compatibility)
 */
export function matchesAccessRule(
  rule: AccessRule | undefined,
  actor: Actor | null,
  ctx: AccessContext = {},
): boolean {
  if (!rule) return !isCapabilityActor(actor);
  if (rule === "public") return true;
  if (!actor) return false;

  const isCap = isCapabilityActor(actor);

  if (rule === "holder") {
    if (!actor.capability) return false;
    if (ctx.doc && actor.capability.doc !== ctx.doc) return false;
    if (ctx.collection && actor.capability.collection !== ctx.collection) return false;
    if (ctx.itemId && actor.capability.itemId !== ctx.itemId) return false;
    return true;
  }

  if (rule === "all") return !isCap;
  if (rule === "human") return !isCap && !actor.isAgent;
  if (rule === "bdfl") return !isCap && actor.isBdfl;

  if (Array.isArray(rule)) {
    return !isCap && (actor.isBdfl || rule.includes(actor.memberId));
  }

  if ("role" in rule) {
    if (rule.humanOnly && actor.isAgent) return false;
    return !isCap && Boolean(ctx.roles?.has(rule.role));
  }

  if ("party" in rule) {
    if (isCap || !ctx.item || (rule.humanOnly && actor.isAgent)) return false;
    const partyVal = Object.hasOwn(ctx.item, rule.party) ? ctx.item[rule.party] : undefined;
    return typeof partyVal === "string" && partyVal === actor.memberId;
  }

  if ("scope" in rule) {
    return matchesScopedRule(rule.scope, actor, ctx);
  }

  if ("any" in rule) {
    return rule.any.some((sub) => matchesAccessRule(sub, actor, ctx));
  }

  if ("all" in rule) {
    return rule.all.every((sub) => matchesAccessRule(sub, actor, ctx));
  }

  return false;
}

function getRoleSourceEntries(
  rolesDoc: unknown,
  source: RolesSource | undefined,
): Array<[string, Record<string, unknown>]> {
  if (!source || !isRecord(rolesDoc)) return [];
  const colVal = Object.hasOwn(rolesDoc, source.collection) ? rolesDoc[source.collection] : undefined;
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

/** Reads the live set of role names held by a member id from a roles document. */
export function resolveMemberRoles(
  memberId: string,
  rolesDoc: unknown,
  source: RolesSource | undefined,
): Set<string> {
  const roles = new Set<string>();
  if (!memberId || !source) return roles;

  const memberField = source.memberField ?? "memberId";
  const roleField = source.roleField ?? "role";
  const rolesField = source.rolesField ?? "roles";

  for (const [key, rec] of getRoleSourceEntries(rolesDoc, source)) {
    const owner = typeof rec[memberField] === "string" ? rec[memberField] : key;
    if (owner !== memberId) continue;

    const single = rec[roleField];
    if (typeof single === "string" && single.trim()) {
      roles.add(single.trim());
    }
    const multi = rec[rolesField];
    if (Array.isArray(multi)) {
      for (const r of multi) {
        if (typeof r === "string" && r.trim()) roles.add(r.trim());
      }
    } else if (typeof multi === "string" && multi.trim()) {
      for (const r of multi.split(",")) {
        if (r.trim()) roles.add(r.trim());
      }
    }
  }
  return roles;
}

/** Looks up a human-friendly display name for a member id in a roles document, if present. */
export function resolveMemberNameFromRolesDoc(
  memberId: string,
  rolesDoc: unknown,
  source: RolesSource | undefined,
): string | null {
  if (!memberId || !source) return null;
  const memberField = source.memberField ?? "memberId";
  for (const [key, rec] of getRoleSourceEntries(rolesDoc, source)) {
    const owner = typeof rec[memberField] === "string" ? rec[memberField] : key;
    if (owner !== memberId) continue;
    for (const nameKey of ["name", "label", "title"]) {
      const val = rec[nameKey];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
  }
  return null;
}

/** Reads the live set of role names held by an actor from a roles document. */
export function resolveActorRoles(
  actor: Actor | null,
  rolesDoc: unknown,
  source: RolesSource | undefined,
): Set<string> {
  if (!actor || isCapabilityActor(actor)) return new Set();
  return resolveMemberRoles(actor.memberId, rolesDoc, source);
}

/** Resolves a secret capability code to a single item across schema-declared capability collections. */
export function resolveCapabilityActor(
  code: string,
  schemas: Record<string, CapabilityDocSchema> | undefined,
  docs: Record<string, unknown>,
): Actor | null {
  const trimmed = code.trim();
  if (!trimmed || !schemas) return null;
  const codeHash = hashToken(trimmed);

  for (const [docName, schema] of Object.entries(schemas)) {
    const doc = Object.hasOwn(docs, docName) ? docs[docName] : undefined;
    if (!isRecord(doc) || !schema.collections) continue;
    for (const [colName, col] of Object.entries(schema.collections)) {
      if (!col.capabilityField) continue;
      const colVal = Object.hasOwn(doc, colName) ? doc[colName] : undefined;
      if (!isRecord(colVal)) continue;
      for (const [itemId, item] of Object.entries(colVal)) {
        if (!isRecord(item)) continue;
        const raw = Object.hasOwn(item, col.capabilityField) ? item[col.capabilityField] : undefined;
        if (typeof raw === "string" && raw && hashesEqual(hashToken(raw), codeHash)) {
          return {
            memberId: `holder:${docName}:${itemId}`,
            isBdfl: false,
            isAgent: false,
            tokenHash: codeHash,
            capability: { doc: docName, collection: colName, itemId, code: trimmed },
          };
        }
      }
    }
  }
  return null;
}
