import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAppServer } from "patchwork";
import { htmlTemplate, observeDomDocuments, registerLucideIcons } from "patchwork/client";
import indexHtml from "./index.html";
import { APP_COLLECTION_VIEWS, APP_SCHEMAS, APP_VIEWS } from "./views.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function makeFixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-app-"));
  writeFileSync(
    join(dir, "welcome.json"),
    JSON.stringify({ greeting: "Hello", status: "Ready", icon: "sparkles", buttonLabel: "Toast", toastCount: 0 }),
  );
  writeFileSync(
    join(dir, "checklist.json"),
    JSON.stringify({
      title: "Team Checklist",
      icon: "check-square",
      items: {
        alpha: { text: "Write docs", done: false, order: 1 },
        beta: { text: "Ship release", done: false, order: 2 },
      },
    }),
  );
  writeFileSync(
    join(dir, "workspace.json"),
    JSON.stringify({
      cards: [
        { tag: "hello-greeting", ref: "doc://welcome" },
        { tag: "summary-bar", ref: "doc://summary" },
        { tag: "checklist-card", ref: "doc://checklist", dataItemTag: "checklist-item" },
        { tag: "members-card", ref: "doc://members", dataMembersTag: "member-row", dataAgentsTag: "agent-row" },
      ],
    }),
  );
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startApp(opts: { rootToken?: string | null; maxAuthFailuresPerMinute?: number; dataDir?: string; seedDir?: string | null } = {}) {
  const dataDir = opts.dataDir ?? makeFixtureDir();
  const server = createAppServer({
    html: indexHtml,
    port: 0,
    development: false,
    dataDir,
    seedDir: opts.seedDir,
    views: APP_VIEWS,
    collectionViews: APP_COLLECTION_VIEWS,
    schemas: APP_SCHEMAS,
    rootToken: opts.rootToken ?? null,
    maxAuthFailuresPerMinute: opts.maxAuthFailuresPerMinute,
  });
  cleanups.push(() => void server.stop(true));
  return { server, dataDir };
}

function openWs(url: URL, cookie?: string) {
  const wsUrl = url.toString().replace(/^http/, "ws") + "ws";
  const ws = cookie
    ? new (WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket)(wsUrl, { headers: { cookie } })
    : new WebSocket(wsUrl);
  const messages: Array<Record<string, unknown>> = [];
  ws.onmessage = (e) => messages.push(JSON.parse(String(e.data)) as Record<string, unknown>);
  cleanups.push(() => ws.close());
  return {
    ws,
    messages,
    ready: new Promise<void>((resolve) => { ws.onopen = () => resolve(); }),
  };
}

describe("Patchwork end-to-end stories", () => {
  test("Story: Concurrent checklist toggle, reorder, and add succeed with zero test guards", async () => {
    const { server } = startApp();
    const alice = openWs(server.url);
    const bob = openWs(server.url);
    await Promise.all([alice.ready, bob.ready]);

    alice.ws.send(JSON.stringify({ type: "subscribe", doc: "checklist" }));
    bob.ws.send(JSON.stringify({ type: "subscribe", doc: "checklist" }));
    await Bun.sleep(40);

    alice.ws.send(JSON.stringify({
      type: "patch",
      doc: "checklist",
      patch: [{ op: "replace", path: "/items/alpha/done", value: true }],
    }));
    bob.ws.send(JSON.stringify({
      type: "patch",
      doc: "checklist",
      patch: [{ op: "replace", path: "/items/beta/order", value: 0 }],
    }));
    bob.ws.send(JSON.stringify({
      type: "patch",
      doc: "checklist",
      patch: [{ op: "add", path: "/items/gamma", value: { text: "Celebrate", done: false, order: 3 } }],
    }));
    await Bun.sleep(80);

    expect(alice.messages.some((m) => m.type === "error")).toBe(false);
    expect(bob.messages.some((m) => m.type === "error")).toBe(false);

    const html = await (await fetch(server.url)).text();
    expect(html.indexOf('data-key="beta"')).toBeLessThan(html.indexOf('data-key="alpha"'));
    expect(html.indexOf('data-key="alpha"')).toBeLessThan(html.indexOf('data-key="gamma"'));
  });

  test("Story: Stored XSS attributes (new on* events and style) are blocked over /ws, /mcp, and SSR", async () => {
    const { server, dataDir } = startApp();
    const evilAttrs = [
      "oncontentvisibilityautostatechange",
      "oncommand",
      "onfullscreenchange",
      "onwebkitanimationend",
      "style",
    ];

    const client = openWs(server.url);
    await client.ready;
    for (const attr of evilAttrs) {
      client.ws.send(JSON.stringify({
        type: "patch",
        doc: "welcome",
        patch: [{ op: "add", path: `/${attr}`, value: "alert(1)" }],
      }));
    }
    await Bun.sleep(60);
    expect(client.messages.filter((m) => m.type === "error")).toHaveLength(evilAttrs.length);

    for (const attr of evilAttrs) {
      const res = await fetch(new URL("/mcp", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "patch_document", arguments: { doc: "welcome", patch: [{ op: "add", path: `/${attr}`, value: "alert(1)" }] } },
        }),
      });
      const json = (await res.json()) as { result: { isError?: boolean } };
      expect(json.result.isError).toBe(true);
    }

    writeFileSync(
      join(dataDir, "unvalidated.json"),
      JSON.stringify({
        title: "Raw",
        oncontentvisibilityautostatechange: "alert(1)",
        oncommand: "alert(2)",
        onfullscreenchange: "alert(3)",
        onwebkitanimationend: "alert(4)",
        style: "background:url(javascript:alert(1))",
      }),
    );
    const html = await (await fetch(new URL("/p/unvalidated", server.url))).text();
    const mainTag = html.match(/<main[^>]*>/)?.[0] ?? "";
    expect(mainTag).toContain('title="Raw"');
    for (const attr of evilAttrs) {
      expect(mainTag).not.toContain(`${attr}=`);
    }
  });

  test("Story: Full private link-auth lifecycle with live transient presence, revocation, and rate limit", async () => {
    const rootToken = "super-secret-root";
    const { server, dataDir } = startApp({ rootToken, maxAuthFailuresPerMinute: 2 });

    expect((await fetch(server.url)).status).toBe(401);

    const login = await fetch(new URL(`/auth/${rootToken}`, server.url), { redirect: "manual" });
    expect(login.status).toBe(302);
    const bdflCookie = login.headers.get("set-cookie")!.split(";")[0]!;

    const invRes = await fetch(new URL("/auth/action", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bdflCookie },
      body: JSON.stringify({ kind: "invite", name: "Alice" }),
    });
    const inv = (await invRes.json()) as { ok: boolean; id: string; link: string };
    expect(inv.ok).toBe(true);

    const aliceLogin = await fetch(new URL(inv.link, server.url), { redirect: "manual" });
    const aliceCookie = aliceLogin.headers.get("set-cookie")!.split(";")[0]!;

    const bdflWs = openWs(server.url, bdflCookie);
    await bdflWs.ready;
    bdflWs.ws.send(JSON.stringify({ type: "subscribe", doc: "members" }));
    await Bun.sleep(40);

    const aliceWs = openWs(server.url, aliceCookie);
    await aliceWs.ready;
    await Bun.sleep(60);

    const ssrHtml = await (await fetch(server.url, { headers: { cookie: bdflCookie } })).text();
    expect(ssrHtml).toContain("<member-row");
    expect(ssrHtml).toContain('active-count="2"');
    expect(ssrHtml).toContain("is-online");

    const onDisk = readFileSync(join(dataDir, "members.json"), "utf8");
    expect(onDisk).not.toContain("isOnline");
    expect(onDisk).not.toContain("activeCount");

    const csrf = await fetch(new URL("/auth/action", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bdflCookie, origin: "https://evil.example" },
      body: JSON.stringify({ kind: "invite", name: "Eve" }),
    });
    expect(csrf.status).toBe(403);

    const rmRes = await fetch(new URL("/auth/action", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", cookie: bdflCookie },
      body: JSON.stringify({ kind: "remove-member", targetId: inv.id, reason: "Project wrapped" }),
    });
    expect(rmRes.status).toBe(200);
    await Bun.sleep(50);
    expect(aliceWs.messages.some((m) => m.type === "revoked" && m.reason === "Project wrapped")).toBe(true);

    const firstVisit = await fetch(new URL(inv.link, server.url));
    expect(firstVisit.status).toBe(410);
    expect(await firstVisit.text()).toContain("Project wrapped");

    expect((await fetch(new URL("/auth/bad-1", server.url))).status).toBe(401);
    expect((await fetch(new URL("/auth/bad-2", server.url))).status).toBe(401);
    expect((await fetch(new URL("/auth/bad-3", server.url))).status).toBe(429);
  });

  test("Story: Health check, volume seeding, /p/:page, parameterized checklist-page, and activity log", async () => {
    const seedDir = makeFixtureDir();
    const emptyVolume = mkdtempSync(join(tmpdir(), "patchwork-vol-"));
    cleanups.push(() => rmSync(emptyVolume, { recursive: true, force: true }));

    const { server } = startApp({ dataDir: emptyVolume, seedDir });

    expect(existsSync(join(emptyVolume, "checklist.json"))).toBe(true);
    expect(existsSync(join(emptyVolume, "members.json"))).toBe(false);

    const health = (await (await fetch(new URL("/health", server.url))).json()) as { ok: boolean; auth: boolean };
    expect(health.ok).toBe(true);
    expect(health.auth).toBe(false);

    expect((await fetch(new URL("/p/checklist", server.url))).status).toBe(200);
    expect((await fetch(new URL("/p/missing", server.url))).status).toBe(404);

    const pageRes = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_document", arguments: { doc: "checklist-page?q=ship&limit=1" } },
      }),
    });
    const pageJson = JSON.parse(
      ((await pageRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { total: number; doneCount: number; remainingCount: number; items: Array<{ text: string }> };
    expect(pageJson.total).toBe(1);
    expect(pageJson.doneCount).toBe(0);
    expect(pageJson.remainingCount).toBe(1);
    expect(pageJson.items[0]!.text).toBe("Ship release");

    await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "patch_document",
          arguments: { doc: "welcome", patch: [{ op: "replace", path: "/toastCount", value: 5 }] },
        },
      }),
    });
    const actRes = await fetch(new URL("/mcp", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_document", arguments: { doc: "activity" } },
      }),
    });
    const actJson = JSON.parse(
      ((await actRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { entries: Array<{ doc: string; summary: string }> };
    expect(actJson.entries.some((e) => e.doc === "welcome" && e.summary.includes("patched welcome"))).toBe(true);
  });

  test("Story: patchwork package exports and bun-create scaffold an app with no src/core folder", () => {
    expect(typeof createAppServer).toBe("function");
    expect(typeof htmlTemplate).toBe("function");
    expect(typeof observeDomDocuments).toBe("function");
    expect(typeof registerLucideIcons).toBe("function");

    const repoRoot = resolve(import.meta.dir, "../..");
    const scaffold = mkdtempSync(join(tmpdir(), "patchwork-scaffold-"));
    cleanups.push(() => rmSync(scaffold, { recursive: true, force: true }));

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
    expect(existsSync(join(scaffold, "skills/system"))).toBe(false);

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
