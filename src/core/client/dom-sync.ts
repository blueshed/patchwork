import { isJsonPatch, isRecord, type JsonPatchOperation } from "../json-patch.ts";
import { applyPatchToElement, type DomElementLike } from "./dom-patch.ts";

export interface DocPatchEventDetail {
  /** Optional target document override (lets read-only view components patch a backing doc). */
  doc?: string;
  patch: JsonPatchOperation[];
}

export interface DocPatchedEventDetail {
  doc: string;
  patch: JsonPatchOperation[];
  isSnapshot: boolean;
}

export interface DocRevokedEventDetail {
  doc: string;
  reason: string;
}

export interface AppToastDetail {
  message: string;
  icon?: string;
  variant?: "brand" | "success" | "warning" | "danger" | "neutral";
  duration?: number;
}

export interface DomSyncOptions {
  onError?: (message: string, doc?: string) => void;
  onRevoked?: (reason: string) => void;
  onDocRevoked?: (doc: string, reason: string) => void;
  headers?: Record<string, string>;
}

export type SyncTarget = Element | (DomElementLike & EventTarget);

export interface DomSyncClient {
  attach(element: SyncTarget, doc: string): void;
  detach(element: SyncTarget): void;
  sendPatch(doc: string, patch: JsonPatchOperation[]): void;
  close(): void;
}

function readRev(el: SyncTarget): number | undefined {
  const raw = el.getAttribute("data-rev");
  if (raw === null) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function createDomSyncClient(
  url: string,
  optionsOrOnError?: DomSyncOptions | ((message: string, doc?: string) => void),
): DomSyncClient {
  const opts: DomSyncOptions =
    typeof optionsOrOnError === "function" ? { onError: optionsOrOnError } : (optionsOrOnError ?? {});
  const { onError, onRevoked, onDocRevoked, headers } = opts;

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const elementsByDoc = new Map<string, Set<SyncTarget>>();
  const docByElement = new Map<SyncTarget, string>();
  const patchListeners = new Map<SyncTarget, (event: Event) => void>();
  const pendingPatches: Array<{ doc: string; patch: JsonPatchOperation[] }> = [];

  const sendJson = (message: unknown) => {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  const commonRevFor = (doc: string): number | undefined => {
    const targets = elementsByDoc.get(doc);
    if (!targets || targets.size === 0) return undefined;
    let shared: number | undefined;
    for (const el of targets) {
      const rev = readRev(el);
      if (rev === undefined) return undefined;
      if (shared === undefined) shared = rev;
      else if (shared !== rev) return undefined;
    }
    return shared;
  };

  const sendSubscribe = (doc: string, rev?: number) => {
    sendJson(rev !== undefined ? { type: "subscribe", doc, rev } : { type: "subscribe", doc });
  };

  const sendPatch = (doc: string, patch: JsonPatchOperation[]) => {
    if (socket && socket.readyState === WebSocket.OPEN) sendJson({ type: "patch", doc, patch });
    else pendingPatches.push({ doc, patch });
  };

  const detach = (element: SyncTarget) => {
    const doc = docByElement.get(element);
    if (!doc) return;
    docByElement.delete(element);
    const listener = patchListeners.get(element);
    if (listener) {
      element.removeEventListener("doc-patch", listener);
      patchListeners.delete(element);
    }
    const targets = elementsByDoc.get(doc);
    if (targets) {
      targets.delete(element);
      if (targets.size === 0) {
        elementsByDoc.delete(doc);
        sendJson({ type: "unsubscribe", doc });
      }
    }
  };

  const attach = (element: SyncTarget, doc: string) => {
    if (docByElement.get(element) === doc) return;
    if (docByElement.has(element)) detach(element);

    docByElement.set(element, doc);
    let targets = elementsByDoc.get(doc);
    if (!targets) {
      targets = new Set();
      elementsByDoc.set(doc, targets);
    }
    targets.add(element);

    const onPatch = (event: Event) => {
      const custom = event as CustomEvent<DocPatchEventDetail>;
      if (!custom.detail?.patch) return;
      event.stopPropagation();
      sendPatch(custom.detail.doc ?? doc, custom.detail.patch);
    };
    patchListeners.set(element, onPatch);
    element.addEventListener("doc-patch", onPatch);
    sendSubscribe(doc, readRev(element));
  };

  const close = () => {
    closed = true;
    for (const el of [...docByElement.keys()]) detach(el);
    if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (pingTimer !== null) { clearInterval(pingTimer); pingTimer = null; }
    socket?.close();
    socket = null;
  };

  const connect = () => {
    if (closed) return;
    const ws = headers
      ? new (WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket)(url, { headers })
      : new WebSocket(url);
    socket = ws;

    ws.addEventListener("open", () => {
      if (pingTimer !== null) clearInterval(pingTimer);
      pingTimer = setInterval(() => sendJson({ type: "ping" }), 25_000);
      for (const doc of elementsByDoc.keys()) {
        if (ws.readyState !== WebSocket.OPEN) break;
        sendSubscribe(doc, commonRevFor(doc));
      }
      while (pendingPatches.length > 0 && ws.readyState === WebSocket.OPEN) {
        const next = pendingPatches.shift();
        if (next) sendJson({ type: "patch", doc: next.doc, patch: next.patch });
      }
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        const payload: unknown = JSON.parse(event.data);
        if (!isRecord(payload) || typeof payload.type !== "string") return;

        if (payload.type === "patch" && typeof payload.doc === "string" && isJsonPatch(payload.patch)) {
          const targets = elementsByDoc.get(payload.doc);
          if (!targets) return;
          const isSnapshot =
            payload.patch.length === 1 &&
            payload.patch[0]?.op === "replace" &&
            payload.patch[0]?.path === "";
          const rev = typeof payload.rev === "number" ? String(payload.rev) : null;

          for (const el of [...targets]) {
            applyPatchToElement(el as unknown as DomElementLike, payload.patch);
            if (rev !== null) el.setAttribute("data-rev", rev);
            el.dispatchEvent(new CustomEvent<DocPatchedEventDetail>("doc-patched", {
              bubbles: false,
              detail: { doc: payload.doc, patch: payload.patch, isSnapshot },
            }));
          }
        } else if (payload.type === "revoked-doc" && typeof payload.doc === "string" && typeof payload.reason === "string") {
          const targets = elementsByDoc.get(payload.doc);
          if (targets) {
            for (const el of [...targets]) {
              el.removeAttribute("data-rev");
              el.dispatchEvent(new CustomEvent<DocRevokedEventDetail>("doc-revoked", {
                bubbles: false,
                detail: { doc: payload.doc, reason: payload.reason },
              }));
            }
          }
          onDocRevoked?.(payload.doc, payload.reason);
          onError?.(payload.reason, payload.doc);
        } else if (payload.type === "revoked" && typeof payload.reason === "string") {
          close();
          onRevoked?.(payload.reason);
        } else if (payload.type === "pong") {
          return;
        } else if (payload.type === "error" && typeof payload.error === "string") {
          const errDoc = typeof payload.doc === "string" ? payload.doc : undefined;
          if (errDoc && payload.error.includes("Test operation failed") && elementsByDoc.has(errDoc)) {
            sendSubscribe(errDoc);
          }
          onError?.(payload.error, errDoc);
        }
      } catch (error) {
        onError?.(error instanceof Error ? error.message : "Failed to apply DOM patch");
      }
    });

    ws.addEventListener("close", (event) => {
      if (pingTimer !== null) { clearInterval(pingTimer); pingTimer = null; }
      if (event.code === 4001) { closed = true; return; }
      if (!closed) reconnectTimer = setTimeout(connect, 1000);
    });
  };

  connect();
  return { attach, detach, sendPatch, close };
}

export function renderClosedPage(reason: string, newLink?: string): void {
  const body = document.body;
  body.innerHTML = "";
  Object.assign(body.style, { margin: "0", minHeight: "100vh", display: "grid", placeItems: "center", padding: "1.5rem" });
  const box = document.createElement("div");
  box.setAttribute("data-session-closed", "");
  Object.assign(box.style, { maxWidth: "32rem", textAlign: "center", fontFamily: "system-ui, -apple-system, sans-serif", lineHeight: "1.6" });
  const msg = document.createElement("p");
  msg.textContent = reason;
  box.append(msg);
  if (newLink) {
    const linkRow = document.createElement("p");
    const anchor = document.createElement("a");
    anchor.href = newLink;
    anchor.textContent = new URL(newLink, location.origin).toString();
    linkRow.append("New sign-in link: ", anchor);
    box.append(linkRow);
  }
  body.append(box);
}

export function observeDomDocuments(
  root: ParentNode = document,
): { client: DomSyncClient; close: () => void } {
  const wsProtocol = location.protocol === "https:" ? "wss:" : "ws:";
  const code = new URLSearchParams(location.search).get("code");
  const wsQuery = code ? `?code=${encodeURIComponent(code)}` : "";
  const url = `${wsProtocol}//${location.host}/ws${wsQuery}`;
  const tracked = new Set<Element>();

  const client = createDomSyncClient(url, {
    onError(message, doc) {
      console.error(doc ? `[${doc}] JSON Patch error:` : "JSON Patch error:", message);
      document.dispatchEvent(new CustomEvent<AppToastDetail>("app-toast", {
        detail: { message, icon: "lock", variant: "danger" },
      }));
    },
    onRevoked(reason) {
      if (!document.querySelector("[data-session-closed]")) renderClosedPage(reason);
    },
  });

  const syncElement = (el: Element) => {
    const doc = el.getAttribute("data-doc");
    if (!el.isConnected || !doc) {
      if (tracked.has(el)) { client.detach(el); tracked.delete(el); }
      return;
    }
    tracked.add(el);
    client.attach(el, doc);
  };

  const scanNode = (node: Node) => {
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.hasAttribute("data-doc") || tracked.has(el)) syncElement(el);
    for (const child of el.querySelectorAll("[data-doc]")) syncElement(child);
  };

  for (const el of root.querySelectorAll("[data-doc]")) syncElement(el);

  const observer = new MutationObserver((records) => {
    let hadRemovals = false;
    for (const record of records) {
      if (record.type === "attributes" && record.target.nodeType === 1) {
        syncElement(record.target as Element);
      } else if (record.type === "childList") {
        for (const node of record.addedNodes) scanNode(node);
        if (record.removedNodes.length > 0) hadRemovals = true;
      }
    }
    if (hadRemovals) {
      for (const el of [...tracked]) if (!el.isConnected) syncElement(el);
    }
  });

  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-doc"] });

  return {
    client,
    close() {
      observer.disconnect();
      tracked.clear();
      client.close();
    },
  };
}

declare global {
  interface HTMLElementEventMap {
    "doc-patch": CustomEvent<DocPatchEventDetail>;
    "doc-patched": CustomEvent<DocPatchedEventDetail>;
    "doc-revoked": CustomEvent<DocRevokedEventDetail>;
  }
  interface DocumentEventMap {
    "app-toast": CustomEvent<AppToastDetail>;
  }
}
