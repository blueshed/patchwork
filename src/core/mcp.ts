import pkg from "../../package.json";
import type { Actor } from "./auth.ts";
import type {
  BatchPatchEntry,
  BatchPatchOptions,
  BatchPatchResultItem,
  PatchDocumentOptions,
} from "./doc-access.ts";
import { diffJson, isJsonPatch, isRecord, type JsonPatchOperation } from "./json-patch.ts";
import { runStdioBridge, type StdioBridgeOptions } from "./mcp-cli.ts";
import {
  applyFallbackBatchPatch,
  applyFallbackPatch,
  canAccessMcpExt,
  CORE_MCP_TOOLS,
  parseBatchEntries,
  type McpExtContext,
  type McpExtensionOptions,
} from "./mcp-ext.ts";
import { buildMcpGuide, describeSchemasForMcp, MCP_GUIDE_PROMPT, MCP_GUIDE_URI, MCP_INSTRUCTIONS } from "./schema-describe.ts";
import type { DocumentSchemas } from "./schema.ts";
import type { DocumentInfo, JsonDocumentStore } from "./store.ts";

export { runStdioBridge, type StdioBridgeOptions };

export interface McpContext {
  store: JsonDocumentStore;
  schemas?: DocumentSchemas;
  actor?: Actor | null;
  roles?: ReadonlySet<string>;
  hasAuth?: boolean;
  origin?: string;
  mcpExt?: McpExtensionOptions;
  listDocuments?: () => Promise<DocumentInfo[]>;
  readDocument?: (doc: string) => Promise<unknown>;
  createDocument?: (doc: string, data: unknown) => Promise<unknown>;
  patchDocument?: (
    doc: string,
    patch: JsonPatchOperation[],
    options?: PatchDocumentOptions,
  ) => Promise<unknown>;
  patchDocuments?: (
    entries: BatchPatchEntry[],
    options?: BatchPatchOptions,
  ) => Promise<BatchPatchResultItem[]>;
  subscribeResource?: (uri: string) => Promise<void>;
  unsubscribeResource?: (uri: string) => void;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "patchwork-mcp", version: pkg.version };
const EMPTY_ROLES: ReadonlySet<string> = new Set();

const ok = (id: string | number | null, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
const err = (id: string | number | null, code: number, message: string): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
const toolText = (value: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

const listVisibleDocs = (ctx: McpContext): Promise<DocumentInfo[]> =>
  ctx.listDocuments ? ctx.listDocuments() : ctx.store.listInfo();

const buildExtContext = (ctx: McpContext, docs?: DocumentInfo[]): McpExtContext => ({
  actor: ctx.actor ?? null,
  roles: ctx.roles ?? EMPTY_ROLES,
  store: ctx.store,
  docs,
  origin: ctx.origin,
});

async function renderFullGuide(ctx: McpContext, docs: DocumentInfo[]): Promise<string> {
  const base = buildMcpGuide(docs, ctx.schemas);
  const extra = ctx.mcpExt?.guide;
  if (!extra) return base;
  const text = typeof extra === "function" ? await extra(buildExtContext(ctx, docs)) : extra;
  return text.trim() ? `${base}\n\n${text.trim()}` : base;
}

async function callTool(name: string, args: Record<string, unknown>, ctx: McpContext) {
  switch (name) {
    case "list_documents": {
      const documents = (await listVisibleDocs(ctx)).map((d) => {
        const schema = ctx.schemas?.[d.name];
        const rev = ctx.store.getRevision(d.name);
        return { ...d, ...(rev > 0 ? { rev } : {}), ...(schema ? { schema } : {}) };
      });
      return toolText({ documents });
    }

    case "get_document": {
      const doc = typeof args.doc === "string" ? args.doc : "";
      if (!doc) return toolText('Expected "doc" argument', true);
      const data = await (ctx.readDocument ? ctx.readDocument(doc) : ctx.store.get(doc));
      return toolText(data);
    }

    case "create_document": {
      const doc = typeof args.doc === "string" ? args.doc : "";
      if (!doc || !("data" in args)) return toolText('Expected "doc" and "data" arguments', true);
      const created = await (ctx.createDocument ? ctx.createDocument(doc, args.data) : ctx.store.create(doc, args.data));
      return toolText({ doc, rev: ctx.store.getRevision(doc), document: created });
    }

    case "patch_document": {
      const doc = typeof args.doc === "string" ? args.doc : "";
      if (!doc) return toolText('Expected "doc" argument', true);
      if (!isJsonPatch(args.patch)) return toolText("Expected patch to be an RFC 6902 JSON Patch array", true);
      let expectedRev: number | undefined;
      if (args.expectedRev !== undefined) {
        if (typeof args.expectedRev !== "number" || !Number.isInteger(args.expectedRev) || args.expectedRev < 1) {
          return toolText('Expected "expectedRev" to be a positive integer', true);
        }
        expectedRev = args.expectedRev;
      }
      const dryRun = args.dryRun === true;
      const before = dryRun
        ? await (ctx.readDocument ? ctx.readDocument(doc) : ctx.store.get(doc)).catch(() => undefined)
        : undefined;
      const updated = ctx.patchDocument
        ? await ctx.patchDocument(doc, args.patch, { expectedRev, dryRun })
        : await applyFallbackPatch(ctx.store, doc, args.patch, { expectedRev, dryRun });
      const rev = ctx.store.getRevision(doc);
      if (dryRun) {
        const diff = before !== undefined ? diffJson(before, updated) : args.patch;
        return toolText({ doc, dryRun: true, rev, wouldChange: diff.length > 0, diff, document: updated });
      }
      return toolText({ doc, rev, patch: args.patch, document: updated });
    }

    case "patch_documents": {
      const parsed = parseBatchEntries(args.patches);
      if (!parsed.ok) return toolText(parsed.error, true);
      const dryRun = args.dryRun === true;
      const results = ctx.patchDocuments
        ? await ctx.patchDocuments(parsed.entries, { dryRun })
        : await applyFallbackBatchPatch(ctx.store, parsed.entries, { dryRun });
      return toolText({ ...(dryRun ? { dryRun: true } : {}), results });
    }

    default: {
      const custom = ctx.mcpExt?.tools?.find((t) => t.name === name);
      if (!custom) return toolText(`Unknown tool "${name}"`, true);
      if (!canAccessMcpExt(custom.access, ctx.actor, ctx.roles ?? EMPTY_ROLES, Boolean(ctx.hasAuth))) {
        return toolText(`Access denied for tool "${name}"`, true);
      }
      return toolText(await custom.handler(args, buildExtContext(ctx)));
    }
  }
}

export async function handleMcpMessage(
  raw: unknown,
  ctx: McpContext,
): Promise<JsonRpcResponse | null> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err(null, -32600, "Invalid JSON-RPC request");
  }

  const req = raw as JsonRpcRequest;
  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return err(id, -32600, "Invalid JSON-RPC 2.0 envelope");
  }
  if (req.method === "notifications/initialized" || req.method.startsWith("notifications/")) {
    return null;
  }

  const roles = ctx.roles ?? EMPTY_ROLES;
  const hasAuth = Boolean(ctx.hasAuth);

  try {
    switch (req.method) {
      case "initialize": {
        const extra = ctx.mcpExt?.instructions?.trim();
        return ok(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: { subscribe: true }, prompts: {} },
          serverInfo: SERVER_INFO,
          instructions: extra ? `${MCP_INSTRUCTIONS}\n\n${extra}` : MCP_INSTRUCTIONS,
        });
      }

      case "ping":
        return ok(id, {});

      case "tools/list": {
        const allowedDocs = ctx.listDocuments
          ? new Set((await ctx.listDocuments()).map((d) => d.name))
          : undefined;
        const schemaNote = ctx.schemas ? describeSchemasForMcp(ctx.schemas, allowedDocs) : "";
        const baseTools = schemaNote
          ? CORE_MCP_TOOLS.map((t) =>
              t.name === "patch_document" ? { ...t, description: `${t.description}\n\n${schemaNote}` } : t,
            )
          : CORE_MCP_TOOLS;
        const customTools = (ctx.mcpExt?.tools ?? [])
          .filter((t) => canAccessMcpExt(t.access, ctx.actor, roles, hasAuth))
          .map(({ name, description, inputSchema, annotations }) => ({
            name,
            description,
            inputSchema,
            ...(annotations ? { annotations } : {}),
          }));
        return ok(id, { tools: [...baseTools, ...customTools] });
      }

      case "tools/call": {
        const params = req.params ?? {};
        const name = typeof params.name === "string" ? params.name : "";
        const args =
          typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!name) return err(id, -32602, "Missing tool name");
        try {
          return ok(id, await callTool(name, args, ctx));
        } catch (error) {
          return ok(id, toolText(error instanceof Error ? error.message : "Tool execution failed", true));
        }
      }

      case "resources/list": {
        const docs = await listVisibleDocs(ctx);
        return ok(id, {
          resources: [
            {
              uri: MCP_GUIDE_URI,
              name: "Patchwork Agent Guide",
              mimeType: "text/markdown",
              description: "Live usage guide, workflow rules, and accessible schemas for this Patchwork app.",
            },
            ...docs.map((info) => ({
              uri: `doc://${info.name}`,
              name: info.kind === "view" ? `${info.name} (view)` : `${info.name}.json`,
              mimeType: "application/json",
              description:
                info.kind === "view"
                  ? `Read-only derived view from: ${info.deps?.join(", ") ?? ""}`
                  : `Live JSON document data/${info.name}.json`,
            })),
          ],
        });
      }

      case "resources/templates/list": {
        const docs = await listVisibleDocs(ctx);
        const resourceTemplates = [
          {
            uriTemplate: "doc://{name}",
            name: "Document or view by name",
            mimeType: "application/json",
            description: "Read any accessible Patchwork document or derived view.",
          },
          ...docs
            .filter((info) => info.kind === "view" && info.parameterized)
            .map((info) => {
              const qp = info.queryParams?.length ? info.queryParams : ["page", "limit", "q"];
              return {
                uriTemplate: `doc://${info.name}{?${qp.join(",")}}`,
                name: `${info.name} (parameterized view)`,
                mimeType: "application/json",
                description: `Query view "${info.name}" with parameters: ${qp.join(", ")}`,
              };
            }),
        ];
        return ok(id, { resourceTemplates });
      }

      case "resources/read": {
        const uri = typeof req.params?.uri === "string" ? req.params.uri : "";
        if (uri === MCP_GUIDE_URI) {
          const docs = await listVisibleDocs(ctx);
          return ok(id, {
            contents: [{ uri, mimeType: "text/markdown", text: await renderFullGuide(ctx, docs) }],
          });
        }
        if (!uri.startsWith("doc://")) return err(id, -32602, `Unsupported resource URI "${uri}"`);
        const doc = uri.slice("doc://".length);
        const data = await (ctx.readDocument ? ctx.readDocument(doc) : ctx.store.get(doc));
        return ok(id, {
          contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
        });
      }

      case "resources/subscribe": {
        const uri = typeof req.params?.uri === "string" ? req.params.uri : "";
        if (!uri.startsWith("doc://")) return err(id, -32602, `Unsupported resource URI "${uri}"`);
        if (!ctx.subscribeResource) {
          return err(id, -32601, "Resource subscriptions require an active MCP session");
        }
        await ctx.subscribeResource(uri);
        return ok(id, {});
      }

      case "resources/unsubscribe": {
        const uri = typeof req.params?.uri === "string" ? req.params.uri : "";
        if (!uri.startsWith("doc://")) return err(id, -32602, `Unsupported resource URI "${uri}"`);
        ctx.unsubscribeResource?.(uri);
        return ok(id, {});
      }

      case "prompts/list": {
        const customPrompts = (ctx.mcpExt?.prompts ?? [])
          .filter((p) => canAccessMcpExt(p.access, ctx.actor, roles, hasAuth))
          .map(({ name, description, arguments: promptArgs }) => ({
            name,
            description,
            ...(promptArgs?.length ? { arguments: promptArgs } : {}),
          }));
        return ok(id, {
          prompts: [
            {
              name: MCP_GUIDE_PROMPT,
              description: "Get live instructions, accessible documents, and schema rules for working with this Patchwork app.",
            },
            ...customPrompts,
          ],
        });
      }

      case "prompts/get": {
        const name = typeof req.params?.name === "string" ? req.params.name : "";
        if (name === MCP_GUIDE_PROMPT) {
          const docs = await listVisibleDocs(ctx);
          return ok(id, {
            description: "Live Patchwork agent guide",
            messages: [{ role: "user", content: { type: "text", text: await renderFullGuide(ctx, docs) } }],
          });
        }
        const custom = ctx.mcpExt?.prompts?.find((p) => p.name === name);
        if (!custom) return err(id, -32602, `Unknown prompt "${name}"`);
        if (!canAccessMcpExt(custom.access, ctx.actor, roles, hasAuth)) {
          return err(id, -32003, `Access denied for prompt "${name}"`);
        }
        const rawArgs = isRecord(req.params?.arguments) ? req.params.arguments : {};
        const promptArgs: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawArgs)) {
          if (typeof v === "string") promptArgs[k] = v;
        }
        for (const def of custom.arguments ?? []) {
          if (def.required && !promptArgs[def.name]) {
            return err(id, -32602, `Missing required prompt argument "${def.name}"`);
          }
        }
        const docs = await listVisibleDocs(ctx);
        const text =
          typeof custom.content === "function"
            ? await custom.content(buildExtContext(ctx, docs), promptArgs)
            : custom.content;
        return ok(id, {
          description: custom.description,
          messages: [{ role: "user", content: { type: "text", text } }],
        });
      }

      default:
        return isNotification ? null : err(id, -32601, `Method not found: ${req.method}`);
    }
  } catch (error) {
    return isNotification
      ? null
      : err(id, -32603, error instanceof Error ? error.message : "Internal MCP error");
  }
}

if (import.meta.main) {
  await runStdioBridge();
}
