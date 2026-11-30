# hello

A minimal, framework-free live web app built with **Bun**, **native Web Components**, **Web Awesome**, and **Lucide icons**.

It explores a four-primitive architecture where **Light DOM is the client-side data store**, **Shadow DOM is pure presentation**, **RFC 6902 JSON Patch** is the single mutation protocol across browser and AI agents, and **one multiplexed WebSocket (`/ws`)** keeps every tab in sync.

## Quick Start

```bash
bun install
bun run dev
```

Open `http://localhost:3000/`.

### Scripts

| Command | Description |
| --- | --- |
| `bun run dev` | Start development server with Bun HMR (`bun --hot src/server.ts`) |
| `bun run start` | Start production server (`NODE_ENV=production`) |
| `bun run mcp` | Run the stdio MCP bridge against the live server (`HELLO_SERVER_URL`, default `http://localhost:3000`) |
| `bun run typecheck` | Typecheck the entire project with Bun's built-in checker (`bun check`) |
| `bun run test` | Run the test suite (`bun test` or `bun test --coverage`) |

## Architecture

```text
data/*.json + src/views.ts (derived views)
        │
        ▼
  JsonDocumentStore (src/store.ts)
   ├── RFC 6902 applyPatch & diffJson (src/json-patch.ts)
   ├── SSR HTMLRewriter (src/server.ts) ──► Recursive Light DOM HTML
   ├── Single /ws socket per page       ──► subscribe / unsubscribe / patch
   └── MCP server (/mcp + stdio)        ──► tools & doc:// resources
        │
        ▼
  Browser Light DOM ([data-doc])  ◄── MutationObserver (dom-sync.ts)
        │                              + applyPatchToElement (dom-patch.ts)
        ▼
  Shadow DOM Web Components (src/client/components/*)
   └── observe attributes & slots, emit bubbling `doc-patch` events
```

### Key Ideas

- **Light DOM = State, Shadow DOM = View:** There is no client-side JS state copy and no `<script id="app-state">` hydration blob. Server SSR and live WebSocket patches both write directly to HTML attributes and slotted Light DOM children. DevTools Elements *is* the live state inspector.
- **One Wire Protocol (RFC 6902 JSON Patch):** Browser interactions, server broadcasts, derived view diffs, and MCP tool calls all use RFC 6902 JSON Patch (`add`, `remove`, `replace`, `move`, `copy`, `test`).
- **One WebSocket per Page (`/ws`):** `observeDomDocuments()` opens a single `/ws` connection per tab and multiplexes all `[data-doc]` elements over it with `subscribe`, `unsubscribe`, and `patch` frames. A `MutationObserver` automatically subscribes/unsubscribes as `[data-doc]` elements enter, leave, or change in the DOM.
- **Live `doc://` Links:** Array items with `ref: "doc://<name>"` (and optional `tag` / `data-*` attributes) render as nested `[data-doc]` elements — hydrated recursively on SSR (with cycle protection) and wired live at runtime. `data/workspace.json` composes the entire page inside `<main data-doc="workspace"></main>`.
- **Single-Field Bindings (`data-field`):** Standard HTML elements like `<title data-doc="welcome" data-field="greeting">` bind their text content directly to a document field on both SSR and live patches.
- **Server-Side Derived Views:** Read-only computed documents registered via `store.defineView()` (see `src/views.ts` for `summary`, derived from `welcome` + `checklist`). When any source document changes, dependent views recompute topologically, diff previous vs. next via `diffJson()`, and broadcast minimal RFC 6902 patches over `/ws`.

## WebSocket Protocol (`/ws`)

Client → Server:

```json
{ "type": "subscribe", "doc": "checklist", "rev": 1 }
{ "type": "unsubscribe", "doc": "checklist" }
{ "type": "patch", "doc": "checklist", "rev": 2, "patch": [{ "op": "replace", "path": "/items/0/done", "value": true }] }
```

Server → Client:

```json
{ "type": "patch", "doc": "checklist", "patch": [{ "op": "replace", "path": "/items/0/done", "value": true }] }
{ "type": "error", "doc": "summary", "error": "Document \"summary\" is a read-only derived view" }
```

## MCP Server (`/mcp` & stdio)

The server exposes a Streamable HTTP MCP endpoint at `POST /mcp` (plus a stdio bridge via `bun run mcp`) backed by the same live `JsonDocumentStore`:

- **Tools:** `list_documents`, `get_document`, `create_document`, `patch_document`
- **Resources:** `doc://<name>` for every stored JSON document and derived view

Example:

```bash
curl -s -X POST http://localhost:3000/mcp \
  -H 'content-type: application/json' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "patch_document",
      "arguments": {
        "doc": "checklist",
        "patch": [
          { "op": "add", "path": "/items/-", "value": { "id": "mcp-1", "text": "Try MCP live patch", "done": false } }
        ]
      }
    }
  }'
```

## Extending the App

1. **Add data or a derived view:** Create `data/<name>.json` (or via MCP `create_document`), or add a read-only view in `src/views.ts`.
2. **Add a pure Web Component:** Create `src/client/components/<tag-name>.ts` observing attributes/slots and emitting bubbling `doc-patch` events, then import it in `src/client/app.ts`.
3. **Link it:** Add `{ "tag": "<tag-name>", "ref": "doc://<name>" }` to `data/workspace.json` (or patch `workspace` live over `/ws` or `/mcp`).

## Project Layout

```text
data/
  checklist.json              # Checklist document
  welcome.json                # Welcome greeting & toast counter document
  workspace.json              # Root layout document linking doc:// cards
src/
  json-patch.ts               # RFC 6902 applyPatch, diffJson, JSON Pointer helpers
  store.ts                    # File-backed document store + reactive derived view graph
  views.ts                    # App derived views (summary)
  mcp.ts                      # Generic MCP server (/mcp) + stdio bridge
  server.ts                   # Bun HTTP server, recursive Light DOM SSR, multiplexed /ws
  server.test.ts              # Unit & integration tests
  client/
    index.html                # Minimal HTML shell (<title data-field>, <main data-doc>)
    styles.css                # Web Awesome base theme & page layout
    app.ts                    # Client entrypoint (icons, observeDomDocuments, toast listener)
    dom-patch.ts              # RFC 6902 JSON Patch -> Light DOM applier
    dom-sync.ts               # Single-WebSocket client & MutationObserver document sync
    icons.ts                  # Offline Lucide icon library registration for Web Awesome
    components/
      checklist-card.ts       # <checklist-card> slotted checklist container
      checklist-item.ts       # <checklist-item> row component
      hello-greeting.ts       # <hello-greeting> hero & toast trigger
      summary-bar.ts          # <summary-bar> live derived-view badge strip
```
