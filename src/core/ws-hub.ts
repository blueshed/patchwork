import {
  collectPresence,
  hashesEqual,
  MEMBERS_DOC,
  projectMembersForActor,
  type Actor,
  type MembersDocument,
  type PresenceSnapshot,
} from "./auth.ts";
import type { DocAccess } from "./doc-access.ts";
import { diffJson, isJsonPatch, isRecord } from "./json-patch.ts";
import { parseDocTarget, type JsonDocumentStore } from "./store.ts";

export interface ProjectedEntry {
  baseName: string;
  lastValue?: unknown;
}

export interface WsData {
  actor: Actor | null;
  subscribedMembers: boolean;
  lastMembersView?: Record<string, unknown>;
  sharedDocs: Set<string>;
  projectedDocs: Map<string, ProjectedEntry>;
}

export interface WsHubOptions {
  store: JsonDocumentStore;
  rootToken: string | null;
  sealKey: Buffer | null;
  getMembersDoc: () => Promise<MembersDocument>;
  access: DocAccess;
}

const topicFor = (doc: string) => `doc:${doc}`;

function sendError(ws: Bun.ServerWebSocket<WsData>, error: string, doc?: string): void {
  ws.send(JSON.stringify(doc !== undefined ? { type: "error", doc, error } : { type: "error", error }));
}

export function createWsHub(options: WsHubOptions) {
  const { store, rootToken, sealKey, getMembersDoc, access } = options;
  const activeSockets = new Set<Bun.ServerWebSocket<WsData>>();
  let membersViewRev = 0;

  const getPresence = (): PresenceSnapshot =>
    collectPresence(Array.from(activeSockets, (ws) => ws.data.actor));

  async function broadcastMembersView(membersDoc?: MembersDocument): Promise<void> {
    if (!rootToken || !sealKey) return;
    const doc = membersDoc ?? (await getMembersDoc());
    const presence = getPresence();
    const rev = membersViewRev;
    for (const ws of [...activeSockets]) {
      const actor = ws.data.actor;
      if (!ws.data.subscribedMembers || !actor || actor.capability) continue;
      const stillActive =
        (actor.isBdfl && !actor.isAgent) ||
        doc.members.some((m) => m.tokenHash && hashesEqual(m.tokenHash, actor.tokenHash)) ||
        doc.agents.some((a) => hashesEqual(a.tokenHash, actor.tokenHash));
      if (!stillActive) continue;
      const nextView = projectMembersForActor(doc, actor, rootToken, sealKey, presence);
      const delta = ws.data.lastMembersView
        ? diffJson(ws.data.lastMembersView, nextView)
        : [{ op: "replace" as const, path: "", value: nextView }];
      ws.data.lastMembersView = nextView;
      if (delta.length > 0 && activeSockets.has(ws)) {
        ws.send(JSON.stringify({ type: "patch", doc: MEMBERS_DOC, rev, patch: delta }));
      }
    }
  }

  async function syncProjectedEntry(
    ws: Bun.ServerWebSocket<WsData>,
    target: string,
    entry: ProjectedEntry,
    rev: number,
  ): Promise<void> {
    if (!activeSockets.has(ws) || ws.data.projectedDocs.get(target) !== entry) return;
    try {
      const nextVal = await access.readDocument(ws.data.actor, target);
      if (!activeSockets.has(ws) || ws.data.projectedDocs.get(target) !== entry) return;
      const delta =
        entry.lastValue !== undefined
          ? diffJson(entry.lastValue, nextVal)
          : [{ op: "replace" as const, path: "", value: nextVal }];
      entry.lastValue = nextVal;
      if (delta.length > 0) {
        ws.send(JSON.stringify({ type: "patch", doc: target, rev, patch: delta }));
      }
    } catch (error) {
      ws.data.projectedDocs.delete(target);
      if (activeSockets.has(ws)) {
        const reason = error instanceof Error ? error.message : `Read access revoked for "${entry.baseName}"`;
        ws.send(JSON.stringify({ type: "revoked-doc", doc: target, reason }));
      }
    }
  }

  /**
   * Re-checks all active subscriptions after a role or membership change:
   * - Revokes and unsubscribes any doc/view the socket can no longer read.
   * - Pushes fresh per-socket deltas for projected docs whose rows or affordances changed.
   */
  async function revalidateSubscriptionsOnRoleChange(): Promise<void> {
    const membersDoc = rootToken ? await getMembersDoc() : null;
    for (const ws of [...activeSockets]) {
      if (!activeSockets.has(ws)) continue;
      const roles = await access.resolveRoles(ws.data.actor);

      for (const target of [...ws.data.sharedDocs]) {
        const base = parseDocTarget(target).name;
        if (!access.canRead(ws.data.actor, target, membersDoc, roles)) {
          ws.unsubscribe(topicFor(target));
          ws.data.sharedDocs.delete(target);
          if (activeSockets.has(ws)) {
            ws.send(JSON.stringify({
              type: "revoked-doc",
              doc: target,
              reason: `Read access revoked for "${base}"`,
            }));
          }
        }
      }

      for (const [target, entry] of [...ws.data.projectedDocs]) {
        if (!access.canRead(ws.data.actor, target, membersDoc, roles)) {
          ws.data.projectedDocs.delete(target);
          if (activeSockets.has(ws)) {
            ws.send(JSON.stringify({
              type: "revoked-doc",
              doc: target,
              reason: `Read access revoked for "${entry.baseName}"`,
            }));
          }
        } else {
          await syncProjectedEntry(ws, target, entry, store.getRevision(entry.baseName));
        }
      }
    }
  }

  function closeRevokedSockets(revocation: { memberId?: string; tokenHash?: string; reason: string }): void {
    for (const ws of [...activeSockets]) {
      const actor = ws.data.actor;
      if (!actor) continue;
      const matchMember = revocation.memberId !== undefined && actor.memberId === revocation.memberId;
      const matchToken = revocation.tokenHash !== undefined && actor.tokenHash === revocation.tokenHash;
      if (!matchMember && !matchToken) continue;
      ws.send(JSON.stringify({ type: "revoked", reason: revocation.reason }));
      ws.close(4001, revocation.reason.slice(0, 120));
      activeSockets.delete(ws);
    }
  }

  function open(ws: Bun.ServerWebSocket<WsData>): void {
    activeSockets.add(ws);
    if (rootToken && ws.data.actor && !ws.data.actor.capability) {
      membersViewRev += 1;
      void broadcastMembersView();
    }
  }

  function close(ws: Bun.ServerWebSocket<WsData>): void {
    activeSockets.delete(ws);
    if (rootToken && ws.data.actor && !ws.data.actor.capability) {
      membersViewRev += 1;
      void broadcastMembersView();
    }
  }

  async function message(
    ws: Bun.ServerWebSocket<WsData>,
    raw: string | Buffer<ArrayBuffer>,
  ): Promise<void> {
    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      sendError(ws, "Invalid JSON payload");
      return;
    }

    if (isRecord(parsed) && parsed.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }

    if (!isRecord(parsed) || typeof parsed.type !== "string" || typeof parsed.doc !== "string" || !parsed.doc) {
      sendError(ws, 'Expected { type: "subscribe" | "unsubscribe" | "patch", doc }');
      return;
    }

    const { type, doc } = parsed;

    switch (type) {
      case "subscribe": {
        try {
          const target = parseDocTarget(doc);
          if (target.name === MEMBERS_DOC) {
            if (!rootToken || !sealKey || !ws.data.actor || ws.data.actor.capability) return;
            const currentRev = membersViewRev;
            const projected = projectMembersForActor(
              await getMembersDoc(),
              ws.data.actor,
              rootToken,
              sealKey,
              getPresence(),
            );
            ws.data.subscribedMembers = true;
            ws.data.lastMembersView = projected;
            if (typeof parsed.rev === "number" && parsed.rev === currentRev) return;
            ws.send(JSON.stringify({
              type: "patch",
              doc: MEMBERS_DOC,
              rev: currentRev,
              patch: [{ op: "replace", path: "", value: projected }],
            }));
            return;
          }

          const current = await access.readDocument(ws.data.actor, doc);
          const currentRev = store.getRevision(target.name);

          if (access.needsPerSocketProjection(doc)) {
            ws.data.projectedDocs.set(doc, { baseName: target.name, lastValue: current });
            if (typeof parsed.rev === "number" && parsed.rev === currentRev) return;
            ws.send(JSON.stringify({
              type: "patch",
              doc,
              rev: currentRev,
              patch: [{ op: "replace", path: "", value: current }],
            }));
            return;
          }

          ws.data.sharedDocs.add(doc);
          ws.subscribe(topicFor(doc));
          if (typeof parsed.rev === "number" && parsed.rev === currentRev) return;
          ws.send(JSON.stringify({
            type: "patch",
            doc,
            rev: currentRev,
            patch: [{ op: "replace", path: "", value: current }],
          }));
        } catch (error) {
          sendError(ws, error instanceof Error ? error.message : "Failed to load document", doc);
        }
        return;
      }

      case "unsubscribe": {
        if (doc === MEMBERS_DOC) {
          ws.data.subscribedMembers = false;
          ws.data.lastMembersView = undefined;
        } else if (ws.data.projectedDocs.has(doc)) {
          ws.data.projectedDocs.delete(doc);
        } else {
          ws.data.sharedDocs.delete(doc);
          ws.unsubscribe(topicFor(doc));
        }
        return;
      }

      case "patch": {
        if (!isJsonPatch(parsed.patch)) {
          sendError(ws, "Expected an RFC 6902 JSON Patch array", doc);
          return;
        }
        try {
          await access.patchDocument(ws.data.actor, doc, parsed.patch);
        } catch (error) {
          sendError(ws, error instanceof Error ? error.message : "Failed to apply JSON Patch", doc);
        }
        return;
      }

      default:
        sendError(ws, `Unknown message type "${type}"`, doc);
    }
  }

  function attachStore(publish: (topic: string, data: string) => void): void {
    store.subscribe((doc, patch, value, rev) => {
      if (doc === MEMBERS_DOC) {
        membersViewRev += 1;
        void broadcastMembersView(value as MembersDocument);
        void revalidateSubscriptionsOnRoleChange();
        return;
      }

      if (access.needsPerSocketProjection(doc)) {
        for (const ws of [...activeSockets]) {
          for (const [target, entry] of [...ws.data.projectedDocs]) {
            if (entry.baseName === doc) void syncProjectedEntry(ws, target, entry, rev);
          }
        }
      } else {
        publish(topicFor(doc), JSON.stringify({ type: "patch", doc, rev, patch }));
      }

      for (const depDoc of access.getGuardDependentDocs(doc)) {
        if (depDoc === doc || !access.needsPerSocketProjection(depDoc)) continue;
        const depRev = store.getRevision(depDoc);
        for (const ws of [...activeSockets]) {
          for (const [target, entry] of [...ws.data.projectedDocs]) {
            if (entry.baseName === depDoc) void syncProjectedEntry(ws, target, entry, depRev);
          }
        }
      }

      if (access.rolesSource && doc === access.rolesSource.doc) {
        void revalidateSubscriptionsOnRoleChange();
      }
    });
  }

  return {
    open,
    close,
    message,
    collectPresence: getPresence,
    getMembersViewRev: () => membersViewRev,
    closeRevokedSockets,
    attachStore,
  };
}
