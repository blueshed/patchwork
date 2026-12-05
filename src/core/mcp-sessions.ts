import { randomUUID } from "node:crypto";
import type { Actor, MembersDocument } from "./auth.ts";
import type { DocAccess } from "./doc-access.ts";
import { isRecord } from "./json-patch.ts";
import type { McpExtensionOptions } from "./mcp-ext.ts";
import { handleMcpMessage } from "./mcp.ts";
import { collectPresence, type PresenceSnapshot } from "./presence.ts";
import { isSameOrigin, readJsonWithLimit, resolveEffectiveOrigin, type ProxyConfig } from "./proxy.ts";
import type { DocumentSchemas } from "./schema.ts";
import { parseDocTarget, type JsonDocumentStore } from "./store.ts";

export interface McpSessionManagerOptions {
  store: JsonDocumentStore;
  rootToken: string | null;
  getMembersDoc: () => Promise<MembersDocument>;
  access: DocAccess;
  onPresenceChange: () => void;
}

const MAX_MCP_SESSIONS = 256;
const MCP_SESSION_TTL_MS = 30 * 60 * 1000;

interface McpSession {
  id: string;
  actor: Actor | null;
  subscriptions: Set<string>;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  keepalive: ReturnType<typeof setInterval> | null;
  lastSeen: number;
}

const encoder = new TextEncoder();

function encodeSseEvent(payload: unknown): Uint8Array {
  return encoder.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
}

export function createMcpSessionManager(options: McpSessionManagerOptions) {
  const { store, rootToken, getMembersDoc, access, onPresenceChange } = options;
  const sessions = new Map<string, McpSession>();

  function actorsMatch(expected: Actor | null, actual: Actor | null): boolean {
    if (!expected && !actual) return true;
    if (!expected || !actual) return false;
    return expected.tokenHash === actual.tokenHash && expected.memberId === actual.memberId;
  }

  function closeStream(session: McpSession, notify: boolean): void {
    const wasOpen = session.controller !== null;
    if (session.keepalive) {
      clearInterval(session.keepalive);
      session.keepalive = null;
    }
    const ctrl = session.controller;
    session.controller = null;
    if (ctrl) {
      try {
        ctrl.close();
      } catch {
        // Stream may already be closed
      }
    }
    if (wasOpen && notify) onPresenceChange();
  }

  function pruneSessions(now = Date.now()): void {
    for (const [id, s] of sessions) {
      if (!s.controller && now - s.lastSeen >= MCP_SESSION_TTL_MS) sessions.delete(id);
    }
    while (sessions.size >= MAX_MCP_SESSIONS) {
      let oldestId: string | null = null;
      let oldestTime = Infinity;
      for (const [id, s] of sessions) {
        if (!s.controller && s.lastSeen < oldestTime) { oldestTime = s.lastSeen; oldestId = id; }
      }
      if (!oldestId) break;
      sessions.delete(oldestId);
    }
  }

  function createSession(actor: Actor | null): string {
    pruneSessions();
    const id = randomUUID();
    sessions.set(id, { id, actor, subscriptions: new Set(), controller: null, keepalive: null, lastSeen: Date.now() });
    return id;
  }

  function getSession(id: string | null, actor: Actor | null): McpSession | null {
    if (!id) return null;
    const session = sessions.get(id);
    if (!session) return null;
    if (!session.controller && Date.now() - session.lastSeen >= MCP_SESSION_TTL_MS) {
      sessions.delete(id);
      return null;
    }
    if (!actorsMatch(session.actor, actor)) return null;
    session.lastSeen = Date.now();
    return session;
  }

  function deleteSession(id: string | null, actor: Actor | null): boolean {
    const session = getSession(id, actor);
    if (!session) return false;
    sessions.delete(session.id);
    closeStream(session, true);
    return true;
  }

  async function subscribe(sessionId: string, uri: string, actor: Actor | null): Promise<void> {
    const session = getSession(sessionId, actor);
    if (!session) throw new Error("Active MCP session required for resources/subscribe (missing or invalid Mcp-Session-Id)");
    if (!uri.startsWith("doc://")) throw new Error(`Unsupported resource URI "${uri}"`);
    const target = uri.slice("doc://".length);
    const [membersDoc, roles] = await Promise.all([
      rootToken ? getMembersDoc() : Promise.resolve(null),
      access.resolveRoles(actor),
    ]);
    access.assertCanRead(actor, target, membersDoc, roles);
    session.subscriptions.add(uri);
  }

  function unsubscribe(sessionId: string, uri: string, actor: Actor | null): void {
    const session = getSession(sessionId, actor);
    if (!session) return;
    session.subscriptions.delete(uri);
  }

  function openSseStream(sessionId: string | null, req: Request, actor: Actor | null): Response {
    const session = getSession(sessionId, actor);
    if (!session) {
      return new Response("Unknown or unauthorized MCP session", { status: 404 });
    }
    closeStream(session, false);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        session.controller = controller;
        controller.enqueue(encoder.encode(": connected\n\n"));
        session.keepalive = setInterval(() => {
          if (!session.controller) return;
          try {
            session.controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            closeStream(session, true);
          }
        }, 25_000);
        session.keepalive.unref?.();
        req.signal.addEventListener("abort", () => closeStream(session, true), { once: true });
        onPresenceChange();
      },
      cancel() {
        closeStream(session, true);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "mcp-session-id": session.id,
      },
    });
  }

  async function notifyChange(changedDoc: string): Promise<void> {
    if (access.isCapabilityDoc(changedDoc)) {
      for (const [id, session] of [...sessions]) {
        if (session.actor?.capability?.doc !== changedDoc) continue;
        if (!(await access.isCapabilityStillValid(session.actor))) {
          sessions.delete(id);
          closeStream(session, true);
        }
      }
    }
    const guardDeps = new Set(access.getGuardDependentDocs(changedDoc));
    const active = [...sessions.values()].filter((s) => s.controller && s.subscriptions.size > 0);
    if (active.length === 0) return;

    const membersDoc = rootToken ? await getMembersDoc().catch(() => null) : null;
    for (const session of active) {
      if (!session.controller) continue;
      const roles = await access.resolveRoles(session.actor);
      for (const uri of [...session.subscriptions]) {
        const target = uri.slice("doc://".length);
        const base = parseDocTarget(target).name;
        if (base !== changedDoc && !guardDeps.has(base)) continue;
        if (!access.canRead(session.actor, target, membersDoc, roles)) {
          session.subscriptions.delete(uri);
          continue;
        }
        try {
          session.controller.enqueue(
            encodeSseEvent({
              jsonrpc: "2.0",
              method: "notifications/resources/updated",
              params: { uri },
            }),
          );
        } catch {
          closeStream(session, true);
          break;
        }
      }
    }
  }

  function attachStore(): void {
    store.subscribe((doc) => {
      void notifyChange(doc);
    });
  }

  function closeRevokedSessions(filter: { memberId?: string; tokenHash?: string; reason: string }): void {
    let changed = false;
    for (const [id, session] of [...sessions]) {
      const a = session.actor;
      if (!a) continue;
      const matches =
        (filter.tokenHash && a.tokenHash === filter.tokenHash) ||
        (filter.memberId && a.memberId === filter.memberId);
      if (!matches) continue;
      sessions.delete(id);
      const wasOpen = session.controller !== null;
      closeStream(session, false);
      if (wasOpen) changed = true;
    }
    if (changed) onPresenceChange();
  }

  function getPresence(): PresenceSnapshot {
    const liveActors: Array<Actor | null> = [];
    for (const session of sessions.values()) {
      if (session.controller) liveActors.push(session.actor);
    }
    return collectPresence(liveActors);
  }

  function stop(): void {
    for (const session of [...sessions.values()]) {
      closeStream(session, false);
    }
    sessions.clear();
  }

  return {
    createSession,
    getSession,
    deleteSession,
    subscribe,
    unsubscribe,
    openSseStream,
    attachStore,
    closeRevokedSessions,
    collectPresence: getPresence,
    stop,
  };
}

export type McpSessionManager = ReturnType<typeof createMcpSessionManager>;

export interface McpRouteDeps<TSrv> {
  store: JsonDocumentStore;
  schemas?: DocumentSchemas;
  mcpExt?: McpExtensionOptions;
  rootToken: string | null;
  access: DocAccess;
  sessions: McpSessionManager;
  proxyConfig?: ProxyConfig;
  authWithLimit: (
    req: Request,
    srv: TSrv,
    requireAuth: boolean,
  ) => Promise<{ limited: true; actor: null } | { limited: false; actor: Actor | null }>;
}

export function createMcpRoutes<TSrv>(deps: McpRouteDeps<TSrv>) {
  const { store, schemas, mcpExt, rootToken, access, sessions, proxyConfig, authWithLimit } = deps;
  return {
    POST: async (req: Request, srv: TSrv): Promise<Response> => {
      if (!isSameOrigin(req, proxyConfig)) {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32003, message: "Cross-origin requests are not allowed" } },
          { status: 403 },
        );
      }
      const mediaType = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Content-Type must be application/json" } },
          { status: 415 },
        );
      }
      const auth = await authWithLimit(req, srv, Boolean(rootToken));
      if (auth.limited) {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32029, message: "Too many invalid authentication attempts" } },
          { status: 429 },
        );
      }
      if (rootToken && !auth.actor) {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Authentication required" } },
          { status: 401 },
        );
      }
      const parsed = await readJsonWithLimit(req);
      if (!parsed.ok) {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: parsed.status === 413 ? -32013 : -32700, message: parsed.message } },
          { status: parsed.status },
        );
      }
      const payload = parsed.data;
      const reqSessionId = req.headers.get("mcp-session-id");
      const isInit = isRecord(payload) && payload.method === "initialize";
      if (!isInit && reqSessionId && !sessions.getSession(reqSessionId, auth.actor)) {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32004, message: "Unknown or expired MCP session" } },
          { status: 404 },
        );
      }
      const sessionId =
        isInit && !sessions.getSession(reqSessionId, auth.actor)
          ? sessions.createSession(auth.actor)
          : reqSessionId;
      const roles = await access.resolveRoles(auth.actor);
      const response = await handleMcpMessage(payload, {
        store,
        schemas,
        actor: auth.actor,
        roles,
        hasAuth: Boolean(rootToken || auth.actor?.capability),
        origin: resolveEffectiveOrigin(req, proxyConfig),
        mcpExt,
        listDocuments: () => access.listReadableDocs(auth.actor),
        readDocument: (doc) => access.readDocument(auth.actor, doc),
        createDocument: (doc, data) => access.createDocument(auth.actor, doc, data),
        patchDocument: (doc, patch, opts) => access.patchDocument(auth.actor, doc, patch, opts),
        patchDocuments: (entries, opts) => access.patchDocuments(auth.actor, entries, opts),
        subscribeResource: sessionId ? (uri) => sessions.subscribe(sessionId, uri, auth.actor) : undefined,
        unsubscribeResource: sessionId ? (uri) => sessions.unsubscribe(sessionId, uri, auth.actor) : undefined,
      });
      const headers = sessionId ? { "mcp-session-id": sessionId } : undefined;
      return response === null ? new Response(null, { status: 202, headers }) : Response.json(response, { headers });
    },
    GET: async (req: Request, srv: TSrv): Promise<Response> => {
      if (!isSameOrigin(req, proxyConfig)) {
        return new Response("Cross-origin requests are not allowed", { status: 403 });
      }
      const auth = await authWithLimit(req, srv, Boolean(rootToken));
      if (auth.limited) return new Response("Too many invalid authentication attempts", { status: 429 });
      if (rootToken && !auth.actor) return new Response("Authentication required", { status: 401 });
      const sid = req.headers.get("mcp-session-id") ?? new URL(req.url).searchParams.get("sessionId");
      return sessions.openSseStream(sid, req, auth.actor);
    },
    DELETE: async (req: Request, srv: TSrv): Promise<Response> => {
      if (!isSameOrigin(req, proxyConfig)) {
        return new Response("Cross-origin requests are not allowed", { status: 403 });
      }
      const auth = await authWithLimit(req, srv, Boolean(rootToken));
      if (auth.limited) return new Response("Too many invalid authentication attempts", { status: 429 });
      if (rootToken && !auth.actor) return new Response("Authentication required", { status: 401 });
      sessions.deleteSession(req.headers.get("mcp-session-id"), auth.actor);
      return new Response(null, { status: 204 });
    },
  };
}
