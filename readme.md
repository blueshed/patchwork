<p align="center">
  <img src="./patchwork.svg" alt="blueshed/patchwork" width="240" />
</p>

# patchwork

Build small, live multiplayer web apps with plain JSON files and native Web Components.

- **No React, no build config, no database setup.** Your data lives in `data/*.json`.
- **Live for everyone.** When one person clicks a checkbox, every open browser tab updates right away.
- **Built for AI agents too.** Claude, Cursor, or any MCP client can read and edit the same live documents — with app-specific skills, prompts, tools, and signed file uploads.
- **Rules in one place.** Declare fields, roles, per-workspace `{ scope }` multi-tenancy, human-only approvals, state transitions, server-filled values, same-scope cross-document references, remove/move guards, and stock/balance effects once — enforced across SSR, WebSockets, and MCP.
- **Private when you want it.** Leave it open for quick demos, or set one secret (`ROOT_TOKEN`) to turn on passwordless invite links, strict roles, circle-scoped member directories, and single-item capability links.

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

New apps depend on `patchwork` pinned to the current release tag (`github:blueshed/patchwork#v0.18.0`) — no copied `src/core/` folder — so your app only holds `data/`, `src/server.ts`, and `src/app/`, and upgrades cleanly on your schedule.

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
- **One schema rules everything.** Each document declares its fields, collections, server-filled values (`sequence`, `secret`, `actor`, `copy`, `product`, `sum`), state transitions (`moves` with `where`, `preventWhen`, `stampField`, `stampActor`), immutability (`immutable`, `editableWhen`, `removableWhen`, `nested.editableWhen`), cross-document references (`ref` with optional `where`, `sameField`, and `matchFields`), member role checks (`hasRole`), remove guards (`preventRemoveWhen`), and atomic cross-document effects (`NumericEffect`). Unknown fields, broken references, and illegal moves are refused before anything is saved.
- **UI buttons stay in sync with rules.** For rule-bearing documents, the server automatically projects viewer-specific affordances (`allowedMoves`, `canRemove`, `editableFields`, `canAdd*`) onto Light DOM attributes — never saved to disk — and re-syncs live when referencing documents change.
- **Safe by default.** Event handler attributes (`onclick`, `onload`, etc.), `style`, `srcdoc`, and unsafe tags are refused across WebSockets, MCP, and server HTML rendering (while ordinary fields like `online`, `onHold`, and `oneOff` work cleanly).

---

## Make It Yours

Import the runtime from `patchwork` (server & schemas), `patchwork/client` (DOM sync, `<template>`, icons, JSON Patch helpers), and `patchwork/client/members-card` (Members modal, including `<members-card inline>` for page headers). Your app lives in `data/` and `src/app/`.

To add a new feature:

1. **Add a JSON file** in `data/<name>.json`.
2. **Declare its fields and rules** in `APP_SCHEMAS` inside `src/app/views.ts` (optional, recommended).
3. **Add a Web Component** in `src/app/components/<tag-name>.ts` and import it in `src/app/client.ts`.
4. **Place it on the page** by adding `{ "tag": "<tag-name>", "ref": "doc://<name>" }` to `data/workspace.json` (or to another page file served at `/p/<page>`).

---

## Private Spaces, Multi-Tenant Scopes, Roles & Capability Links

By default (`ROOT_TOKEN` unset), anyone who can reach the server can use the app.

To make the space private, set `ROOT_TOKEN` in `.env.local` (or your host's environment):

```bash
ROOT_TOKEN=your-secret-root-token bun run dev
```

Then open the clickable `/auth/<token>` URL printed in dev mode (`http://localhost:3000/auth/your-secret-root-token`).

- **No passwords.** Opening a personal link sets a year-long `HttpOnly` cookie and redirects to `/`.
- **Invite by name.** Click the Members button (`<members-card>` or `<members-card inline>`) to invite friends, see who is online right now, replace lost links, or make someone read-only with a reason. Gate invites to specific roles with `inviteRule` (e.g. `{ any: ["bdfl", { role: "host" }] }`).
- **Strict roles, parties, scopes & human-only approvals.** Point `rolesSource` at any document (like `staff.json`) and use `{ role: "kitchen" }`, `{ role: "bookkeeper", humanOnly: true }`, `{ party: "supplier" }`, `{ scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", roles: ["owner"], humanOnly: true } }`, `"human"`, `"bdfl"`, `"all"`, `"public"`, `{ any: [...] }`, or `{ all: [...] }` in schemas, views, and attachments. Role, party, and scope rules are strictly checked — even the BDFL cannot silently bypass someone else's book/workspace, and AI agents cannot bypass `"human"` / `humanOnly` approvals.
- **Circle-scoped member directory & projected views.** Set `membersVisibility: "circle"` on `createAppServer` so tenants only see themselves, their inviter, their invitees, and people who share a `{ scope }` with them (filtering `<members-card>`, online presence counts, and scoped `activity`). Set `projectInputs: true` on any derived `ViewDefinition` so its `deps` are automatically projected per viewer and pushed live over `/ws` and MCP SSE when scope memberships change.
- **Live permission changes.** Removing a member's role or scope membership immediately updates their open WebSocket subscriptions (`revoked-doc` / live row diffs), MCP SSE views, and `<members-card>` circle. Workspace cards and MCP tool/document/prompt listings also hide anything the caller cannot access.
- **Single-item capability links.** Mark a secret field with `capabilityField` (e.g. an order's random `code`) so a visitor with `?code=<secret>` or `x-capability-code` can view and act (`"holder"`) on that one item over HTTP and WebSocket — without seeing anything else.
- **Agent links.** Each member can create up to 10 labelled links for AI agents. Agent links inherit that member's roles, scopes, and read/write permissions (except `"human"` / `humanOnly` rules), cannot change group membership, and can be revoked anytime.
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
| `patchwork` | `createAppServer`, `createCollectionView`, `loadMarkdownSkill`, `DEFAULT_HTML_CSP`, `installGracefulShutdown`, `drainServer`, `JsonDocumentStore`, schema/rule/scope engine, attachments, proxy/rate-limit, MCP, SSR |
| `patchwork/client` | `observeDomDocuments`, `createDomSyncClient`, `emitDocPatch`, `readAffordances`, `getItemKey`, `htmlTemplate`, `registerLucideIcons`, `applyPatchToElement` |
| `patchwork/client/icons` | Core Lucide icons + `addLucideIcons` / `registerLucideIcons(extraIcons)` |
| `patchwork/client/members-card` | Registers the `<members-card>` Web Component (`inline` / `data-inline` attribute & `::part(trigger)`) |
| `patchwork/mcp` / `patchwork-mcp` | MCP Streamable HTTP + SSE handler and stdio CLI (`--url`, `--token`, `--code`, `--doctor`) |
| `patchwork/test` | Story test harness (`createAppHarness` with `asBdfl`, `invite`, `asAgent`, `asHolder`, `patchBatch`, `callTool`, `openMcpSse`) |

### Endpoints

| Route | Purpose |
| --- | --- |
| `GET /` | Server-rendered `workspace` page (cards filtered by caller read access) |
| `GET /p/:page` | Server-rendered page for any other document or view (supports `?code=` capability links) |
| `GET /ws` | Single multiplexed WebSocket per tab (subscribe, unsubscribe, patch, batch-patch, ping/pong, `?code=`) |
| `POST / GET / DELETE /mcp` | Streamable HTTP + live SSE MCP server (`list_documents`, `get_document`, `create_document`, `patch_document`, `patch_documents`, app custom tools/prompts, `resources/templates/list`, `resources/subscribe`) |
| `PUT /uploads/:token` | Single-use HMAC-sealed binary upload minted by `request_upload_url` (supports `scope`, when `attachments` is enabled) |
| `POST /uploads` | Authenticated browser upload (multipart or raw, optional `scope`) with MIME allowlist & size cap (when `attachments` is enabled) |
| `GET /files/:id` | Authenticated attachment download (`{ scope }` supported) with `X-Content-Type-Options: nosniff` (when `attachments` is enabled) |
| `GET /health` | Health check returning `{ ok, auth, uptime }` |
| `GET /auth/:token` | Sign in with a personal or agent link |
| `POST /auth/action` | Group actions (invite gated by `inviteRule`, read-only, remove, replace link, agent links) |
| `POST /auth/logout` | Clear the browser cookie without revoking the link |

### WebSocket Messages (`/ws`)

Client to server:

```json
{ "type": "subscribe", "doc": "checklist", "rev": 1 }
{ "type": "subscribe", "doc": "checklist-page?page=1&limit=10&q=ship" }
{ "type": "unsubscribe", "doc": "checklist" }
{ "type": "patch", "doc": "checklist", "patch": [{ "op": "replace", "path": "/items/a/done", "value": true }] }
{ "type": "batch-patch", "patches": [{ "doc": "contacts", "patch": [] }, { "doc": "flows", "patch": [] }] }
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
| `ROOT_TOKEN` | unset | Secret string to turn on link sign-in (required in `NODE_ENV=production` unless `PATCHWORK_ALLOW_OPEN=1`) |
| `SEAL_KEY` | derived from `ROOT_TOKEN` | Independent secret for encrypting links and upload tokens so `ROOT_TOKEN` can be rotated safely |
| `PATCHWORK_ALLOW_OPEN` | `0` | Set to `1` to explicitly allow unauthenticated mode when `NODE_ENV=production` |
| `TRUST_PROXY` | `0` | Set to `1` behind Caddy/nginx/Fly/Cloudflare to trust `X-Forwarded-For` / `Proto` / `Host` |
| `PUBLIC_ORIGIN` | unset | Canonical public origin (e.g. `https://app.example.com`) for `Origin` and `Secure` cookie checks |
| `AUTH_TOKEN` | unset | Bearer token used by `bun run mcp` / `patchwork-mcp` when auth is on |

### Declarative Collection Views & Rollups

Instead of hand-coding pagination, search, sorting, and counters, declare `collectionViews` in `src/app/views.ts` and pass them to `createAppServer`:

```ts
export const APP_COLLECTION_VIEWS: CollectionViewDefinition[] = [
  {
    name: "checklist-page",
    from: "checklist",
    collection: "items",
    filterParams: { done: "done" },
    searchFields: ["text"],
    sortBy: { field: "order", direction: "asc" },
    paginate: { defaultLimit: 25, maxLimit: 100 },
    rollups: {
      doneCount: { op: "count", where: { done: true } },
      remainingCount: { op: "count", where: { done: false } },
    },
  },
];
```

Collection views automatically inherit `read`, `readItem` (including `{ scope }`), and `capabilityField` rules from their source schema across SSR, `/ws`, and `/mcp`.

### Extensible MCP, Attachments & Custom Routes

- **App-defined MCP skills, prompts & tools:** Pass `mcp: { instructions, guide, prompts, tools }` to `createAppServer` (with `loadMarkdownSkill(path)` for markdown skill files) so MCP clients learn your domain rules directly via `initialize`, `patchwork://guide`, and `prompts/list`, with per-caller `access` filtering.
- **First-class attachments (with optional `{ scope }`):** Pass `attachments: true` (or `AttachmentsOptions`) to enable `request_upload_url` over MCP (single-use HMAC-sealed `PUT /uploads/:token`), browser `POST /uploads`, and authenticated `GET /files/:id` with `nosniff`, MIME allowlist (SVG/HTML excluded), size limits, and optional per-tenant `scope` enforcement.
- **Custom routes:** Pass `onRequest: async (req, ctx) => Response | null` for any custom HTTP endpoint that needs Patchwork's `authenticate()`, `resolveRoles()`, `sealKey`, `store`, or `origin`.
- **Bundled developer skill:** [`skills/patchwork/SKILL.md`](skills/patchwork/SKILL.md) teaches AI coding agents how to build schemas, `{ scope }` tenancy, `collectionViews`, Light DOM components, and `patchwork/test` stories (preserved automatically in `bun create` projects).
- **Live check from the terminal:**
  ```bash
  bun run mcp -- --url http://localhost:3000 --doctor
  ```

### Story Testing (`patchwork/test`)

Write concise end-to-end human + AI agent + capability-holder tests without manual server plumbing:

```ts
import { createAppHarness } from "patchwork/test";

const app = createAppHarness({ schemas: APP_SCHEMAS, docs: { workspace: { cards: [] }, checklist: { items: {} } }, rootToken: "secret" });
const alice = await app.invite("Alice");
const bot = await app.asAgent("Helper", alice.client);
await bot.client.patch("checklist", [{ op: "add", path: "/items/a", value: { text: "Test", done: false, order: 1 } }]);
app.stop();
```

### Production & Reverse-Proxy Checklist

- **Fail-closed auth:** Under `NODE_ENV=production`, Patchwork refuses to boot without `ROOT_TOKEN` unless `PATCHWORK_ALLOW_OPEN=1` is set explicitly.
- **Safe key rotation:** Set `SEAL_KEY` independently of `ROOT_TOKEN` so rotating `ROOT_TOKEN` keeps existing member/agent links and upload tokens working.
- **Behind Caddy / nginx / Fly / Cloudflare:** Set `TRUST_PROXY=1` and `PUBLIC_ORIGIN=https://your-app.example` so rate limiting uses real client IPs and `Origin` / `Secure` cookie checks match your public URL.
- **Graceful shutdown:** `src/server.ts` installs `installGracefulShutdown(server)` to drain WebSockets, MCP SSE streams, and queued writes cleanly on `SIGTERM`/`SIGINT`.

### Project Files

```text
data/                         # Your live JSON documents
  welcome.json                # Greeting & shared toast count
  checklist.json              # Shared checklist (items keyed by id)
  workspace.json              # Page layout linking cards with doc:// refs
skills/
  patchwork/SKILL.md          # Developer skill teaching AI agents how to build with patchwork
src/
  server.ts                   # Thin entrypoint wiring src/app/ into `patchwork` + graceful shutdown
  app/                        # Your domain app
    index.html                # Minimal page shell + live data-sync-state pill
    styles.css                # Web Awesome base layout + light-dark() tokens + sync pill states
    client.ts                 # Browser startup (imports `patchwork/client`, handles doc-error)
    views.ts                  # APP_SCHEMAS, declarative APP_COLLECTION_VIEWS, APP_VIEWS
    components/               # <hello-greeting>, <summary-bar>, <checklist-card>, <checklist-item>
  core/                       # Package source (exported as `patchwork`, removed by `bun create`)
    index.ts                  # Public server/shared package barrel (`patchwork`)
    mcp-bin.ts                # `patchwork-mcp` CLI entrypoint
    mcp-cli.ts                # CLI flags (--url, --token, --code, --doctor) & stdio bridge
    mcp-ext.ts                # App-extensible MCP types, loadMarkdownSkill, core tool schemas
    mcp-sessions.ts           # Stateful Mcp-Session-Id, GET /mcp SSE, live revocation & presence
    mcp.ts                    # /mcp JSON-RPC handler (tools, batch patch, guide, custom prompts/tools)
    attachments.ts            # First-class signed & scoped uploads (PUT /uploads/:token, POST /uploads, GET /files/:id)
    json-patch.ts             # RFC 6902 patch & diff helpers
    fs-atomic.ts              # Atomic single/two-phase batch file writes & orphan .tmp sweep
    scope.ts                  # Scoped multi-tenancy ({ scope }) evaluation, validation & circle discovery
    access.ts                 # Strict access rules ("human", { all }, { scope }, humanOnly), RolesSource, capability actors
    schema-types.ts           # Declarative schema & rule type definitions
    schema-describe.ts        # Rich MCP schema descriptions, instructions & patchwork://guide builder
    schema.ts                 # Structural validation, boot validateSchemas(), derived policies
    collection-views.ts       # Declarative filtered/searched/sorted/paginated views & rollups
    affordances.ts            # Viewer-specific UI affordances (allowedMoves, canRemove, editableFields)
    rules-checks.ts           # Cross-doc ref (sameField/matchFields), hasRole, preventRemoveWhen & move preventWhen guards
    rules-effects.ts          # Server fills (sequence/secret/actor/copy/product/sum) & numeric effects
    rules-eval.ts             # Unified pre-apply rule engine, stampActor & row/affordance projection
    store.ts                  # Atomic file store, multi-doc transactions, flush(), derived views (projectInputs)
    doc-batch.ts              # Atomic multi-doc batch patch execution & rollback
    doc-access.ts             # Unified auth, read/write, transaction, circle projection & workspace filtering
    activity.ts               # Append-only audit log with startup hydration, rotation & `activity` view
    auth.ts                   # Trust rules (`inviteRule`) & group actions
    crypto.ts                 # Tokens, SHA-256, decoupled SEAL_KEY AES-GCM sealing, cookies
    presence.ts               # Combined WS + MCP live transient presence & circle-filtered member projection
    proxy.ts                  # TRUST_PROXY / PUBLIC_ORIGIN IP, Secure cookie, Origin & CSP headers
    rate-limit.ts             # Bounded TTL IP failure rate limiter (/auth, /mcp, /ws, capability codes)
    auth-routes.ts            # /auth/* HTTP handlers & revoked note TTL consumption
    ops.ts                    # Prod fail-closed guard, note TTL pruning, SSR shell loader, drain
    ssr.ts                    # Light DOM server rendering with data-rev & data-epoch
    ws-hub.ts                 # Multiplexed /ws hub, batch-patch, per-socket queues, live revocation & circle updates
    server.ts                 # createAppServer()
    test-harness.ts           # `patchwork/test` createAppHarness() story harness
    client/
      index.ts                # Public browser package barrel (`patchwork/client`)
      helpers.ts              # Pure helpers: emitDocPatch, readAffordances, getItemKey, buildAgentMcpConfig
      template.ts             # Reusable <template> helper
      dom-attrs.ts            # Safe attribute & doc:// ref helpers (preserving `inline`)
      dom-patch.ts            # Non-destructive RFC 6902 patch -> Light DOM applier
      dom-sync.ts             # Multiplexed browser sync, pong watchdog, data-sync-state, doc-error
      icons.ts                # Extensible core Lucide icons (`patchwork/client/icons`)
      members-card.ts         # <members-card> modal with inline / data-inline & ::part(trigger) support
      member-row.ts           # <member-row> slotted item
      agent-row.ts            # <agent-row> slotted item with Copy MCP config
```

## License

[MIT](LICENSE)
