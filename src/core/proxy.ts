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

export function resolveClientIp(
  req: Request,
  directIp: string | null | undefined,
  config?: ProxyConfig,
): string {
  if (config?.trustProxy) {
    const forwarded = firstForwardedToken(req.headers.get("x-forwarded-for"));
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
