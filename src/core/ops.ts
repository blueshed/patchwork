import type { HTMLBundle } from "bun";
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isMembersDoc } from "./auth.ts";

export const DEFAULT_REVOKED_NOTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_REVOKED_NOTES = 500;

export interface RevokedNotesDoc {
  revokedNotes: Record<string, string>;
  revokedNotesAt?: Record<string, number>;
}

export type HtmlShellSource =
  | HTMLBundle
  | string
  | ((req: Request) => Response | Promise<Response>);

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);

export function resolveRootToken(options: { rootToken?: string | null } = {}): string | null {
  const raw = options.rootToken !== undefined ? options.rootToken : (process.env.ROOT_TOKEN ?? null);
  return raw && raw.trim() ? raw.trim() : null;
}

export function seedMissingDocuments(seedDir: string, targetDir: string): void {
  if (!existsSync(seedDir)) return;
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(seedDir)) {
    if (!entry.endsWith(".json") || isMembersDoc(entry.slice(0, -5))) continue;
    const dest = join(targetDir, entry);
    if (!existsSync(dest)) copyFileSync(join(seedDir, entry), dest);
  }
}

export function assertProductionAuthConfig(options: {
  rootToken: string | null;
  allowOpenInProduction?: boolean;
  nodeEnv?: string;
}): void {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
  if (nodeEnv !== "production" || options.rootToken) return;
  const envAllow = process.env.PATCHWORK_ALLOW_OPEN?.trim().toLowerCase();
  if (options.allowOpenInProduction || (envAllow && TRUTHY_ENV.has(envAllow))) return;
  throw new Error(
    "Refusing to start in production (NODE_ENV=production) without ROOT_TOKEN. " +
      "Set ROOT_TOKEN to enable auth, or set PATCHWORK_ALLOW_OPEN=1 (or allowOpenInProduction: true) to run open intentionally.",
  );
}

/**
 * Prunes expired or excess `revokedNotes` entries from a members document in place.
 * Returns true if any entry was removed.
 */
export function pruneRevokedNotes(
  doc: RevokedNotesDoc,
  maxAgeMs = DEFAULT_REVOKED_NOTE_TTL_MS,
  now = Date.now(),
  maxEntries = MAX_REVOKED_NOTES,
): boolean {
  const notes = doc.revokedNotes;
  const times = doc.revokedNotesAt;
  let changed = false;

  if (times) {
    for (const key of Object.keys(times)) {
      if (!(key in notes)) {
        delete times[key];
        changed = true;
      }
    }
    for (const [key, createdAt] of Object.entries(times)) {
      if (typeof createdAt === "number" && now - createdAt >= maxAgeMs) {
        delete notes[key];
        delete times[key];
        changed = true;
      }
    }
  }

  const keys = Object.keys(notes);
  if (keys.length > maxEntries) {
    keys.sort((a, b) => (times?.[a] ?? 0) - (times?.[b] ?? 0));
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i++) {
      const k = keys[i]!;
      delete notes[k];
      if (times) delete times[k];
      changed = true;
    }
  }

  return changed;
}

export interface ShellLoader {
  readonly needsBundleRoute: boolean;
  readonly bundlePath: string;
  load(req: Request, srv: { url: URL }): Promise<Response>;
}

/**
 * Resolves the HTML shell in-process for strings and functions, and caches
 * Bun `HTMLBundle` output in memory when running outside dev mode so SSR
 * avoids per-request loopback HTTP fetches.
 */
export function createShellLoader(html: HtmlShellSource, development: boolean): ShellLoader {
  if (typeof html === "string") {
    return {
      needsBundleRoute: false,
      bundlePath: "/_shell",
      load: async () =>
        new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    };
  }
  if (typeof html === "function") {
    return {
      needsBundleRoute: false,
      bundlePath: "/_shell",
      load: async (req) => html(req),
    };
  }
  const bundlePath = `/_shell-${crypto.randomUUID().slice(0, 12)}`;

  let cached: { body: string; contentType: string; status: number } | null = null;
  let inflight: Promise<{ body: string; contentType: string; status: number }> | null = null;

  async function fetchBundleShell(srv: { url: URL }): Promise<{
    body: string;
    contentType: string;
    status: number;
  }> {
    const res = await fetch(new URL(bundlePath, srv.url));
    const body = await res.text();
    return {
      body,
      contentType: res.headers.get("content-type") ?? "text/html; charset=utf-8",
      status: res.status,
    };
  }

  return {
    needsBundleRoute: true,
    bundlePath,
    async load(_req, srv) {
      if (development) {
        return fetch(new URL(bundlePath, srv.url));
      }
      if (!cached) {
        inflight ??= fetchBundleShell(srv).finally(() => {
          inflight = null;
        });
        cached = await inflight;
      }
      return new Response(cached.body, {
        status: cached.status,
        headers: { "content-type": cached.contentType },
      });
    },
  };
}

export type DrainFn = (options?: { timeoutMs?: number }) => Promise<void>;

const serverDrainers = new WeakMap<object, DrainFn>();

export function registerServerDrain(server: object, fn: DrainFn): void {
  serverDrainers.set(server, fn);
}

/** Gracefully drains WebSockets, MCP SSE sessions, in-flight writes, and stops the server. */
export async function drainServer(
  server: object & { stop?: (closeActiveConnections?: boolean) => Promise<void> | void },
  options?: { timeoutMs?: number },
): Promise<void> {
  const fn = serverDrainers.get(server);
  if (fn) {
    await fn(options);
    return;
  }
  await server.stop?.(true);
}

export interface GracefulShutdownOptions {
  signals?: NodeJS.Signals[];
  timeoutMs?: number;
  exit?: boolean;
  onShutdown?: (signal: NodeJS.Signals) => void;
}

/** Installs SIGTERM/SIGINT handlers that drain the server cleanly. Returns an uninstall callback. */
export function installGracefulShutdown(
  server: object & { stop?: (closeActiveConnections?: boolean) => Promise<void> | void },
  options: GracefulShutdownOptions = {},
): () => void {
  const signals = options.signals ?? ["SIGTERM", "SIGINT"];
  const shouldExit = options.exit ?? true;
  let draining = false;

  const listeners = signals.map((signal) => {
    const handler = () => {
      if (draining) return;
      draining = true;
      options.onShutdown?.(signal);
      void drainServer(server, { timeoutMs: options.timeoutMs }).finally(() => {
        if (shouldExit) process.exit(0);
      });
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });

  return () => {
    for (const [signal, handler] of listeners) {
      process.off(signal, handler);
    }
  };
}
