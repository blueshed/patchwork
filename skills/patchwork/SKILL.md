---
name: patchwork
description: Build, extend, test, and deploy live multiplayer web apps with patchwork (Bun, Light DOM state, native Web Components, RFC 6902 JSON Patch, declarative schemas/rules, scoped multi-tenancy, collection views, link auth, attachments, and extensible MCP). Use whenever creating or modifying a patchwork app, schema, view, Web Component, or test.
---

# Building Apps with Patchwork

Patchwork is a framework-free live multiplayer web runtime on Bun. Plain JSON files in `data/*.json` are the source of truth, synced live to Light DOM attributes/slots over a single WebSocket and exposed to AI agents over MCP.

## Core Mental Model

1. **JSON files on disk (`data/<name>.json`)** hold all persisted state.
2. **Schemas & rules (`DocumentSchemas`)** declare fields, collections, access policies (including per-workspace `{ scope }` tenancy), server-filled values, state transitions, same-scope references, guards, and cross-document numeric effects in one place — enforced across SSR, `/ws`, and `/mcp`.
3. **Collection views (`CollectionViewDefinition[]`)** and **projected derived views (`projectInputs: true`)** automatically enforce source access rules per viewer and re-sync live when membership changes.
4. **Light DOM holds state; Web Components draw UI.** The server hydrates `data/*.json` onto HTML attributes and slotted child elements. Components emit `doc-patch` events (RFC 6902 JSON Patch) and react to attributes/slots.
5. **One WebSocket per tab (`/ws`)** and **Streamable HTTP + SSE MCP (`/mcp`)** share the exact same auth, projection, and atomic transaction pipeline.

## Project Layout

```text
data/                     # Live JSON documents (never commit members.json or activity.jsonl)
  workspace.json          # Page layout linking cards via { "tag": "...", "ref": "doc://<name>" }
  <doc>.json              # Domain JSON documents
  files/                  # Optional uploaded attachments (when attachments is enabled)
src/
  server.ts               # Thin entrypoint calling createAppServer(...) + installGracefulShutdown(...)
  app/
    index.html            # Minimal HTML shell with <main data-doc="workspace"></main>
    styles.css            # Base layout + light-dark() tokens + html[data-sync-state] styling
    client.ts             # registerLucideIcons(...), observeDomDocuments(), component imports
    views.ts              # APP_SCHEMAS, APP_COLLECTION_VIEWS, APP_VIEWS
    components/           # Native Web Components using htmlTemplate()
```

## Package Exports

- `patchwork`: `createAppServer`, `resolveRootToken`, `resolveSealKey`, `installGracefulShutdown`, `drainServer`, `createCollectionView`, `validateSchemas`, `loadMarkdownSkill`, `DEFAULT_HTML_CSP`, `JsonDocumentStore`, schema/rule/scope types (`ScopedAccessRule`, `MembersVisibility`), JSON Patch helpers, proxy/rate-limit helpers.
- `patchwork/client`: `observeDomDocuments`, `createDomSyncClient`, `emitDocPatch`, `readAffordances`, `getItemKey`, `htmlTemplate`, `registerLucideIcons`, `addLucideIcons`, `applyPatchToElement`, `encodePointerSegment`.
- `patchwork/client/icons`: Core Lucide icons + `addLucideIcons` / `registerLucideIcons(extraIcons)`.
- `patchwork/client/members-card`: Registers `<members-card>` modal (supports `inline` / `data-inline` attribute & `::part(trigger)` for headers; invite, online presence, read-only, replace link, agent links with Copy MCP config).
- `patchwork/mcp` & `patchwork-mcp` CLI: MCP server + stdio bridge (`--url`, `--token`, `--code`, `--doctor`).
- `patchwork/test`: `createAppHarness` story testing harness.

## Server Setup (`src/server.ts`)

```ts
import index from "./app/index.html";
import { createAppServer, installGracefulShutdown, loadMarkdownSkill, resolveRootToken } from "patchwork";
import { APP_COLLECTION_VIEWS, APP_SCHEMAS, APP_VIEWS } from "./app/views.ts";

export function createServer(options = {}) {
  return createAppServer({
    html: index,
    schemas: APP_SCHEMAS,
    collectionViews: APP_COLLECTION_VIEWS,
    views: APP_VIEWS,
    membersVisibility: "circle", // optional: "all" (default) | "circle" (only inviter/invitees/shared-scope collaborators)
    inviteRule: { any: ["bdfl", { role: "host" }] }, // optional: who can invite new members
    attachments: true, // optional: true or { upload, read, ... } (both support { scope })
    mcp: {
      instructions: "App-specific rules shown to MCP agents on initialize.",
      guide: loadMarkdownSkill("./skills/domain.md"), // appended to patchwork://guide
      prompts: [
        { name: "domain-rules", description: "Domain rules", content: loadMarkdownSkill("./skills/domain.md") },
      ],
    },
    ...options,
  });
}

if (import.meta.main) {
  const rootToken = resolveRootToken();
  const server = createServer({ rootToken });
  installGracefulShutdown(server);
}
```

Use `onRequest?: (req, ctx) => Response | null` on `createAppServer` when you need a custom HTTP route sharing Patchwork's `ctx.authenticate()`, `ctx.resolveRoles()`, `ctx.sealKey`, `ctx.store`, and `ctx.origin`, and `csp?: string` to override `DEFAULT_HTML_CSP`.

## Declarative Schemas & Rules

Prefer **keyed collections** (`kind: "keyed"`, map of `{ [id]: item }`) over arrays so concurrent edits address `/items/<id>/field` with zero array-index races.

```ts
import type { DocumentSchemas } from "patchwork";

export const APP_SCHEMAS: DocumentSchemas = {
  orders: {
    description: "Customer orders",
    read: { any: ["all", "holder"] },
    write: { any: ["all", "holder"] },
    affordances: true,
    collections: {
      items: {
        kind: "keyed",
        capabilityField: "code", // single-item ?code= / x-capability-code access ("holder")
        readItem: { any: ["all", "holder"] },
        add: "all",
        remove: { role: "manager" },
        removableWhen: { field: "status", equals: "open" },
        fields: {
          number: { type: "number", fill: { kind: "sequence", start: 1 } },
          code: { type: "string", fill: { kind: "secret" } },
          createdBy: { type: "string", fill: { kind: "actor" } },
          itemId: { type: "string", required: true, ref: { doc: "menu", collection: "items", where: { active: true } } },
          unitPrice: { type: "number", fill: { kind: "copy", fromDoc: "menu", fromCollection: "items", keyField: "itemId", fromField: "price" } },
          qty: { type: "number", required: true, min: 1, immutable: true },
          total: { type: "number", fill: { kind: "product", leftField: "unitPrice", rightField: "qty" } },
          assignee: { type: "string", hasRole: { role: "kitchen", message: "{name} isn't in kitchen" } },
          readySeq: { type: "number", integer: true, min: 0, fill: { kind: "initial", value: 0 } },
          approvedBy: { type: "string" },
          status: {
            type: "string",
            enum: ["open", "ready", "cancelled"],
            fill: { kind: "initial", value: "open" },
            moves: [
              {
                from: "open",
                to: "ready",
                by: { role: "kitchen", humanOnly: true },
                where: { assignee: { present: true } },
                stampField: "readySeq",
                stampActor: "approvedBy",
              },
              { from: "open", to: "cancelled", by: { any: ["holder", { role: "manager" }] } },
            ],
          },
        },
        effects: [
          {
            on: "add",
            targetDoc: "menu",
            targetCollection: "items",
            keyField: "itemId",
            targetField: "stock",
            delta: { field: "qty", sign: -1 },
            min: 0,
            message: "Not enough {name} in stock",
          },
        ],
      },
    },
  },
};
```

### Access Rule Semantics (Strict — No Implicit BDFL Bypass on Roles/Parties/Scopes)

- `"public"`: Anyone, including unauthenticated visitors and capability holders.
- `"all"`: Any signed-in member or agent (**never** capability holders).
- `"human"`: Any signed-in **human** member (rejects AI agent links and capability holders).
- `"bdfl"`: Only the BDFL (root token owner).
- `"holder"`: Only a capability actor whose `?code=` / `x-capability-code` matches that exact item.
- `{ role: "kitchen", humanOnly?: true }`: Strict check against `rolesSource` (BDFL must hold the role too; `humanOnly: true` blocks agents inheriting the role).
- `{ party: "supplier", humanOnly?: true }`: Strict check that `actor.memberId === item.supplier`.
- `{ scope: { doc, collection, scopeField, memberField, itemField?, roleField?, roles?, humanOnly? } }`: Strict per-tenant membership check against a membership collection (e.g. `book-members/items`). Supports `"$id"` on `itemField` (key of the item itself, e.g. `books/items`) and `scopeField` (for book-owner bootstrap). **Never** implicitly bypassed by BDFL — if BDFL isn't a member of Mum's book, BDFL sees 0 rows.
- `{ any: [...] }` / `{ all: [...] }`: Logical OR / AND across sub-rules (e.g. `{ all: ["human", { role: "bookkeeper" }] }`).

### Multi-Tenant & Same-Scope Primitives

- **Scoped row isolation:** Use `{ scope }` on `readItem`, `add`, `remove`, `write`, field `moves`, and `attachments` (`upload` / `read`). Changes to the membership doc automatically push live `/ws` diffs and MCP SSE notifications to affected viewers.
- **Same-scope references (`ref.sameField` / `ref.matchFields`):** Add `sameField: "bookId"` (or `matchFields: { tenantId: "orgId" }`) to any `FieldRefRule` to block cross-tenant references on add, edits, scope-field changes, and `nested` collections (nested items automatically fall back to parent item fields like `bookId`).
- **Projected derived views (`projectInputs: true`):** Set `projectInputs: true` on any `ViewDefinition` (implies `viewerScoped: true`) so every doc in `deps` is passed through `projectDocumentForActor` before `compute()` runs — zero tenant leaks and automatic live WS + MCP SSE invalidation when scope membership changes.
- **Circle member directory & delegated invites:** Set `membersVisibility: "circle"` on `createAppServer` so non-BDFL users only see themselves, their inviter, their invitees, and collaborators who share a `{ scope }` with them (filtering `<members-card>`, `activeCount` presence, and `activity` entries on scoped docs). Set `inviteRule` (e.g. `{ any: ["bdfl", { role: "host" }] }`) to delegate inviting to specific roles while updating `canInvite` truthfully.
- **Scoped attachments:** When `attachments: { upload: memberOfBook, read: memberOfBook }`, callers pass `scope: "<bookId>"` to MCP `request_upload_url` or `POST /uploads` (`?scope=`, `x-upload-scope`, or multipart `scope`). The scope is sealed into the upload token, persisted in `<id>.meta.json`, and enforced on every `GET /files/:id` (with `Cache-Control: private, no-cache`).

### Key Rules to Remember

- Never send `fill`-managed, `stampField`, or `stampActor` fields in patches; the server computes/stamps them (including recomputing `product`/`sum` on edits).
- `MoveRule` supports `where` (post-patch item preconditions, including `{ present: true }` for non-empty values, so fields can be set + moved in one patch), `whereMessage`, `preventWhen` (cross-doc guards with optional `keyField`), `stampField`, and `stampActor`.
- Use `removableWhen` on collections, `editableWhen` on fields or `nested` collections, and `preventRemoveWhen` on referenced collections — `allowedMoves`, `canRemove`, and `editableFields` re-sync live over `/ws`.
- `validateSchemas()` and `validateCollectionViews()` run automatically at boot and fail fast on typos, broken `{ scope }` / `sameField` targets, or unsafe HTML attribute names (`onclick`, `style`, etc.; safe `on*` fields like `online`, `onHold`, `oneOff` are allowed).

## Declarative Collection Views & Rollups

Use `collectionViews` instead of writing manual pagination/filtering views:

```ts
import type { CollectionViewDefinition } from "patchwork";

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

Collection views automatically inherit `read`, `readItem` (including `{ scope }`), and `capabilityField` from their source schema, compute rollups strictly over visible rows, and advertise query URI templates (`doc://checklist-page{?done,q,page,limit}`) over MCP.

## Writing Web Components (`src/app/components/`)

- Use `htmlTemplate(...)` from `patchwork/client` so templates parse once and clone cleanly into Shadow DOM.
- Read scalar fields from kebab-cased attributes (`toastCount` → `toast-count`, booleans via `hasAttribute("done")`).
- Read keyed collection items from `<slot name="items">` using `getItemKey(el)` (`data-key` / `id`).
- Emit changes with `emitDocPatch(this, patch, optionalBackingDoc)` and read server-projected affordances with `readAffordances(itemEl)` (`allowedMoves`, `canRemove`, `editableFields`).
- Listen for `doc-patched` for live reactions and `doc-error` for server refusal toasts.
- Style connection state with `html[data-sync-state="connected" | "connecting" | "reconnecting" | "offline"]` and light/dark themes with `--pw-*` `light-dark(...)` tokens in `styles.css`.
- Place `<members-card data-doc="members" inline>` (or `data-inline`) inside any page header (style trigger via `::part(trigger)`); `inline` is preserved through SSR and live `/ws` hydration.
- Register extra Lucide icons once in `src/app/client.ts` via `registerLucideIcons({ rocket: Rocket, ... })` (`DEFAULT_HTML_CSP` allows `connect-src 'self' data:` so `<wa-icon>` works out of the box).
- Never write event handler attributes (`onclick`, `onload`), `style`, `src`, `href`, or `srcdoc` into JSON documents — `dom-patch` strips/refuses unsafe attributes everywhere.

## Story Testing (`patchwork/test`)

Write end-to-end human + agent + capability-holder stories with `createAppHarness`:

```ts
import { describe, expect, test } from "bun:test";
import { createAppHarness } from "patchwork/test";
import { APP_COLLECTION_VIEWS, APP_SCHEMAS, APP_VIEWS } from "./app/views.ts";

describe("my app", () => {
  test("human and agent collaborate live", async () => {
    const app = createAppHarness({
      schemas: APP_SCHEMAS,
      collectionViews: APP_COLLECTION_VIEWS,
      views: APP_VIEWS,
      docs: {
        workspace: { cards: [] },
        checklist: { title: "Tasks", items: {} },
      },
      rootToken: "root-secret",
    });

    try {
      const bdfl = app.asBdfl();
      const alice = await app.invite("Alice");
      const bot = await app.asAgent("Triage Bot", alice.client);

      await bot.client.patch("checklist", [
        { op: "add", path: "/items/t1", value: { text: "Ship it", done: false, order: 1 } },
      ]);
      const doc = await bdfl.read<{ items: Record<string, { text: string }> }>("checklist");
      expect(doc.items.t1?.text).toBe("Ship it");
    } finally {
      app.stop();
    }
  });
});
```

## MCP, Attachments & Atomic Multi-Doc Batches

- Connected MCP agents receive `initialize` `instructions`, a live `patchwork://guide` resource, `patchwork-guide` prompt, tool annotations, URI templates (`resources/templates/list`), `expectedRev` conflict guards, `dryRun` diff previews, atomic multi-doc `patch_documents`, and live SSE `notifications/resources/updated`.
- Extend MCP with `createAppServer({ mcp: { instructions, guide, prompts, tools } })` — custom prompts and tools accept optional `access: AccessRule` filtering per caller.
- Enable binary uploads (receipts, PDFs, CSVs) with `createAppServer({ attachments: true | AttachmentsOptions })`: agents call `request_upload_url` (with optional `scope`) → `PUT /uploads/:token` (single-use HMAC-sealed URL with MIME allowlist & size cap; SVG/HTML excluded by default), browsers `POST /uploads` (`?scope=`, `x-upload-scope`, or multipart `scope`), and downloads serve at authenticated `GET /files/:id` with `X-Content-Type-Options: nosniff`.
- Send atomic multi-doc patches over WebSocket with `{ type: "batch-patch", patches: [{ doc, patch, expectedRev? }, ...] }` or over MCP via `patch_documents` (all rule checks run together; any error rolls back all docs).
- Verify any running server with: `bun run mcp -- --url http://localhost:3000 --token <token> --doctor` (or `--code <cap-code>`).

## Production & Ops Checklist

- Set `ROOT_TOKEN` in production — `NODE_ENV=production` refuses to boot open unless `PATCHWORK_ALLOW_OPEN=1` (or `allowOpenInProduction: true`) is explicitly set.
- Set `SEAL_KEY` independently of `ROOT_TOKEN` so rotating `ROOT_TOKEN` does not invalidate existing sealed member/agent links or upload tokens.
- Behind Caddy/nginx/Fly/Cloudflare, set `TRUST_PROXY=1` and `PUBLIC_ORIGIN=https://your-domain.example`.
- Call `installGracefulShutdown(server)` in your entrypoint for clean `SIGTERM`/`SIGINT` draining.
- Always run `bun check` (never install `tsc`) and `bun test`. Never commit `.env*`, `data/members.json`, or `data/activity.jsonl`.
