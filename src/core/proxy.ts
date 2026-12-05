export interface ProxyConfig {
  trustProxy: boolean;
  publicOrigin: string | null;
}

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);

export function resolveTrustProxy(option?: boolean): boolean {
  if (option !== undefined) return option;
  const raw = process.env.TRUST_PROXY?.trim().toLowerCase();
  return raw ? TRUTHY_ENV.has(raw) : false;
}

export function resolvePublicOrigin(option?: string | null): string | null {
  const raw = option !== undefined ? option : (process.env.PUBLIC_ORIGIN ?? null);
  if (!raw || !raw.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid PUBLIC_ORIGIN "${raw}": expected a full http:// or https:// origin`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid PUBLIC_ORIGIN "${raw}": protocol must be http: or https:`);
  }
  return parsed.origin;
}

function firstForwardedToken(header: string | null): string | null {
  if (!header) return null;
  const first = header.split(",")[0]?.trim();
  return first || null;
}

function lastForwardedToken(header: string | null): string | null {
  if (!header) return null;
  const parts = header.split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : null;
}

export function resolveClientIp(
  req: Request,
  directIp: string | null | undefined,
  config?: ProxyConfig,
): string {
  if (config?.trustProxy) {
    const forwarded = lastForwardedToken(req.headers.get("x-forwarded-for"));
    if (forwarded) return forwarded;
    const realIp = req.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  }
  return directIp && directIp.trim() ? directIp.trim() : "local";
}

export function isSecureRequest(req: Request, config?: ProxyConfig): boolean {
  if (config?.publicOrigin?.startsWith("https://")) return true;
  try {
    if (new URL(req.url).protocol === "https:") return true;
  } catch {
    // Ignore malformed URL
  }
  const allowForwarded = config ? config.trustProxy : true;
  if (!allowForwarded) return false;
  return firstForwardedToken(req.headers.get("x-forwarded-proto"))?.toLowerCase() === "https";
}

export function resolveEffectiveOrigin(req: Request, config?: ProxyConfig): string {
  if (config?.publicOrigin) return config.publicOrigin;
  const url = new URL(req.url);
  if (!config?.trustProxy) return url.origin;

  const fwdProto = firstForwardedToken(req.headers.get("x-forwarded-proto"))?.toLowerCase();
  const protocol = fwdProto === "https" || fwdProto === "http" ? `${fwdProto}:` : url.protocol;
  const host = firstForwardedToken(req.headers.get("x-forwarded-host")) ?? req.headers.get("host")?.trim() ?? url.host;
  return `${protocol}//${host}`;
}

export function isSameOrigin(req: Request, config?: ProxyConfig): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    if (config?.publicOrigin) {
      return originUrl.origin === config.publicOrigin;
    }
    if (config?.trustProxy) {
      return originUrl.origin === resolveEffectiveOrigin(req, config);
    }
    return originUrl.host === new URL(req.url).host;
  } catch {
    return false;
  }
}

export const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;

export async function readJsonWithLimit(
  req: Request,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; message: string }> {
  const lenHeader = req.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, message: "Request body too large" };
    }
  }
  const text = await req.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, status: 413, message: "Request body too large" };
  }
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, message: "Invalid JSON payload" };
  }
}

export const DEFAULT_HTML_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' data: ws: wss:; frame-ancestors 'none'; base-uri 'self'";

export function withSecurityHeaders(
  res: Response,
  secure: boolean,
  isHtml = false,
  csp?: string,
): Response {
  const headers = new Headers(res.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "no-referrer");
  if (secure) headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  if (isHtml && !headers.has("content-security-policy")) {
    headers.set("content-security-policy", csp ?? DEFAULT_HTML_CSP);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
