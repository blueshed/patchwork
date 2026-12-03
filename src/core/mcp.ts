import pkg from "../../package.json";
import type { PatchDocumentOptions } from "./doc-access.ts";
import { applyPatch, diffJson, isJsonPatch, type JsonPatchOperation } from "./json-patch.ts";
import { runStdioBridge, type StdioBridgeOptions } from "./mcp-cli.ts";
import { buildMcpGuide, describeSchemasForMcp, MCP_GUIDE_PROMPT, MCP_GUIDE_URI, MCP_INSTRUCTIONS } from "./schema-describe.ts";
import type { DocumentSchemas } from "./schema.ts";
import type { DocumentInfo, JsonDocumentStore } from "./store.ts";

export { runStdioBridge, type StdioBridgeOptions };

export interface McpContext {
  store: JsonDocumentStore;
  schemas?: DocumentSchemas;
  listDocuments?: () => Promise<DocumentInfo[]>;
  readDocument?: (doc: string) => Promise<unknown>;
  createDocument?: (doc: string, data: unknown) => Promise<unknown>;
  patchDocument?: (
    doc: string,
    patch: JsonPatchOperation[],
    options?: PatchDocumentOptions,
  ) => Promise<unknown>;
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

const READ_ONLY_HINTS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: "list_documents",
    description: "List available JSON documents and read-only derived views with metadata and current revisions.",
    annotations: READ_ONLY_HINTS,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_document",
    description: "Read the current JSON contents of a document or derived view.",
    annotations: READ_ONLY_HINTS,
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Document or view name without .json extension (views may include ?query params)." },
      },
      required: ["doc"],
      additionalProperties: false,
    },
  },
  {
    name: "create_document",
    description: "Create a brand-new JSON document in data/<doc>.json.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Document name without .json extension." },
        data: { description: "Initial JSON value for the new document." },
      },
      required: ["doc", "data"],
      additionalProperties: false,
    },
  },
  {
    name: "patch_document",
    description:
      "Apply an RFC 6902 JSON Patch array to a writable document, persist it to disk, recompute dependent derived views, and broadcast patches live to all connected browsers. Supports expectedRev for optimistic concurrency and dryRun to preview changes without saving.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Document name without .json extension." },
        patch: {
          type: "array",
          description: "RFC 6902 JSON Patch operations array.",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["add", "remove", "replace", "move", "copy", "test"] },
              path: { type: "string" },
              from: { type: "string" },
              value: {},
            },
            required: ["op", "path"],
          },
        },
        expectedRev: {
          type: "integer",
          minimum: 1,
          description: "Optional optimistic concurrency guard: refuses patch if current document revision differs.",
        },
        dryRun: {
          type: "boolean",
          description: "When true, evaluates all access and schema rules and returns the projected preview + diff without persisting or broadcasting.",
        },
      },
      required: ["doc", "patch"],
      additionalProperties: false,
    },
  },
];

function ok(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function err(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolText(value: unknown, isError = false) {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function listVisibleDocs(ctx: McpContext): Promise<DocumentInfo[]> {
  return ctx.listDocuments ? ctx.listDocuments() : ctx.store.listInfo();
}

async function applyFallbackPatch(
  ctx: McpContext,
  doc: string,
  patch: JsonPatchOperation[],
  opts: PatchDocumentOptions,
): Promise<unknown> {
  if (opts.expectedRev !== undefined || opts.dryRun) {
    return ctx.store.transaction([doc], async (tx) => {
      const current = await tx.get(doc);
      if (opts.expectedRev !== undefined) {
        const currentRev = ctx.store.getRevision(doc);
        if (currentRev !== opts.expectedRev) {
          throw new Error(`Revision conflict on "${doc}": expected rev ${opts.expectedRev}, current rev is ${currentRev}`);
        }
      }
      const next = applyPatch(current, patch);
      if (!opts.dryRun) tx.set(doc, next);
      return next;
    });
  }
  return ctx.store.patch(doc, patch);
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
      if (!isJsonPatch(args.patch)) {
        return toolText("Expected patch to be an RFC 6902 JSON Patch array", true);
      }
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
        : await applyFallbackPatch(ctx, doc, args.patch, { expectedRev, dryRun });
      const rev = ctx.store.getRevision(doc);

      if (dryRun) {
        const diff = before !== undefined ? diffJson(before, updated) : args.patch;
        return toolText({ doc, dryRun: true, rev, wouldChange: diff.length > 0, diff, document: updated });
      }
      return toolText({ doc, rev, patch: args.patch, document: updated });
    }

    default:
      return toolText(`Unknown tool "${name}"`, true);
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

  try {
    switch (req.method) {
      case "initialize":
        return ok(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: { subscribe: true }, prompts: {} },
          serverInfo: SERVER_INFO,
          instructions: MCP_INSTRUCTIONS,
        });

      case "ping":
        return ok(id, {});

      case "tools/list": {
        const allowedDocs = ctx.listDocuments
          ? new Set((await ctx.listDocuments()).map((d) => d.name))
          : undefined;
        const schemaNote = ctx.schemas ? describeSchemasForMcp(ctx.schemas, allowedDocs) : "";
        const tools = schemaNote
          ? TOOLS.map((t) =>
              t.name === "patch_document" ? { ...t, description: `${t.description}\n\n${schemaNote}` } : t,
            )
          : TOOLS;
        return ok(id, { tools });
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
            contents: [{ uri, mimeType: "text/markdown", text: buildMcpGuide(docs, ctx.schemas) }],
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

      case "prompts/list":
        return ok(id, {
          prompts: [
            {
              name: MCP_GUIDE_PROMPT,
              description: "Get live instructions, accessible documents, and schema rules for working with this Patchwork app.",
            },
          ],
        });

      case "prompts/get": {
        const name = typeof req.params?.name === "string" ? req.params.name : "";
        if (name !== MCP_GUIDE_PROMPT) return err(id, -32602, `Unknown prompt "${name}"`);
        const docs = await listVisibleDocs(ctx);
        return ok(id, {
          description: "Live Patchwork agent guide",
          messages: [{ role: "user", content: { type: "text", text: buildMcpGuide(docs, ctx.schemas) } }],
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
