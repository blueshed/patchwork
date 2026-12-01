import {
  authorizeRead,
  authorizeWrite,
  hashesEqual,
  MEMBERS_DOC,
  projectMembersForActor,
  type Actor,
  type DocPolicies,
  type MembersDocument,
  type PresenceSnapshot,
} from "./auth.ts";
import { diffJson, isJsonPatch, isRecord } from "./json-patch.ts";
import { parseDocTarget, type JsonDocumentStore } from "./store.ts";

export interface WsData {
  actor: Actor | null;
  subscribedMembers: boolean;
  lastMembersView?: Record<string, unknown>;
  queryViews: Map<string, { baseName: string; lastValue?: unknown }>;
}

export interface WsHubOptions {
  store: JsonDocumentStore;
  rootToken: string | null;
  sealKey: Buffer | null;
  docPolicies?: DocPolicies;
  getMembersDoc: () => Promise<MembersDocument>;
  recordActivity: (
    actor: Actor | null,
    doc: string,
    summary: string,
  ) => Promise<void>;
}

function topicFor(doc: string): string {
  return `doc:${doc}`;
}

function sendError(
  ws: Bun.ServerWebSocket<WsData>,
  error: string,
  doc?: string,
): void {
  ws.send(
    JSON.stringify(
      doc !== undefined
        ? { type: "error", doc, error }
        : { type: "error", error },
    ),
  );
}

export function createWsHub(options: WsHubOptions) {
  const {
    store,
    rootToken,
    sealKey,
    docPolicies,
    getMembersDoc,
    recordActivity,
  } = options;

  const activeSockets = new Set<Bun.ServerWebSocket<WsData>>();
  let membersViewRev = 0;

  function collectPresence(): PresenceSnapshot {
    const memberSessions = new Map<string, number>();
    const agentSessions = new Map<string, number>();
    for (const ws of activeSockets) {
      const actor = ws.data.actor;
      if (!actor) continue;
      if (actor.isAgent && actor.agentId) {
        agentSessions.set(
          actor.agentId,
          (agentSessions.get(actor.agentId) ?? 0) + 1,
        );
      } else {
        memberSessions.set(
          actor.memberId,
          (memberSessions.get(actor.memberId) ?? 0) + 1,
        );
      }
    }
    return { memberSessions, agentSessions };
  }

  async function broadcastMembersView(
    membersDoc?: MembersDocument,
  ): Promise<void> {
    if (!rootToken || !sealKey) return;
    const doc = membersDoc ?? (await getMembersDoc());
    const presence = collectPresence();
    const rev = membersViewRev;
    for (const ws of [...activeSockets]) {
      const actor = ws.data.actor;
      if (!ws.data.subscribedMembers || !actor) continue;
      const stillActive =
        (actor.isBdfl && !actor.isAgent) ||
        doc.members.some(
          (m) => m.tokenHash && hashesEqual(m.tokenHash, actor.tokenHash),
        ) ||
        doc.agents.some((a) => hashesEqual(a.tokenHash, actor.tokenHash));
      if (!stillActive) continue;
      const nextView = projectMembersForActor(
        doc,
        actor,
        rootToken,
        sealKey,
        presence,
      );
      const delta = ws.data.lastMembersView
        ? diffJson(ws.data.lastMembersView, nextView)
        : [{ op: "replace" as const, path: "", value: nextView }];
      ws.data.lastMembersView = nextView;
      if (delta.length > 0 && activeSockets.has(ws)) {
        ws.send(
          JSON.stringify({
            type: "patch",
            doc: MEMBERS_DOC,
            rev,
            patch: delta,
          }),
        );
      }
    }
  }

  function closeRevokedSockets(revocation: {
    memberId?: string;
    tokenHash?: string;
    reason: string;
  }): void {
    for (const ws of [...activeSockets]) {
      const actor = ws.data.actor;
      if (!actor) continue;
      const matchMember =
        revocation.memberId !== undefined &&
        actor.memberId === revocation.memberId;
      const matchToken =
        revocation.tokenHash !== undefined &&
        actor.tokenHash === revocation.tokenHash;
      if (!matchMember && !matchToken) continue;

      ws.send(JSON.stringify({ type: "revoked", reason: revocation.reason }));
      ws.close(4001, revocation.reason.slice(0, 120));
      activeSockets.delete(ws);
    }
  }

  function open(ws: Bun.ServerWebSocket<WsData>): void {
    activeSockets.add(ws);
    if (rootToken && ws.data.actor) {
      membersViewRev += 1;
      void broadcastMembersView();
    }
  }

  function close(ws: Bun.ServerWebSocket<WsData>): void {
    activeSockets.delete(ws);
    if (rootToken && ws.data.actor) {
      membersViewRev += 1;
      void broadcastMembersView();
    }
  }

  async function message(
    ws: Bun.ServerWebSocket<WsData>,
    raw: string | Buffer<ArrayBuffer>,
  ): Promise<void> {
    const text =
      typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");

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

    if (
      !isRecord(parsed) ||
      typeof parsed.type !== "string" ||
      typeof parsed.doc !== "string" ||
      !parsed.doc
    ) {
      sendError(
        ws,
        'Expected { type: "subscribe" | "unsubscribe" | "patch", doc }',
      );
      return;
    }

    const { type, doc } = parsed;

    switch (type) {
      case "subscribe": {
        try {
          const target = parseDocTarget(doc);
          if (target.name === MEMBERS_DOC) {
            if (!rootToken || !sealKey || !ws.data.actor) {
              return;
            }
            const membersDoc = await getMembersDoc();
            const currentRev = membersViewRev;
            const projected = projectMembersForActor(
              membersDoc,
              ws.data.actor,
              rootToken,
              sealKey,
              collectPresence(),
            );
            ws.data.subscribedMembers = true;
            ws.data.lastMembersView = projected;
            if (typeof parsed.rev === "number" && parsed.rev === currentRev) {
              return;
            }
            ws.send(
              JSON.stringify({
                type: "patch",
                doc: MEMBERS_DOC,
                rev: currentRev,
                patch: [{ op: "replace", path: "", value: projected }],
              }),
            );
            return;
          }

          if (rootToken && docPolicies) {
            authorizeRead(
              ws.data.actor,
              await getMembersDoc(),
              target.name,
              docPolicies,
            );
          }

          if (store.isParameterizedView(target.name)) {
            const current = await store.get(doc);
            const currentRev = store.getRevision(target.name);
            ws.data.queryViews.set(doc, {
              baseName: target.name,
              lastValue: current,
            });
            if (typeof parsed.rev === "number" && parsed.rev === currentRev) {
              return;
            }
            ws.send(
              JSON.stringify({
                type: "patch",
                doc,
                rev: currentRev,
                patch: [{ op: "replace", path: "", value: current }],
              }),
            );
            return;
          }

          const current = await store.get(doc);
          const currentRev = store.getRevision(doc);
          ws.subscribe(topicFor(doc));
          if (typeof parsed.rev === "number" && parsed.rev === currentRev) {
            return;
          }
          ws.send(
            JSON.stringify({
              type: "patch",
              doc,
              rev: currentRev,
              patch: [{ op: "replace", path: "", value: current }],
            }),
          );
        } catch (error) {
          sendError(
            ws,
            error instanceof Error ? error.message : "Failed to load document",
            doc,
          );
        }
        return;
      }

      case "unsubscribe": {
        if (doc === MEMBERS_DOC) {
          ws.data.subscribedMembers = false;
          ws.data.lastMembersView = undefined;
        } else if (ws.data.queryViews.has(doc)) {
          ws.data.queryViews.delete(doc);
        } else {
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
          if (rootToken) {
            authorizeWrite(
              ws.data.actor,
              await getMembersDoc(),
              { kind: "doc-patch", doc, patch: parsed.patch },
              docPolicies,
            );
          } else if (doc === MEMBERS_DOC) {
            throw new Error("Set ROOT_TOKEN to enable member management");
          }
          await store.patch(doc, parsed.patch);
          await recordActivity(
            ws.data.actor,
            doc,
            `patched ${doc} (${parsed.patch.length} op${parsed.patch.length === 1 ? "" : "s"})`,
          );
        } catch (error) {
          sendError(
            ws,
            error instanceof Error
              ? error.message
              : "Failed to apply JSON Patch",
            doc,
          );
        }
        return;
      }

      default: {
        sendError(ws, `Unknown message type "${type}"`, doc);
      }
    }
  }

  function attachStore(publish: (topic: string, data: string) => void): void {
    store.subscribe((doc, patch, value, rev) => {
      if (doc === MEMBERS_DOC) {
        membersViewRev += 1;
        void broadcastMembersView(value as MembersDocument);
        return;
      }

      if (store.isParameterizedView(doc)) {
        for (const ws of [...activeSockets]) {
          for (const [target, entry] of ws.data.queryViews) {
            if (entry.baseName !== doc) continue;
            void store
              .get(target)
              .then((nextVal) => {
                const delta =
                  entry.lastValue !== undefined
                    ? diffJson(entry.lastValue, nextVal)
                    : [{ op: "replace" as const, path: "", value: nextVal }];
                entry.lastValue = nextVal;
                if (delta.length > 0 && activeSockets.has(ws)) {
                  ws.send(
                    JSON.stringify({
                      type: "patch",
                      doc: target,
                      rev,
                      patch: delta,
                    }),
                  );
                }
              })
              .catch(() => undefined);
          }
        }
        return;
      }

      publish(topicFor(doc), JSON.stringify({ type: "patch", doc, rev, patch }));
    });
  }

  return {
    open,
    close,
    message,
    collectPresence,
    getMembersViewRev: () => membersViewRev,
    closeRevokedSockets,
    attachStore,
  };
}
