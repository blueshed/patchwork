import {
  applyGroupAction,
  buildAuthCookie,
  buildClearAuthCookie,
  hashToken,
  MEMBERS_DOC,
  parseGroupAction,
  resolveActor,
  type AccessContext,
  type Actor,
  type GroupAction,
  type MembersDocument,
} from "./auth.ts";
import { diffJson } from "./json-patch.ts";
import { pruneRevokedNotes } from "./ops.ts";
import { isSameOrigin, isSecureRequest, readJsonWithLimit, type ProxyConfig } from "./proxy.ts";
import type { RateLimiter } from "./rate-limit.ts";
import { renderNotePage } from "./ssr.ts";
import type { JsonDocumentStore } from "./store.ts";

export { isSameOrigin, isSecureRequest } from "./proxy.ts";

export const UNAUTHENTICATED_NOTE =
  "This space is private. Open your personal sign-in link to enter.";

export function summarizeGroupAction(action: GroupAction): string {
  switch (action.kind) {
    case "invite": return `invite ${action.name.trim()}`;
    case "set-readonly": return `set-readonly ${action.targetId}`;
    case "clear-readonly": return `clear-readonly ${action.targetId}`;
    case "remove-member": return `remove-member ${action.targetId}`;
    case "replace-link": return `replace-link ${action.targetId}`;
    case "create-agent": return `create-agent ${action.label.trim()}`;
    case "revoke-agent": return `revoke-agent ${action.agentId}`;
  }
}

export interface AuthRoutesDeps {
  rootToken: string | null;
  sealKey: Buffer | null;
  store: JsonDocumentStore;
  rateLimiter: RateLimiter;
  proxyConfig?: ProxyConfig;
  revokedNoteTtlMs?: number;
  getMembersDoc: () => Promise<MembersDocument>;
  authenticateRequest: (req: Request) => Promise<Actor | null>;
  resolveInviteContext?: (actor: Actor | null) => Promise<AccessContext | undefined>;
  enqueueMembersOp: <T>(fn: () => Promise<T>) => Promise<T>;
  closeRevokedSockets: (revocation: {
    memberId?: string;
    tokenHash?: string;
    reason: string;
  }) => void;
  recordActivity: (actor: Actor | null, doc: string, summary: string) => Promise<void>;
}

export function createAuthRoutes(deps: AuthRoutesDeps) {
  const {
    rootToken,
    sealKey,
    store,
    rateLimiter,
    proxyConfig,
    revokedNoteTtlMs,
    getMembersDoc,
    authenticateRequest,
    resolveInviteContext,
    enqueueMembersOp,
    closeRevokedSockets,
    recordActivity,
  } = deps;

  return {
    logout: (req: Request): Response => {
      if (!isSameOrigin(req, proxyConfig)) {
        return Response.json({ error: "Cross-origin request blocked" }, { status: 403 });
      }
      return Response.json(
        { ok: true },
        {
          headers: {
            "set-cookie": buildClearAuthCookie(isSecureRequest(req, proxyConfig)),
            "cache-control": "no-store",
          },
        },
      );
    },

    action: async (req: Request, ip = "local"): Promise<Response> => {
      if (!isSameOrigin(req, proxyConfig)) {
        return Response.json({ error: "Cross-origin request blocked" }, { status: 403 });
      }
      const mediaType = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
      }
      if (!rootToken || !sealKey) {
        return Response.json(
          { error: "Auth is disabled (ROOT_TOKEN is not set)" },
          { status: 404 },
        );
      }
      if (rateLimiter.isLimited(ip)) {
        return Response.json({ error: "Too many invalid authentication attempts" }, { status: 429 });
      }

      const actor = await authenticateRequest(req);
      if (!actor) {
        rateLimiter.recordFailure(ip);
        return Response.json({ error: "Authentication required" }, { status: 401 });
      }

      const parsed = await readJsonWithLimit(req);
      if (!parsed.ok) {
        return Response.json({ error: parsed.message }, { status: parsed.status });
      }
      const body = parsed.data;

      const action = parseGroupAction(body);
      if (!action) {
        return Response.json({ error: "Invalid member action" }, { status: 400 });
      }

      try {
        const actionCtx = action.kind === "invite" ? await resolveInviteContext?.(actor) : undefined;
        const result = await enqueueMembersOp(async () => {
          const current = await getMembersDoc();
          const applied = applyGroupAction(actor, current, action, sealKey, actionCtx);
          const patch = diffJson(current, applied.next);
          if (patch.length > 0) await store.patch(MEMBERS_DOC, patch);
          if (applied.revokeSockets) closeRevokedSockets(applied.revokeSockets);
          return applied;
        });

        await recordActivity(actor, MEMBERS_DOC, summarizeGroupAction(action));

        return Response.json({
          ok: true,
          ...(result.id ? { id: result.id } : {}),
          ...(result.link ? { link: result.link } : {}),
        });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : "Action not permitted" },
          { status: 403 },
        );
      }
    },

    token: async (req: Request, rawToken: string, ip: string): Promise<Response> => {
      if (!rootToken) {
        return new Response(null, {
          status: 302,
          headers: { location: "/", "cache-control": "no-store" },
        });
      }

      if (rateLimiter.isLimited(ip)) {
        return renderNotePage(
          "Too many invalid sign-in attempts. Please wait a minute.",
          429,
        );
      }

      let token: string;
      try {
        token = decodeURIComponent(rawToken);
      } catch {
        rateLimiter.recordFailure(ip);
        return renderNotePage(UNAUTHENTICATED_NOTE, 401);
      }

      const secure = isSecureRequest(req, proxyConfig);
      const actor = resolveActor(token, await getMembersDoc(), rootToken);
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
        const current = await getMembersDoc();
        const next = structuredClone(current);
        pruneRevokedNotes(next, revokedNoteTtlMs);
        const reason = next.revokedNotes[tokenHash] ?? null;
        if (reason !== null) {
          delete next.revokedNotes[tokenHash];
          if (next.revokedNotesAt) delete next.revokedNotesAt[tokenHash];
        }
        const patch = diffJson(current, next);
        if (patch.length > 0) await store.patch(MEMBERS_DOC, patch);
        return reason;
      });

      if (revokedReason !== null) {
        return renderNotePage(revokedReason, 410, {
          "set-cookie": buildClearAuthCookie(secure),
        });
      }

      rateLimiter.recordFailure(ip);
      return renderNotePage(UNAUTHENTICATED_NOTE, 401, {
        "set-cookie": buildClearAuthCookie(secure),
      });
    },
  };
}
