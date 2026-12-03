---
name: patchwork
description: Build, extend, test, and deploy live multiplayer web apps with patchwork (Bun, Light DOM state, native Web Components, RFC 6902 JSON Patch, declarative schemas/rules, collection views, link auth, and MCP). Use whenever creating or modifying a patchwork app, schema, view, Web Component, or test.
---

# Building Apps with Patchwork

Patchwork is a framework-free live multiplayer web runtime on Bun. Plain JSON files in `data/*.json` are the source of truth, synced live to Light DOM attributes/slots over a single WebSocket and exposed to AI agents over MCP.

## Core Mental Model

1. **JSON files on disk (`data/<name>.json`)** hold all persisted state.
2. **Schemas & rules (`DocumentSchemas`)** declare fields, collections, access policies, server-filled values, state transitions, references, guards, and cross-document numeric effects in one place — enforced across SSR, `/ws`, and `/mcp`.
3. **Collection views (`CollectionViewDefinition[]`)** declare filtered, searched, sorted, paginated views and rollups that automatically inherit source access rules.
4. **Light DOM holds state; Web Components draw UI.** The server hydrates `data/*.json` onto HTML attributes and slotted child elements. Components emit `doc-patch` events (RFC 6902 JSON Patch) and react to attributes/slots.
5. **One WebSocket per tab (`/ws`)** and **Streamable HTTP + SSE MCP (`/mcp`)** share the exact same auth, projection, and atomic transaction pipeline.

## Project Layout

```text
data/                     # Live JSON documents (never commit members.json or activity.jsonl)
  workspace.json          # Page layout linking cards via { "tag": "...", "ref": "doc://<name>" }
  <doc>.json              # Domain JSON documents
src/
  server.ts               # Thin entrypoint calling createAppServer(...) + installGracefulShutdown(...)
  app/
    index.html            # Minimal HTML shell with <main data-doc="workspace"></main>
    styles.css            # Base layout + html[data-sync-state] styling
    client.ts             # registerLucideIcons(...), observeDomDocuments(), component imports
    views.ts              # APP_SCHEMAS, APP_COLLECTION_VIEWS, APP_VIEWS
    components/           # Native Web Components using htmlTemplate()
```

## Package Exports

- `patchwork`: `createAppServer`, `resolveRootToken`, `resolveSealKey`, `installGracefulShutdown`, `drainServer`, `createCollectionView`, `validateSchemas`, `JsonDocumentStore`, schema/rule types, JSON Patch helpers, proxy/rate-limit helpers.
- `patchwork/client`: `observeDomDocuments`, `createDomSyncClient`, `emitDocPatch`, `readAffordances`, `getItemKey`, `htmlTemplate`, `registerLucideIcons`, `addLucideIcons`, `applyPatchToElement`, `encodePointerSegment`.
- `patchwork/client/icons`: Core Lucide icons + `addLucideIcons` / `registerLucideIcons(extraIcons)`.
- `patchwork/client/members-card`: Registers `<members-card>` modal (invite, online presence, read-only, replace link, agent links with Copy MCP config).
- `patchwork/mcp` & `patchwork-mcp` CLI: MCP server + stdio bridge (`--url`, `--token`, `--code`, `--doctor`).
- `patchwork/test`: `createAppHarness` story testing harness.

## Server Setup (`src/server.ts`)

```ts
import index from "./app/index.html";
import { createAppServer, installGracefulShutdown, resolveRootToken } from "patchwork";
import { APP_COLLECTION_VIEWS, APP_SCHEMAS, APP_VIEWS } from "./app/views.ts";

export function createServer(options = {}) {
  return createAppServer({
    html: index,
    schemas: APP_SCHEMAS,
    collectionViews: APP_COLLECTION_VIEWS,
    views: APP_VIEWS,
    ...options,
  });
}

if (import.meta.main) {
  const server = createServer({ rootToken: resolveRootToken() });
  installGracefulShutdown(server);
}
```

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
          status: {
            type: "string",
            enum: ["open", "ready", "cancelled"],
            fill: { kind: "initial", value: "open" },
            moves: [
              { from: "open", to: "ready", by: { role: "kitchen" }, stampField: "readySeq" },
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

### Access Rule Semantics (Strict — No Implicit BDFL Bypass on Roles/Parties)

- `"public"`: Anyone, including unauthenticated visitors and capability holders.
- `"all"`: Any signed-in member or agent (**never** capability holders).
- `"bdfl"`: Only the BDFL (root token owner).
- `"holder"`: Only a capability actor whose `?code=` / `x-capability-code` matches that exact item.
- `{ role: "kitchen" }`: Strict check against `rolesSource` (BDFL must hold the role too).
- `{ party: "supplier" }`: Strict check that `actor.memberId === item.supplier`.
- `{ any: [...] }`: Succeeds if any sub-rule matches.

### Key Rules to Remember

- Never send `fill`-managed fields in patches; the server computes them (including recomputing `product`/`sum` on edits).
- Use `preventRemoveWhen` on referenced collections (e.g. `menu`) to block deleting items still referenced by active records; `canRemove` affordances re-sync live over `/ws`.
- `validateSchemas()` and `validateCollectionViews()` run automatically at server boot and fail fast on typos.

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

Collection views automatically inherit `read`, `readItem`, and `capabilityField` from their source schema and advertise query URI templates (`doc://checklist-page{?done,q,page,limit}`) over MCP.

## Writing Web Components (`src/app/components/`)

- Use `htmlTemplate(...)` from `patchwork/client` so templates parse once and clone cleanly into Shadow DOM.
- Read scalar fields from kebab-cased attributes (`toastCount` → `toast-count`, booleans via `hasAttribute("done")`).
- Read keyed collection items from `<slot name="items">` using `getItemKey(el)` (`data-key` / `id`).
- Emit changes with `emitDocPatch(this, patch, optionalBackingDoc)` and read server-projected affordances with `readAffordances(itemEl)` (`allowedMoves`, `canRemove`, `editableFields`).
- Listen for `doc-patched` for live reactions and `doc-error` for server refusal toasts.
- Style connection state with `html[data-sync-state="connected" | "connecting" | "reconnecting" | "offline"]`.
- Register any extra Lucide icons once in `src/app/client.ts` via `registerLucideIcons({ rocket: Rocket, ... })`.
- Never write `on*` attributes, `style`, `src`, `href`, or `srcdoc` into JSON documents — `dom-patch` strips/refuses unsafe attributes everywhere.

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
      const bot = await alice.asAgent("Triage Bot");

      await bot.patch("checklist", [
        { op: "add", path: "/items/t1", value: { text: "Ship it", done: false, order: 1 } },
      ]);
      const doc = await bdfl.read<{ items: Record<string, { text: string }> }>("checklist");
      expect(doc.items.t1?.text).toBe("Ship it");
    } finally {
      await app.stop();
    }
  });
});
```

## MCP & AI Agents

- Connected MCP agents receive automatic `instructions` on `initialize`, a live `patchwork://guide` resource, a `patchwork-guide` prompt, tool annotations, URI templates (`resources/templates/list`), `expectedRev` conflict guards, `dryRun` diff previews, and live SSE `notifications/resources/updated`.
- Verify any running server with: `bun run mcp -- --url http://localhost:3000 --token <token> --doctor` (or `--code <cap-code>`).

## Production & Ops Checklist

- Set `ROOT_TOKEN` in production — `NODE_ENV=production` refuses to boot open unless `PATCHWORK_ALLOW_OPEN=1` (or `allowOpenInProduction: true`) is explicitly set.
- Set `SEAL_KEY` independently of `ROOT_TOKEN` so rotating `ROOT_TOKEN` does not invalidate existing sealed member/agent links.
- Behind Caddy/nginx/Fly/Cloudflare, set `TRUST_PROXY=1` and `PUBLIC_ORIGIN=https://your-domain.example`.
- Call `installGracefulShutdown(server)` in your entrypoint for clean `SIGTERM`/`SIGINT` draining.
- Always run `bun check` (never install `tsc`) and `bun test`. Never commit `.env*`, `data/members.json`, or `data/activity.jsonl`.
