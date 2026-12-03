import { isValidAttrName } from "./client/dom-attrs.ts";
import {
  applyPatchToElement,
  type DomElementLike,
} from "./client/dom-patch.ts";
import { isRecord } from "./json-patch.ts";

const SAFE_TAG_RE = /^[a-z][a-z0-9-]*$/i;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function renderNotePage(
  note: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Private Space</title>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 1.5rem;
        font-family: system-ui, -apple-system, sans-serif;
        color: #1f2937;
        background: #f8fafc;
      }
      p {
        margin: 0;
        max-width: 32rem;
        text-align: center;
        line-height: 1.6;
        font-size: 1.05rem;
      }
    </style>
  </head>
  <body>
    <p>${escapeHtml(note)}</p>
  </body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

class HtmlNode implements DomElementLike {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: HtmlNode[] = [];
  parent: HtmlNode | null = null;
  textContent: string | null = null;
  readonly ownerDocument = {
    createElement: (tagName: string) => new HtmlNode(tagName),
  };

  constructor(tagName: string, initialAttrs?: Iterable<[string, string]>) {
    this.tagName = SAFE_TAG_RE.test(tagName) ? tagName : "div";
    if (initialAttrs) {
      for (const [name, value] of initialAttrs) {
        if (isValidAttrName(name)) this.attrs.set(name, value);
      }
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    if (!isValidAttrName(name)) return;
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }

  appendChild<T extends DomElementLike>(node: T): T {
    const child = node as unknown as HtmlNode;
    child.remove();
    child.parent = this;
    this.children.push(child);
    return node;
  }

  insertBefore<T extends DomElementLike>(
    node: T,
    ref: DomElementLike | null,
  ): T {
    const child = node as unknown as HtmlNode;
    child.remove();
    child.parent = this;
    const idx = ref ? this.children.indexOf(ref as unknown as HtmlNode) : -1;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return node;
  }

  remove(): void {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx !== -1) this.parent.children.splice(idx, 1);
    this.parent = null;
  }

  toInnerHtml(): string {
    return this.children.map((child) => child.toOuterHtml()).join("");
  }

  toOuterHtml(): string {
    const tag = SAFE_TAG_RE.test(this.tagName) ? this.tagName : "div";
    let html = `<${tag}`;
    for (const [name, value] of this.attrs) {
      if (!isValidAttrName(name)) continue;
      html += value === "" ? ` ${name}` : ` ${name}="${escapeHtml(value)}"`;
    }
    const inner =
      this.children.length > 0
        ? this.toInnerHtml()
        : this.textContent !== null
          ? escapeHtml(this.textContent)
          : "";
    return `${html}>${inner}</${tag}>`;
  }
}

function hydrateNode(
  node: HtmlNode,
  docName: string,
  docs: Record<string, unknown>,
  getRev: (name: string) => number,
  visited: Set<string>,
  epoch?: string,
): boolean {
  const doc = docs[docName];
  if (!isRecord(doc)) return false;

  const rev = getRev(docName);
  if (rev > 0) {
    node.setAttribute("data-rev", String(rev));
    if (epoch) node.setAttribute("data-epoch", epoch);
  }

  applyPatchToElement(node, [{ op: "replace", path: "", value: doc }]);

  const nextVisited = new Set(visited);
  nextVisited.add(docName);
  for (const child of node.children) {
    const linkedDoc = child.getAttribute("data-doc");
    if (linkedDoc && !nextVisited.has(linkedDoc)) {
      hydrateNode(child, linkedDoc, docs, getRev, nextVisited, epoch);
    }
  }
  return true;
}

export function renderDocumentsHtml(
  res: Response,
  docs: Record<string, unknown>,
  getRev: (docName: string) => number,
  rootDoc = "workspace",
  epoch?: string,
): Response {
  const rewritten = new HTMLRewriter()
    .on("[data-doc]", {
      element(el) {
        let docName = el.getAttribute("data-doc");
        if (!docName) return;
        if (
          el.tagName === "main" &&
          docName === "workspace" &&
          rootDoc !== "workspace"
        ) {
          docName = rootDoc;
          el.setAttribute("data-doc", rootDoc);
        }

        const originalAttrs = [...el.attributes];
        const node = new HtmlNode(el.tagName, originalAttrs);
        if (!hydrateNode(node, docName, docs, getRev, new Set(), epoch)) return;

        for (const [name] of originalAttrs) {
          if (!node.attrs.has(name)) {
            el.removeAttribute(name);
          }
        }
        for (const [name, value] of node.attrs) {
          if (!isValidAttrName(name)) continue;
          if (el.getAttribute(name) !== value) {
            el.setAttribute(name, value);
          }
        }
        if (node.children.length > 0) {
          el.setInnerContent(node.toInnerHtml(), { html: true });
        } else if (node.textContent !== null) {
          el.setInnerContent(node.textContent);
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
