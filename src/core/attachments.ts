import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { matchesAccessRule, type AccessContext, type AccessRule } from "./access.ts";
import type { Actor } from "./auth.ts";
import { sealToken, tryUnsealToken } from "./crypto.ts";
import { isRecord } from "./json-patch.ts";
import type { McpToolDefinition } from "./mcp-ext.ts";
import { isSameOrigin, type ProxyConfig } from "./proxy.ts";
import { collectScopeDocsFromRule, extractScopeRules } from "./scope.ts";

export const DEFAULT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_UPLOAD_TOKEN_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_ATTACHMENT_MIME_TYPES = [
  "image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf", "text/csv", "text/plain",
];

const INLINE_SAFE_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"]);
const VALID_FILE_ID = /^[a-z0-9_-]+$/;
const MAX_USED_NONCES = 2_000;

export interface AttachmentsOptions {
  /** Subdirectory inside `dataDir` for stored files (default `"files"`). */
  dir?: string;
  /** Access rule for requesting signed upload URLs and `POST /uploads` (default `"all"`). Supports `{ scope }`. */
  upload?: AccessRule;
  /** Access rule for downloading `GET /files/:id` (default `"all"`). Supports `{ scope }`. */
  read?: AccessRule;
  /** Allowed MIME types (default JPEG, PNG, WebP, GIF, PDF, CSV, plain text; SVG/HTML excluded). */
  allowedMimeTypes?: string[];
  /** Maximum upload size in bytes (default 10 MB). */
  maxBytes?: number;
  /** Signed upload token lifetime in ms (default 5 minutes). */
  tokenTtlMs?: number;
}

export interface AttachmentMetadata {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string;
  uploadedAt: string;
  scope?: string;
}

interface SealedUploadPayload {
  id: string;
  nonce: string;
  filename: string;
  contentType: string;
  maxBytes: number;
  actorId: string;
  exp: number;
  scope?: string;
}

export interface AttachmentsManagerDeps {
  dataDir: string;
  rootToken: string | null;
  sealKey: Buffer | null;
  options: AttachmentsOptions;
  readDocs?: (names: Iterable<string>) => Promise<Record<string, unknown>>;
  recordActivity?: (actor: Actor | null, doc: string, summary: string) => Promise<void>;
}

const normalizeMime = (raw: string | null | undefined): string => (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
const normalizeScope = (raw: unknown): string | undefined => (typeof raw === "string" && raw.trim() ? raw.trim() : undefined);

function sanitizeFilename(raw: string | null | undefined, fallbackId: string): string {
  const cleaned = (raw ?? "").replace(/[\r\n"\\/]/g, "_").replace(/[^\x20-\x7e]/g, "_").trim().slice(0, 120);
  return cleaned || fallbackId;
}

function writeFileAtomicBytes(targetPath: string, data: Uint8Array | string): void {
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, data);
  renameSync(tmpPath, targetPath);
}

function buildScopeCtx(rule: AccessRule, roles: ReadonlySet<string>, scope: string | undefined, docs?: Record<string, unknown>): AccessContext {
  const trimmed = normalizeScope(scope);
  if (!trimmed) return { roles, docs };
  const item: Record<string, unknown> = { scope: trimmed };
  for (const s of extractScopeRules(rule)) {
    const field = s.itemField ?? s.scopeField;
    if (field !== "$id") item[field] = trimmed;
  }
  return { roles, docs, itemId: trimmed, item };
}

export function createAttachmentsManager(deps: AttachmentsManagerDeps) {
  const { dataDir, rootToken, options, readDocs, recordActivity } = deps;
  const filesDir = join(dataDir, options.dir ?? "files");
  const uploadRule = options.upload ?? "all";
  const readRule = options.read ?? "all";
  const uploadScopeDocs = collectScopeDocsFromRule(uploadRule);
  const readScopeDocs = collectScopeDocsFromRule(readRule);
  const uploadIsScoped = uploadScopeDocs.size > 0;
  const readIsScoped = readScopeDocs.size > 0;
  const allowedMimes = new Set((options.allowedMimeTypes ?? DEFAULT_ATTACHMENT_MIME_TYPES).map((m) => m.toLowerCase()));
  const maxBytes = options.maxBytes ?? DEFAULT_ATTACHMENT_MAX_BYTES;
  const tokenTtlMs = options.tokenTtlMs ?? DEFAULT_UPLOAD_TOKEN_TTL_MS;
  const signingKey = deps.sealKey ?? randomBytes(32);
  const usedNonces = new Map<string, number>();

  function pruneNonces(now: number): void {
    for (const [nonce, exp] of usedNonces) if (exp <= now) usedNonces.delete(nonce);
    while (usedNonces.size > MAX_USED_NONCES) {
      const oldest = usedNonces.keys().next().value;
      if (!oldest) break;
      usedNonces.delete(oldest);
    }
  }

  async function canUpload(actor: Actor | null, roles: ReadonlySet<string>, scope?: string): Promise<boolean> {
    if (!rootToken) return true;
    const docs = uploadIsScoped && readDocs ? await readDocs(uploadScopeDocs) : undefined;
    return matchesAccessRule(uploadRule, actor, buildScopeCtx(uploadRule, roles, scope, docs));
  }

  async function canReadFile(actor: Actor | null, roles: ReadonlySet<string>, scope?: string): Promise<boolean> {
    if (!rootToken) return true;
    const docs = readIsScoped && readDocs ? await readDocs(readScopeDocs) : undefined;
    return matchesAccessRule(readRule, actor, buildScopeCtx(readRule, roles, scope, docs));
  }

  function saveAttachment(id: string, bytes: Uint8Array, filename: string, contentType: string, actorId: string, scope?: string): AttachmentMetadata {
    mkdirSync(filesDir, { recursive: true });
    const cleanScope = normalizeScope(scope);
    const meta: AttachmentMetadata = {
      id,
      filename: sanitizeFilename(filename, id),
      contentType,
      sizeBytes: bytes.byteLength,
      uploadedBy: actorId,
      uploadedAt: new Date().toISOString(),
      ...(cleanScope ? { scope: cleanScope } : {}),
    };
    writeFileAtomicBytes(join(filesDir, id), bytes);
    writeFileAtomicBytes(join(filesDir, `${id}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
  }

  function createSignedUpload(
    input: { filename: string; contentType: string; sizeBytes?: number; scope?: string },
    actor: Actor | null,
    origin: string,
  ) {
    const mime = normalizeMime(input.contentType);
    if (!mime || !allowedMimes.has(mime)) {
      throw new Error(`Unsupported contentType "${input.contentType}". Allowed: ${[...allowedMimes].join(", ")}`);
    }
    if (input.sizeBytes !== undefined) {
      if (typeof input.sizeBytes !== "number" || !Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
        throw new Error('Expected "sizeBytes" to be a positive number');
      }
      if (input.sizeBytes > maxBytes) throw new Error(`File exceeds maximum size of ${maxBytes} bytes`);
    }
    const id = `f_${randomBytes(12).toString("hex")}`;
    const filename = sanitizeFilename(input.filename, id);
    const cleanScope = normalizeScope(input.scope);
    const exp = Date.now() + tokenTtlMs;
    const payload: SealedUploadPayload = {
      id, nonce: randomBytes(12).toString("hex"), filename, contentType: mime,
      maxBytes: input.sizeBytes ? Math.min(Math.ceil(input.sizeBytes), maxBytes) : maxBytes,
      actorId: actor?.memberId ?? "anonymous", exp,
      ...(cleanScope ? { scope: cleanScope } : {}),
    };
    const token = sealToken(JSON.stringify(payload), signingKey);
    return {
      fileId: id,
      uploadUrl: new URL(`/uploads/${token}`, origin).toString(),
      method: "PUT",
      fileUrl: `/files/${id}`,
      filename, contentType: mime, maxBytes: payload.maxBytes,
      expiresAt: new Date(exp).toISOString(),
      ...(cleanScope ? { scope: cleanScope } : {}),
    };
  }

  const mcpTool: McpToolDefinition = {
    name: "request_upload_url",
    description:
      "Mint a short-lived, single-use signed PUT URL to upload a binary attachment (e.g. receipt image or PDF). After uploading via HTTP PUT with matching Content-Type, reference the returned fileUrl (/files/<fileId>) in your document.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    access: uploadIsScoped ? "all" : uploadRule,
    inputSchema: {
      type: "object",
      properties: {
        filename: { type: "string", description: "Original file name (e.g. receipt-2026-12.pdf)." },
        contentType: { type: "string", description: `MIME type. Allowed: ${[...allowedMimes].join(", ")}` },
        sizeBytes: { type: "integer", minimum: 1, description: `Optional expected byte size (max ${maxBytes}).` },
        scope: { type: "string", description: "Optional scope/tenant ID (e.g. bookId) restricting upload and download access." },
      },
      required: ["filename", "contentType"],
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const filename = typeof args.filename === "string" ? args.filename : "";
      const contentType = typeof args.contentType === "string" ? args.contentType : "";
      const sizeBytes = typeof args.sizeBytes === "number" ? args.sizeBytes : undefined;
      const scope = normalizeScope(args.scope);
      if (!filename.trim() || !contentType.trim()) throw new Error('Expected non-empty "filename" and "contentType"');
      if (rootToken && !(await canUpload(ctx.actor, ctx.roles, scope))) throw new Error("Upload access denied");
      return createSignedUpload({ filename, contentType, sizeBytes, scope }, ctx.actor, ctx.origin ?? "http://localhost");
    },
  };

  async function handlePutUpload(req: Request, token: string): Promise<Response> {
    const raw = tryUnsealToken(token, signingKey);
    if (!raw) return Response.json({ error: "Invalid or expired upload token" }, { status: 403 });
    let payload: SealedUploadPayload;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed) || typeof parsed.id !== "string" || typeof parsed.exp !== "number") {
        return Response.json({ error: "Invalid upload token" }, { status: 403 });
      }
      payload = parsed as unknown as SealedUploadPayload;
    } catch {
      return Response.json({ error: "Invalid upload token" }, { status: 403 });
    }

    const now = Date.now();
    pruneNonces(now);
    if (payload.exp <= now) return Response.json({ error: "Upload URL has expired" }, { status: 410 });
    if (usedNonces.has(payload.nonce) || !VALID_FILE_ID.test(payload.id)) {
      return Response.json({ error: "Upload URL has already been used" }, { status: 409 });
    }
    const reqMime = normalizeMime(req.headers.get("content-type"));
    if (reqMime && reqMime !== payload.contentType) {
      return Response.json({ error: `Content-Type mismatch: expected "${payload.contentType}", got "${reqMime}"` }, { status: 415 });
    }
    const declaredLen = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLen) && declaredLen > payload.maxBytes) {
      return Response.json({ error: `File exceeds maximum size of ${payload.maxBytes} bytes` }, { status: 413 });
    }

    const buf = new Uint8Array(await req.arrayBuffer());
    if (buf.byteLength === 0) return Response.json({ error: "Empty upload body" }, { status: 400 });
    if (buf.byteLength > payload.maxBytes) {
      return Response.json({ error: `File exceeds maximum size of ${payload.maxBytes} bytes` }, { status: 413 });
    }

    usedNonces.set(payload.nonce, payload.exp);
    const meta = saveAttachment(payload.id, buf, payload.filename, payload.contentType, payload.actorId, payload.scope);
    void recordActivity?.(null, "files", `uploaded ${meta.filename} (${meta.id})`);
    return Response.json({ ok: true, ...meta, url: `/files/${meta.id}` }, { status: 201 });
  }

  async function handlePostUpload(req: Request, actor: Actor | null, roles: ReadonlySet<string>): Promise<Response> {
    if (rootToken && uploadRule !== "public" && !actor) {
      return Response.json({ error: "Authentication required" }, { status: 401 });
    }
    const reqType = normalizeMime(req.headers.get("content-type"));
    let scope = normalizeScope(new URL(req.url).searchParams.get("scope") ?? req.headers.get("x-upload-scope"));
    if (reqType !== "multipart/form-data" || scope) {
      if (!(await canUpload(actor, roles, scope))) return Response.json({ error: "Upload access denied" }, { status: 403 });
    }

    let filename = "";
    let contentType = "";
    let bytes: Uint8Array;
    if (reqType === "multipart/form-data") {
      const declaredLen = Number(req.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes + 64 * 1024) {
        return Response.json({ error: `File exceeds maximum size of ${maxBytes} bytes` }, { status: 413 });
      }
      const form = await req.formData();
      if (!scope) {
        scope = normalizeScope(form.get("scope"));
        if (!(await canUpload(actor, roles, scope))) return Response.json({ error: "Upload access denied" }, { status: 403 });
      }
      const file = form.get("file");
      if (!(file instanceof File)) return Response.json({ error: 'Expected multipart form field "file"' }, { status: 400 });
      if (file.size > maxBytes) return Response.json({ error: `File exceeds maximum size of ${maxBytes} bytes` }, { status: 413 });
      filename = file.name || "upload";
      contentType = normalizeMime(file.type);
      bytes = new Uint8Array(await file.arrayBuffer());
    } else {
      const declaredLen = Number(req.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        return Response.json({ error: `File exceeds maximum size of ${maxBytes} bytes` }, { status: 413 });
      }
      contentType = reqType;
      filename = req.headers.get("x-filename") ?? "upload";
      bytes = new Uint8Array(await req.arrayBuffer());
    }

    if (!contentType || !allowedMimes.has(contentType)) {
      return Response.json({ error: `Unsupported contentType "${contentType}". Allowed: ${[...allowedMimes].join(", ")}` }, { status: 415 });
    }
    if (bytes.byteLength === 0) return Response.json({ error: "Empty upload body" }, { status: 400 });
    if (bytes.byteLength > maxBytes) return Response.json({ error: `File exceeds maximum size of ${maxBytes} bytes` }, { status: 413 });

    const id = `f_${randomBytes(12).toString("hex")}`;
    const meta = saveAttachment(id, bytes, filename, contentType, actor?.memberId ?? "anonymous", scope);
    void recordActivity?.(actor, "files", `uploaded ${meta.filename} (${meta.id})`);
    return Response.json({ ok: true, ...meta, url: `/files/${meta.id}` }, { status: 201 });
  }

  async function handleGetFile(_req: Request, id: string, actor: Actor | null, roles: ReadonlySet<string>): Promise<Response> {
    if (rootToken && readRule !== "public" && !actor) return new Response("Authentication required", { status: 401 });
    if (!readIsScoped && !(await canReadFile(actor, roles))) return new Response("Read access denied", { status: 403 });
    if (!VALID_FILE_ID.test(id)) return new Response("Not found", { status: 404 });

    const dataPath = join(filesDir, id);
    const metaPath = join(filesDir, `${id}.meta.json`);
    if (!existsSync(dataPath) || !existsSync(metaPath)) return new Response("Not found", { status: 404 });

    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as AttachmentMetadata;
    if (readIsScoped && !(await canReadFile(actor, roles, meta.scope))) {
      return new Response("Read access denied", { status: 403 });
    }
    const disposition = INLINE_SAFE_MIME.has(meta.contentType) ? "inline" : "attachment";
    return new Response(Bun.file(dataPath), {
      status: 200,
      headers: {
        "content-type": meta.contentType,
        "content-disposition": `${disposition}; filename="${sanitizeFilename(meta.filename, id)}"`,
        "x-content-type-options": "nosniff",
        "cache-control": readIsScoped ? "private, no-cache" : "private, max-age=3600",
      },
    });
  }

  return { mcpTool, uploadRule, readRule, createSignedUpload, handlePutUpload, handlePostUpload, handleGetFile };
}

export type AttachmentsManager = ReturnType<typeof createAttachmentsManager>;

export function createAttachmentRoutes<TSrv>(deps: {
  attachments: AttachmentsManager;
  rootToken: string | null;
  proxyConfig?: ProxyConfig;
  resolveRoles: (actor: Actor | null) => Promise<Set<string>>;
  authWithLimit: (
    req: Request,
    srv: TSrv,
    requireAuth: boolean,
  ) => Promise<{ limited: true; actor: null } | { limited: false; actor: Actor | null }>;
}) {
  const { attachments, rootToken, proxyConfig, resolveRoles, authWithLimit } = deps;
  return {
    "/uploads/:token": {
      PUT: (req: Request & { params: { token: string } }) => attachments.handlePutUpload(req, req.params.token),
    },
    "/uploads": {
      POST: async (req: Request, srv: TSrv) => {
        if (!isSameOrigin(req, proxyConfig)) {
          return Response.json({ error: "Cross-origin requests are not allowed" }, { status: 403 });
        }
        const auth = await authWithLimit(req, srv, Boolean(rootToken && attachments.uploadRule !== "public"));
        if (auth.limited) return Response.json({ error: "Too many invalid authentication attempts" }, { status: 429 });
        return attachments.handlePostUpload(req, auth.actor, await resolveRoles(auth.actor));
      },
    },
    "/files/:id": {
      GET: async (req: Request & { params: { id: string } }, srv: TSrv) => {
        const auth = await authWithLimit(req, srv, Boolean(rootToken && attachments.readRule !== "public"));
        if (auth.limited) return new Response("Too many invalid authentication attempts", { status: 429 });
        return attachments.handleGetFile(req, req.params.id, auth.actor, await resolveRoles(auth.actor));
      },
    },
  };
}
