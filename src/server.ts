import { resolve } from "node:path";
import index from "./client/index.html";
import {
  isSafeAttrName,
  parseDocRef,
  resolveItemTag,
  toKebabCase,
} from "./client/dom-patch.ts";
import { isJsonPatch, isRecord } from "./json-patch.ts";
import { handleMcpMessage } from "./mcp.ts";
import { JsonDocumentStore, type ViewDefinition } from "./store.ts";
import { APP_VIEWS } from "./views.ts";

export interface ServerOptions {
  port?: number;
  development?: boolean;
  dataDir?: string;
  views?: ViewDefinition[];
}

const DEFAULT_DATA_DIR = resolve(import.meta.dir, "../data");

function topicFor(doc: string): string {
  return `doc:${doc}`;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatHtmlAttr(key: string, value: unknown): string {
  if (key === "tag") return "";
  const attr = toKebabCase(key);
  if (!isSafeAttrName(attr)) return "";
  if (value === true) return ` ${attr}`;
  if (typeof value === "string" || typeof value === "number") {
    return ` ${attr}="${escapeHtmlAttr(String(value))}"`;
  }
  return "";
}

function renderDocContent(
  doc: Record<string, unknown>,
  docs: Record<string, unknown>,
  getRev: (docName: string) => number,
  getAttr: (name: string) => string | null,
  visited: Set<string>,
): {
  attrs: Array<[string, string | null]>;
  childrenHtml: string;
  hasArrays: boolean;
} {
  const attrs: Array<[string, string | null]> = [];
  let childrenHtml = "";
  let hasArrays = false;

  for (const [key, value] of Object.entries(doc)) {
    if (Array.isArray(value)) {
      hasArrays = true;
      for (const item of value) {
        const tag = resolveItemTag({ getAttribute: getAttr }, key, item);
        childrenHtml += renderSlotItemHtml(tag, key, item, docs, getRev, visited);
      }
    } else {
      const attr = toKebabCase(key);
      if (!isSafeAttrName(attr)) continue;
      if (value === true) {
        attrs.push([attr, ""]);
      } else if (value === false || value === null) {
        attrs.push([attr, null]);
      } else if (typeof value === "string" || typeof value === "number") {
        attrs.push([attr, String(value)]);
      }
    }
  }

  return { attrs, childrenHtml, hasArrays };
}

function renderSlotItemHtml(
  tagName: string,
  slotName: string,
  item: unknown,
  docs: Record<string, unknown>,
  getRev: (docName: string) => number,
  visited: Set<string>,
): string {
  let attrs = ` slot="${escapeHtmlAttr(slotName)}"`;

  if (isRecord(item)) {
    const linkedDoc = parseDocRef(item.ref);
    if (linkedDoc) {
      attrs += ` data-doc="${escapeHtmlAttr(linkedDoc)}"`;
      const ownAttrs = new Map<string, string>([["data-doc", linkedDoc]]);
      for (const [key, value] of Object.entries(item)) {
        if (key === "tag" || key === "ref") continue;
        const attrName = toKebabCase(key);
        if (
          attrName.startsWith("data-") &&
          isSafeAttrName(attrName) &&
          (typeof value === "string" || typeof value === "number")
        ) {
          ownAttrs.set(attrName, String(value));
          attrs += ` ${attrName}="${escapeHtmlAttr(String(value))}"`;
        }
      }

      const targetDoc = docs[linkedDoc];
      if (!visited.has(linkedDoc) && isRecord(targetDoc)) {
        const rev = getRev(linkedDoc);
        if (rev > 0) {
          attrs += ` data-rev="${rev}"`;
        }
        const nextVisited = new Set(visited);
        nextVisited.add(linkedDoc);
        const nested = renderDocContent(
          targetDoc,
          docs,
          getRev,
          (name) => ownAttrs.get(name) ?? null,
          nextVisited,
        );
        for (const [attrName, attrValue] of nested.attrs) {
          if (attrValue === "") {
            attrs += ` ${attrName}`;
          } else if (attrValue !== null) {
            attrs += ` ${attrName}="${escapeHtmlAttr(attrValue)}"`;
          }
        }
        return `<${tagName}${attrs}>${nested.childrenHtml}</${tagName}>`;
      }

      return `<${tagName}${attrs}></${tagName}>`;
    }

    for (const [key, value] of Object.entries(item)) {
      attrs += formatHtmlAttr(key, value);
    }
  } else {
    attrs += formatHtmlAttr("value", item);
  }

  return `<${tagName}${attrs}></${tagName}>`;
}

function renderDocumentsHtml(
  res: Response,
  docs: Record<string, unknown>,
  getRev: (docName: string) => number,
): Response {
  const rewritten = new HTMLRewriter()
    .on("[data-doc]", {
      element(el) {
        const docName = el.getAttribute("data-doc");
        if (!docName) return;
        const doc = docs[docName];
        if (!isRecord(doc)) return;

        const rev = getRev(docName);
        if (rev > 0) {
          el.setAttribute("data-rev", String(rev));
        }

        const boundField = el.getAttribute("data-field");
        if (boundField) {
          const val = doc[boundField];
          if (val !== undefined && val !== null) {
            el.setInnerContent(String(val));
          }
          return;
        }

        const rendered = renderDocContent(
          doc,
          docs,
          getRev,
          (name) => el.getAttribute(name),
          new Set([docName]),
        );

        for (const [attrName, attrValue] of rendered.attrs) {
          if (attrValue === null) {
            el.removeAttribute(attrName);
          } else {
            el.setAttribute(attrName, attrValue);
          }
        }

        if (rendered.hasArrays) {
          el.setInnerContent(rendered.childrenHtml, { html: true });
        }
      },
    })
    .transform(res);

  const headers = new Headers(rewritten.headers);
  headers.delete("content-length");
  headers.set("cache-control", "no-store");
  return new Response(rewritten.body, {
    status: rewritten.status,
    statusText: rewritten.statusText,
    headers,
  });
}

export function createServer(options: ServerOptions = {}) {
  const development =
    options.development ?? process.env.NODE_ENV !== "production";
  const store = new JsonDocumentStore(
    options.dataDir ?? DEFAULT_DATA_DIR,
    options.views ?? APP_VIEWS,
  );

  const server = Bun.serve({
    port: options.port,
    development,
    routes: {
      "/_shell": index,
      "/": async (_req, srv) => {
        const [shellRes, docs] = await Promise.all([
          fetch(new URL("/_shell", srv.url)),
          store.getAll(),
        ]);
        return renderDocumentsHtml(shellRes, docs, (name) =>
          store.getRevision(name),
        );
      },
      "/mcp": {
        POST: async (req) => {
          let payload: unknown;
          try {
            payload = await req.json();
          } catch {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: "Parse error" },
              },
              { status: 400 },
            );
          }

          const response = await handleMcpMessage(payload, { store });
          if (response === null) {
            return new Response(null, { status: 202 });
          }
          return Response.json(response);
        },
        GET: () => new Response("Method Not Allowed", { status: 405 }),
        DELETE: () => new Response(null, { status: 204 }),
      },
      "/ws": (req, srv) => {
        if (srv.upgrade(req)) {
          return undefined;
        }
        return new Response("Expected WebSocket upgrade", { status: 426 });
      },
    },
    websocket: {
      async message(ws, raw) {
        const text =
          typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          ws.send(
            JSON.stringify({ type: "error", error: "Invalid JSON payload" }),
          );
          return;
        }

        if (
          !isRecord(parsed) ||
          typeof parsed.type !== "string" ||
          typeof parsed.doc !== "string" ||
          !parsed.doc
        ) {
          ws.send(
            JSON.stringify({
              type: "error",
              error:
                'Expected { type: "subscribe" | "unsubscribe" | "patch", doc }',
            }),
          );
          return;
        }

        const { type, doc } = parsed;

        switch (type) {
          case "subscribe": {
            try {
              const current = await store.get(doc);
              const currentRev = store.getRevision(doc);
              ws.subscribe(topicFor(doc));
              if (typeof parsed.rev === "number" && parsed.rev === currentRev) {
                return;
              }
              ws.send(
                JSON.stringify({
                  type: "patch",
                  doc,
                  rev: currentRev,
                  patch: [{ op: "replace", path: "", value: current }],
                }),
              );
            } catch (error) {
              ws.send(
                JSON.stringify({
                  type: "error",
                  doc,
                  error:
                    error instanceof Error
                      ? error.message
                      : "Failed to load document",
                }),
              );
            }
            return;
          }

          case "unsubscribe": {
            ws.unsubscribe(topicFor(doc));
            return;
          }

          case "patch": {
            if (!isJsonPatch(parsed.patch)) {
              ws.send(
                JSON.stringify({
                  type: "error",
                  doc,
                  error: "Expected an RFC 6902 JSON Patch array",
                }),
              );
              return;
            }
            try {
              await store.patch(doc, parsed.patch);
            } catch (error) {
              ws.send(
                JSON.stringify({
                  type: "error",
                  doc,
                  error:
                    error instanceof Error
                      ? error.message
                      : "Failed to apply JSON Patch",
                }),
              );
            }
            return;
          }

          default: {
            ws.send(
              JSON.stringify({
                type: "error",
                doc,
                error: `Unknown message type "${type}"`,
              }),
            );
          }
        }
      },
    },
  });

  store.subscribe((doc, patch, _value, rev) => {
    server.publish(
      topicFor(doc),
      JSON.stringify({ type: "patch", doc, rev, patch }),
    );
  });

  return server;
}

if (import.meta.main) {
  const server = createServer();
  console.log(`Server running at ${server.url}`);
  console.log(`MCP endpoint at ${new URL("/mcp", server.url)}`);
}
