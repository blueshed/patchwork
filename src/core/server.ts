import type { HTMLBundle } from "bun";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DocPolicies, RolesSource } from "./access.ts";
import { ACTIVITY_DOC, createActivityLog, type ActivityEntry } from "./activity.ts";
import {
  createInitialMembersDoc,
  extractRequestToken,
  isMembersDoc,
  MEMBERS_DOC,
  resolveSealKey,
  type Actor,
  type MembersDocument,
  type PresenceSnapshot,
} from "./auth.ts";
import { createAuthRoutes, UNAUTHENTICATED_NOTE } from "./auth-routes.ts";
import { parseDocRef } from "./client/dom-patch.ts";
import {
  createCollectionView,
  validateCollectionViews,
  type CollectionViewDefinition,
} from "./collection-views.ts";
import { createDocAccess, extractCapabilityCode } from "./doc-access.ts";
import { isRecord, VALID_DOC_NAME } from "./json-patch.ts";
import { createMcpRoutes, createMcpSessionManager } from "./mcp-sessions.ts";
import {
  assertProductionAuthConfig,
  createShellLoader,
  registerServerDrain,
  type HtmlShellSource,
} from "./ops.ts";
import { mergePresence } from "./presence.ts";
import {
  isSameOrigin,
  isSecureRequest,
  resolveClientIp,
  resolvePublicOrigin,
  resolveTrustProxy,
  withSecurityHeaders,
  type ProxyConfig,
} from "./proxy.ts";
import { createRateLimiter } from "./rate-limit.ts";
import {
  policiesFromSchemas,
  validateSchemas,
  validatorFromSchema,
  type DocumentSchemas,
} from "./schema.ts";
import { renderDocumentsHtml, renderNotePage } from "./ssr.ts";
import {
  JsonDocumentStore,
  parseDocTarget,
  type DocumentValidator,
  type ViewDefinition,
} from "./store.ts";
import { createWsHub, type ProjectedEntry, type WsData } from "./ws-hub.ts";

export type { ActivityEntry } from "./activity.ts";

export interface AppServerOptions {
  html: HtmlShellSource;
  port?: number;
  hostname?: string;
  development?: boolean;
  dataDir?: string;
  /** Optional seed directory copied into dataDir for missing *.json docs (excluding members.json). */
  seedDir?: string | null;
  views?: ViewDefinition[];
  /** Declarative collection views & rollups that inherit source schema access rules. */
  collectionViews?: CollectionViewDefinition[];
  schemas?: DocumentSchemas;
  validators?: Record<string, DocumentValidator>;
  docPolicies?: DocPolicies;
  /** Optional document/collection providing live role assignments for `{ role }` rules. */
  rolesSource?: RolesSource;
  /** Non-empty string enables link auth; null/empty/unset runs open (blocked in prod unless allowOpenInProduction). */
  rootToken?: string | null;
  /** Independent key for sealing invite/agent links (falls back to SEAL_KEY env, then ROOT_TOKEN). */
  sealKey?: string | Buffer | null;
  /** Permit running without ROOT_TOKEN when NODE_ENV=production (or set PATCHWORK_ALLOW_OPEN=1). */
  allowOpenInProduction?: boolean;
  /** Trust X-Forwarded-* headers from a reverse proxy (or set TRUST_PROXY=1). */
  trustProxy?: boolean;
  /** Canonical public origin e.g. https://app.example.com (or set PUBLIC_ORIGIN). */
  publicOrigin?: string | null;
  maxAuthFailuresPerMinute?: number;
  maxRateLimitEntries?: number;
  revokedNoteTtlMs?: number;
  wsMaxPayloadLength?: number;
  wsIdleTimeout?: number;
}

export function resolveRootToken(
  options: Pick<AppServerOptions, "rootToken"> = {},
): string | null {
  const raw = options.rootToken !== undefined ? options.rootToken : (process.env.ROOT_TOKEN ?? null);
  return raw && raw.trim() ? raw.trim() : null;
}

function seedMissingDocuments(seedDir: string, targetDir: string): void {
  if (!existsSync(seedDir)) return;
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(seedDir)) {
    if (!entry.endsWith(".json") || isMembersDoc(entry.slice(0, -5))) continue;
    const dest = join(targetDir, entry);
    if (!existsSync(dest)) copyFileSync(join(seedDir, entry), dest);
  }
}

export function createAppServer(options: AppServerOptions) {
  const development = options.development ?? process.env.NODE_ENV !== "production";
  const defaultDataDir = resolve(process.cwd(), "data");
  const explicitDataDir = options.dataDir !== undefined;
  const dataDir =
    options.dataDir ?? (process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : defaultDataDir);
  const seedDir =
    options.seedDir !== undefined
      ? options.seedDir
      : !explicitDataDir && dataDir !== defaultDataDir
        ? defaultDataDir
        : null;
  if (seedDir && resolve(seedDir) !== resolve(dataDir)) seedMissingDocuments(seedDir, dataDir);

  const rootToken = resolveRootToken(options);
  assertProductionAuthConfig({ rootToken, allowOpenInProduction: options.allowOpenInProduction });
  const sealKey = resolveSealKey({ sealKey: options.sealKey, rootToken });
  const proxyConfig: ProxyConfig = {
    trustProxy: resolveTrustProxy(options.trustProxy),
    publicOrigin: resolvePublicOrigin(options.publicOrigin),
  };

  const schemas = options.schemas;
  if (schemas) validateSchemas(schemas, options.rolesSource);
  if (options.collectionViews?.length) validateCollectionViews(options.collectionViews, schemas);
  const docPolicies = schemas ? policiesFromSchemas(schemas, options.docPolicies) : options.docPolicies;
  const rateLimiter = createRateLimiter(
    options.maxAuthFailuresPerMinute ?? 20,
    60_000,
    options.maxRateLimitEntries,
  );
  const shellLoader = createShellLoader(options.html, development);
  let canViewActivity = (_entry: ActivityEntry, _actor: Actor | null, _roles?: ReadonlySet<string>) => true;
  const activityLog = createActivityLog(dataDir, { canViewEntry: (e, a, r) => canViewActivity(e, a, r) });
  const views = [
    ...(options.views ?? []),
    ...(options.collectionViews ?? []).map((cv) => createCollectionView(cv, schemas)),
  ];
  if (!views.some((v) => v.name === ACTIVITY_DOC)) views.push(activityLog.view);

  const validators: Record<string, DocumentValidator> = {};
  if (schemas) {
    for (const [name, schema] of Object.entries(schemas)) validators[name] = validatorFromSchema(name, schema);
  }
  if (options.validators) Object.assign(validators, options.validators);

  const store = new JsonDocumentStore(dataDir, views, validators);
  let membersQueue: Promise<unknown> = Promise.resolve();
  const enqueueMembersOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = membersQueue.catch(() => undefined).then(fn);
    membersQueue = next;
    return next;
  };
  const recordActivity = (actor: Actor | null, doc: string, summary: string) =>
    activityLog.record(store, actor, doc, summary);

  async function getMembersDoc(): Promise<MembersDocument> {
    try {
      return await store.get<MembersDocument>(MEMBERS_DOC);
    } catch {
      try {
        return await store.create<MembersDocument>(MEMBERS_DOC, createInitialMembersDoc());
      } catch {
        return await store.get<MembersDocument>(MEMBERS_DOC);
      }
    }
  }

  let getPresence: () => PresenceSnapshot = () => ({
    memberSessions: new Map(),
    agentSessions: new Map(),
  });

  const docAccess = createDocAccess({
    store,
    rootToken,
    sealKey,
    docPolicies,
    schemas,
    rolesSource: options.rolesSource,
    getMembersDoc,
    collectPresence: () => getPresence(),
    recordActivity,
  });

  canViewActivity = (entry, actor, roles) => Boolean(actor && (isMembersDoc(entry.doc) ? actor.isBdfl && !actor.isAgent : docAccess.canRead(actor, entry.doc, null, roles)));
  const wsHub = createWsHub({ store, rootToken, sealKey, getMembersDoc, access: docAccess, getPresence: () => getPresence() });
  const mcpSessions = createMcpSessionManager({
    store,
    rootToken,
    getMembersDoc,
    access: docAccess,
    onPresenceChange: () => wsHub.broadcastMembersPresence(),
  });
  getPresence = () => mergePresence(wsHub.collectPresence(), mcpSessions.collectPresence());

  const authRoutes = createAuthRoutes({
    rootToken,
    sealKey,
    store,
    rateLimiter,
    proxyConfig,
    revokedNoteTtlMs: options.revokedNoteTtlMs,
    getMembersDoc,
    authenticateRequest: docAccess.authenticateRequest,
    enqueueMembersOp,
    closeRevokedSockets: (revoked) => {
      wsHub.closeRevokedSockets(revoked);
      mcpSessions.closeRevokedSessions(revoked);
    },
    recordActivity,
  });

  type IpSource = { requestIP(r: Request): { address: string } | null };
  const clientIp = (req: Request, srv: IpSource) =>
    resolveClientIp(req, srv.requestIP(req)?.address, proxyConfig);

  async function authWithLimit(
    req: Request,
    srv: IpSource,
    requireAuth: boolean,
  ): Promise<{ limited: true; actor: null } | { limited: false; actor: Actor | null }> {
    const ip = clientIp(req, srv);
    const supplied = Boolean(extractRequestToken(req) || extractCapabilityCode(req));
    if ((requireAuth || supplied) && rateLimiter.isLimited(ip)) return { limited: true, actor: null };
    const actor = await docAccess.authenticateRequest(req);
    if ((requireAuth && !actor) || (!actor && supplied)) rateLimiter.recordFailure(ip);
    return { limited: false, actor };
  }

  const mcpRoutes = createMcpRoutes<IpSource>({
    store,
    schemas,
    rootToken,
    access: docAccess,
    sessions: mcpSessions,
    proxyConfig,
    authWithLimit,
  });

  async function renderPage(req: Request, srv: { url: URL } & IpSource, rootDoc: string): Promise<Response> {
    const capCode = extractCapabilityCode(req);
    const ip = clientIp(req, srv);
    if (capCode && rateLimiter.isLimited(ip)) {
      return renderNotePage("Too many invalid access attempts. Please wait a minute.", 429);
    }
    const actor = await docAccess.authenticateRequest(req);
    if (!actor && capCode) rateLimiter.recordFailure(ip);

    const membersDoc = rootToken ? await getMembersDoc() : null;
    const roles = await docAccess.resolveRoles(actor);
    if (!docAccess.canRead(actor, rootDoc, membersDoc, roles)) {
      if (rootToken && !actor) return renderNotePage(UNAUTHENTICATED_NOTE, 401);
      return renderNotePage(`Read access denied for "${rootDoc}"`, 403);
    }

    const [shellRes, allInfos] = await Promise.all([shellLoader.load(req, srv), store.listInfo()]);
    const readableInfos = allInfos.filter((info) => docAccess.canRead(actor, info.name, membersDoc, roles));
    const docs: Record<string, unknown> = {};
    await Promise.all(
      readableInfos.map(async (info) => {
        try { docs[info.name] = await docAccess.readDocument(actor, info.name); } catch { /* skip */ }
      }),
    );

    if (rootDoc !== "workspace" && !(rootDoc in docs)) {
      return renderNotePage(`Page "${rootDoc}" not found.`, 404);
    }
    if ("workspace" in docs) {
      docs.workspace = docAccess.filterWorkspaceDoc(docs.workspace, actor, membersDoc, roles);
    }

    for (const value of Object.values(docs)) {
      if (!isRecord(value)) continue;
      for (const field of Object.values(value)) {
        if (!Array.isArray(field)) continue;
        for (const item of field) {
          if (!isRecord(item) || typeof item.ref !== "string" || !item.ref.startsWith("doc://")) continue;
          const target = item.ref.slice("doc://".length);
          if (target.includes("?") && !(target in docs)) {
            const base = parseDocTarget(target).name;
            if (store.isParameterizedView(base) && docAccess.canRead(actor, target, membersDoc, roles)) {
              try { docs[target] = await docAccess.readDocument(actor, target); } catch { /* ignore */ }
            }
          } else {
            parseDocRef(item.ref);
          }
        }
      }
    }

    const htmlRes = renderDocumentsHtml(
      shellRes,
      docs,
      (name) => (isMembersDoc(name) ? wsHub.getMembersViewRev() : store.getRevision(name)),
      rootDoc,
      wsHub.getServerEpoch(),
    );
    return withSecurityHeaders(htmlRes, isSecureRequest(req, proxyConfig), true);
  }

  const port = options.port !== undefined ? options.port : process.env.PORT ? Number(process.env.PORT) : undefined;
  const hostname = options.hostname ?? process.env.HOSTNAME;

  const server = Bun.serve({
    port,
    ...(hostname ? { hostname } : {}),
    development,
    routes: {
      ...(shellLoader.needsBundleRoute ? { [shellLoader.bundlePath]: options.html as HTMLBundle } : {}),
      "/health": {
        GET: () =>
          Response.json(
            { ok: true, auth: Boolean(rootToken), uptime: Math.floor(process.uptime()) },
            { headers: { "cache-control": "no-store" } },
          ),
      },
      "/auth/logout": { POST: (req) => authRoutes.logout(req) },
      "/auth/action": { POST: (req, srv) => authRoutes.action(req, clientIp(req, srv)) },
      "/auth/:token": { GET: async (req, srv) => withSecurityHeaders(await authRoutes.token(req, req.params.token, clientIp(req, srv)), isSecureRequest(req, proxyConfig), true) },
      "/": (req, srv) => renderPage(req, srv, "workspace"),
      "/p/:page": (req, srv) => {
        const page = req.params.page;
        if (!VALID_DOC_NAME.test(page) || isMembersDoc(page)) return renderNotePage("Page not found.", 404);
        return renderPage(req, srv, page);
      },
      "/mcp": mcpRoutes,
      "/ws": async (req, srv) => {
        if (!isSameOrigin(req, proxyConfig)) {
          return new Response("Cross-origin WebSocket blocked", { status: 403 });
        }
        const auth = await authWithLimit(req, srv, Boolean(rootToken));
        if (auth.limited) return new Response("Too many invalid authentication attempts", { status: 429 });
        if (rootToken && !auth.actor) return new Response("Authentication required", { status: 401 });
        if (
          srv.upgrade(req, {
            data: {
              actor: auth.actor,
              subscribedMembers: false,
              sharedDocs: new Set<string>(),
              projectedDocs: new Map<string, ProjectedEntry>(),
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
      maxPayloadLength: options.wsMaxPayloadLength ?? 1024 * 1024,
      idleTimeout: options.wsIdleTimeout ?? 60,
      open(ws) { wsHub.open(ws); },
      close(ws) { wsHub.close(ws); },
      async message(ws, raw) { await wsHub.message(ws, raw); },
    },
  });

  wsHub.attachStore((topic, data) => server.publish(topic, data));
  mcpSessions.attachStore();
  registerServerDrain(server, async ({ timeoutMs = 5_000 } = {}) => {
    wsHub.closeAll(1001, "Server shutting down");
    mcpSessions.stop();
    await Promise.race([Promise.allSettled([store.flush(), membersQueue]), Bun.sleep(timeoutMs)]);
    await server.stop(true);
  });
  return server;
}
