import { resolve } from "node:path";
import {
  applyGroupAction,
  authorizeWrite,
  buildAuthCookie,
  buildClearAuthCookie,
  createInitialMembersDoc,
  deriveSealKey,
  extractRequestToken,
  hashesEqual,
  hashToken,
  MEMBERS_DOC,
  parseGroupAction,
  projectMembersForActor,
  resolveActor,
  type Actor,
  type MembersDocument,
} from "./auth.ts";
import {
  applyPatchToElement,
  type DomElementLike,
} from "./client/dom-patch.ts";
import index from "./client/index.html";
import { diffJson, isJsonPatch, isRecord } from "./json-patch.ts";
import { handleMcpMessage } from "./mcp.ts";
import { JsonDocumentStore, type ViewDefinition } from "./store.ts";
import { APP_VIEWS } from "./views.ts";

export interface ServerOptions {
  port?: number;
  development?: boolean;
  dataDir?: string;
  views?: ViewDefinition[];
  /** Non-empty string enables link auth; null/empty/unset runs open. */
  rootToken?: string | null;
}

interface WsData {
  actor: Actor | null;
  subscribedMembers: boolean;
  lastMembersView?: Record<string, unknown>;
}

const DEFAULT_DATA_DIR = resolve(import.meta.dir, "../data");
const UNAUTHENTICATED_NOTE =
  "This space is private. Open your personal sign-in link to enter.";

function resolveRootToken(options: ServerOptions): string | null {
  const raw =
    options.rootToken !== undefined
      ? options.rootToken
      : (process.env.ROOT_TOKEN ?? null);
  return raw && raw.trim() ? raw.trim() : null;
}

function topicFor(doc: string): string {
  return `doc:${doc}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isSecureRequest(req: Request): boolean {
  return (
    new URL(req.url).protocol === "https:" ||
    req.headers.get("x-forwarded-proto") === "https"
  );
}

function renderNotePage(
  note: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Private Space</title>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 1.5rem;
        font-family: system-ui, -apple-system, sans-serif;
        color: #1f2937;
        background: #f8fafc;
      }
      p {
        margin: 0;
        max-width: 32rem;
        text-align: center;
        line-height: 1.6;
        font-size: 1.05rem;
      }
    </style>
  </head>
  <body>
    <p>${escapeHtml(note)}</p>
  </body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

class HtmlNode implements DomElementLike {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: HtmlNode[] = [];
  textContent: string | null = null;
  readonly ownerDocument = {
    createElement: (tagName: string) => new HtmlNode(tagName),
  };

  constructor(tagName: string, initialAttrs?: Iterable<[string, string]>) {
    this.tagName = tagName;
    if (initialAttrs) {
      for (const [name, value] of initialAttrs) {
        this.attrs.set(name, value);
      }
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  appendChild<T extends DomElementLike>(node: T): T {
    this.children.push(node as unknown as HtmlNode);
    return node;
  }

  insertBefore<T extends DomElementLike>(
    node: T,
    ref: DomElementLike | null,
  ): T {
    const idx = ref ? this.children.indexOf(ref as unknown as HtmlNode) : -1;
    if (idx === -1) this.children.push(node as unknown as HtmlNode);
    else this.children.splice(idx, 0, node as unknown as HtmlNode);
    return node;
  }

  remove(): void {}

  toInnerHtml(): string {
    return this.children.map((child) => child.toOuterHtml()).join("");
  }

  toOuterHtml(): string {
    let html = `<${this.tagName}`;
    for (const [name, value] of this.attrs) {
      html += value === "" ? ` ${name}` : ` ${name}="${escapeHtml(value)}"`;
    }
    const inner =
      this.children.length > 0
        ? this.toInnerHtml()
        : this.textContent !== null
          ? escapeHtml(this.textContent)
          : "";
    return `${html}>${inner}</${this.tagName}>`;
  }
}

function hydrateNode(
  node: HtmlNode,
  docName: string,
  docs: Record<string, unknown>,
  getRev: (name: string) => number,
  visited: Set<string>,
): boolean {
  const doc = docs[docName];
  if (!isRecord(doc)) return false;

  const rev = getRev(docName);
  if (rev > 0) {
    node.setAttribute("data-rev", String(rev));
  }

  applyPatchToElement(node, [{ op: "replace", path: "", value: doc }]);

  const nextVisited = new Set(visited);
  nextVisited.add(docName);
  for (const child of node.children) {
    const linkedDoc = child.getAttribute("data-doc");
    if (linkedDoc && !nextVisited.has(linkedDoc)) {
      hydrateNode(child, linkedDoc, docs, getRev, nextVisited);
    }
  }
  return true;
}

function renderDocumentsHtml(
  res: Response,
  docs: Record<string, unknown>,
  getRev: (docName: string) => number,
): Response {
  const rewritten = new HTMLRewriter()
    .on("[data-doc]", {
      element(el) {
        const docName = el.getAttribute("data-doc");
        if (!docName) return;

        const originalAttrs = [...el.attributes];
        const node = new HtmlNode(el.tagName, originalAttrs);
        if (!hydrateNode(node, docName, docs, getRev, new Set())) return;

        for (const [name] of originalAttrs) {
          if (!node.attrs.has(name)) {
            el.removeAttribute(name);
          }
        }
        for (const [name, value] of node.attrs) {
          if (el.getAttribute(name) !== value) {
            el.setAttribute(name, value);
          }
        }
        if (node.children.length > 0) {
          el.setInnerContent(node.toInnerHtml(), { html: true });
        } else if (node.textContent !== null) {
          el.setInnerContent(node.textContent);
        }
      },
    })
    .transform(res);

  const headers = new Headers(rewritten.headers);
  headers.delete("content-length");
  headers.set("cache-control", "no-store");
  return new Response(rewritten.body, {
    status: rewritten.status,
    statusText: rewritten.statusText,
    headers,
  });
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

export function createServer(options: ServerOptions = {}) {
  const development =
    options.development ?? process.env.NODE_ENV !== "production";
  const rootToken = resolveRootToken(options);
  const sealKey = rootToken ? deriveSealKey(rootToken) : null;
  const store = new JsonDocumentStore(
    options.dataDir ?? DEFAULT_DATA_DIR,
    options.views ?? APP_VIEWS,
  );

  const activeSockets = new Set<Bun.ServerWebSocket<WsData>>();
  let membersQueue: Promise<unknown> = Promise.resolve();

  function enqueueMembersOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = membersQueue.catch(() => undefined).then(fn);
    membersQueue = next;
    return next;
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
    const membersDoc = await getMembersDoc();
    return resolveActor(token, membersDoc, rootToken);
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

  const server = Bun.serve({
    port: options.port,
    development,
    routes: {
      "/_shell": index,
      "/auth/logout": {
        POST: (req) =>
          Response.json(
            { ok: true },
            {
              headers: {
                "set-cookie": buildClearAuthCookie(isSecureRequest(req)),
                "cache-control": "no-store",
              },
            },
          ),
      },
      "/auth/action": {
        POST: async (req) => {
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
                closeRevokedSockets(applied.revokeSockets);
              }
              return applied;
            });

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
        GET: async (req) => {
          if (!rootToken) {
            return new Response(null, {
              status: 302,
              headers: { location: "/", "cache-control": "no-store" },
            });
          }

          let token: string;
          try {
            token = decodeURIComponent(req.params.token);
          } catch {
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

          return renderNotePage(UNAUTHENTICATED_NOTE, 401, {
            "set-cookie": buildClearAuthCookie(secure),
          });
        },
      },
      "/": async (req, srv) => {
        const actor = await authenticateRequest(req);
        if (rootToken && !actor) {
          return renderNotePage(UNAUTHENTICATED_NOTE, 401);
        }

        const [shellRes, docs] = await Promise.all([
          fetch(new URL("/_shell", srv.url)),
          store.getAll(),
        ]);

        if (rootToken && sealKey && actor) {
          docs[MEMBERS_DOC] = projectMembersForActor(
            await getMembersDoc(),
            actor,
            rootToken,
            sealKey,
          );
        } else {
          delete docs[MEMBERS_DOC];
        }

        return renderDocumentsHtml(shellRes, docs, (name) =>
          store.getRevision(name),
        );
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
              if (doc === MEMBERS_DOC) {
                if (!rootToken || !sealKey || !actor) {
                  return { authEnabled: false };
                }
                return projectMembersForActor(
                  await getMembersDoc(),
                  actor,
                  rootToken,
                  sealKey,
                );
              }
              return store.get(doc);
            },
            createDocument: async (doc, data) => {
              if (rootToken) {
                authorizeWrite(actor, await getMembersDoc(), {
                  kind: "doc-create",
                  doc,
                });
              } else if (doc === MEMBERS_DOC) {
                throw new Error("Set ROOT_TOKEN to enable member management");
              }
              return store.create(doc, data);
            },
            patchDocument: async (doc, patch) => {
              if (rootToken) {
                authorizeWrite(actor, await getMembersDoc(), {
                  kind: "doc-patch",
                  doc,
                  patch,
                });
              } else if (doc === MEMBERS_DOC) {
                throw new Error("Set ROOT_TOKEN to enable member management");
              }
              return store.patch(doc, patch);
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
        const actor = await authenticateRequest(req);
        if (rootToken && !actor) {
          return new Response("Authentication required", { status: 401 });
        }
        if (srv.upgrade(req, { data: { actor, subscribedMembers: false } })) {
          return undefined;
        }
        return new Response("Expected WebSocket upgrade", { status: 426 });
      },
    },
    websocket: {
      data: {} as WsData,
      open(ws) {
        activeSockets.add(ws);
      },
      close(ws) {
        activeSockets.delete(ws);
      },
      async message(ws, raw) {
        const text =
          typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          sendError(ws, "Invalid JSON payload");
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
              if (doc === MEMBERS_DOC) {
                if (!rootToken || !sealKey || !ws.data.actor) {
                  return;
                }
                const membersDoc = await getMembersDoc();
                const currentRev = store.getRevision(MEMBERS_DOC);
                const projected = projectMembersForActor(
                  membersDoc,
                  ws.data.actor,
                  rootToken,
                  sealKey,
                );
                ws.data.subscribedMembers = true;
                ws.data.lastMembersView = projected;
                if (
                  typeof parsed.rev === "number" &&
                  parsed.rev === currentRev
                ) {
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
                error instanceof Error
                  ? error.message
                  : "Failed to load document",
                doc,
              );
            }
            return;
          }

          case "unsubscribe": {
            if (doc === MEMBERS_DOC) {
              ws.data.subscribedMembers = false;
              ws.data.lastMembersView = undefined;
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
                authorizeWrite(ws.data.actor, await getMembersDoc(), {
                  kind: "doc-patch",
                  doc,
                  patch: parsed.patch,
                });
              } else if (doc === MEMBERS_DOC) {
                throw new Error("Set ROOT_TOKEN to enable member management");
              }
              await store.patch(doc, parsed.patch);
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
      },
    },
  });

  store.subscribe((doc, patch, value, rev) => {
    if (doc === MEMBERS_DOC) {
      if (!rootToken || !sealKey) return;
      const membersDoc = value as MembersDocument;
      for (const ws of [...activeSockets]) {
        const actor = ws.data.actor;
        if (!ws.data.subscribedMembers || !actor) continue;
        const stillActive =
          (actor.isBdfl && !actor.isAgent) ||
          membersDoc.members.some(
            (m) => m.tokenHash && hashesEqual(m.tokenHash, actor.tokenHash),
          ) ||
          membersDoc.agents.some((a) =>
            hashesEqual(a.tokenHash, actor.tokenHash),
          );
        if (!stillActive) continue;
        const nextView = projectMembersForActor(
          membersDoc,
          actor,
          rootToken,
          sealKey,
        );
        const delta = ws.data.lastMembersView
          ? diffJson(ws.data.lastMembersView, nextView)
          : [{ op: "replace" as const, path: "", value: nextView }];
        ws.data.lastMembersView = nextView;
        if (delta.length > 0) {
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
      return;
    }

    server.publish(
      topicFor(doc),
      JSON.stringify({ type: "patch", doc, rev, patch }),
    );
  });

  return server;
}

if (import.meta.main) {
  const rootToken = resolveRootToken({});
  const server = createServer({ rootToken });
  console.log(`Server running at ${server.url}`);
  console.log(`MCP endpoint at ${new URL("/mcp", server.url)}`);
  if (rootToken) {
    console.log(`BDFL link: ${new URL(`/auth/${rootToken}`, server.url)}`);
  } else {
    console.log("Auth disabled (set ROOT_TOKEN to enable link sign-in)");
  }
}
