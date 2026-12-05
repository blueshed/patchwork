import {
  isCapabilityActor, matchesAccessRule, resolveActorRoles, resolveCapabilityActor,
  type AccessContext, type AccessRule, type DocPolicies, type RolesSource,
} from "./access.ts";
import {
  authorizeRead, authorizeWrite, extractRequestToken, isMembersDoc, MEMBERS_DOC,
  projectMembersForActor, resolveActor,
  type Actor, type MembersDocument, type MembersVisibility, type PresenceSnapshot,
} from "./auth.ts";
import { executeBatchPatch, type BatchPatchEntry, type BatchPatchOptions, type BatchPatchResultItem } from "./doc-batch.ts";
import { applyPatch, isRecord, VALID_DOC_NAME, type JsonPatchOperation } from "./json-patch.ts";
import { collectGuardDocs } from "./rules-checks.ts";
import { collectRuleDocs } from "./rules-effects.ts";
import { evaluateSchemaPatch, projectDocumentForActor, schemaNeedsPerSocketProjection } from "./rules-eval.ts";
import type { DocumentSchema, DocumentSchemas } from "./schema.ts";
import { collectAllScopeRules, collectScopeDocsFromRule, computeVisibleCircleMemberIds } from "./scope.ts";
import { parseDocTarget, type DocumentInfo, type JsonDocumentStore } from "./store.ts";

export type { BatchPatchEntry, BatchPatchOptions, BatchPatchResultItem };

export interface PatchDocumentOptions {
  expectedRev?: number;
  dryRun?: boolean;
}

export interface DocAccessOptions {
  store: JsonDocumentStore;
  rootToken: string | null;
  sealKey: Buffer | null;
  docPolicies?: DocPolicies;
  schemas?: DocumentSchemas;
  rolesSource?: RolesSource;
  membersVisibility?: MembersVisibility;
  inviteRule?: AccessRule;
  getMembersDoc: () => Promise<MembersDocument>;
  collectPresence: () => PresenceSnapshot;
  recordActivity: (actor: Actor | null, doc: string, summary: string) => Promise<void>;
}

export function extractCapabilityCode(req: Request): string | null {
  const header = req.headers.get("x-capability-code");
  if (header && header.trim()) return header.trim();
  const query = new URL(req.url).searchParams.get("code");
  return query && query.trim() ? query.trim() : null;
}

function buildMemberNames(membersDoc: MembersDocument | null): Map<string, string> | undefined {
  if (!membersDoc) return undefined;
  const map = new Map<string, string>();
  for (const m of membersDoc.members) {
    if (m.name?.trim()) map.set(m.id, m.name.trim());
  }
  return map;
}

export function createDocAccess(options: DocAccessOptions) {
  const {
    store, rootToken, sealKey, docPolicies, schemas, rolesSource,
    membersVisibility = "all", inviteRule, getMembersDoc, collectPresence, recordActivity,
  } = options;

  const capabilityDocNames: string[] = [];
  const guardDependents = new Map<string, Set<string>>();
  const circleScopeRules = collectAllScopeRules(schemas);
  const circleScopeDocs = new Set<string>(circleScopeRules.map((s) => s.doc));
  const inviteScopeDocs = collectScopeDocsFromRule(inviteRule);
  if (schemas) {
    for (const [docName, schema] of Object.entries(schemas)) {
      if (Object.values(schema.collections ?? {}).some((c) => Boolean(c.capabilityField))) {
        capabilityDocNames.push(docName);
      }
      for (const guardDoc of collectGuardDocs(schema)) {
        let deps = guardDependents.get(guardDoc);
        if (!deps) { deps = new Set(); guardDependents.set(guardDoc, deps); }
        deps.add(docName);
      }
    }
  }

  async function readDocsByNames(names: Iterable<string>): Promise<Record<string, unknown>> {
    const docs: Record<string, unknown> = {};
    for (const name of new Set(names)) {
      try { docs[name] = await store.get(name); } catch { /* ignore missing doc */ }
    }
    return docs;
  }

  async function readGuardDocs(schema: DocumentSchema | undefined): Promise<Record<string, unknown> | undefined> {
    const names = collectGuardDocs(schema);
    if (names.length === 0) return undefined;
    return readDocsByNames(names);
  }

  function getGuardDependentDocs(changedDoc: string): string[] {
    const direct = guardDependents.get(changedDoc);
    if (!direct || direct.size === 0) return [];
    const all = new Set<string>(direct);
    for (const viewName of store.dependentViewsInOrder([...direct])) all.add(viewName);
    return [...all];
  }

  function isCircleScopeDoc(docName: string): boolean {
    return (membersVisibility === "circle" && circleScopeDocs.has(docName)) || inviteScopeDocs.has(docName);
  }

  function isCapabilityDoc(docName: string): boolean {
    return capabilityDocNames.includes(docName);
  }

  async function resolveCapability(code: string | null): Promise<Actor | null> {
    if (!code || capabilityDocNames.length === 0 || !schemas) return null;
    const docs = await readDocsByNames(capabilityDocNames);
    return resolveCapabilityActor(code, schemas, docs);
  }

  async function isCapabilityStillValid(actor: Actor | null): Promise<boolean> {
    if (!isCapabilityActor(actor)) return true;
    const cap = actor!.capability!;
    const fresh = await resolveCapability(cap.code);
    const next = fresh?.capability;
    return Boolean(next && next.doc === cap.doc && next.collection === cap.collection && next.itemId === cap.itemId);
  }

  async function authenticateRequest(req: Request): Promise<Actor | null> {
    if (rootToken) {
      const token = extractRequestToken(req);
      if (token) {
        const actor = resolveActor(token, await getMembersDoc(), rootToken);
        if (actor) return actor;
      }
    }
    const code = extractCapabilityCode(req);
    return code ? resolveCapability(code) : null;
  }

  async function resolveRoles(actor: Actor | null): Promise<Set<string>> {
    if (!actor || isCapabilityActor(actor) || !rolesSource) return new Set();
    try {
      return resolveActorRoles(actor, await store.get(rolesSource.doc), rolesSource);
    } catch {
      return new Set();
    }
  }

  async function resolveInviteContext(actor: Actor | null): Promise<AccessContext | undefined> {
    if (!inviteRule) return undefined;
    const roles = await resolveRoles(actor);
    const docs = inviteScopeDocs.size > 0 ? await readDocsByNames(inviteScopeDocs) : undefined;
    return { roles, docs, inviteRule };
  }

  async function projectMembers(
    actor: Actor,
    membersDoc: MembersDocument,
    presence: PresenceSnapshot,
  ): Promise<Record<string, unknown>> {
    let visibleMemberIds: ReadonlySet<string> | undefined;
    if (membersVisibility === "circle") {
      const scopeDocs = circleScopeDocs.size > 0 ? await readDocsByNames(circleScopeDocs) : {};
      visibleMemberIds = computeVisibleCircleMemberIds(actor.memberId, membersDoc, circleScopeRules, scopeDocs);
    }
    const inviteCtx = await resolveInviteContext(actor);
    return projectMembersForActor(membersDoc, actor, rootToken!, sealKey!, presence, { visibleMemberIds, inviteCtx });
  }

  function canRead(actor: Actor | null, target: string, membersDoc: MembersDocument | null, roles?: ReadonlySet<string>): boolean {
    const base = parseDocTarget(target).name;
    if (!VALID_DOC_NAME.test(base)) return false;
    if (isMembersDoc(base)) return Boolean(rootToken && sealKey && actor && !isCapabilityActor(actor));

    const viewDef = store.getViewDefinition(base);
    const rule = viewDef?.read ?? docPolicies?.[base]?.read;

    if (isCapabilityActor(actor)) {
      const capDoc = actor!.capability!.doc;
      if (viewDef) {
        if (!viewDef.capability || !viewDef.deps.includes(capDoc)) return false;
        return rule ? matchesAccessRule(rule, actor, { doc: capDoc, roles }) : true;
      }
      if (rule) return matchesAccessRule(rule, actor, { doc: base, roles });
      return capDoc === base;
    }

    if (!rootToken) return true;
    if (rule === "public") return true;
    if (!actor) return false;
    if (membersDoc && !membersDoc.members.some((m) => m.id === actor.memberId)) return false;
    if (viewDef) {
      if (viewDef.read) return matchesAccessRule(viewDef.read, actor, { doc: base, roles });
      return viewDef.deps.every((dep) => canRead(actor, dep, membersDoc, roles));
    }
    try {
      authorizeRead(actor, membersDoc, base, docPolicies, { doc: base, roles });
      return true;
    } catch {
      return false;
    }
  }

  function assertCanRead(actor: Actor | null, target: string, membersDoc: MembersDocument | null, roles?: ReadonlySet<string>): void {
    if (!canRead(actor, target, membersDoc, roles)) {
      throw new Error(`Read access denied for "${parseDocTarget(target).name}"`);
    }
  }

  async function listReadableDocs(actor: Actor | null): Promise<DocumentInfo[]> {
    const [infos, membersDoc, roles] = await Promise.all([
      store.listInfo(),
      rootToken ? getMembersDoc() : Promise.resolve(null),
      resolveRoles(actor),
    ]);
    return infos.filter((info) => canRead(actor, info.name, membersDoc, roles));
  }

  function needsPerSocketProjection(target: string): boolean {
    const base = parseDocTarget(target).name;
    if (store.isParameterizedView(base) || store.isViewerScopedView(base)) return true;
    if (rootToken || capabilityDocNames.length > 0) return schemaNeedsPerSocketProjection(schemas?.[base]);
    return false;
  }

  async function readDocument(actor: Actor | null, target: string): Promise<unknown> {
    const base = parseDocTarget(target).name;
    if (!VALID_DOC_NAME.test(base)) throw new Error(`Invalid document name "${base}"`);
    if (isMembersDoc(base)) {
      if (!rootToken || !sealKey) return { authEnabled: false };
      if (!actor || isCapabilityActor(actor)) throw new Error(`Read access denied for "${MEMBERS_DOC}"`);
      return projectMembers(actor, await getMembersDoc(), collectPresence());
    }

    const [membersDoc, roles] = await Promise.all([
      rootToken ? getMembersDoc() : Promise.resolve(null),
      resolveRoles(actor),
    ]);
    assertCanRead(actor, target, membersDoc, roles);

    const authEnabled = Boolean(rootToken || isCapabilityActor(actor));
    const projectDep = async (depName: string, rawDep: unknown) => {
      const depSchema = schemas?.[depName];
      if (!depSchema || !authEnabled) return rawDep;
      return projectDocumentForActor(depName, depSchema, rawDep, actor, roles, await readGuardDocs(depSchema));
    };
    const raw = await store.get(target, { actor, roles, authEnabled, projectDep });
    const schema = schemas?.[base];
    if (schema && authEnabled) {
      return projectDocumentForActor(base, schema, raw, actor, roles, await readGuardDocs(schema));
    }
    return raw;
  }

  async function createDocument(actor: Actor | null, doc: string, data: unknown): Promise<unknown> {
    if (!VALID_DOC_NAME.test(doc)) throw new Error(`Invalid document name "${doc}"`);
    const [membersDoc, roles] = await Promise.all([
      rootToken ? getMembersDoc() : Promise.resolve(null),
      resolveRoles(actor),
    ]);
    if (rootToken || isCapabilityActor(actor)) {
      authorizeWrite(actor, membersDoc, { kind: "doc-create", doc }, docPolicies, { doc, roles });
    } else if (isMembersDoc(doc)) {
      throw new Error("Set ROOT_TOKEN to enable member management");
    }
    const schema = schemas?.[doc];
    if (schema && isRecord(data)) {
      for (const [colName, col] of Object.entries(schema.collections ?? {})) {
        const raw = Object.hasOwn(data, colName) ? data[colName] : undefined;
        const hasItems = Array.isArray(raw) ? raw.length > 0 : isRecord(raw) && Object.keys(raw).length > 0;
        const hasRules = Boolean(col.add || col.effects?.length || col.capabilityField || Object.values(col.fields).some((f) => f.fill || f.moves?.length || f.ref || f.hasRole || f.write));
        if (hasItems && hasRules) throw new Error(`Create "${doc}" with empty "${colName}", then use patch_document to add items`);
      }
    }
    const created = await store.create(doc, data);
    await recordActivity(actor, doc, `created ${doc}`);
    if ((rootToken || isCapabilityActor(actor)) && !canRead(actor, doc, membersDoc, roles)) return { ok: true, doc };
    return created;
  }

  async function patchDocument(actor: Actor | null, doc: string, patch: JsonPatchOperation[], patchOpts: PatchDocumentOptions = {}): Promise<unknown> {
    if (!VALID_DOC_NAME.test(doc)) throw new Error(`Invalid document name "${doc}"`);
    const [membersDoc, roles] = await Promise.all([
      rootToken ? getMembersDoc() : Promise.resolve(null),
      resolveRoles(actor),
    ]);
    const enforceAuth = Boolean(rootToken || isCapabilityActor(actor));
    if (enforceAuth) {
      authorizeWrite(actor, membersDoc, { kind: "doc-patch", doc, patch }, docPolicies, { doc, roles });
    } else if (isMembersDoc(doc)) {
      throw new Error("Set ROOT_TOKEN to enable member management");
    }

    const assertRev = () => {
      if (patchOpts.expectedRev === undefined) return;
      const currentRev = store.getRevision(doc);
      if (currentRev !== patchOpts.expectedRev) {
        throw new Error(`Revision conflict on "${doc}": expected rev ${patchOpts.expectedRev}, current rev is ${currentRev}`);
      }
    };

    const schema = schemas?.[doc];
    if (isCapabilityActor(actor) && !schema) throw new Error(`Write access denied for "${doc}"`);
    let updated: unknown;
    let previewDocs: Record<string, unknown> | undefined;
    if (schema) {
      const txDocs = collectRuleDocs(doc, schema, rolesSource);
      const memberNames = buildMemberNames(membersDoc);
      updated = await store.transaction(txDocs, async (tx) => {
        const snapshot: Record<string, unknown> = {};
        for (const name of txDocs) {
          try { snapshot[name] = await tx.get(name); } catch { if (name === doc) throw new Error(`Document "${doc}" not found`); }
        }
        assertRev();
        const { updatedDocs } = evaluateSchemaPatch({
          docName: doc, schema, patch, docs: snapshot,
          actor: enforceAuth ? actor : undefined, roles, rolesSource, memberNames, schemas,
        });
        if (patchOpts.dryRun) { previewDocs = { ...snapshot, ...updatedDocs }; return updatedDocs[doc]; }
        for (const [name, nextVal] of Object.entries(updatedDocs)) tx.set(name, nextVal);
        return updatedDocs[doc];
      });
    } else if (patchOpts.expectedRev !== undefined || patchOpts.dryRun) {
      updated = await store.transaction([doc], async (tx) => {
        const current = await tx.get(doc);
        assertRev();
        const next = applyPatch(current, patch);
        if (!patchOpts.dryRun) tx.set(doc, next);
        return next;
      });
    } else {
      updated = await store.patch(doc, patch);
    }

    if (!patchOpts.dryRun) {
      await recordActivity(actor, doc, `patched ${doc} (${patch.length} op${patch.length === 1 ? "" : "s"})`);
    }
    if (enforceAuth && !canRead(actor, doc, membersDoc, roles)) return { ok: true, doc };
    if (schema && enforceAuth) {
      const guardDocs = previewDocs ?? (await readGuardDocs(schema));
      return projectDocumentForActor(doc, schema, updated, actor, roles, guardDocs);
    }
    return updated;
  }

  async function patchDocuments(actor: Actor | null, entries: BatchPatchEntry[], opts: BatchPatchOptions = {}): Promise<BatchPatchResultItem[]> {
    return executeBatchPatch(
      { store, rootToken, docPolicies, schemas, rolesSource, getMembersDoc, resolveRoles, canRead, readGuardDocs, recordActivity },
      actor, entries, opts,
    );
  }

  /** Strips unreadable `doc://` cards from a workspace document before SSR delivery. */
  function filterWorkspaceDoc(workspaceDoc: unknown, actor: Actor | null, membersDoc: MembersDocument | null, roles?: ReadonlySet<string>): unknown {
    if (!isRecord(workspaceDoc) || (!rootToken && !isCapabilityActor(actor))) return workspaceDoc;
    const out: Record<string, unknown> = { ...workspaceDoc };
    for (const [key, val] of Object.entries(out)) {
      if (!Array.isArray(val)) continue;
      if (!val.some((item) => isRecord(item) && typeof item.ref === "string" && item.ref.startsWith("doc://"))) continue;
      out[key] = val.filter((item) => {
        if (!isRecord(item) || typeof item.ref !== "string" || !item.ref.startsWith("doc://")) return true;
        return canRead(actor, item.ref.slice("doc://".length), membersDoc, roles);
      });
    }
    return out;
  }

  return {
    rolesSource, authenticateRequest, resolveRoles, resolveInviteContext, projectMembers,
    readDocsByNames, isCircleScopeDoc, canRead, assertCanRead, listReadableDocs,
    needsPerSocketProjection, getGuardDependentDocs, isCapabilityDoc, isCapabilityStillValid,
    readDocument, createDocument, patchDocument, patchDocuments, filterWorkspaceDoc,
  };
}

export type DocAccess = ReturnType<typeof createDocAccess>;
