import { readFileSync } from "node:fs";
import { matchesAccessRule, type AccessRule } from "./access.ts";
import type { Actor } from "./auth.ts";
import type {
  BatchPatchEntry,
  BatchPatchOptions,
  BatchPatchResultItem,
  PatchDocumentOptions,
} from "./doc-access.ts";
import { applyPatch, isJsonPatch, isRecord, type JsonPatchOperation } from "./json-patch.ts";
import type { DocumentInfo, JsonDocumentStore } from "./store.ts";

export interface McpExtContext {
  actor: Actor | null;
  roles: ReadonlySet<string>;
  store: JsonDocumentStore;
  docs?: DocumentInfo[];
  origin?: string;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments?: McpPromptArgument[];
  /** Access rule controlling who can list/get this prompt (defaults to "all" when auth is enabled). */
  access?: AccessRule;
  content:
    | string
    | ((ctx: McpExtContext, args: Record<string, string>) => string | Promise<string>);
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean>;
  /** Access rule controlling who can list/call this tool (defaults to "all" when auth is enabled). */
  access?: AccessRule;
  handler: (args: Record<string, unknown>, ctx: McpExtContext) => unknown | Promise<unknown>;
}

export interface McpExtensionOptions {
  /** Extra domain instructions appended to MCP `initialize` `instructions`. */
  instructions?: string;
  /** Extra markdown appended to `patchwork://guide` (or dynamic builder). */
  guide?: string | ((ctx: McpExtContext) => string | Promise<string>);
  /** App-defined MCP prompts (e.g. domain skills). */
  prompts?: McpPromptDefinition[];
  /** App-defined MCP tools. */
  tools?: McpToolDefinition[];
}

/** Reads a markdown skill file from disk for use in `mcp.instructions`, `mcp.guide`, or `mcp.prompts`. */
export function loadMarkdownSkill(filePath: string): string {
  return readFileSync(filePath, "utf8").trim();
}

export function canAccessMcpExt(
  rule: AccessRule | undefined,
  actor: Actor | null | undefined,
  roles: ReadonlySet<string>,
  hasAuth: boolean,
): boolean {
  if (!hasAuth) return true;
  return matchesAccessRule(rule ?? "all", actor ?? null, { roles });
}

export function mergeMcpExtensions(
  ...exts: Array<McpExtensionOptions | undefined>
): McpExtensionOptions | undefined {
  const active = exts.filter((e): e is McpExtensionOptions => Boolean(e));
  if (active.length === 0) return undefined;
  const instructions = active
    .map((e) => e.instructions?.trim())
    .filter((s): s is string => Boolean(s))
    .join("\n\n");
  const guideParts = active.map((e) => e.guide).filter((g): g is NonNullable<typeof g> => Boolean(g));
  const prompts = active.flatMap((e) => e.prompts ?? []);
  const tools = active.flatMap((e) => e.tools ?? []);

  return {
    ...(instructions ? { instructions } : {}),
    ...(guideParts.length === 1
      ? { guide: guideParts[0] }
      : guideParts.length > 1
        ? {
            guide: async (ctx) => {
              const out: string[] = [];
              for (const g of guideParts) {
                const text = typeof g === "function" ? await g(ctx) : g;
                if (text.trim()) out.push(text.trim());
              }
              return out.join("\n\n");
            },
          }
        : {}),
    ...(prompts.length ? { prompts } : {}),
    ...(tools.length ? { tools } : {}),
  };
}

export function parseBatchEntries(
  raw: unknown,
): { ok: true; entries: BatchPatchEntry[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'Expected non-empty "patches" array' };
  }
  const entries: BatchPatchEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isRecord(item) || typeof item.doc !== "string" || !item.doc) {
      return { ok: false, error: `patches[${i}] requires a non-empty "doc" string` };
    }
    if (!isJsonPatch(item.patch)) {
      return { ok: false, error: `patches[${i}].patch must be an RFC 6902 JSON Patch array` };
    }
    let expectedRev: number | undefined;
    if (item.expectedRev !== undefined) {
      if (typeof item.expectedRev !== "number" || !Number.isInteger(item.expectedRev) || item.expectedRev < 1) {
        return { ok: false, error: `patches[${i}].expectedRev must be a positive integer` };
      }
      expectedRev = item.expectedRev;
    }
    entries.push({ doc: item.doc, patch: item.patch, expectedRev });
  }
  return { ok: true, entries };
}

export async function applyFallbackPatch(
  store: JsonDocumentStore,
  doc: string,
  patch: JsonPatchOperation[],
  opts: PatchDocumentOptions,
): Promise<unknown> {
  if (opts.expectedRev !== undefined || opts.dryRun) {
    return store.transaction([doc], async (tx) => {
      const current = await tx.get(doc);
      if (opts.expectedRev !== undefined) {
        const currentRev = store.getRevision(doc);
        if (currentRev !== opts.expectedRev) {
          throw new Error(`Revision conflict on "${doc}": expected rev ${opts.expectedRev}, current rev is ${currentRev}`);
        }
      }
      const next = applyPatch(current, patch);
      if (!opts.dryRun) tx.set(doc, next);
      return next;
    });
  }
  return store.patch(doc, patch);
}

export async function applyFallbackBatchPatch(
  store: JsonDocumentStore,
  entries: BatchPatchEntry[],
  opts: BatchPatchOptions,
): Promise<BatchPatchResultItem[]> {
  const names = entries.map((e) => e.doc);
  const work = await store.transaction(names, async (tx) => {
    const docs: Record<string, unknown> = {};
    for (const name of new Set(names)) docs[name] = await tx.get(name);
    for (const entry of entries) {
      if (entry.expectedRev !== undefined) {
        const cur = store.getRevision(entry.doc);
        if (cur !== entry.expectedRev) {
          throw new Error(`Revision conflict on "${entry.doc}": expected rev ${entry.expectedRev}, current rev is ${cur}`);
        }
      }
      docs[entry.doc] = applyPatch(docs[entry.doc], entry.patch);
    }
    if (!opts.dryRun) {
      for (const [name, val] of Object.entries(docs)) tx.set(name, val);
    }
    return docs;
  });
  return entries.map((e) => ({ doc: e.doc, rev: store.getRevision(e.doc), document: work[e.doc] }));
}

const READ_ONLY_HINTS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const PATCH_OPS_SCHEMA = {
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
};

export const CORE_MCP_TOOLS = [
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
        patch: PATCH_OPS_SCHEMA,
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
  {
    name: "patch_documents",
    description:
      "Atomically apply RFC 6902 JSON Patches across multiple documents in a single transaction (e.g. create a contact in one doc and reference it in another). All schema/rule checks run together; if any patch fails, nothing is saved.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        patches: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              doc: { type: "string", description: "Document name without .json extension." },
              patch: PATCH_OPS_SCHEMA,
              expectedRev: { type: "integer", minimum: 1 },
            },
            required: ["doc", "patch"],
            additionalProperties: false,
          },
        },
        dryRun: {
          type: "boolean",
          description: "When true, validates all patches and returns projected previews without persisting.",
        },
      },
      required: ["patches"],
      additionalProperties: false,
    },
  },
];
