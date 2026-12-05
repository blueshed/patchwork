import { isCapabilityActor, type DocPolicies, type RolesSource } from "./access.ts";
import { authorizeWrite, isMembersDoc, type Actor, type MembersDocument } from "./auth.ts";
import { applyPatch, VALID_DOC_NAME, type JsonPatchOperation } from "./json-patch.ts";
import { collectRuleDocs } from "./rules-effects.ts";
import { evaluateSchemaPatch, projectDocumentForActor } from "./rules-eval.ts";
import type { DocumentSchema, DocumentSchemas } from "./schema.ts";
import type { JsonDocumentStore } from "./store.ts";

export interface BatchPatchEntry {
  doc: string;
  patch: JsonPatchOperation[];
  expectedRev?: number;
}

export interface BatchPatchOptions {
  dryRun?: boolean;
}

export interface BatchPatchResultItem {
  doc: string;
  rev: number;
  document: unknown;
}

export interface BatchPatchDeps {
  store: JsonDocumentStore;
  rootToken: string | null;
  docPolicies?: DocPolicies;
  schemas?: DocumentSchemas;
  rolesSource?: RolesSource;
  getMembersDoc: () => Promise<MembersDocument>;
  resolveRoles: (actor: Actor | null) => Promise<Set<string>>;
  canRead: (
    actor: Actor | null,
    target: string,
    membersDoc: MembersDocument | null,
    roles?: ReadonlySet<string>,
  ) => boolean;
  readGuardDocs: (schema: DocumentSchema | undefined) => Promise<Record<string, unknown> | undefined>;
  recordActivity: (actor: Actor | null, doc: string, summary: string) => Promise<void>;
}

const MAX_BATCH_ENTRIES = 32;

function buildMemberNames(membersDoc: MembersDocument | null): Map<string, string> | undefined {
  if (!membersDoc) return undefined;
  const map = new Map<string, string>();
  for (const m of membersDoc.members) {
    if (m.name?.trim()) map.set(m.id, m.name.trim());
  }
  return map;
}

export async function executeBatchPatch(
  deps: BatchPatchDeps,
  actor: Actor | null,
  entries: BatchPatchEntry[],
  opts: BatchPatchOptions = {},
): Promise<BatchPatchResultItem[]> {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Expected non-empty "patches" array');
  }
  if (entries.length > MAX_BATCH_ENTRIES) {
    throw new Error(`Batch patch exceeds maximum of ${MAX_BATCH_ENTRIES} entries`);
  }

  const { store, rootToken, docPolicies, schemas, rolesSource, getMembersDoc, resolveRoles, canRead, readGuardDocs, recordActivity } = deps;
  const [membersDoc, roles] = await Promise.all([
    rootToken ? getMembersDoc() : Promise.resolve(null),
    resolveRoles(actor),
  ]);
  const enforceAuth = Boolean(rootToken || isCapabilityActor(actor));

  const txDocSet = new Set<string>();
  const primaryDocs = new Set<string>();
  for (const entry of entries) {
    if (!VALID_DOC_NAME.test(entry.doc)) throw new Error(`Invalid document name "${entry.doc}"`);
    if (enforceAuth) {
      authorizeWrite(actor, membersDoc, { kind: "doc-patch", doc: entry.doc, patch: entry.patch }, docPolicies, { doc: entry.doc, roles });
    } else if (isMembersDoc(entry.doc)) {
      throw new Error("Set ROOT_TOKEN to enable member management");
    }
    const schema = schemas?.[entry.doc];
    if (isCapabilityActor(actor) && !schema) throw new Error(`Write access denied for "${entry.doc}"`);
    primaryDocs.add(entry.doc);
    txDocSet.add(entry.doc);
    if (schema) {
      for (const dep of collectRuleDocs(entry.doc, schema, rolesSource)) txDocSet.add(dep);
    }
  }

  const txDocs = [...txDocSet];
  const memberNames = buildMemberNames(membersDoc);
  const { workDocs } = await store.transaction(txDocs, async (tx) => {
    const snapshot: Record<string, unknown> = {};
    for (const name of txDocs) {
      try {
        snapshot[name] = await tx.get(name);
      } catch {
        if (primaryDocs.has(name)) throw new Error(`Document "${name}" not found`);
      }
    }

    for (const entry of entries) {
      if (entry.expectedRev !== undefined) {
        const currentRev = store.getRevision(entry.doc);
        if (currentRev !== entry.expectedRev) {
          throw new Error(`Revision conflict on "${entry.doc}": expected rev ${entry.expectedRev}, current rev is ${currentRev}`);
        }
      }
    }

    const work: Record<string, unknown> = { ...snapshot };
    const touched = new Set<string>();

    for (const entry of entries) {
      const schema = schemas?.[entry.doc];
      if (schema) {
        const { updatedDocs } = evaluateSchemaPatch({
          docName: entry.doc,
          schema,
          patch: entry.patch,
          docs: work,
          actor: enforceAuth ? actor : undefined,
          roles,
          rolesSource,
          memberNames,
          schemas,
        });
        for (const [name, nextVal] of Object.entries(updatedDocs)) {
          work[name] = nextVal;
          touched.add(name);
        }
      } else {
        work[entry.doc] = applyPatch(work[entry.doc], entry.patch);
        touched.add(entry.doc);
      }
    }

    if (!opts.dryRun) {
      for (const name of touched) tx.set(name, work[name]);
    }
    return { workDocs: work };
  });

  if (!opts.dryRun) {
    for (const entry of entries) {
      await recordActivity(actor, entry.doc, `patched ${entry.doc} (${entry.patch.length} op${entry.patch.length === 1 ? "" : "s"}, batch)`);
    }
  }

  const results: BatchPatchResultItem[] = [];
  for (const entry of entries) {
    const rev = store.getRevision(entry.doc);
    if (enforceAuth && !canRead(actor, entry.doc, membersDoc, roles)) {
      results.push({ doc: entry.doc, rev, document: { ok: true, doc: entry.doc } });
      continue;
    }
    const schema = schemas?.[entry.doc];
    if (schema && enforceAuth) {
      const guardDocs = opts.dryRun ? workDocs : await readGuardDocs(schema);
      results.push({
        doc: entry.doc,
        rev,
        document: projectDocumentForActor(entry.doc, schema, workDocs[entry.doc], actor, roles, guardDocs),
      });
    } else {
      results.push({ doc: entry.doc, rev, document: workDocs[entry.doc] });
    }
  }
  return results;
}
