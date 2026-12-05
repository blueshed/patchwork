import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyGroupAction, createInitialMembersDoc, resolveSealKey, tryUnsealToken } from "./auth.ts";
import {
  assertProductionAuthConfig,
  createShellLoader,
  drainServer,
  pruneRevokedNotes,
} from "./ops.ts";
import {
  isSameOrigin,
  isSecureRequest,
  resolveClientIp,
  resolvePublicOrigin,
  type ProxyConfig,
} from "./proxy.ts";
import { createRateLimiter } from "./rate-limit.ts";
import type { DocumentSchemas } from "./schema.ts";
import { createAppServer } from "./server.ts";

const tempDirs: string[] = [];
function makeDataDir(docs: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-ops-"));
  tempDirs.push(dir);
  for (const [name, data] of Object.entries(docs)) {
    writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const ORDERS_SCHEMAS: DocumentSchemas = {
  workspace: {
    read: "public",
    write: "bdfl",
    fields: { title: { type: "string" } },
  },
  orders: {
    read: { any: ["all", "holder"] },
    write: { any: ["all", "holder"] },
    collections: {
      items: {
        kind: "keyed",
        capabilityField: "code",
        readItem: { any: ["all", "holder"] },
        add: "all",
        remove: "all",
        fields: {
          title: { type: "string", required: true },
          code: { type: "string" },
          note: { type: "string" },
        },
      },
    },
  },
};

const SHELL_HTML = `<!doctype html><html><body><main data-doc="workspace"></main></body></html>`;

describe("Track 4 (#65): reverse-proxy helpers & bounded TTL rate limiter", () => {
  test("resolves client IP, secure flag, and same-origin strictly under TRUST_PROXY and PUBLIC_ORIGIN", () => {
    const req = new Request("http://127.0.0.1:3000/ws", {
      headers: {
        "x-forwarded-for": "198.51.100.99, 203.0.113.5",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "cafe.example.com",
        origin: "https://cafe.example.com",
      },
    });

    const directCfg: ProxyConfig = { trustProxy: false, publicOrigin: null };
    expect(resolveClientIp(req, "127.0.0.1", directCfg)).toBe("127.0.0.1");
    expect(isSecureRequest(req, directCfg)).toBe(false);
    expect(isSameOrigin(req, directCfg)).toBe(false);

    const trustedCfg: ProxyConfig = { trustProxy: true, publicOrigin: null };
    expect(resolveClientIp(req, "127.0.0.1", trustedCfg)).toBe("203.0.113.5");
    expect(isSecureRequest(req, trustedCfg)).toBe(true);
    expect(isSameOrigin(req, trustedCfg)).toBe(true);

    const publicCfg: ProxyConfig = { trustProxy: false, publicOrigin: "https://cafe.example.com" };
    expect(isSecureRequest(req, publicCfg)).toBe(true);
    expect(isSameOrigin(req, publicCfg)).toBe(true);

    const evilReq = new Request("http://127.0.0.1:3000/ws", {
      headers: { origin: "https://evil.example.com" },
    });
    expect(isSameOrigin(evilReq, publicCfg)).toBe(false);
    expect(resolvePublicOrigin("https://cafe.example.com/some/path/")).toBe("https://cafe.example.com");
    expect(() => resolvePublicOrigin("not-a-url")).toThrow(/PUBLIC_ORIGIN/);
  });

  test("bounded TTL rate limiter prunes expired keys and caps memory under IP flood", () => {
    const limiter = createRateLimiter(2, 50, 3);
    limiter.recordFailure("1.1.1.1");
    limiter.recordFailure("2.2.2.2");
    limiter.recordFailure("3.3.3.3");
    expect(limiter.size()).toBe(3);

    // 4th unique IP evicts oldest ("1.1.1.1") so size stays bounded at 3
    limiter.recordFailure("4.4.4.4");
    expect(limiter.size()).toBe(3);
    limiter.recordFailure("4.4.4.4");
    expect(limiter.isLimited("4.4.4.4")).toBe(true);

    // Explicit prune at future time clears expired entries
    expect(limiter.prune(Date.now() + 1_000)).toBe(3);
    expect(limiter.size()).toBe(0);
    expect(limiter.isLimited("4.4.4.4")).toBe(false);
  });

  test("Story: enforces PUBLIC_ORIGIN, Secure cookies, and per-IP rate limiting on /mcp and capability codes", async () => {
    const dataDir = makeDataDir({
      workspace: { title: "Shop" },
      orders: { items: { o1: { title: "Cake", code: "valid-cap-1" } } },
    });

    const server = createAppServer({
      html: SHELL_HTML,
      port: 0,
      development: false,
      dataDir,
      schemas: ORDERS_SCHEMAS,
      rootToken: "root-secret",
      trustProxy: true,
      publicOrigin: "https://shop.example.com",
      maxAuthFailuresPerMinute: 2,
    });

    try {
      // Same-origin respects PUBLIC_ORIGIN on /auth/logout and /ws
      const badOrigin = await fetch(new URL("/auth/logout", server.url), {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
      });
      expect(badOrigin.status).toBe(403);

      const goodOrigin = await fetch(new URL("/auth/logout", server.url), {
        method: "POST",
        headers: { origin: "https://shop.example.com" },
      });
      expect(goodOrigin.status).toBe(200);
      expect(goodOrigin.headers.get("set-cookie")).toContain("Secure");

      // /mcp rate-limits invalid bearer attempts per forwarded client IP
      const mcpUrl = new URL("/mcp", server.url);
      const mcpInit = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
      for (let i = 0; i < 2; i++) {
        const res = await fetch(mcpUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer wrong",
            "x-forwarded-for": "198.51.100.10",
          },
          body: mcpInit,
        });
        expect(res.status).toBe(401);
      }
      const limitedMcp = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong",
          "x-forwarded-for": "198.51.100.10",
        },
        body: mcpInit,
      });
      expect(limitedMcp.status).toBe(429);

      // Different forwarded IP is unaffected and succeeds with valid bearer
      const otherIpMcp = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer root-secret",
          "x-forwarded-for": "198.51.100.99",
        },
        body: mcpInit,
      });
      expect(otherIpMcp.status).toBe(200);

      // Invalid capability code brute force on /p/orders?code= triggers 429 for that client IP
      for (let i = 0; i < 2; i++) {
        const res = await fetch(new URL("/p/orders?code=wrong-code", server.url), {
          headers: { "x-forwarded-for": "198.51.100.20" },
        });
        expect(res.status).toBe(401);
      }
      const limitedCap = await fetch(new URL("/p/orders?code=wrong-code", server.url), {
        headers: { "x-forwarded-for": "198.51.100.20" },
      });
      expect(limitedCap.status).toBe(429);
    } finally {
      await drainServer(server);
    }
  });
});

describe("Track 4 (#66): SEAL_KEY decoupling, live capability revocation, note TTL, prod guard, SSR shell, and drain", () => {
  test("decouples SEAL_KEY from ROOT_TOKEN so rotating ROOT_TOKEN preserves sealed member & agent links", async () => {
    const dataDir = makeDataDir({ workspace: { title: "Shop" } });
    const sealSecret = "independent-seal-key-v1";

    // Boot v1 with root-v1 + independent SEAL_KEY
    const srv1 = createAppServer({
      html: SHELL_HTML,
      port: 0,
      development: false,
      dataDir,
      rootToken: "root-v1",
      sealKey: sealSecret,
    });
    let aliceLink = "";
    try {
      const inviteRes = await fetch(new URL("/auth/action", srv1.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer root-v1" },
        body: JSON.stringify({ kind: "invite", name: "Alice" }),
      });
      const inviteBody = (await inviteRes.json()) as { link: string };
      aliceLink = inviteBody.link;
      expect(aliceLink).toStartWith("/auth/");
    } finally {
      await drainServer(srv1);
    }

    // Boot v2 with ROTATED root-v2 + SAME SEAL_KEY
    const srv2 = createAppServer({
      html: SHELL_HTML,
      port: 0,
      development: false,
      dataDir,
      rootToken: "root-v2",
      sealKey: sealSecret,
    });
    try {
      // Old root token is rejected
      const oldRoot = await fetch(new URL("/auth/root-v1", srv2.url), { redirect: "manual" });
      expect(oldRoot.status).toBe(401);

      // Alice's link still signs in AND BDFL with root-v2 can still unseal Alice's link
      const aliceSignIn = await fetch(new URL(aliceLink, srv2.url), { redirect: "manual" });
      expect(aliceSignIn.status).toBe(302);

      const membersRes = await fetch(new URL("/mcp", srv2.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer root-v2" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_document", arguments: { doc: "members" } },
        }),
      });
      const rpc = (await membersRes.json()) as { result: { content: Array<{ text: string }> } };
      const members = JSON.parse(rpc.result.content[0]!.text) as {
        members: Array<{ name: string; link?: string }>;
      };
      const alice = members.members.find((m) => m.name === "Alice");
      expect(alice?.link).toBe(aliceLink);
    } finally {
      await drainServer(srv2);
    }

    // Wrong key fails safely via tryUnsealToken
    const k1 = resolveSealKey({ sealKey: "key-a" })!;
    const k2 = resolveSealKey({ sealKey: "key-b" })!;
    expect(tryUnsealToken("not-valid", k1)).toBeNull();
    expect(k1.equals(k2)).toBe(false);
  });

  test("revokes live capability WS and MCP SSE sessions when the backing capability code is rotated", async () => {
    const dataDir = makeDataDir({
      workspace: { title: "Shop" },
      orders: { items: { o1: { title: "Sourdough", code: "cap-initial" } } },
    });

    const server = createAppServer({
      html: SHELL_HTML,
      port: 0,
      development: false,
      dataDir,
      schemas: ORDERS_SCHEMAS,
      rootToken: "root-secret",
    });

    try {
      // 1. Open capability WebSocket
      const wsUrl = new URL("/ws?code=cap-initial", server.url);
      wsUrl.protocol = "ws:";
      const ws = new WebSocket(wsUrl);
      const wsMessages: Array<Record<string, unknown>> = [];
      let closedCode = -1;
      const wsClosed = new Promise<void>((resolve) => {
        ws.addEventListener("close", (ev) => {
          closedCode = ev.code;
          resolve();
        });
      });
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("WS failed")), { once: true });
      });
      ws.addEventListener("message", (ev) => {
        wsMessages.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      });
      ws.send(JSON.stringify({ type: "subscribe", doc: "orders" }));
      await Bun.sleep(30);

      // 2. Open capability MCP SSE stream
      const initRes = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-capability-code": "cap-initial" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      expect(initRes.status).toBe(200);
      const sid = initRes.headers.get("mcp-session-id")!;
      const sseRes = await fetch(new URL("/mcp", server.url), {
        headers: { "x-capability-code": "cap-initial", "mcp-session-id": sid },
      });
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();
      await sseReader.read(); // initial ": connected"

      // 3. BDFL rotates the item's capability code
      const rotateRes = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer root-secret" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "patch_document",
            arguments: {
              doc: "orders",
              patch: [{ op: "replace", path: "/items/o1/code", value: "cap-rotated" }],
            },
          },
        }),
      });
      expect(rotateRes.status).toBe(200);

      // Both WS and MCP SSE are torn down immediately
      await wsClosed;
      expect(closedCode).toBe(4001);
      expect(wsMessages.some((m) => m.type === "revoked")).toBe(true);

      const nextChunk = await Promise.race([
        sseReader.read(),
        Bun.sleep(500).then(() => ({ done: false, value: undefined })),
      ]);
      expect(nextChunk.done).toBe(true);
    } finally {
      await drainServer(server);
    }
  });

  test("prunes expired and excess revokedNotes and enforces fail-closed production guard", () => {
    const sealKey = resolveSealKey({ rootToken: "root" })!;
    let doc = createInitialMembersDoc();
    const bdfl = { memberId: "bdfl", isBdfl: true, isAgent: false, tokenHash: "root" };
    const inv = applyGroupAction(bdfl, doc, { kind: "invite", name: "Bob" }, sealKey);
    doc = inv.next;
    const rem = applyGroupAction(
      bdfl,
      doc,
      { kind: "remove-member", targetId: inv.id!, reason: "Left project" },
      sealKey,
    );
    doc = rem.next;
    const hashes = Object.keys(doc.revokedNotes);
    expect(hashes).toHaveLength(1);
    expect(typeof doc.revokedNotesAt?.[hashes[0]!]).toBe("number");

    // Still fresh -> not pruned
    expect(pruneRevokedNotes(doc, 60_000, Date.now())).toBe(false);
    // Past TTL -> pruned
    expect(pruneRevokedNotes(doc, 60_000, Date.now() + 120_000)).toBe(true);
    expect(Object.keys(doc.revokedNotes)).toHaveLength(0);

    // Fail-closed production guard
    expect(() =>
      assertProductionAuthConfig({ rootToken: null, nodeEnv: "production" }),
    ).toThrow(/ROOT_TOKEN/);
    expect(() =>
      assertProductionAuthConfig({ rootToken: null, nodeEnv: "production", allowOpenInProduction: true }),
    ).not.toThrow();
    expect(() =>
      assertProductionAuthConfig({ rootToken: "secret", nodeEnv: "production" }),
    ).not.toThrow();
  });

  test("renders string/function SSR shells in-process and drains active WS cleanly on shutdown", async () => {
    let fnCalls = 0;
    const loader = createShellLoader(() => {
      fnCalls += 1;
      return new Response(SHELL_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }, false);
    expect(loader.needsBundleRoute).toBe(false);

    const dataDir = makeDataDir({ workspace: { title: "InProcess" } });
    const server = createAppServer({
      html: () => {
        fnCalls += 1;
        return new Response(SHELL_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
      port: 0,
      development: false,
      dataDir,
      rootToken: null,
    });

    // /_shell is 404 when shell is in-process, yet GET / renders cleanly
    const shellRoute = await fetch(new URL("/_shell", server.url));
    expect(shellRoute.status).toBe(404);

    const pageRes = await fetch(server.url);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain('title="InProcess"');
    expect(fnCalls).toBe(1);

    // Open a WebSocket and verify drainServer closes it cleanly with 1001
    const wsUrl = new URL("/ws", server.url);
    wsUrl.protocol = "ws:";
    const ws = new WebSocket(wsUrl);
    let closeCode = -1;
    const closed = new Promise<void>((resolve) => {
      ws.addEventListener("close", (ev) => {
        closeCode = ev.code;
        resolve();
      });
    });
    await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve(), { once: true }));

    await drainServer(server);
    await closed;
    expect(closeCode).toBe(1001);
  });

  test("createShellLoader fetches randomized bundlePath in both dev and prod modes", async () => {
    const fakeBundle = { index: "fake.html" } as unknown as import("bun").HTMLBundle;
    const loader = createShellLoader(fakeBundle, true);
    expect(loader.needsBundleRoute).toBe(true);
    expect(loader.bundlePath).toMatch(/^\/_shell-[a-f0-9-]+$/);

    const seenPaths: string[] = [];
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        seenPaths.push(new URL(req.url).pathname);
        if (new URL(req.url).pathname === loader.bundlePath) {
          return new Response("<html>dev-shell</html>", { headers: { "content-type": "text/html" } });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    try {
      const res = await loader.load(new Request(srv.url), srv);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<html>dev-shell</html>");
      expect(seenPaths).toEqual([loader.bundlePath]);
    } finally {
      srv.stop(true);
    }
  });

  test("bun-create scaffold creates an app with no src/core folder and pinned version tag", () => {
    const repoRoot = resolve(import.meta.dir, "../..");
    const scaffold = mkdtempSync(join(tmpdir(), "patchwork-scaffold-"));
    tempDirs.push(scaffold);

    for (const name of ["src", "data", "skills", "package.json", "tsconfig.json", ".env.example", "todo.jsonl", "changelog.md", "jsr.json"]) {
      cpSync(join(repoRoot, name), join(scaffold, name), { recursive: true });
    }
    writeFileSync(join(scaffold, ".env.local"), "ROOT_TOKEN=secret\n");

    const pkgBefore = JSON.parse(readFileSync(join(scaffold, "package.json"), "utf8")) as {
      version: string;
      "bun-create": { preinstall: string; postinstall: string };
    };
    const pre = Bun.spawnSync(["sh", "-c", pkgBefore["bun-create"].preinstall], { cwd: scaffold });
    expect(pre.exitCode).toBe(0);
    expect(existsSync(join(scaffold, "src/core"))).toBe(false);
    expect(existsSync(join(scaffold, ".env.local"))).toBe(false);
    expect(existsSync(join(scaffold, ".env.example"))).toBe(true);
    expect(existsSync(join(scaffold, "todo.jsonl"))).toBe(false);
    expect(existsSync(join(scaffold, "changelog.md"))).toBe(false);
    expect(existsSync(join(scaffold, "jsr.json"))).toBe(false);
    expect(existsSync(join(scaffold, "src/app/views.ts"))).toBe(true);
    expect(existsSync(join(scaffold, "skills/patchwork/SKILL.md"))).toBe(true);

    const post = Bun.spawnSync(["sh", "-c", pkgBefore["bun-create"].postinstall], { cwd: scaffold });
    expect(post.exitCode).toBe(0);

    const pkgAfter = JSON.parse(readFileSync(join(scaffold, "package.json"), "utf8")) as {
      private?: boolean;
      exports?: unknown;
      bin?: unknown;
      "bun-create"?: unknown;
      scripts: { mcp: string };
      dependencies: Record<string, string>;
    };
    expect(pkgAfter.private).toBe(true);
    expect(pkgAfter.exports).toBeUndefined();
    expect(pkgAfter.bin).toBeUndefined();
    expect(pkgAfter["bun-create"]).toBeUndefined();
    expect(pkgAfter.scripts.mcp).toBe("patchwork-mcp");
    expect(pkgAfter.dependencies.patchwork).toBe(`github:blueshed/patchwork#v${pkgBefore.version}`);
  });
});
