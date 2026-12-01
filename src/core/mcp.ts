import pkg from "../../package.json";
import { isJsonPatch, type JsonPatchOperation } from "./json-patch.ts";
import { describeSchemasForMcp, type DocumentSchemas } from "./schema.ts";
import type { DocumentInfo, JsonDocumentStore } from "./store.ts";

export interface McpContext {
  store: JsonDocumentStore;
  schemas?: DocumentSchemas;
  listDocuments?: () => Promise<DocumentInfo[]>;
  readDocument?: (doc: string) => Promise<unknown>;
  createDocument?: (doc: string, data: unknown) => Promise<unknown>;
  patchDocument?: (doc: string, patch: JsonPatchOperation[]) => Promise<unknown>;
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

export interface StdioBridgeOptions {
  endpoint?: string;
  token?: string;
  input?: ReadableStream<Uint8Array>;
  write?: (chunk: string) => void;
}

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = {
  name: "patchwork-mcp",
  version: pkg.version,
};

const TOOLS = [
  {
    name: "list_documents",
    description:
      "List available JSON documents and read-only derived views with metadata.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_document",
    description: "Read the current JSON contents of a document or derived view.",
    inputSchema: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Document or view name without .json extension.",
        },
      },
      required: ["doc"],
      additionalProperties: false,
    },
  },
  {
    name: "create_document",
    description: "Create a brand-new JSON document in data/<doc>.json.",
    inputSchema: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Document name without .json extension.",
        },
        data: {
          description: "Initial JSON value for the new document.",
        },
      },
      required: ["doc", "data"],
      additionalProperties: false,
    },
  },
  {
    name: "patch_document",
    description:
      "Apply an RFC 6902 JSON Patch array to a writable document, persist it to disk, recompute dependent derived views, and broadcast patches live to all connected browsers.",
    inputSchema: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Document name without .json extension.",
        },
        patch: {
          type: "array",
          description: "RFC 6902 JSON Patch operations array.",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: ["add", "remove", "replace", "move", "copy", "test"],
              },
              path: { type: "string" },
              from: { type: "string" },
              value: {},
            },
            required: ["op", "path"],
          },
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

function err(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolText(value: unknown, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

async function listVisibleDocs(ctx: McpContext): Promise<DocumentInfo[]> {
  return ctx.listDocuments ? ctx.listDocuments() : ctx.store.listInfo();
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpContext,
) {
  switch (name) {
    case "list_documents": {
      const documents = (await listVisibleDocs(ctx)).map((d) => {
        const schema = ctx.schemas?.[d.name];
        return schema ? { ...d, schema } : d;
      });
      return toolText({ documents });
    }

    case "get_document": {
      const doc = typeof args.doc === "string" ? args.doc : "";
      if (!doc) {
        return toolText('Expected "doc" argument', true);
      }
      const data = await (ctx.readDocument ? ctx.readDocument(doc) : ctx.store.get(doc));
      return toolText(data);
    }

    case "create_document": {
      const doc = typeof args.doc === "string" ? args.doc : "";
      if (!doc || !("data" in args)) {
        return toolText('Expected "doc" and "data" arguments', true);
      }
      const created = await (ctx.createDocument ? ctx.createDocument(doc, args.data) : ctx.store.create(doc, args.data));
      return toolText({ doc, document: created });
    }

    case "patch_document": {
      const doc = typeof args.doc === "string" ? args.doc : "";
      if (!doc) {
        return toolText('Expected "doc" argument', true);
      }
      if (!isJsonPatch(args.patch)) {
        return toolText("Expected patch to be an RFC 6902 JSON Patch array", true);
      }
      const updated = await (ctx.patchDocument ? ctx.patchDocument(doc, args.patch) : ctx.store.patch(doc, args.patch));
      return toolText({ doc, patch: args.patch, document: updated });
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

  if (
    req.method === "notifications/initialized" ||
    req.method.startsWith("notifications/")
  ) {
    return null;
  }

  try {
    switch (req.method) {
      case "initialize":
        return ok(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: SERVER_INFO,
        });

      case "ping":
        return ok(id, {});

      case "tools/list": {
        const allowedDocs = ctx.listDocuments
          ? new Set((await ctx.listDocuments()).map((d) => d.name))
          : undefined;
        const schemaNote = ctx.schemas
          ? describeSchemasForMcp(ctx.schemas, allowedDocs)
          : "";
        const tools = schemaNote
          ? TOOLS.map((t) =>
              t.name === "patch_document"
                ? { ...t, description: `${t.description}\n\n${schemaNote}` }
                : t,
            )
          : TOOLS;
        return ok(id, { tools });
      }

      case "tools/call": {
        const params = req.params ?? {};
        const name = typeof params.name === "string" ? params.name : "";
        const args =
          typeof params.arguments === "object" &&
          params.arguments !== null &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!name) {
          return err(id, -32602, "Missing tool name");
        }
        try {
          const result = await callTool(name, args, ctx);
          return ok(id, result);
        } catch (error) {
          return ok(
            id,
            toolText(
              error instanceof Error ? error.message : "Tool execution failed",
              true,
            ),
          );
        }
      }

      case "resources/list": {
        const docs = await listVisibleDocs(ctx);
        return ok(id, {
          resources: docs.map((info) => ({
            uri: `doc://${info.name}`,
            name: info.kind === "view" ? `${info.name} (view)` : `${info.name}.json`,
            mimeType: "application/json",
            description:
              info.kind === "view"
                ? `Read-only derived view from: ${info.deps?.join(", ") ?? ""}`
                : `Live JSON document data/${info.name}.json`,
          })),
        });
      }

      case "resources/read": {
        const uri = typeof req.params?.uri === "string" ? req.params.uri : "";
        if (!uri.startsWith("doc://")) {
          return err(id, -32602, `Unsupported resource URI "${uri}"`);
        }
        const doc = uri.slice("doc://".length);
        const data = await (ctx.readDocument ? ctx.readDocument(doc) : ctx.store.get(doc));
        return ok(id, {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            },
          ],
        });
      }

      default:
        return isNotification
          ? null
          : err(id, -32601, `Method not found: ${req.method}`);
    }
  } catch (error) {
    return isNotification
      ? null
      : err(
          id,
          -32603,
          error instanceof Error ? error.message : "Internal MCP error",
        );
  }
}

export async function runStdioBridge(
  options: StdioBridgeOptions = {},
): Promise<void> {
  const endpoint =
    options.endpoint ??
    `${(process.env.PATCHWORK_SERVER_URL ?? process.env.HELLO_SERVER_URL ?? "http://localhost:3000").replace(/\/$/, "")}/mcp`;
  const token = options.token ?? process.env.AUTH_TOKEN ?? process.env.ROOT_TOKEN;
  const reader = (options.input ?? Bun.stdin.stream()).getReader();
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);

        if (line) {
          try {
            const res = await fetch(endpoint, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
              },
              body: line,
            });
            if (res.status !== 202) {
              const text = await res.text();
              if (text) write(`${text}\n`);
            }
          } catch (error) {
            let id: string | number | null = null;
            try {
              const parsed = JSON.parse(line) as JsonRpcRequest;
              if (parsed.id !== undefined) id = parsed.id;
            } catch {
              // ignore parse failure
            }
            const failure = err(
              id,
              -32000,
              `Failed to reach ${endpoint}: ${error instanceof Error ? error.message : String(error)}`,
            );
            write(`${JSON.stringify(failure)}\n`);
          }
        }

        newlineIdx = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

if (import.meta.main) {
  await runStdioBridge();
}
