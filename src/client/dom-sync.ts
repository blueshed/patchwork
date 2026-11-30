import {
  isJsonPatch,
  isRecord,
  type JsonPatchOperation,
} from "../json-patch.ts";
import { applyPatchToElement, type DomElementLike } from "./dom-patch.ts";

export interface DocPatchEventDetail {
  patch: JsonPatchOperation[];
}

export interface DocPatchedEventDetail {
  doc: string;
  patch: JsonPatchOperation[];
  isSnapshot: boolean;
}

export interface AppToastDetail {
  message: string;
  icon?: string;
  variant?: "brand" | "success" | "warning" | "danger" | "neutral";
  duration?: number;
}

export type SyncTarget = Element | (DomElementLike & EventTarget);

export interface DomSyncClient {
  attach(element: SyncTarget, doc: string): void;
  detach(element: SyncTarget): void;
  sendPatch(doc: string, patch: JsonPatchOperation[]): void;
  close(): void;
}

export function createDomSyncClient(
  url: string,
  onError?: (message: string, doc?: string) => void,
): DomSyncClient {
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const elementsByDoc = new Map<string, Set<SyncTarget>>();
  const docByElement = new Map<SyncTarget, string>();
  const patchListeners = new Map<SyncTarget, (event: Event) => void>();
  const pendingPatches: Array<{ doc: string; patch: JsonPatchOperation[] }> =
    [];

  const sendJson = (message: unknown) => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  };

  const sendPatch = (doc: string, patch: JsonPatchOperation[]) => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "patch", doc, patch }));
    } else {
      pendingPatches.push({ doc, patch });
    }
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
    if (docByElement.has(element)) {
      detach(element);
    }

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
      sendPatch(doc, custom.detail.patch);
    };
    patchListeners.set(element, onPatch);
    element.addEventListener("doc-patch", onPatch);

    sendJson({ type: "subscribe", doc });
  };

  const connect = () => {
    if (closed) return;
    const ws = new WebSocket(url);
    socket = ws;

    ws.addEventListener("open", () => {
      for (const doc of elementsByDoc.keys()) {
        if (ws.readyState !== WebSocket.OPEN) break;
        ws.send(JSON.stringify({ type: "subscribe", doc }));
      }
      while (pendingPatches.length > 0 && ws.readyState === WebSocket.OPEN) {
        const next = pendingPatches.shift();
        if (next) {
          ws.send(
            JSON.stringify({ type: "patch", doc: next.doc, patch: next.patch }),
          );
        }
      }
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        const payload: unknown = JSON.parse(event.data);
        if (!isRecord(payload) || typeof payload.type !== "string") return;

        if (
          payload.type === "patch" &&
          typeof payload.doc === "string" &&
          isJsonPatch(payload.patch)
        ) {
          const targets = elementsByDoc.get(payload.doc);
          if (!targets) return;

          const isSnapshot =
            payload.patch.length === 1 &&
            payload.patch[0]?.op === "replace" &&
            payload.patch[0]?.path === "";

          for (const el of [...targets]) {
            applyPatchToElement(
              el as unknown as DomElementLike,
              payload.patch,
            );
            el.dispatchEvent(
              new CustomEvent<DocPatchedEventDetail>("doc-patched", {
                bubbles: false,
                detail: {
                  doc: payload.doc,
                  patch: payload.patch,
                  isSnapshot,
                },
              }),
            );
          }
        } else if (
          payload.type === "error" &&
          typeof payload.error === "string"
        ) {
          onError?.(
            payload.error,
            typeof payload.doc === "string" ? payload.doc : undefined,
          );
        }
      } catch (error) {
        onError?.(
          error instanceof Error ? error.message : "Failed to apply DOM patch",
        );
      }
    });

    ws.addEventListener("close", () => {
      if (!closed) {
        reconnectTimer = setTimeout(connect, 1000);
      }
    });
  };

  connect();

  return {
    attach,
    detach,
    sendPatch,
    close() {
      closed = true;
      for (const el of [...docByElement.keys()]) {
        detach(el);
      }
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      socket?.close();
      socket = null;
    },
  };
}

export function observeDomDocuments(
  root: ParentNode = document,
): { client: DomSyncClient; close: () => void } {
  const wsProtocol = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${wsProtocol}//${location.host}/ws`;
  const tracked = new Set<Element>();

  const client = createDomSyncClient(url, (message, doc) => {
    console.error(
      doc ? `[${doc}] JSON Patch error:` : "JSON Patch error:",
      message,
    );
  });

  const syncElement = (el: Element) => {
    const doc = el.getAttribute("data-doc");
    if (!el.isConnected || !doc) {
      if (tracked.has(el)) {
        client.detach(el);
        tracked.delete(el);
      }
      return;
    }
    tracked.add(el);
    client.attach(el, doc);
  };

  const scanNode = (node: Node) => {
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.hasAttribute("data-doc") || tracked.has(el)) {
      syncElement(el);
    }
    for (const child of el.querySelectorAll("[data-doc]")) {
      syncElement(child);
    }
  };

  for (const el of root.querySelectorAll("[data-doc]")) {
    syncElement(el);
  }

  const observer = new MutationObserver((records) => {
    let hadRemovals = false;
    for (const record of records) {
      if (record.type === "attributes" && record.target.nodeType === 1) {
        syncElement(record.target as Element);
      } else if (record.type === "childList") {
        for (const node of record.addedNodes) {
          scanNode(node);
        }
        if (record.removedNodes.length > 0) {
          hadRemovals = true;
        }
      }
    }
    if (hadRemovals) {
      for (const el of [...tracked]) {
        if (!el.isConnected) {
          syncElement(el);
        }
      }
    }
  });

  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-doc"],
  });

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
  }

  interface DocumentEventMap {
    "app-toast": CustomEvent<AppToastDetail>;
  }
}
