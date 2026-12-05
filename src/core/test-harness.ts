import type { HTMLBundle } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccessRule, DocPolicies, RolesSource } from "./access.ts";
import type { AttachmentsOptions } from "./attachments.ts";
import type { CollectionViewDefinition } from "./collection-views.ts";
import type { BatchPatchEntry, BatchPatchResultItem } from "./doc-access.ts";
import type { JsonPatchOperation } from "./json-patch.ts";
import type { McpExtensionOptions } from "./mcp-ext.ts";
import type { MembersVisibility } from "./presence.ts";
import type { DocumentSchemas } from "./schema.ts";
import { createAppServer, type CustomRouteHandler } from "./server.ts";
import type { DocumentValidator, ViewDefinition } from "./store.ts";

export interface AppHarnessOptions {
  docs?: Record<string, unknown>;
  schemas?: DocumentSchemas;
  views?: ViewDefinition[];
  collectionViews?: CollectionViewDefinition[];
  validators?: Record<string, DocumentValidator>;
  docPolicies?: DocPolicies;
  rolesSource?: RolesSource;
  membersVisibility?: MembersVisibility;
  inviteRule?: AccessRule;
  csp?: string;
  mcp?: McpExtensionOptions;
  attachments?: boolean | AttachmentsOptions;
  onRequest?: CustomRouteHandler;
  /** Defaults to `"test-root-token"`. Pass `null` for open mode. */
  rootToken?: string | null;
  html?: HTMLBundle | ((req: Request) => Response | Promise<Response>);
}

export interface WsHandle {
  messages: Array<Record<string, unknown>>;
  waitFor(pred: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  nextPatch(doc?: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  sendPatch(doc: string, patch: JsonPatchOperation[]): void;
  sendBatchPatch(patches: BatchPatchEntry[]): void;
  close(): void;
}

export interface McpSseHandle {
  sessionId: string;
  subscribe(uri: string): Promise<void>;
  unsubscribe(uri: string): Promise<void>;
  nextNotification(timeoutMs?: number): Promise<{ method: string; params: { uri: string } }>;
  close(): Promise<void>;
}

export interface PersonaClient {
  readonly headers: Record<string, string>;
  mcp(method: string, params?: unknown, sessionId?: string): Promise<{
    status: number;
    sessionId: string | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }>;
  callTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  listDocs(): Promise<Array<{ name: string; kind: string; rev?: number }>>;
  read<T = unknown>(doc: string): Promise<T>;
  create<T = unknown>(doc: string, data: unknown): Promise<{ doc: string; rev: number; document: T }>;
  patch<T = unknown>(
    doc: string,
    patch: JsonPatchOperation[],
    opts?: { expectedRev?: number; dryRun?: boolean },
  ): Promise<{ doc: string; rev: number; dryRun?: boolean; wouldChange?: boolean; diff?: JsonPatchOperation[]; document: T }>;
  tryPatch<T = unknown>(
    doc: string,
    patch: JsonPatchOperation[],
    opts?: { expectedRev?: number; dryRun?: boolean },
  ): Promise<{ ok: true; data: { doc: string; rev: number; document: T } } | { ok: false; error: string }>;
  patchBatch(
    patches: BatchPatchEntry[],
    opts?: { dryRun?: boolean },
  ): Promise<{ dryRun?: boolean; results: BatchPatchResultItem[] }>;
  ssr(path?: string): Promise<{ status: number; html: string }>;
  subscribe(doc: string): Promise<WsHandle>;
  openMcpSse(uris?: string[]): Promise<McpSseHandle>;
}

export interface InvitedPersona {
  id: string;
  token: string;
  link: string;
  client: PersonaClient;
}

export interface AppHarness {
  readonly server: ReturnType<typeof createAppServer>;
  readonly url: string;
  readonly dataDir: string;
  readonly rootToken: string | null;
  asBdfl(): PersonaClient;
  asAnon(): PersonaClient;
  asToken(token: string): PersonaClient;
  asHolder(code: string): PersonaClient;
  invite(name: string, as?: PersonaClient): Promise<InvitedPersona>;
  asAgent(label: string, owner?: PersonaClient): Promise<InvitedPersona>;
  stop(): void;
}

const DEFAULT_SHELL = () =>
  new Response('<!doctype html><html><body><main data-doc="workspace"></main></body></html>', {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

const BunWs = WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket;

export function createAppHarness(options: AppHarnessOptions = {}): AppHarness {
  const dataDir = mkdtempSync(join(tmpdir(), "patchwork-harness-"));
  const docs = { workspace: { cards: [] }, ...(options.docs ?? {}) };
  for (const [name, data] of Object.entries(docs)) {
    writeFileSync(join(dataDir, `${name}.json`), JSON.stringify(data, null, 2));
  }

  const rootToken = options.rootToken === undefined ? "test-root-token" : options.rootToken;
  const server = createAppServer({
    html: options.html ?? DEFAULT_SHELL,
    port: 0,
    development: false,
    dataDir,
    rootToken,
    schemas: options.schemas,
    views: options.views,
    collectionViews: options.collectionViews,
    validators: options.validators,
    docPolicies: options.docPolicies,
    rolesSource: options.rolesSource,
    membersVisibility: options.membersVisibility,
    inviteRule: options.inviteRule,
    csp: options.csp,
    mcp: options.mcp,
    attachments: options.attachments,
    onRequest: options.onRequest,
  });

  const url = server.url.toString().replace(/\/$/, "");
  const wsUrl = `${url.replace(/^http/, "ws")}/ws`;
  const cleanups: Array<() => void> = [];

  function makeClient(auth: { token?: string; code?: string }): PersonaClient {
    const headers: Record<string, string> = {
      ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}),
      ...(auth.code ? { "x-capability-code": auth.code } : {}),
    };

    const mcp: PersonaClient["mcp"] = async (method, params, sessionId) => {
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headers,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const body = (await res.json()) as {
        result?: Record<string, unknown>;
        error?: { code: number; message: string };
      };
      return {
        status: res.status,
        sessionId: res.headers.get("mcp-session-id"),
        result: body.result,
        error: body.error,
      };
    };

    const callTool = async <T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
      const res = await mcp("tools/call", { name, arguments: args });
      if (res.status >= 400 || res.error) {
        throw new Error(res.error?.message ?? `MCP HTTP ${res.status}`);
      }
      const toolResult = res.result as { isError?: boolean; content: Array<{ text: string }> };
      const text = toolResult.content[0]?.text ?? "";
      if (toolResult.isError) throw new Error(text);
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as T;
      }
    };

    return {
      headers,
      mcp,
      callTool,
      async listDocs() {
        const out = await callTool<{ documents: Array<{ name: string; kind: string; rev?: number }> }>("list_documents", {});
        return out.documents;
      },
      async read<T = unknown>(doc: string): Promise<T> {
        return callTool<T>("get_document", { doc });
      },
      async create<T = unknown>(doc: string, data: unknown) {
        return callTool<{ doc: string; rev: number; document: T }>("create_document", { doc, data });
      },
      async patch<T = unknown>(doc: string, patch: JsonPatchOperation[], opts?: { expectedRev?: number; dryRun?: boolean }) {
        return callTool<{ doc: string; rev: number; dryRun?: boolean; wouldChange?: boolean; diff?: JsonPatchOperation[]; document: T }>("patch_document", {
          doc,
          patch,
          ...(opts?.expectedRev !== undefined ? { expectedRev: opts.expectedRev } : {}),
          ...(opts?.dryRun ? { dryRun: true } : {}),
        });
      },
      async tryPatch<T = unknown>(doc: string, patch: JsonPatchOperation[], opts?: { expectedRev?: number; dryRun?: boolean }) {
        try {
          const data = await this.patch<T>(doc, patch, opts);
          return { ok: true as const, data };
        } catch (error) {
          return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
        }
      },
      async patchBatch(patches: BatchPatchEntry[], opts?: { dryRun?: boolean }) {
        return callTool<{ dryRun?: boolean; results: BatchPatchResultItem[] }>("patch_documents", {
          patches,
          ...(opts?.dryRun ? { dryRun: true } : {}),
        });
      },
      async ssr(path = "/") {
        const target = new URL(path, url);
        if (auth.code && !target.searchParams.has("code")) target.searchParams.set("code", auth.code);
        const res = await fetch(target, { headers: auth.token ? { authorization: `Bearer ${auth.token}` } : undefined });
        return { status: res.status, html: await res.text() };
      },
      async subscribe(doc: string): Promise<WsHandle> {
        const targetWs = auth.code ? `${wsUrl}?code=${encodeURIComponent(auth.code)}` : wsUrl;
        const ws = new BunWs(targetWs, { headers: { origin: server.url.origin, ...headers } });
        const messages: Array<Record<string, unknown>> = [];
        const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => resolve();
          ws.onerror = () => reject(new Error(`WS connection failed for ${doc}`));
        });
        ws.onmessage = (ev) => {
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          messages.push(parsed);
          for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i]!.pred(parsed)) {
              const w = waiters.splice(i, 1)[0]!;
              w.resolve(parsed);
            }
          }
        };
        ws.send(JSON.stringify({ type: "subscribe", doc }));
        const close = () => { try { ws.close(); } catch { /* ignore */ } };
        cleanups.push(close);

        const waitFor = (pred: (m: Record<string, unknown>) => boolean, timeoutMs = 2500) => {
          const existing = messages.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Timed out waiting for WS message on ${doc}`)), timeoutMs);
            waiters.push({
              pred,
              resolve: (m) => { clearTimeout(timer); resolve(m); },
            });
          });
        };

        return {
          messages,
          waitFor,
          nextPatch: (filterDoc?: string, timeoutMs = 2500) =>
            waitFor((m) => m.type === "patch" && (!filterDoc || m.doc === filterDoc), timeoutMs),
          sendPatch: (targetDoc, patch) => ws.send(JSON.stringify({ type: "patch", doc: targetDoc, patch })),
          sendBatchPatch: (patches) => ws.send(JSON.stringify({ type: "batch-patch", patches })),
          close,
        };
      },
      async openMcpSse(uris: string[] = []): Promise<McpSseHandle> {
        const init = await mcp("initialize");
        const sessionId = init.sessionId;
        if (!sessionId) throw new Error("Server did not return Mcp-Session-Id");
        for (const uri of uris) {
          const sub = await mcp("resources/subscribe", { uri }, sessionId);
          if (sub.error) throw new Error(sub.error.message);
        }
        const abort = new AbortController();
        const res = await fetch(`${url}/mcp`, {
          method: "GET",
          headers: { ...headers, "mcp-session-id": sessionId, accept: "text/event-stream" },
          signal: abort.signal,
        });
        if (!res.ok || !res.body) throw new Error(`GET /mcp SSE failed with HTTP ${res.status}`);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const queue: Array<{ method: string; params: { uri: string } }> = [];
        const waiters: Array<(n: { method: string; params: { uri: string } }) => void> = [];

        const pump = (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let split = buffer.indexOf("\n\n");
              while (split !== -1) {
                const frame = buffer.slice(0, split);
                buffer = buffer.slice(split + 2);
                const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
                if (dataLine) {
                  const parsed = JSON.parse(dataLine.slice(5).trim()) as { method: string; params: { uri: string } };
                  const nextWaiter = waiters.shift();
                  if (nextWaiter) nextWaiter(parsed);
                  else queue.push(parsed);
                }
                split = buffer.indexOf("\n\n");
              }
            }
          } catch {
            // Stream aborted/closed
          }
        })();
        void pump;

        const close = async () => {
          abort.abort();
          try { reader.releaseLock(); } catch { /* ignore */ }
          await fetch(`${url}/mcp`, { method: "DELETE", headers: { ...headers, "mcp-session-id": sessionId } }).catch(() => undefined);
        };
        cleanups.push(() => { void close(); });

        return {
          sessionId,
          async subscribe(uri: string) {
            const r = await mcp("resources/subscribe", { uri }, sessionId);
            if (r.error) throw new Error(r.error.message);
          },
          async unsubscribe(uri: string) {
            await mcp("resources/unsubscribe", { uri }, sessionId);
          },
          nextNotification(timeoutMs = 2500) {
            if (queue.length > 0) return Promise.resolve(queue.shift()!);
            return new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error("Timed out waiting for MCP SSE notification")), timeoutMs);
              waiters.push((n) => { clearTimeout(timer); resolve(n); });
            });
          },
          close,
        };
      },
    };
  }

  const asBdfl = () => makeClient(rootToken ? { token: rootToken } : {});
  const asAnon = () => makeClient({});
  const asToken = (token: string) => makeClient({ token });
  const asHolder = (code: string) => makeClient({ code });

  async function runAuthAction(payload: Record<string, unknown>, actorClient: PersonaClient): Promise<InvitedPersona> {
    const res = await fetch(`${url}/auth/action`, {
      method: "POST",
      headers: { "content-type": "application/json", ...actorClient.headers },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as { ok?: boolean; id?: string; link?: string; error?: string };
    if (!res.ok || !body.id || !body.link) throw new Error(body.error ?? `Auth action failed (${res.status})`);
    const token = body.link.replace(/^\/auth\//, "");
    return { id: body.id, token, link: body.link, client: asToken(token) };
  }

  return {
    server,
    url,
    dataDir,
    rootToken,
    asBdfl,
    asAnon,
    asToken,
    asHolder,
    invite: (name, as) => runAuthAction({ kind: "invite", name }, as ?? asBdfl()),
    asAgent: (label, owner) => runAuthAction({ kind: "create-agent", label }, owner ?? asBdfl()),
    stop() {
      while (cleanups.length > 0) cleanups.pop()!();
      server.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
