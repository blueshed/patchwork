import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import indexHtml from "../app/index.html";
import { APP_SCHEMAS, APP_VIEWS } from "../app/views.ts";
import { createAppServer } from "./server.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function startMcpServer() {
  const dir = mkdtempSync(join(tmpdir(), "patchwork-mcp-"));
  writeFileSync(
    join(dir, "welcome.json"),
    JSON.stringify({ greeting: "Hello", status: "Ready", toastCount: 0 }),
  );
  writeFileSync(
    join(dir, "checklist.json"),
    JSON.stringify({
      title: "Checklist",
      items: { a: { text: "Ship tests", done: false, order: 1 } },
    }),
  );
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ cards: [] }));

  const server = createAppServer({
    html: indexHtml,
    port: 0,
    development: false,
    dataDir: dir,
    views: APP_VIEWS,
    schemas: APP_SCHEMAS,
    rootToken: null,
  });

  cleanups.push(() => {
    void server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  return server;
}

async function rpc(url: URL, method: string, params?: unknown, token?: string) {
  const res = await fetch(new URL("/mcp", url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

describe("MCP endpoint with schema discovery", () => {
  test("advertises declared document paths in tools/list and list_documents", async () => {
    const server = startMcpServer();

    const init = await rpc(server.url, "initialize");
    expect((init.result?.serverInfo as { name: string }).name).toBe("patchwork-mcp");

    const tools = await rpc(server.url, "tools/list");
    const toolList = tools.result?.tools as Array<{ name: string; description: string }>;
    const patchTool = toolList.find((t) => t.name === "patch_document")!;
    expect(patchTool.description).toContain("/items/<id> { text:string, done:boolean, order:number }");
    expect(patchTool.description).toContain("/greeting (string, required)");

    const listed = await rpc(server.url, "tools/call", {
      name: "list_documents",
      arguments: {},
    });
    const payload = JSON.parse((listed.result?.content as Array<{ text: string }>)[0]!.text) as {
      documents: Array<{ name: string; schema?: { collections?: Record<string, unknown> } }>;
    };
    const checklist = payload.documents.find((d) => d.name === "checklist")!;
    expect(checklist.schema?.collections?.items).toBeDefined();
  });

  test("creates, reads, and patches documents while refusing undeclared schema paths", async () => {
    const server = startMcpServer();

    const ok = await rpc(server.url, "tools/call", {
      name: "patch_document",
      arguments: {
        doc: "checklist",
        patch: [{ op: "replace", path: "/items/a/done", value: true }],
      },
    });
    expect(ok.result?.isError).toBeUndefined();

    const rejected = await rpc(server.url, "tools/call", {
      name: "patch_document",
      arguments: {
        doc: "checklist",
        patch: [{ op: "add", path: "/items/a/oncommand", value: "alert(1)" }],
      },
    });
    expect(rejected.result?.isError).toBe(true);
    const errText = (rejected.result?.content as Array<{ text: string }>)[0]!.text;
    expect(errText).toContain("/items/a/oncommand");

    const resource = await rpc(server.url, "resources/read", { uri: "doc://summary" });
    const summary = JSON.parse((resource.result?.contents as Array<{ text: string }>)[0]!.text) as {
      done: number;
      total: number;
    };
    expect(summary.done).toBe(1);
    expect(summary.total).toBe(1);
  });

  test("filters list_documents, resources/list, and tools/list schema notes by caller permissions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "patchwork-mcp-acl-"));
    writeFileSync(join(dir, "workspace.json"), JSON.stringify({ cards: [] }));
    writeFileSync(join(dir, "staff.json"), JSON.stringify({ jobs: { j1: { memberId: "bdfl", role: "books" } } }));
    writeFileSync(join(dir, "menu.json"), JSON.stringify({ title: "Menu" }));
    writeFileSync(join(dir, "books.json"), JSON.stringify({ balance: 420 }));

    const rootToken = "root-secret-token";
    const server = createAppServer({
      html: indexHtml,
      port: 0,
      development: false,
      dataDir: dir,
      rootToken,
      rolesSource: { doc: "staff", collection: "jobs", memberField: "memberId", roleField: "role" },
      schemas: {
        staff: {
          read: "all",
          write: "bdfl",
          collections: { jobs: { kind: "keyed", fields: { memberId: { type: "string" }, role: { type: "string" } } } },
        },
        menu: { read: "all", fields: { title: { type: "string", required: true } } },
        books: { read: { role: "books" }, write: { role: "books" }, fields: { balance: { type: "number", required: true } } },
      },
    });
    cleanups.push(() => {
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    });

    // Invite Nora (no "books" role)
    const inviteRes = await fetch(new URL("/auth/action", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${rootToken}` },
      body: JSON.stringify({ kind: "invite", name: "Nora" }),
    });
    const invited = (await inviteRes.json()) as { link: string };
    const noraToken = invited.link.replace("/auth/", "");

    // Nora does NOT see "books" in list_documents, resources/list, or tools/list
    const noraList = await rpc(server.url, "tools/call", { name: "list_documents", arguments: {} }, noraToken);
    const noraDocs = JSON.parse((noraList.result?.content as Array<{ text: string }>)[0]!.text) as {
      documents: Array<{ name: string }>;
    };
    expect(noraDocs.documents.map((d) => d.name)).toContain("menu");
    expect(noraDocs.documents.map((d) => d.name)).not.toContain("books");

    const noraRes = await rpc(server.url, "resources/list", undefined, noraToken);
    const noraUris = (noraRes.result?.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(noraUris).not.toContain("doc://books");

    const noraTools = await rpc(server.url, "tools/list", undefined, noraToken);
    const noraPatchDesc = (noraTools.result?.tools as Array<{ name: string; description: string }>)
      .find((t) => t.name === "patch_document")!.description;
    expect(noraPatchDesc).toContain("- menu:");
    expect(noraPatchDesc).not.toContain("- books:");

    // BDFL (who holds "books" role) DOES see "books" everywhere
    const bdflTools = await rpc(server.url, "tools/list", undefined, rootToken);
    const bdflPatchDesc = (bdflTools.result?.tools as Array<{ name: string; description: string }>)
      .find((t) => t.name === "patch_document")!.description;
    expect(bdflPatchDesc).toContain("- books:");
  });
});
