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

async function rpc(url: URL, method: string, params?: unknown) {
  const res = await fetch(new URL("/mcp", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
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
});
