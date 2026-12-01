# patchwork

A minimal, framework-free live web app built with **Bun**, **native Web Components**, **Web Awesome**, and **Lucide icons**.

It uses a four-primitive architecture where **Light DOM is the client-side data store**, **Shadow DOM is pure presentation**, **RFC 6902 JSON Patch** is the single mutation protocol across browsers and AI agents, and **one multiplexed WebSocket (`/ws`)** keeps every tab in sync.

## Quick Start

```bash
bun install
bun run dev
```

Open `http://localhost:3000/`.

When `ROOT_TOKEN` is unset, the app runs completely open with no sign-in wall. To enable passwordless link-based auth, set `ROOT_TOKEN` (e.g. in `.env.local`):

```bash
ROOT_TOKEN=your-secret-root-token bun run dev
```

Then sign in as BDFL at `http://localhost:3000/auth/your-secret-root-token`.

### Scripts

| Command | Description |
| --- | --- |
| `bun run dev` | Start development server with Bun HMR (`bun --hot src/server.ts`) |
| `bun run start` | Start production server (`NODE_ENV=production`) |
| `bun run mcp` | Run the stdio MCP bridge against the live server (`PATCHWORK_SERVER_URL`, default `http://localhost:3000`, optional `AUTH_TOKEN`) |
| `bun run typecheck` | Typecheck the entire project with Bun's built-in checker (`bun check`) |
| `bun run test` | Run the test suite (`bun test` or `bun test --coverage`) |

## Architecture

```text
data/*.json (atomic writes + validators) + src/app/views.ts + src/core/sqlite-collection.ts
        │
        ▼
  Core Runtime (src/core/)
   ├── JsonDocumentStore (store.ts) + RFC 6902 (json-patch.ts) + Audit Log (activity.ts)
   ├── Trust Policy & Presence (auth.ts)
   ├── Unified Light DOM SSR (ssr.ts)       ──► Recursive HTML + data-rev (/ & /p/:page)
   ├── Multiplexed WebSocket Hub (ws-hub.ts)──► subscribe / unsubscribe / patch / ping-pong
   ├── App Server (server.ts)               ──► HTTP, /auth/*, /mcp, /ws
   └── MCP Server (mcp.ts)                  ──► /mcp + stdio bridge
        │
        ▼
  Browser Light DOM ([data-doc])  ◄── MutationObserver (src/core/client/dom-sync.ts)
        │                              + applyPatchToElement (src/core/client/dom-patch.ts)
        ▼
  Shadow DOM Web Components (src/app/components/* + src/core/client/members-card.ts)
   └── observe attributes & slots, emit bubbling `doc-patch` events (with RFC 6902 `test` guards)
```

### Key Ideas

- **Light DOM = State, Shadow DOM = View:** No client-side JS state copy and no `<script id="app-state">` hydration blob. Server SSR and live WebSocket patches share the exact same `applyPatchToElement` renderer (`src/core/client/dom-patch.ts`), writing directly to HTML attributes and slotted Light DOM children. DevTools Elements *is* the live state inspector.
- **Zero-JSON SSR Handshake (`data-rev`):** Every hydrated `[data-doc]` carries its monotonic server revision (`data-rev`). When `/ws` connects and sends `{ type: "subscribe", doc, rev }`, matching revisions subscribe silently and only receive live deltas — no redundant initial JSON snapshots.
- **One Wire Protocol (RFC 6902 JSON Patch):** Browser interactions, server broadcasts, derived view diffs, and MCP tool calls all use RFC 6902 JSON Patch (`add`, `remove`, `replace`, `move`, `copy`, `test`). Array mutations (`<checklist-card>`) prepend a `{ op: "test", path: "/items/<idx>/id", value }` guard, and `dom-sync.ts` automatically resyncs on conflict.
- **One WebSocket per Page (`/ws`):** `observeDomDocuments()` opens a single `/ws` connection per tab with 25s `ping`/`pong` keepalive and multiplexes all `[data-doc]` elements over it. A `MutationObserver` automatically subscribes/unsubscribes as `[data-doc]` elements enter, leave, or change.
- **Live `doc://` Links & Multi-Page SSR (`/p/:page`):** Array items with `ref: "doc://<name>"` (optionally with query parameters, `tag`, and `data-*` attributes) render as nested `[data-doc]` elements — hydrated recursively on SSR with cycle protection. `GET /` renders `workspace`, and `GET /p/:page` renders any workspace-like page document sharing the same `/ws` protocol.
- **Single-Field Bindings (`data-field`):** Standard HTML elements like `<title data-doc="welcome" data-field="greeting">` bind their text content directly to a document field on both SSR and live patches.
- **Derived & Parameterized Views + `bun:sqlite`:** Read-only computed views registered via `store.defineView()` (`src/app/views.ts`) recompute topologically and push minimal `diffJson()` deltas. Parameterized views (such as `checklist-page?page=1&limit=20&q=test&done=false`) stream live filtered pages over `/ws` and `/mcp`. For larger datasets, `SqliteCollection` (`src/core/sqlite-collection.ts`) wraps Bun's built-in `bun:sqlite` in WAL mode with paged queries.
- **Crash-Safe Storage, Validators & Activity Log:** Document writes use atomic temp-file + `rename` (`src/core/store.ts`) and support per-document schema validators (`APP_VALIDATORS` in `src/app/views.ts`). Every accepted `/ws`, `/mcp`, and `/auth/action` mutation appends a secret-free JSONL entry to `data/activity.jsonl` and refreshes the live read-only `activity` derived view.

## Auth & Trust Model (Opt-In)

Auth is controlled by a single environment variable: `ROOT_TOKEN`.

- **Open mode (`ROOT_TOKEN` unset):** `/`, `/p/:page`, `/ws`, and `/mcp` work without sign-in, the `<members-card>` button stays hidden, and `data/members.json` is never exposed or writable.
- **Link-auth mode (`ROOT_TOKEN` set):**
  - **Passwordless links (`/auth/<token>`):** Sets a year-long `HttpOnly; SameSite=Lax` cookie and redirects to `/`. Unauthenticated visitors see a short invite-only note; removed members see their one-time farewell note.
  - **Members modal (`<members-card>`) & live transient presence:** Compact top-right trigger (with live green presence dot and `online/total` count) opening a `<wa-dialog light-dismiss>` modal synced over Light DOM. Active `/ws` sessions are projected transiently onto `members` (`onlineCount`, per-member/agent `online` and `sessions`) via minimal RFC 6902 diffs without ever persisting presence to `data/members.json`. Also supports inviting members by name, copying/replacing secret links, managing up to 10 revocable labelled agent links per member (e.g. for `AUTH_TOKEN` in MCP), toggling read-only with a reason (BDFL-only undo), removing members with a reason (inviter or BDFL, promoting invitees), and signing out (`POST /auth/logout`, clears cookie without revoking the link).
  - **Secret handling:** `ROOT_TOKEN` is never written to disk. Member and agent 128-bit tokens are stored in `data/members.json` (gitignored) only as SHA-256 hashes plus AES-256-GCM-sealed copies encrypted with an HKDF key derived from `ROOT_TOKEN`, projected strictly per viewer.
  - **Single trust function (`src/core/auth.ts`):** `authorizeRead` and `authorizeWrite` gate every HTTP, `/ws`, `/mcp`, and `/auth/action` operation, with optional per-document read/write policies via `AppServerOptions.docPolicies` (`"all" | "bdfl" | string[]`).
  - **Transport hardening:** Same-origin `Origin` header validation on `/auth/action`, `/auth/logout`, and `/ws` upgrades; per-IP rate limiting on failed `/auth/:token` lookups (`429`); and WebSocket `ping`/`pong` keepalive.

## WebSocket Protocol (`/ws`)

Client → Server:

```json
{ "type": "subscribe", "doc": "checklist", "rev": 1 }
{ "type": "subscribe", "doc": "checklist-page?page=1&limit=10&q=mcp" }
{ "type": "unsubscribe", "doc": "checklist" }
{ "type": "patch", "doc": "checklist", "rev": 2, "patch": [{ "op": "test", "path": "/items/0/id", "value": "1" }, { "op": "replace", "path": "/items/0/done", "value": true }] }
{ "type": "ping" }
```

Server → Client:

```json
{ "type": "patch", "doc": "checklist", "rev": 3, "patch": [{ "op": "replace", "path": "/items/0/done", "value": true }] }
{ "type": "pong" }
{ "type": "error", "doc": "summary", "error": "Document \"summary\" is a read-only derived view" }
```

## MCP Server (`/mcp` & stdio)

The server exposes a Streamable HTTP MCP endpoint at `POST /mcp` (plus a stdio bridge via `bun run mcp`) backed by the same live `JsonDocumentStore` and trust rules:

- **Tools:** `list_documents`, `get_document`, `create_document`, `patch_document`
- **Resources:** `doc://<name>` (including derived views like `doc://summary`, `doc://activity`, and parameterized targets like `doc://checklist-page?page=1&limit=5`)
- **Auth:** When `ROOT_TOKEN` is enabled, pass `Authorization: Bearer <token>` (or set `AUTH_TOKEN` in `.env.local` for `bun run mcp`) using any member or agent token.

Example:

```bash
curl -s -X POST http://localhost:3000/mcp \
  -H 'content-type: application/json' \
  -H "authorization: Bearer ${AUTH_TOKEN:-}" \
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

## Docker Deployment

Run production mode in Docker with a persistent data volume (`/var/lib/patchwork` is automatically seeded with missing starter `data/*.json` files on first boot without overwriting existing data or copying `members.json`):

```bash
# Open mode
docker compose up -d --build

# Or with passwordless link auth enabled
ROOT_TOKEN=your-secret-root-token docker compose up -d --build
```

- Healthcheck endpoint: `GET /health` (unauthenticated JSON `{ ok, auth, uptime }`)
- Environment variables: `PORT` (default `3000`), `HOSTNAME` (`0.0.0.0` in Docker), `DATA_DIR` (`/var/lib/patchwork` in Docker), `ROOT_TOKEN` (optional)

## Scaffolding a New App with `bun create`

This repo works directly as a `bun create` template (automatically stripping local secrets/runtime files, renaming `package.json`, and running `bun install`):

```bash
# From GitHub
bun create blueshed/patchwork my-new-app

# Or locally via BUN_CREATE_DIR (symlink this repo into ~/.bun-create/patchwork)
mkdir -p ~/.bun-create && ln -s "$(pwd)" ~/.bun-create/patchwork
bun create patchwork my-new-app
```

## Extending or Building a New Domain App

`src/core/` is a completely domain-agnostic runtime (zero imports from `src/app/`). To extend this app — or swap in a brand-new domain — only touch `data/`, `src/app/`, and the thin 30-line `src/server.ts` entrypoint:

1. **Add data or a derived view:** Create `data/<name>.json` (or via MCP `create_document`), register optional validation in `APP_VALIDATORS`, or add a derived/parameterized view in `src/app/views.ts`.
2. **Add a pure Web Component:** Create `src/app/components/<tag-name>.ts` observing attributes/slots and emitting bubbling `doc-patch` events, then import it in `src/app/client.ts`.
3. **Link it:** Add `{ "tag": "<tag-name>", "ref": "doc://<name>" }` to `data/workspace.json` (or another page document served at `/p/<page>`).

## Project Layout

```text
data/
  checklist.json              # Checklist document
  welcome.json                # Welcome greeting & toast counter document
  workspace.json              # Root layout document linking doc:// cards
  members.json                # (runtime, gitignored) Member & agent links when ROOT_TOKEN is set
  activity.jsonl              # (runtime, gitignored) Append-only audit log backing `activity` view
Dockerfile                    # Multi-stage oven/bun:1-alpine image (non-root, /health, /var/lib/patchwork volume)
compose.yaml                  # Docker Compose setup with persistent volume & optional ROOT_TOKEN
.env.example                  # Documented environment variable template
src/
  server.ts                   # Thin app entrypoint calling createAppServer(...)
  server.test.ts              # Unit & integration tests
  core/                       # Reusable, domain-agnostic live web runtime
    json-patch.ts             # RFC 6902 applyPatch, diffJson, JSON Pointer & doc-name helpers
    store.ts                  # Atomic file-backed document store, validators & reactive derived view graph
    sqlite-collection.ts      # Optional bun:sqlite WAL-backed paged collection helper
    auth.ts                   # Link auth, AES-GCM sealed tokens, authorizeRead/Write, docPolicies & presence projection
    activity.ts               # Append-only JSONL audit log + live read-only `activity` derived view
    ssr.ts                    # Unified Light DOM SSR (HtmlNode + HTMLRewriter) & note pages
    ws-hub.ts                 # Multiplexed /ws hub, presence tracking, members & query-view diffs, revocation
    mcp.ts                    # Generic MCP server (/mcp) + stdio bridge (AUTH_TOKEN aware)
    server.ts                 # Reusable createAppServer() wiring HTTP, /auth/*, /p/:page, /mcp, /ws
    client/
      dom-patch.ts            # Unified RFC 6902 JSON Patch -> Light DOM applier (browser & SSR)
      dom-sync.ts             # Single-WebSocket client, keepalive, auto-resync & MutationObserver sync
      icons.ts                # Offline Lucide icon library registration for Web Awesome
      members-card.ts         # <members-card> built-in <wa-dialog> member, presence, agent & Sign out modal
  app/                        # Domain-specific app shell, views & components
    index.html                # Minimal HTML shell (<title data-field>, <main data-doc>)
    styles.css                # Web Awesome base theme & page layout
    client.ts                 # Client entrypoint (icons, observeDomDocuments, component registration)
    views.ts                  # App validators + derived views (summary, checklist-page)
    components/
      checklist-card.ts       # <checklist-card> slotted checklist container (with test guards)
      checklist-item.ts       # <checklist-item> row component
      hello-greeting.ts       # <hello-greeting> hero & toast trigger
      summary-bar.ts          # <summary-bar> live derived-view badge strip
```

## License

[MIT](LICENSE)
