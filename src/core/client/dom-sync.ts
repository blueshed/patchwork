import { renderClosedPage } from "./helpers.ts";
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

export interface DocErrorEventDetail {
  doc?: string;
  message: string;
}

export type SyncState = "connecting" | "connected" | "reconnecting" | "offline";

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
  onStateChange?: (state: SyncState) => void;
  headers?: Record<string, string>;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export type SyncTarget = Element | (DomElementLike & EventTarget);

export interface DomSyncClient {
  attach(element: SyncTarget, doc: string): void;
  detach(element: SyncTarget): void;
  sendPatch(doc: string, patch: JsonPatchOperation[]): void;
  getState(): SyncState;
  close(): void;
}

function readRev(el: SyncTarget): number | undefined {
  const raw = el.getAttribute("data-rev");
  if (raw === null) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function readEpoch(el: SyncTarget): string | undefined {
  const raw = el.getAttribute("data-epoch");
  return raw && raw.trim() ? raw.trim() : undefined;
}

export function createDomSyncClient(
  url: string,
  optionsOrOnError?: DomSyncOptions | ((message: string, doc?: string) => void),
): DomSyncClient {
  const opts: DomSyncOptions =
    typeof optionsOrOnError === "function" ? { onError: optionsOrOnError } : (optionsOrOnError ?? {});
  const {
    onError,
    onRevoked,
    onDocRevoked,
    onStateChange,
    headers,
    pingIntervalMs = 25_000,
    pongTimeoutMs = 10_000,
    reconnectBaseMs = 500,
    reconnectMaxMs = 30_000,
  } = opts;

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let closed = false;
  let state: SyncState = "connecting";

  const setState = (next: SyncState) => {
    if (state === next) return;
    state = next;
    onStateChange?.(next);
  };

  const elementsByDoc = new Map<string, Set<SyncTarget>>();
  const docByElement = new Map<SyncTarget, string>();
  const patchListeners = new Map<SyncTarget, (event: Event) => void>();
  const pendingPatches: Array<{ doc: string; patch: JsonPatchOperation[] }> = [];

  const clearTimers = () => {
    if (pingTimer !== null) { clearInterval(pingTimer); pingTimer = null; }
    if (pongTimer !== null) { clearTimeout(pongTimer); pongTimer = null; }
  };

  const sendJson = (message: unknown) => {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  const commonSyncCursorFor = (doc: string): { rev?: number; epoch?: string } => {
    const targets = elementsByDoc.get(doc);
    if (!targets || targets.size === 0) return {};
    let sharedRev: number | undefined;
    let sharedEpoch: string | undefined;
    for (const el of targets) {
      const rev = readRev(el);
      const epoch = readEpoch(el);
      if (rev === undefined || epoch === undefined) return {};
      if (sharedRev === undefined) { sharedRev = rev; sharedEpoch = epoch; }
      else if (sharedRev !== rev || sharedEpoch !== epoch) return {};
    }
    return { rev: sharedRev, epoch: sharedEpoch };
  };

  const sendSubscribe = (doc: string, rev?: number, epoch?: string) => {
    sendJson(rev !== undefined && epoch ? { type: "subscribe", doc, rev, epoch } : { type: "subscribe", doc });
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
    if (!targets) { targets = new Set(); elementsByDoc.set(doc, targets); }
    targets.add(element);

    const onPatch = (event: Event) => {
      const custom = event as CustomEvent<DocPatchEventDetail>;
      if (!custom.detail?.patch) return;
      event.stopPropagation();
      sendPatch(custom.detail.doc ?? doc, custom.detail.patch);
    };
    patchListeners.set(element, onPatch);
    element.addEventListener("doc-patch", onPatch);
    sendSubscribe(doc, readRev(element), readEpoch(element));
  };

  const close = () => {
    closed = true;
    setState("offline");
    for (const el of [...docByElement.keys()]) detach(el);
    if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    clearTimers();
    socket?.close();
    socket = null;
  };

  const connect = () => {
    if (closed) return;
    setState(reconnectAttempt > 0 ? "reconnecting" : "connecting");
    const ws = headers
      ? new (WebSocket as unknown as new (u: string, o: { headers: Record<string, string> }) => WebSocket)(url, { headers })
      : new WebSocket(url);
    socket = ws;

    ws.addEventListener("open", () => {
      if (ws !== socket) return;
      reconnectAttempt = 0;
      setState("connected");
      clearTimers();
      pingTimer = setInterval(() => {
        if (ws !== socket || ws.readyState !== WebSocket.OPEN) return;
        sendJson({ type: "ping" });
        if (pongTimer === null) {
          pongTimer = setTimeout(() => {
            pongTimer = null;
            if (ws === socket) ws.close();
          }, pongTimeoutMs);
        }
      }, pingIntervalMs);

      for (const doc of elementsByDoc.keys()) {
        if (ws.readyState !== WebSocket.OPEN) break;
        const cursor = commonSyncCursorFor(doc);
        sendSubscribe(doc, cursor.rev, cursor.epoch);
      }
      while (pendingPatches.length > 0 && ws.readyState === WebSocket.OPEN) {
        const next = pendingPatches.shift();
        if (next) sendJson({ type: "patch", doc: next.doc, patch: next.patch });
      }
    });

    ws.addEventListener("message", (event) => {
      if (ws !== socket) return;
      if (pongTimer !== null) { clearTimeout(pongTimer); pongTimer = null; }
      if (typeof event.data !== "string") return;
      try {
        const payload: unknown = JSON.parse(event.data);
        if (!isRecord(payload) || typeof payload.type !== "string") return;

        if (payload.type === "patch" && typeof payload.doc === "string" && isJsonPatch(payload.patch)) {
          const targets = elementsByDoc.get(payload.doc);
          if (!targets) return;
          const isSnapshot =
            payload.patch.length === 1 && payload.patch[0]?.op === "replace" && payload.patch[0]?.path === "";
          const rev = typeof payload.rev === "number" ? String(payload.rev) : null;
          const epoch = typeof payload.epoch === "string" ? payload.epoch : null;

          for (const el of [...targets]) {
            applyPatchToElement(el as unknown as DomElementLike, payload.patch);
            if (rev !== null) el.setAttribute("data-rev", rev);
            if (epoch !== null) el.setAttribute("data-epoch", epoch);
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
              el.removeAttribute("data-epoch");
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
          if (errDoc) {
            const targets = elementsByDoc.get(errDoc);
            if (targets) {
              for (const el of [...targets]) {
                el.dispatchEvent(new CustomEvent<DocErrorEventDetail>("doc-error", {
                  bubbles: true,
                  composed: true,
                  detail: { doc: errDoc, message: payload.error },
                }));
              }
            }
            if (payload.error.includes("Test operation failed") && elementsByDoc.has(errDoc)) {
              sendSubscribe(errDoc);
            }
          }
          onError?.(payload.error, errDoc);
        }
      } catch (error) {
        onError?.(error instanceof Error ? error.message : "Failed to apply DOM patch");
      }
    });

    ws.addEventListener("close", (event) => {
      if (ws !== socket) return;
      clearTimers();
      if (event.code === 4001) { closed = true; setState("offline"); return; }
      if (!closed) {
        setState("reconnecting");
        const exp = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** reconnectAttempt);
        reconnectAttempt += 1;
        const delay = Math.round(exp * (0.5 + Math.random() * 0.5));
        reconnectTimer = setTimeout(connect, delay);
      }
    });
  };

  connect();
  onStateChange?.(state);
  return { attach, detach, sendPatch, getState: () => state, close };
}

export { renderClosedPage };

export function observeDomDocuments(
  root: ParentNode = document,
): { client: DomSyncClient; close: () => void } {
  const wsProtocol = location.protocol === "https:" ? "wss:" : "ws:";
  const code = new URLSearchParams(location.search).get("code");
  const wsQuery = code ? `?code=${encodeURIComponent(code)}` : "";
  const url = `${wsProtocol}//${location.host}/ws${wsQuery}`;
  const tracked = new Set<Element>();

  const client = createDomSyncClient(url, {
    onStateChange(nextState) {
      if (typeof document !== "undefined" && document.documentElement) {
        document.documentElement.setAttribute("data-sync-state", nextState);
      }
    },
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
    "doc-error": CustomEvent<DocErrorEventDetail>;
  }
  interface DocumentEventMap {
    "app-toast": CustomEvent<AppToastDetail>;
  }
}
