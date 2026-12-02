# patchwork

Build small, live multiplayer web apps with plain JSON files and native Web Components.

- **No React, no build config, no database setup.** Your data lives in `data/*.json`.
- **Live for everyone.** When one person clicks a checkbox, every open browser tab updates right away.
- **Built for AI agents too.** Claude, Cursor, or any MCP client can read and edit the same live documents.
- **Rules in one place.** Declare fields, roles, state transitions, server-filled values, cross-document references, remove guards, and stock/balance effects once — enforced across SSR, WebSockets, and MCP.
- **Private when you want it.** Leave it open for quick demos, or set one secret (`ROOT_TOKEN`) to turn on passwordless invite links, strict roles, and single-item capability links.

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

New apps depend on `patchwork` as a package (`github:blueshed/patchwork`) — no copied `src/core/` folder — so your app only holds `data/`, `src/server.ts`, and `src/app/`, and picks up core fixes by upgrading.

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
                                          Atomic save to data/*.json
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
- **Items use stable IDs.** Collection items are keyed by `id` (not array positions), so two people can tick, add, and reorder items at the same time without stepping on each other.
- **One schema rules everything.** Each document declares its fields, collections, server-filled values (`sequence`, `secret`, `actor`, `copy`, `product`, `sum`), state transitions (`moves`), immutability (`immutable`, `editableWhen`), cross-document references (`ref` with optional `where`), member role checks (`hasRole`), remove guards (`preventRemoveWhen`), and atomic cross-document effects (`NumericEffect`). Unknown fields, broken references, and illegal moves are refused before anything is saved.
- **UI buttons stay in sync with rules.** For rule-bearing documents, the server automatically projects viewer-specific affordances (`allowedMoves`, `canRemove`, `editableFields`, `canAdd*`) onto Light DOM attributes — never saved to disk — and re-syncs `canRemove` live when referencing documents change.
- **Safe by default.** Every `on*` event attribute, `style`, `srcdoc`, and unsafe tag is refused across WebSockets, MCP, and server HTML rendering.

---

## Make It Yours

Import the runtime from `patchwork` (server & schemas), `patchwork/client` (DOM sync, `<template>`, icons, JSON Patch helpers), and `patchwork/client/members-card` (Members modal). Your app lives in `data/` and `src/app/`.

To add a new feature:

1. **Add a JSON file** in `data/<name>.json`.
2. **Declare its fields and rules** in `APP_SCHEMAS` inside `src/app/views.ts` (optional, recommended).
3. **Add a Web Component** in `src/app/components/<tag-name>.ts` and import it in `src/app/client.ts`.
4. **Place it on the page** by adding `{ "tag": "<tag-name>", "ref": "doc://<name>" }` to `data/workspace.json` (or to another page file served at `/p/<page>`).

---

## Private Spaces, Roles & Capability Links

By default (`ROOT_TOKEN` unset), anyone who can reach the server can use the app.

To make the space private, set `ROOT_TOKEN` in `.env.local` (or your host's environment):

```bash
ROOT_TOKEN=your-secret-root-token bun run dev
```

Then open `http://localhost:3000/auth/your-secret-root-token`.

- **No passwords.** Opening a personal link sets a year-long `HttpOnly` cookie and redirects to `/`.
- **Invite by name.** Click the top-right Members button to invite friends, see who is online right now, replace lost links, or make someone read-only with a reason.
- **Strict roles & parties.** Point `rolesSource` at any document (like `staff.json`) and use `{ role: "kitchen" }`, `{ party: "supplier" }`, `"bdfl"`, `"all"`, `"public"`, or `{ any: [...] }` in schemas and views. Role and party rules are strictly checked — even the BDFL cannot silently bypass someone else's role or party rule. Use `hasRole` on any member-id field (like `supplier`) to refuse assigning someone who doesn't hold that role.
- **Live permission changes.** Removing a member's role immediately revokes their open WebSocket subscriptions (`revoked-doc`) and updates their projected affordances live. Workspace cards and MCP tool/document listings also hide anything the caller cannot read.
- **Single-item capability links.** Mark a secret field with `capabilityField` (e.g. an order's random `code`) so a visitor with `?code=<secret>` or `x-capability-code` can view and act (`"holder"`) on that one item over HTTP and WebSocket — without seeing anything else.
- **Agent links.** Each member can create up to 10 labelled links for AI agents. Agent links inherit that member's roles and read/write permissions, cannot change group membership, and can be revoked anytime.
- **Secrets stay safe.** `ROOT_TOKEN` is never saved to disk. Member and agent links are stored in `data/members.json` (gitignored) as SHA-256 hashes plus encrypted copies that only the right viewer can see.

---

## Useful Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | Start the dev server with live reload (`http://localhost:3000`) |
| `bun run start` | Start the production server |
| `bun run mcp` | Run the local stdio MCP bridge (`patchwork-mcp`, connects to `PATCHWORK_SERVER_URL`) |
| `bun run typecheck` | Check TypeScript types with Bun (`bun check`) |
| `bun run test` | Run all tests (`bun test` or `bun test --coverage`) |

---

## Technical Reference

### Package Exports

| Import | Contents |
| --- | --- |
| `patchwork` | `createAppServer`, `resolveRootToken`, `JsonDocumentStore`, schema & rule engine types/helpers, JSON Patch, MCP, SSR |
| `patchwork/client` | `observeDomDocuments`, `createDomSyncClient`, `htmlTemplate`, `registerLucideIcons`, `applyPatchToElement`, pointer helpers |
| `patchwork/client/members-card` | Registers the `<members-card>` Web Component |
| `patchwork/mcp` / `patchwork-mcp` | MCP Streamable HTTP handler and stdio bridge binary |

### Endpoints

| Route | Purpose |
| --- | --- |
| `GET /` | Server-rendered `workspace` page (cards filtered by caller read access) |
| `GET /p/:page` | Server-rendered page for any other document or view (supports `?code=` capability links) |
| `GET /ws` | Single multiplexed WebSocket per tab (subscribe, unsubscribe, patch, ping/pong, `?code=`) |
| `POST /mcp` | Streamable HTTP MCP server (`list_documents`, `get_document`, `create_document`, `patch_document`, `doc://` resources — filtered by caller read access) |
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
{ "type": "revoked-doc", "doc": "till", "reason": "Read access revoked for \"till\"" }
{ "type": "error", "doc": "summary", "error": "Document \"summary\" is a read-only derived view" }
```

If a client subscribes with the same `rev` already stamped on its SSR HTML (`data-rev`), the server skips sending a duplicate snapshot and only sends live changes. Read-only view components can dispatch `doc-patch` with `{ doc: "<backing-doc>", patch }` to patch an underlying document.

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
  server.ts                   # Thin entrypoint wiring src/app/ into `patchwork`
  app/                        # Your domain app
    index.html                # Minimal page shell
    styles.css                # Web Awesome base layout
    client.ts                 # Browser startup (imports `patchwork/client`)
    views.ts                  # APP_SCHEMAS + derived views (summary, checklist-page)
    components/               # <hello-greeting>, <summary-bar>, <checklist-card>, <checklist-item>
  core/                       # Package source (exported as `patchwork`, removed by `bun create`)
    index.ts                  # Public server/shared package barrel (`patchwork`)
    mcp-bin.ts                # `patchwork-mcp` CLI entrypoint
    json-patch.ts             # RFC 6902 patch & diff helpers
    access.ts                 # Strict access rules, RolesSource, capability actors
    schema-types.ts           # Declarative schema & rule type definitions
    schema.ts                 # Structural validation, policies, filtered MCP descriptions
    affordances.ts            # Viewer-specific UI affordances (allowedMoves, canRemove, editableFields, canAdd*)
    rules-checks.ts           # Cross-doc ref, hasRole, and preventRemoveWhen guards
    rules-effects.ts          # Server fills (sequence/secret/actor/copy/product/sum) & cross-doc numeric effects
    rules-eval.ts             # Pre-apply stateful rule engine & row/affordance projection
    store.ts                  # Atomic file store, multi-doc transactions, derived/query/viewer-scoped views
    doc-access.ts             # Unified auth, read/write, transaction, and workspace filtering pipeline
    activity.ts               # Append-only audit log + live `activity` view
    auth.ts                   # Trust rules & group actions
    crypto.ts                 # Tokens, SHA-256, AES-GCM sealing, cookies
    presence.ts               # Live transient presence projection
    rate-limit.ts             # Optional IP failure rate limiter
    auth-routes.ts            # /auth/* HTTP handlers & Origin check
    ssr.ts                    # Light DOM server rendering
    ws-hub.ts                 # Multiplexed /ws hub, per-socket projections, live role & guard resync
    mcp.ts                    # /mcp HTTP endpoint + stdio bridge
    server.ts                 # createAppServer()
    client/
      index.ts                # Public browser package barrel (`patchwork/client`)
      template.ts             # Reusable <template> helper
      dom-attrs.ts            # Safe attribute & doc:// ref helpers
      dom-patch.ts            # RFC 6902 patch -> Light DOM applier (arrays & keyed maps)
      dom-sync.ts             # Single-socket browser sync, backing-doc patches, ?code= forwarding
      icons.ts                # Offline Lucide icon library for Web Awesome
      members-card.ts         # <members-card> modal (`patchwork/client/members-card`)
      member-row.ts           # <member-row> slotted item
      agent-row.ts            # <agent-row> slotted item
```

## License

[MIT](LICENSE)
