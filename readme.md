# patchwork

Build small, live multiplayer web apps with plain JSON files and native Web Components.

- **No React, no build config, no database setup.** Your data lives in `data/*.json`.
- **Live for everyone.** When one person clicks a checkbox, every open browser tab updates right away.
- **Built for AI agents too.** Claude, Cursor, or any MCP client can read and edit the same live documents.
- **Private when you want it.** Leave it open for quick demos, or set one secret (`ROOT_TOKEN`) to turn on passwordless invite links.

## Try It in 30 Seconds

```bash
bun install
bun run dev
```

Open `http://localhost:3000/` in two browser tabs. Tick a checklist item in one tab and watch the other tab update live.

### Start Your Own Project

```bash
bun create blueshed/patchwork my-app
cd my-app
bun run dev
```

### Run With Docker

```bash
# Open mode
docker compose up -d --build

# Private mode (with link sign-in)
ROOT_TOKEN=your-secret-token docker compose up -d --build
```

Docker saves your data in a persistent volume (`/var/lib/patchwork`) and copies starter JSON files on first boot without overwriting anything you already have.

---

## How It Works

Every edit — from a browser click or an AI agent — follows the same short path:

```text
  Browser tab (click) ──┐
                        ├──► Small JSON Patch ──► Server checks schema & rules
  AI agent (MCP)      ──┘                                   │
                                                            ▼
                                               Saves to data/*.json
                                                            │
                                                            ▼
                                        Sends tiny update over 1 WebSocket
                                                            │
                                                            ▼
                                    Every open tab updates only what changed
```

### Why It Feels Simple

- **HTML holds the live state.** The server writes your JSON directly onto HTML attributes and slotted child elements. You can inspect live app state in browser DevTools.
- **Web Components only draw the UI.** Each component uses a small HTML `<template>` and updates when its attributes or slotted children change.
- **Items use stable IDs.** Checklist items are keyed by `id` (not array positions), so two people can tick, add, and reorder items at the same time without stepping on each other.
- **One schema rules everything.** Each document declares its allowed fields and collections in `src/app/views.ts`. Unknown fields are blocked before anything is saved, and AI agents automatically see every valid path.
- **Safe by default.** Every `on*` event attribute, `style`, `srcdoc`, and unsafe tag is refused across WebSockets, MCP, and server HTML rendering.

---

## Make It Yours

All reusable runtime code lives in `src/core/`. Your app lives in `data/` and `src/app/`.

To add a new feature:

1. **Add a JSON file** in `data/<name>.json`.
2. **Declare its fields** in `APP_SCHEMAS` inside `src/app/views.ts` (optional, recommended).
3. **Add a Web Component** in `src/app/components/<tag-name>.ts` and import it in `src/app/client.ts`.
4. **Place it on the page** by adding `{ "tag": "<tag-name>", "ref": "doc://<name>" }` to `data/workspace.json` (or to another page file served at `/p/<page>`).

---

## Private Spaces (Optional Link Sign-In)

By default (`ROOT_TOKEN` unset), anyone who can reach the server can use the app.

To make the space private, set `ROOT_TOKEN` in `.env.local` (or your host's environment):

```bash
ROOT_TOKEN=your-secret-root-token bun run dev
```

Then open `http://localhost:3000/auth/your-secret-root-token`.

- **No passwords.** Opening a personal link sets a year-long `HttpOnly` cookie and redirects to `/`.
- **Invite by name.** Click the top-right Members button to invite friends, see who is online right now, replace lost links, or make someone read-only with a reason.
- **Agent links.** Each member can create up to 10 labelled links for AI agents. Agent links can read and edit documents as that member, cannot change group membership, and can be revoked anytime.
- **Secrets stay safe.** `ROOT_TOKEN` is never saved to disk. Member and agent links are stored in `data/members.json` (gitignored) as SHA-256 hashes plus encrypted copies that only the right viewer can see.

---

## Useful Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | Start the dev server with live reload (`http://localhost:3000`) |
| `bun run start` | Start the production server |
| `bun run mcp` | Run the local stdio MCP bridge (connects to `PATCHWORK_SERVER_URL`) |
| `bun run typecheck` | Check TypeScript types with Bun (`bun check`) |
| `bun run test` | Run all tests (`bun test` or `bun test --coverage`) |

---

## Technical Reference

### Endpoints

| Route | Purpose |
| --- | --- |
| `GET /` | Server-rendered `workspace` page |
| `GET /p/:page` | Server-rendered page for any other document in `data/` |
| `GET /ws` | Single multiplexed WebSocket per tab (subscribe, unsubscribe, patch, ping/pong) |
| `POST /mcp` | Streamable HTTP MCP server (`list_documents`, `get_document`, `create_document`, `patch_document`, `doc://` resources) |
| `GET /health` | Health check returning `{ ok, auth, uptime }` |
| `GET /auth/:token` | Sign in with a personal or agent link |
| `POST /auth/action` | Group actions (invite, read-only, remove, replace link, agent links) |
| `POST /auth/logout` | Clear the browser cookie without revoking the link |

### WebSocket Messages (`/ws`)

Client to server:

```json
{ "type": "subscribe", "doc": "checklist", "rev": 1 }
{ "type": "subscribe", "doc": "checklist-page?page=1&limit=10&q=ship" }
{ "type": "unsubscribe", "doc": "checklist" }
{ "type": "patch", "doc": "checklist", "patch": [{ "op": "replace", "path": "/items/a/done", "value": true }] }
{ "type": "ping" }
```

Server to client:

```json
{ "type": "patch", "doc": "checklist", "rev": 2, "patch": [{ "op": "replace", "path": "/items/a/done", "value": true }] }
{ "type": "pong" }
{ "type": "error", "doc": "summary", "error": "Document \"summary\" is a read-only derived view" }
```

If a client subscribes with the same `rev` already stamped on its SSR HTML (`data-rev`), the server skips sending a duplicate snapshot and only sends live changes.

### MCP Quick Example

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
          { "op": "add", "path": "/items/mcp-1", "value": { "text": "Try MCP live patch", "done": false, "order": 99 } }
        ]
      }
    }
  }'
```

### Environment Variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOSTNAME` | unset | Bind address (`0.0.0.0` in Docker) |
| `DATA_DIR` | `./data` | Folder for JSON documents (`/var/lib/patchwork` in Docker) |
| `ROOT_TOKEN` | unset | Set to any secret string to turn on link sign-in |
| `AUTH_TOKEN` | unset | Bearer token used by `bun run mcp` when auth is on |

### Project Files

```text
data/                         # Your live JSON documents
  welcome.json                # Greeting & shared toast count
  checklist.json              # Shared checklist (items keyed by id)
  workspace.json              # Page layout linking cards with doc:// refs
src/
  server.ts                   # Thin entrypoint wiring src/app/ into src/core/
  core/                       # Reusable runtime (zero imports from src/app/)
    json-patch.ts             # RFC 6902 patch & diff helpers
    schema.ts                 # Declarative schemas: patch checks, validation, trust, MCP docs
    store.ts                  # Atomic file store + derived & query views
    activity.ts               # Append-only audit log + live `activity` view
    auth.ts                   # Trust rules & group actions
    crypto.ts                 # Tokens, SHA-256, AES-GCM sealing, cookies
    presence.ts               # Live transient presence projection
    rate-limit.ts             # Optional IP failure rate limiter
    auth-routes.ts            # /auth/* HTTP handlers & Origin check
    ssr.ts                    # Light DOM server rendering
    ws-hub.ts                 # Multiplexed /ws hub
    mcp.ts                    # /mcp HTTP endpoint + stdio bridge
    server.ts                 # createAppServer()
    client/
      template.ts             # Reusable <template> helper
      dom-attrs.ts            # Safe attribute & doc:// ref helpers
      dom-patch.ts            # RFC 6902 patch -> Light DOM applier (arrays & keyed maps)
      dom-sync.ts             # Single-socket browser sync & MutationObserver
      icons.ts                # Offline Lucide icon library for Web Awesome
      members-card.ts         # <members-card> modal
      member-row.ts           # <member-row> slotted item
      agent-row.ts            # <agent-row> slotted item
  app/                        # Your domain app
    index.html                # Minimal page shell
    styles.css                # Web Awesome base layout
    client.ts                 # Browser startup
    views.ts                  # APP_SCHEMAS + derived views (summary, checklist-page)
    components/               # <hello-greeting>, <summary-bar>, <checklist-card>, <checklist-item>
```

## License

[MIT](LICENSE)
