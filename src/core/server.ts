import type { HTMLBundle } from "bun";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ACTIVITY_DOC, createActivityLog } from "./activity.ts";
import {
  applyGroupAction,
  authorizeRead,
  authorizeWrite,
  buildAuthCookie,
  buildClearAuthCookie,
  createInitialMembersDoc,
  deriveSealKey,
  extractRequestToken,
  hashToken,
  MEMBERS_DOC,
  parseGroupAction,
  projectMembersForActor,
  resolveActor,
  type Actor,
  type DocPolicies,
  type GroupAction,
  type MembersDocument,
} from "./auth.ts";
import { parseDocRef } from "./client/dom-patch.ts";
import { diffJson, isRecord, VALID_DOC_NAME } from "./json-patch.ts";
import { handleMcpMessage } from "./mcp.ts";
import { renderDocumentsHtml, renderNotePage } from "./ssr.ts";
import {
  JsonDocumentStore,
  parseDocTarget,
  type DocumentValidator,
  type ViewDefinition,
} from "./store.ts";
import { createWsHub, type WsData } from "./ws-hub.ts";

export type { ActivityEntry } from "./activity.ts";

export interface AppServerOptions {
  html: HTMLBundle;
  port?: number;
  hostname?: string;
  development?: boolean;
  dataDir?: string;
  /** Optional seed directory copied into dataDir for missing *.json docs (excluding members.json). */
  seedDir?: string | null;
  views?: ViewDefinition[];
  validators?: Record<string, DocumentValidator>;
  docPolicies?: DocPolicies;
  /** Non-empty string enables link auth; null/empty/unset runs open. */
  rootToken?: string | null;
  maxAuthFailuresPerMinute?: number;
}

const DEFAULT_DATA_DIR = resolve(import.meta.dir, "../../data");
const UNAUTHENTICATED_NOTE =
  "This space is private. Open your personal sign-in link to enter.";

export function resolveRootToken(
  options: Pick<AppServerOptions, "rootToken"> = {},
): string | null {
  const raw =
    options.rootToken !== undefined
      ? options.rootToken
      : (process.env.ROOT_TOKEN ?? null);
  return raw && raw.trim() ? raw.trim() : null;
}

function isSecureRequest(req: Request): boolean {
  return (
    new URL(req.url).protocol === "https:" ||
    req.headers.get("x-forwarded-proto") === "https"
  );
}

function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}

function summarizeGroupAction(action: GroupAction): string {
  switch (action.kind) {
    case "invite":
      return `invite ${action.name.trim()}`;
    case "set-readonly":
      return `set-readonly ${action.targetId}`;
    case "clear-readonly":
      return `clear-readonly ${action.targetId}`;
    case "remove-member":
      return `remove-member ${action.targetId}`;
    case "replace-link":
      return `replace-link ${action.targetId}`;
    case "create-agent":
      return `create-agent ${action.label.trim()}`;
    case "revoke-agent":
      return `revoke-agent ${action.agentId}`;
  }
}

function seedMissingDocuments(seedDir: string, targetDir: string): void {
  if (!existsSync(seedDir)) return;
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(seedDir)) {
    if (!entry.endsWith(".json") || entry === `${MEMBERS_DOC}.json`) continue;
    const dest = join(targetDir, entry);
    if (!existsSync(dest)) {
      copyFileSync(join(seedDir, entry), dest);
    }
  }
}

export function createAppServer(options: AppServerOptions) {
  const development =
    options.development ?? process.env.NODE_ENV !== "production";
  const explicitDataDir = options.dataDir !== undefined;
  const dataDir =
    options.dataDir ??
    (process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : DEFAULT_DATA_DIR);
  const seedDir =
    options.seedDir !== undefined
      ? options.seedDir
      : !explicitDataDir && dataDir !== DEFAULT_DATA_DIR
        ? DEFAULT_DATA_DIR
        : null;
  if (seedDir && resolve(seedDir) !== resolve(dataDir)) {
    seedMissingDocuments(seedDir, dataDir);
  }
  const rootToken = resolveRootToken(options);
  const sealKey = rootToken ? deriveSealKey(rootToken) : null;
  const docPolicies = options.docPolicies;
  const maxAuthFailures = options.maxAuthFailuresPerMinute ?? 20;

  const activityLog = createActivityLog(dataDir);
  const views = [...(options.views ?? [])];
  if (!views.some((v) => v.name === ACTIVITY_DOC)) {
    views.push(activityLog.view);
  }

  const store = new JsonDocumentStore(dataDir, views, options.validators ?? {});
  const failedAuthByIp = new Map<string, { count: number; resetAt: number }>();
  let membersQueue: Promise<unknown> = Promise.resolve();

  function enqueueMembersOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = membersQueue.catch(() => undefined).then(fn);
    membersQueue = next;
    return next;
  }

  async function recordActivity(
    actor: Actor | null,
    doc: string,
    summary: string,
  ): Promise<void> {
    await activityLog.record(store, actor, doc, summary);
  }

  async function getMembersDoc(): Promise<MembersDocument> {
    try {
      return await store.get<MembersDocument>(MEMBERS_DOC);
    } catch {
      try {
        return await store.create<MembersDocument>(
          MEMBERS_DOC,
          createInitialMembersDoc(),
        );
      } catch {
        return await store.get<MembersDocument>(MEMBERS_DOC);
      }
    }
  }

  async function authenticateRequest(req: Request): Promise<Actor | null> {
    if (!rootToken) return null;
    const token = extractRequestToken(req);
    if (!token) return null;
    return resolveActor(token, await getMembersDoc(), rootToken);
  }

  function isRateLimited(ip: string): boolean {
    const now = Date.now();
    const entry = failedAuthByIp.get(ip);
    if (!entry || now >= entry.resetAt) return false;
    return entry.count >= maxAuthFailures;
  }

  function recordAuthFailure(ip: string): void {
    const now = Date.now();
    const entry = failedAuthByIp.get(ip);
    if (!entry || now >= entry.resetAt) {
      failedAuthByIp.set(ip, { count: 1, resetAt: now + 60_000 });
    } else {
      entry.count++;
    }
  }

  const wsHub = createWsHub({
    store,
    rootToken,
    sealKey,
    docPolicies,
    getMembersDoc,
    recordActivity,
  });

  async function renderPage(
    req: Request,
    srv: { url: URL },
    rootDoc: string,
  ): Promise<Response> {
    const actor = await authenticateRequest(req);
    if (rootToken && !actor) {
      return renderNotePage(UNAUTHENTICATED_NOTE, 401);
    }

    const membersDoc = rootToken ? await getMembersDoc() : null;
    if (rootToken && membersDoc && docPolicies) {
      try {
        authorizeRead(actor, membersDoc, rootDoc, docPolicies);
      } catch (error) {
        return renderNotePage(
          error instanceof Error ? error.message : "Access denied",
          403,
        );
      }
    }

    const [shellRes, docs] = await Promise.all([
      fetch(new URL("/_shell", srv.url)),
      store.getAll(),
    ]);

    if (rootDoc !== "workspace" && !(rootDoc in docs)) {
      return renderNotePage(`Page "${rootDoc}" not found.`, 404);
    }

    if (rootToken && sealKey && actor && membersDoc) {
      docs[MEMBERS_DOC] = projectMembersForActor(
        membersDoc,
        actor,
        rootToken,
        sealKey,
        wsHub.collectPresence(),
      );
      if (docPolicies) {
        for (const name of Object.keys(docs)) {
          try {
            authorizeRead(actor, membersDoc, name, docPolicies);
          } catch {
            delete docs[name];
          }
        }
      }
    } else {
      delete docs[MEMBERS_DOC];
    }

    for (const value of Object.values(docs)) {
      if (!isRecord(value)) continue;
      for (const field of Object.values(value)) {
        if (!Array.isArray(field)) continue;
        for (const item of field) {
          if (!isRecord(item) || typeof item.ref !== "string") continue;
          if (!item.ref.startsWith("doc://")) continue;
          const target = item.ref.slice("doc://".length);
          if (target.includes("?") && !(target in docs)) {
            const base = parseDocTarget(target).name;
            if (store.isParameterizedView(base)) {
              try {
                docs[target] = await store.get(target);
              } catch {
                // ignore invalid query ref
              }
            }
          } else {
            parseDocRef(item.ref);
          }
        }
      }
    }

    return renderDocumentsHtml(
      shellRes,
      docs,
      (name) =>
        name === MEMBERS_DOC
          ? wsHub.getMembersViewRev()
          : store.getRevision(name),
      rootDoc,
    );
  }

  const port =
    options.port !== undefined
      ? options.port
      : process.env.PORT
        ? Number(process.env.PORT)
        : undefined;
  const hostname = options.hostname ?? process.env.HOSTNAME;

  const server = Bun.serve({
    port,
    ...(hostname ? { hostname } : {}),
    development,
    routes: {
      "/_shell": options.html,
      "/health": {
        GET: () =>
          Response.json(
            {
              ok: true,
              auth: Boolean(rootToken),
              uptime: Math.floor(process.uptime()),
            },
            { headers: { "cache-control": "no-store" } },
          ),
      },
      "/auth/logout": {
        POST: (req) => {
          if (!isSameOrigin(req)) {
            return Response.json(
              { error: "Cross-origin request blocked" },
              { status: 403 },
            );
          }
          return Response.json(
            { ok: true },
            {
              headers: {
                "set-cookie": buildClearAuthCookie(isSecureRequest(req)),
                "cache-control": "no-store",
              },
            },
          );
        },
      },
      "/auth/action": {
        POST: async (req) => {
          if (!isSameOrigin(req)) {
            return Response.json(
              { error: "Cross-origin request blocked" },
              { status: 403 },
            );
          }
          if (!rootToken || !sealKey) {
            return Response.json(
              { error: "Auth is disabled (ROOT_TOKEN is not set)" },
              { status: 404 },
            );
          }

          const actor = await authenticateRequest(req);
          if (!actor) {
            return Response.json(
              { error: "Authentication required" },
              { status: 401 },
            );
          }

          let body: unknown;
          try {
            body = await req.json();
          } catch {
            return Response.json(
              { error: "Invalid JSON payload" },
              { status: 400 },
            );
          }

          const action = parseGroupAction(body);
          if (!action) {
            return Response.json(
              { error: "Invalid member action" },
              { status: 400 },
            );
          }

          try {
            const result = await enqueueMembersOp(async () => {
              const current = await getMembersDoc();
              const applied = applyGroupAction(actor, current, action, sealKey);
              const patch = diffJson(current, applied.next);
              if (patch.length > 0) {
                await store.patch(MEMBERS_DOC, patch);
              }
              if (applied.revokeSockets) {
                wsHub.closeRevokedSockets(applied.revokeSockets);
              }
              return applied;
            });

            await recordActivity(
              actor,
              MEMBERS_DOC,
              summarizeGroupAction(action),
            );

            return Response.json({
              ok: true,
              ...(result.id ? { id: result.id } : {}),
              ...(result.link ? { link: result.link } : {}),
            });
          } catch (error) {
            return Response.json(
              {
                error:
                  error instanceof Error
                    ? error.message
                    : "Action not permitted",
              },
              { status: 403 },
            );
          }
        },
      },
      "/auth/:token": {
        GET: async (req, srv) => {
          if (!rootToken) {
            return new Response(null, {
              status: 302,
              headers: { location: "/", "cache-control": "no-store" },
            });
          }

          const ip = srv.requestIP(req)?.address ?? "local";
          if (isRateLimited(ip)) {
            return renderNotePage(
              "Too many invalid sign-in attempts. Please wait a minute.",
              429,
            );
          }

          let token: string;
          try {
            token = decodeURIComponent(req.params.token);
          } catch {
            recordAuthFailure(ip);
            return renderNotePage(UNAUTHENTICATED_NOTE, 401);
          }
          const secure = isSecureRequest(req);
          const membersDoc = await getMembersDoc();
          const actor = resolveActor(token, membersDoc, rootToken);

          if (actor) {
            return new Response(null, {
              status: 302,
              headers: {
                location: "/",
                "set-cookie": buildAuthCookie(token, secure),
                "cache-control": "no-store",
              },
            });
          }

          const tokenHash = hashToken(token);
          const revokedReason = await enqueueMembersOp(async () => {
            const latest = await getMembersDoc();
            const reason = latest.revokedNotes[tokenHash];
            if (reason === undefined) return null;
            await store.patch(MEMBERS_DOC, [
              { op: "remove", path: `/revokedNotes/${tokenHash}` },
            ]);
            return reason;
          });

          if (revokedReason !== null) {
            return renderNotePage(revokedReason, 410, {
              "set-cookie": buildClearAuthCookie(secure),
            });
          }

          recordAuthFailure(ip);
          return renderNotePage(UNAUTHENTICATED_NOTE, 401, {
            "set-cookie": buildClearAuthCookie(secure),
          });
        },
      },
      "/": async (req, srv) => renderPage(req, srv, "workspace"),
      "/p/:page": async (req, srv) => {
        const page = req.params.page;
        if (!VALID_DOC_NAME.test(page) || page === MEMBERS_DOC) {
          return renderNotePage("Page not found.", 404);
        }
        return renderPage(req, srv, page);
      },
      "/mcp": {
        POST: async (req) => {
          const actor = await authenticateRequest(req);
          if (rootToken && !actor) {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32001, message: "Authentication required" },
              },
              { status: 401 },
            );
          }

          let payload: unknown;
          try {
            payload = await req.json();
          } catch {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: "Parse error" },
              },
              { status: 400 },
            );
          }

          const response = await handleMcpMessage(payload, {
            store,
            readDocument: async (doc) => {
              const base = parseDocTarget(doc).name;
              if (base === MEMBERS_DOC) {
                if (!rootToken || !sealKey || !actor) {
                  return { authEnabled: false };
                }
                return projectMembersForActor(
                  await getMembersDoc(),
                  actor,
                  rootToken,
                  sealKey,
                  wsHub.collectPresence(),
                );
              }
              if (rootToken && docPolicies) {
                authorizeRead(actor, await getMembersDoc(), base, docPolicies);
              }
              return store.get(doc);
            },
            createDocument: async (doc, data) => {
              if (rootToken) {
                authorizeWrite(
                  actor,
                  await getMembersDoc(),
                  { kind: "doc-create", doc },
                  docPolicies,
                );
              } else if (doc === MEMBERS_DOC) {
                throw new Error("Set ROOT_TOKEN to enable member management");
              }
              const created = await store.create(doc, data);
              await recordActivity(actor, doc, `created ${doc}`);
              return created;
            },
            patchDocument: async (doc, patch) => {
              if (rootToken) {
                authorizeWrite(
                  actor,
                  await getMembersDoc(),
                  { kind: "doc-patch", doc, patch },
                  docPolicies,
                );
              } else if (doc === MEMBERS_DOC) {
                throw new Error("Set ROOT_TOKEN to enable member management");
              }
              const updated = await store.patch(doc, patch);
              await recordActivity(
                actor,
                doc,
                `patched ${doc} (${patch.length} op${patch.length === 1 ? "" : "s"})`,
              );
              return updated;
            },
          });
          if (response === null) {
            return new Response(null, { status: 202 });
          }
          return Response.json(response);
        },
        GET: () => new Response("Method Not Allowed", { status: 405 }),
        DELETE: () => new Response(null, { status: 204 }),
      },
      "/ws": async (req, srv) => {
        if (!isSameOrigin(req)) {
          return new Response("Cross-origin WebSocket blocked", {
            status: 403,
          });
        }
        const actor = await authenticateRequest(req);
        if (rootToken && !actor) {
          return new Response("Authentication required", { status: 401 });
        }
        if (
          srv.upgrade(req, {
            data: {
              actor,
              subscribedMembers: false,
              queryViews: new Map(),
            },
          })
        ) {
          return undefined;
        }
        return new Response("Expected WebSocket upgrade", { status: 426 });
      },
    },
    websocket: {
      data: {} as WsData,
      sendPings: true,
      open(ws) {
        wsHub.open(ws);
      },
      close(ws) {
        wsHub.close(ws);
      },
      async message(ws, raw) {
        await wsHub.message(ws, raw);
      },
    },
  });

  wsHub.attachStore((topic, data) => server.publish(topic, data));

  return server;
}
