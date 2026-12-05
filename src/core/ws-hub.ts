import {
  collectPresence,
  hashesEqual,
  isMembersDoc,
  MEMBERS_DOC,
  projectMembersForActor,
  type Actor,
  type MembersDocument,
  type PresenceSnapshot,
} from "./auth.ts";
import type { BatchPatchEntry, DocAccess } from "./doc-access.ts";
import { diffJson, isJsonPatch, isRecord, type JsonPatchOperation } from "./json-patch.ts";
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
  getPresence?: () => PresenceSnapshot;
}

const topicFor = (doc: string) => `doc:${doc}`;

function sendError(ws: Bun.ServerWebSocket<WsData>, error: string, doc?: string): void {
  ws.send(JSON.stringify(doc !== undefined ? { type: "error", doc, error } : { type: "error", error }));
}
function sendRevokedDoc(ws: Bun.ServerWebSocket<WsData>, doc: string, reason: string): void {
  ws.send(JSON.stringify({ type: "revoked-doc", doc, reason }));
}

export function createWsHub(options: WsHubOptions) {
  const { store, rootToken, sealKey, getMembersDoc, access } = options;
  const activeSockets = new Set<Bun.ServerWebSocket<WsData>>();
  const socketQueues = new WeakMap<Bun.ServerWebSocket<WsData>, Promise<void>>();
  const serverEpoch = crypto.randomUUID().slice(0, 12);
  let membersViewRev = 0;

  const localPresence = (): PresenceSnapshot => collectPresence(Array.from(activeSockets, (ws) => ws.data.actor));
  const getPresence = (): PresenceSnapshot => (options.getPresence ? options.getPresence() : localPresence());

  function enqueueSocket(ws: Bun.ServerWebSocket<WsData>, fn: () => Promise<void> | void): Promise<void> {
    const prev = socketQueues.get(ws) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      if (!activeSockets.has(ws)) return;
      await fn();
    });
    socketQueues.set(ws, next);
    return next;
  }

  function sendPatch(ws: Bun.ServerWebSocket<WsData>, doc: string, rev: number, patch: JsonPatchOperation[]): void {
    ws.send(JSON.stringify({ type: "patch", doc, rev, epoch: serverEpoch, patch }));
  }

  function clientHasCurrentRev(parsed: Record<string, unknown>, currentRev: number): boolean {
    return typeof parsed.rev === "number" && parsed.rev === currentRev && parsed.epoch === serverEpoch;
  }

  async function syncMembersForSocket(ws: Bun.ServerWebSocket<WsData>): Promise<void> {
    if (!rootToken || !sealKey) return;
    const actor = ws.data.actor;
    if (!ws.data.subscribedMembers || !actor || actor.capability) return;
    const doc = await getMembersDoc();
    if (!activeSockets.has(ws) || !ws.data.subscribedMembers) return;
    const stillActive =
      (actor.isBdfl && !actor.isAgent) ||
      doc.members.some((m) => m.tokenHash && hashesEqual(m.tokenHash, actor.tokenHash)) ||
      doc.agents.some((a) => hashesEqual(a.tokenHash, actor.tokenHash));
    if (!stillActive) return;
    const nextView = projectMembersForActor(doc, actor, rootToken, sealKey, getPresence());
    const delta = ws.data.lastMembersView
      ? diffJson(ws.data.lastMembersView, nextView)
      : [{ op: "replace" as const, path: "", value: nextView }];
    ws.data.lastMembersView = nextView;
    if (delta.length > 0 && activeSockets.has(ws)) sendPatch(ws, MEMBERS_DOC, membersViewRev, delta);
  }

  function broadcastMembersView(): void {
    if (!rootToken || !sealKey) return;
    for (const ws of [...activeSockets]) {
      const actor = ws.data.actor;
      if (!ws.data.subscribedMembers || !actor || actor.capability) continue;
      void enqueueSocket(ws, () => syncMembersForSocket(ws));
    }
  }

  async function syncProjectedEntryNow(
    ws: Bun.ServerWebSocket<WsData>,
    target: string,
    entry: ProjectedEntry,
  ): Promise<void> {
    if (!activeSockets.has(ws) || ws.data.projectedDocs.get(target) !== entry) return;
    try {
      const nextVal = await access.readDocument(ws.data.actor, target);
      if (!activeSockets.has(ws) || ws.data.projectedDocs.get(target) !== entry) return;
      const rev = store.getRevision(entry.baseName);
      const delta =
        entry.lastValue !== undefined
          ? diffJson(entry.lastValue, nextVal)
          : [{ op: "replace" as const, path: "", value: nextVal }];
      entry.lastValue = nextVal;
      if (delta.length > 0) sendPatch(ws, target, rev, delta);
    } catch (error) {
      ws.data.projectedDocs.delete(target);
      if (activeSockets.has(ws)) {
        sendRevokedDoc(ws, target, error instanceof Error ? error.message : `Read access revoked for "${entry.baseName}"`);
      }
    }
  }

  function scheduleProjectedSync(ws: Bun.ServerWebSocket<WsData>, target: string, entry: ProjectedEntry): void {
    void enqueueSocket(ws, () => syncProjectedEntryNow(ws, target, entry));
  }

  function revalidateSubscriptionsOnRoleChange(): void {
    for (const ws of [...activeSockets]) {
      void enqueueSocket(ws, async () => {
        const [membersDoc, roles] = await Promise.all([
          rootToken ? getMembersDoc() : Promise.resolve(null),
          access.resolveRoles(ws.data.actor),
        ]);
        if (!activeSockets.has(ws)) return;

        for (const target of [...ws.data.sharedDocs]) {
          const base = parseDocTarget(target).name;
          if (!access.canRead(ws.data.actor, target, membersDoc, roles)) {
            ws.unsubscribe(topicFor(target));
            ws.data.sharedDocs.delete(target);
            if (activeSockets.has(ws)) sendRevokedDoc(ws, target, `Read access revoked for "${base}"`);
          }
        }

        for (const [target, entry] of [...ws.data.projectedDocs]) {
          if (!access.canRead(ws.data.actor, target, membersDoc, roles)) {
            ws.data.projectedDocs.delete(target);
            if (activeSockets.has(ws)) sendRevokedDoc(ws, target, `Read access revoked for "${entry.baseName}"`);
          } else {
            await syncProjectedEntryNow(ws, target, entry);
          }
        }
      });
    }
  }

  function revokeSocket(ws: Bun.ServerWebSocket<WsData>, reason: string): void {
    ws.send(JSON.stringify({ type: "revoked", reason }));
    ws.close(4001, reason.slice(0, 120));
    activeSockets.delete(ws);
  }

  function revalidateCapabilitySockets(changedDoc: string): void {
    for (const ws of [...activeSockets]) {
      if (ws.data.actor?.capability?.doc !== changedDoc) continue;
      void enqueueSocket(ws, async () => {
        if (!(await access.isCapabilityStillValid(ws.data.actor))) {
          revokeSocket(ws, "This access link is no longer valid.");
        }
      });
    }
  }

  function closeAll(code = 1001, reason = "Server shutting down"): void {
    for (const ws of [...activeSockets]) {
      try { ws.close(code, reason); } catch { /* ignore */ }
      activeSockets.delete(ws);
    }
  }

  function closeRevokedSockets(revocation: { memberId?: string; tokenHash?: string; reason: string }): void {
    for (const ws of [...activeSockets]) {
      const actor = ws.data.actor;
      if (!actor) continue;
      const matchMember = revocation.memberId !== undefined && actor.memberId === revocation.memberId;
      const matchToken = revocation.tokenHash !== undefined && actor.tokenHash === revocation.tokenHash;
      if (matchMember || matchToken) revokeSocket(ws, revocation.reason);
    }
  }

  function open(ws: Bun.ServerWebSocket<WsData>): void {
    activeSockets.add(ws);
    if (rootToken && ws.data.actor && !ws.data.actor.capability) {
      membersViewRev += 1;
      broadcastMembersView();
    }
  }

  function close(ws: Bun.ServerWebSocket<WsData>): void {
    activeSockets.delete(ws);
    if (rootToken && ws.data.actor && !ws.data.actor.capability) {
      membersViewRev += 1;
      broadcastMembersView();
    }
  }

  async function handleBatchPatch(ws: Bun.ServerWebSocket<WsData>, rawPatches: unknown): Promise<void> {
    if (!Array.isArray(rawPatches) || rawPatches.length === 0) {
      sendError(ws, 'Expected non-empty "patches" array for batch-patch');
      return;
    }
    const entries: BatchPatchEntry[] = [];
    for (const item of rawPatches) {
      if (!isRecord(item) || typeof item.doc !== "string" || !item.doc || !isJsonPatch(item.patch)) {
        sendError(ws, 'Each batch-patch entry requires { doc, patch }');
        return;
      }
      const expectedRev =
        typeof item.expectedRev === "number" && Number.isInteger(item.expectedRev) && item.expectedRev >= 1
          ? item.expectedRev
          : undefined;
      entries.push({ doc: item.doc, patch: item.patch, expectedRev });
    }
    try {
      if (ws.data.actor?.capability && !(await access.isCapabilityStillValid(ws.data.actor))) {
        revokeSocket(ws, "This access link is no longer valid.");
        return;
      }
      await access.patchDocuments(ws.data.actor, entries);
    } catch (error) {
      sendError(ws, error instanceof Error ? error.message : "Failed to apply batch patch");
    }
  }

  async function message(ws: Bun.ServerWebSocket<WsData>, raw: string | Buffer<ArrayBuffer>): Promise<void> {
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
    if (isRecord(parsed) && parsed.type === "batch-patch") {
      await handleBatchPatch(ws, parsed.patches);
      return;
    }

    if (!isRecord(parsed) || typeof parsed.type !== "string" || typeof parsed.doc !== "string" || !parsed.doc) {
      sendError(ws, 'Expected { type: "subscribe" | "unsubscribe" | "patch" | "batch-patch", doc }');
      return;
    }

    const { type, doc } = parsed;

    switch (type) {
      case "subscribe": {
        await enqueueSocket(ws, async () => {
          try {
            const target = parseDocTarget(doc);
            const alreadySub = isMembersDoc(target.name)
              ? ws.data.subscribedMembers
              : ws.data.sharedDocs.has(doc) || ws.data.projectedDocs.has(doc);
            const subCount = ws.data.sharedDocs.size + ws.data.projectedDocs.size + (ws.data.subscribedMembers ? 1 : 0);
            if (!alreadySub && subCount >= 64) { sendError(ws, "Too many subscriptions", doc); return; }
            if (isMembersDoc(target.name)) {
              if (!rootToken || !sealKey || !ws.data.actor || ws.data.actor.capability) return;
              const currentRev = membersViewRev;
              const projected = projectMembersForActor(await getMembersDoc(), ws.data.actor, rootToken, sealKey, getPresence());
              if (!activeSockets.has(ws)) return;
              ws.data.subscribedMembers = true;
              ws.data.lastMembersView = projected;
              if (clientHasCurrentRev(parsed, currentRev)) return;
              sendPatch(ws, MEMBERS_DOC, currentRev, [{ op: "replace", path: "", value: projected }]);
              return;
            }

            const projected = access.needsPerSocketProjection(doc);
            const revBefore = store.getRevision(target.name);
            let current = await access.readDocument(ws.data.actor, doc);
            if (!activeSockets.has(ws)) return;

            if (projected) {
              ws.data.projectedDocs.set(doc, { baseName: target.name, lastValue: current });
              sendPatch(ws, doc, store.getRevision(target.name), [{ op: "replace", path: "", value: current }]);
              return;
            }

            ws.data.sharedDocs.add(doc);
            ws.subscribe(topicFor(doc));
            let currentRev = store.getRevision(target.name);
            if (currentRev !== revBefore) {
              current = await access.readDocument(ws.data.actor, doc);
              if (!activeSockets.has(ws)) return;
              currentRev = store.getRevision(target.name);
            }
            if (clientHasCurrentRev(parsed, currentRev)) return;
            sendPatch(ws, doc, currentRev, [{ op: "replace", path: "", value: current }]);
          } catch (error) {
            sendError(ws, error instanceof Error ? error.message : "Failed to load document", doc);
          }
        });
        return;
      }

      case "unsubscribe": {
        await enqueueSocket(ws, () => {
          if (isMembersDoc(doc)) {
            ws.data.subscribedMembers = false;
            ws.data.lastMembersView = undefined;
          } else if (ws.data.projectedDocs.has(doc)) {
            ws.data.projectedDocs.delete(doc);
          } else {
            ws.data.sharedDocs.delete(doc);
            ws.unsubscribe(topicFor(doc));
          }
        });
        return;
      }

      case "patch": {
        if (!isJsonPatch(parsed.patch)) {
          sendError(ws, "Expected an RFC 6902 JSON Patch array", doc);
          return;
        }
        try {
          if (ws.data.actor?.capability && !(await access.isCapabilityStillValid(ws.data.actor))) {
            revokeSocket(ws, "This access link is no longer valid.");
            return;
          }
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
    store.subscribe((doc, patch, _value, rev) => {
      if (isMembersDoc(doc)) {
        membersViewRev += 1;
        broadcastMembersView();
        revalidateSubscriptionsOnRoleChange();
        return;
      }

      if (access.needsPerSocketProjection(doc)) {
        for (const ws of [...activeSockets]) {
          for (const [target, entry] of [...ws.data.projectedDocs]) {
            if (entry.baseName === doc) scheduleProjectedSync(ws, target, entry);
          }
        }
      } else {
        publish(topicFor(doc), JSON.stringify({ type: "patch", doc, rev, epoch: serverEpoch, patch }));
      }

      for (const depDoc of access.getGuardDependentDocs(doc)) {
        if (depDoc === doc || !access.needsPerSocketProjection(depDoc)) continue;
        for (const ws of [...activeSockets]) {
          for (const [target, entry] of [...ws.data.projectedDocs]) {
            if (entry.baseName === depDoc) scheduleProjectedSync(ws, target, entry);
          }
        }
      }

      if (access.rolesSource && doc === access.rolesSource.doc) revalidateSubscriptionsOnRoleChange();
      if (access.isCapabilityDoc(doc)) revalidateCapabilitySockets(doc);
    });
  }

  return {
    open,
    close,
    message,
    collectPresence: localPresence,
    broadcastMembersPresence: () => { membersViewRev += 1; broadcastMembersView(); },
    getMembersViewRev: () => membersViewRev,
    getServerEpoch: () => serverEpoch,
    closeRevokedSockets,
    closeAll,
    attachStore,
  };
}
