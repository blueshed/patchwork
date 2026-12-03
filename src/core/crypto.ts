import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const AUTH_COOKIE_NAME = "auth";
export const AUTH_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export function generateToken(): string {
  return randomBytes(16).toString("base64url");
}

export function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

export function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function deriveSealKey(secret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.from("hello-auth-v1"),
      Buffer.from("seal-link-token"),
      32,
    ),
  );
}

/**
 * Resolves the 32-byte AES-GCM seal key used for encrypted links in `members.json`.
 * Decouples `SEAL_KEY` from `ROOT_TOKEN` so rotating `ROOT_TOKEN` does not invalidate
 * existing sealed invite/agent links. Falls back to `deriveSealKey(rootToken)` when unset.
 */
export function resolveSealKey(
  options: { sealKey?: string | Buffer | null; rootToken?: string | null } = {},
): Buffer | null {
  const explicit = options.sealKey;
  if (Buffer.isBuffer(explicit)) {
    if (explicit.length === 0) return null;
    return explicit.length === 32 ? explicit : deriveSealKey(explicit.toString("base64"));
  }
  if (typeof explicit === "string") {
    return explicit.trim() ? deriveSealKey(explicit.trim()) : null;
  }
  if (explicit === undefined) {
    const envSecret = process.env.SEAL_KEY?.trim();
    if (envSecret) return deriveSealKey(envSecret);
  }
  return options.rootToken ? deriveSealKey(options.rootToken) : null;
}

export function sealToken(token: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString("base64url");
}

export function unsealToken(sealed: string, key: Buffer): string {
  const raw = Buffer.from(sealed, "base64url");
  if (raw.length < 28) {
    throw new Error("Invalid sealed token");
  }
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function tryUnsealToken(sealed: string, key: Buffer): string | null {
  try {
    return unsealToken(sealed, key);
  } catch {
    return null;
  }
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      if (!value) return null;
      try { return decodeURIComponent(value); } catch { return null; }
    }
  }
  return null;
}

export function extractRequestToken(req: Request): string | null {
  const cookieToken = parseCookie(req.headers.get("cookie"), AUTH_COOKIE_NAME);
  if (cookieToken) return cookieToken;
  const authHeader = req.headers.get("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    return bearer || null;
  }
  return null;
}

export function buildAuthCookie(token: string, secure: boolean): string {
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_COOKIE_MAX_AGE}${secure ? "; Secure" : ""}`;
}

export function buildClearAuthCookie(secure: boolean): string {
  return `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}
