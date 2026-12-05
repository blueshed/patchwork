# Changelog

All notable changes to this project will be documented in this file.

## [0.18.0] - 2026-12-05

### Fixed
- **`<members-card inline>` Light DOM hydration (`src/core/client/dom-attrs.ts`, `src/core/client/members-card.ts`):** Added `"inline"` to `isReservedAttribute` so SSR and live `/ws` hydration never strip the `inline` layout attribute from `<members-card inline>`, and added `:host([data-inline])` support alongside `:host([inline])`.

### Added
- **Multi-tenant `{ scope }` access rules (`src/core/scope.ts`, `src/core/access.ts`, `src/core/rules-checks.ts`, `src/core/rules-effects.ts`, `src/core/rules-eval.ts`, `src/core/affordances.ts`, `src/core/collection-views.ts`, `src/core/schema.ts`, `src/core/schema-describe.ts`):** Added `{ scope: { doc, collection, scopeField, memberField, itemField?, roleField?, roles?, humanOnly? } }` for strict per-book / per-workspace row isolation and writes (zero implicit BDFL bypass), supporting `"$id"` on `itemField` and `scopeField`, composition inside `{ any }` / `{ all }`, boot-time validation, MCP schema descriptions, `collectionViews` rollups, and live `/ws` + MCP SSE re-projection when membership docs change.
- **Same-scope reference integrity (`src/core/schema-types.ts`, `src/core/schema.ts`, `src/core/rules-checks.ts`, `src/core/rules-eval.ts`):** Added `sameField` and `matchFields` to `FieldRefRule` to block cross-tenant references on add, single-field edits, scope-field moves, and `nested` collections (automatically falling back to parent item fields such as `flows.items.<id>.splits[].whatId` matching parent `bookId`).
- **Derived views with projected inputs (`src/core/store.ts`, `src/core/doc-access.ts`, `src/core/ws-hub.ts`, `src/core/mcp-sessions.ts`):** Added `ViewDefinition.projectInputs?: boolean` (implies `viewerScoped: true`) so multi-document derived views automatically receive per-viewer projected dependency snapshots and live `/ws` + MCP SSE invalidation whenever a guard/scope document changes.
- **Scoped member directory & `inviteRule` (`src/core/scope.ts`, `src/core/presence.ts`, `src/core/auth.ts`, `src/core/auth-routes.ts`, `src/core/doc-access.ts`, `src/core/ws-hub.ts`, `src/core/server.ts`, `src/core/test-harness.ts`):** Added `membersVisibility?: "all" | "circle"` (auto-discovering `{ scope }` collections so non-BDFL users only see themselves, their inviter, their invitees, and shared-scope collaborators, with filtered presence `activeCount`, live `/ws` updates on scope changes, and scoped `activity` privacy) and `inviteRule?: AccessRule` (enforced on `POST /auth/action` and reflected in truthful `canInvite` on `<members-card>`).
- **Scoped attachments (`src/core/attachments.ts`, `src/core/server.ts`):** Extended `attachments.upload` and `attachments.read` to support `{ scope }` rules via optional `scope` on MCP `request_upload_url`, `POST /uploads` (`?scope=`, `x-upload-scope`, or multipart form field), sealed `PUT /uploads/:token`, persisted `<id>.meta.json`, and `GET /files/:id` (with `Cache-Control: private, no-cache` and instant access revocation when scope membership is removed).
- **Multi-tenant regression suite (`src/core/v18.test.ts`):** Added end-to-end tests covering `<members-card inline>` hydration, boot-time validation, strict multi-book isolation, nested `sameField` / `matchFields`, `humanOnly` AI agent rules, `projectInputs` + live WS & MCP SSE invalidation, `"circle"` directory/presence/activity privacy, `inviteRule`, and scoped attachments.

## [0.17.0] - 2026-12-05

### Fixed
- **Dev-mode `GET /` 404 (`src/core/ops.ts`):** Fixed `createShellLoader` in `development: true` mode fetching the randomized `bundlePath` instead of hardcoded `/_shell`, with regression tests covering real `HTMLBundle` dev mode.
- **Web Awesome `<wa-icon>` CSP (`src/core/proxy.ts`, `src/core/server.ts`):** Added `data:` to `connect-src` in `DEFAULT_HTML_CSP` (so Lucide and Web Awesome `system` icons load without workarounds), exported `DEFAULT_HTML_CSP`, and added an optional `csp` override on `createAppServer`.
- **`<members-card>` inline header layout (`src/core/client/members-card.ts`):** Added `:host([inline])` positioning and `part="trigger"` so apps can place the trigger cleanly inside a page header.
- **Safe `on*` Light DOM attribute filter (`src/core/client/dom-attrs.ts`, `src/core/schema.ts`):** Narrowed `isSafeAttrName` so safe hyphenated fields (`on-hold`, `one-off`) and safe single-word fields (`online`, `once`, `ongoing`, etc.) are preserved while blocking all unhyphenated `on*` event handlers; `validateSchemas()` now fails fast at boot if any declared field maps to an unsafe HTML attribute.
- **Starter template & docs cleanup (`src/server.ts`, `src/app/app.test.ts`, `src/core/ops.test.ts`, `skills/patchwork/SKILL.md`, `readme.md`):** Printed the clickable `/auth/<token>` URL in dev mode (kept redacted in production), moved the repo-internal `bun-create` test out of `src/app/app.test.ts`, and fixed `app.asAgent(label, alice.client)` / `bot.client.patch(...)` examples.

### Added
- **App-extensible MCP skills, prompts & tools (`src/core/mcp-ext.ts`, `src/core/mcp.ts`, `src/core/mcp-sessions.ts`, `src/core/server.ts`):** Added `createAppServer({ mcp: { instructions?, guide?, prompts?, tools? } })` and `loadMarkdownSkill(path)` so apps publish domain skills via `initialize`, `patchwork://guide`, `prompts/list`, and custom tools with per-caller `AccessRule` filtering.
- **First-class Attachments & `onRequest` hook (`src/core/attachments.ts`, `src/core/server.ts`):** Added opt-in `createAppServer({ attachments: true | AttachmentsOptions })` providing the `request_upload_url` MCP tool → single-use HMAC-sealed `PUT /uploads/:token` (MIME allowlist excluding SVG/HTML, byte-size cap, expiry & replay rejection), browser `POST /uploads`, and authenticated `GET /files/:id` with `X-Content-Type-Options: nosniff`, plus `onRequest` custom route fallback sharing Patchwork auth and `sealKey`.
- **Rule engine upgrades (`src/core/access.ts`, `src/core/schema-types.ts`, `src/core/rules-checks.ts`, `src/core/rules-eval.ts`, `src/core/affordances.ts`, `src/core/schema.ts`, `src/core/schema-describe.ts`):** Added `"human"` access rule, `{ all: AccessRule[] }`, `humanOnly?: boolean` on `{ role }`/`{ party }`, `{ present: boolean }` field predicate, `MoveRule` `where` / `whereMessage` / `preventWhen` (with optional `keyField`) / `stampActor`, `CollectionSchema.removableWhen`, and `NestedCollectionSchema.editableWhen`, all reflected in live `allowedMoves`, `canRemove`, and `editableFields` affordances.
- **Atomic multi-doc batch patches (`src/core/doc-batch.ts`, `src/core/doc-access.ts`, `src/core/mcp.ts`, `src/core/ws-hub.ts`, `src/core/test-harness.ts`):** Added atomic cross-document `patch_documents` MCP tool, `batch-patch` WebSocket message, and `patchBatch` / `sendBatchPatch` test harness helpers (with full rollback on any rule failure).
- **Dark-mode semantic tokens (`src/app/styles.css`):** Added `color-scheme: light dark` and `--pw-*` `light-dark(...)` surface, text, border, and status tokens to the starter stylesheet.

## [0.16.0] - 2026-12-03

### Security
- **Prototype pollution & XSS hardening (`src/core/json-patch.ts`, `src/core/schema.ts`, `src/core/ssr.ts`, `src/core/client/dom-attrs.ts`, `src/core/client/dom-patch.ts`):** Rejected `__proto__`, `constructor`, and `prototype` segments across patch, store, and schema paths; switched property lookups to `Object.hasOwn()`; validated `data-<slot>-keyed` attribute names and SSR `HtmlNode` tags/attributes to prevent stored XSS.
- **Lowercase document names & case-insensitive `members` checks (`src/core/json-patch.ts`, `src/core/fs-atomic.ts`, `src/core/doc-access.ts`, `src/core/auth.ts`):** Restricted `VALID_DOC_NAME` to lowercase `/^[a-z0-9_-]+$/`, added a boot-time mixed-case file check, and compared reserved `members` checks case-insensitively.
- **`/mcp` CSRF, content-type, body limits & session lifecycle (`src/core/mcp-sessions.ts`, `src/core/proxy.ts`, `src/core/auth-routes.ts`):** Enforced same-origin checks (`403`) on `POST`/`GET`/`DELETE /mcp`, `Content-Type: application/json` (`415`) on `POST /mcp` and `POST /auth/action`, 1 MB JSON body limits (`413`), 256-session cap with 30-minute idle eviction, and `404` on unknown `Mcp-Session-Id`.
- **Default-deny capability holders & strict rule evaluation (`src/core/access.ts`, `src/core/rules-eval.ts`, `src/core/rules-checks.ts`, `src/core/affordances.ts`, `src/core/doc-access.ts`):** Denied capability actors (`holder`) outside their matched item unless explicitly granted; blocked whole-item `add` overwrites and whole-item `replace` on protected collections; enforced `field.write` on optional fields and initial `moves` state on `add`; gated undeclared `create_document` to BDFL and blocked pre-populated rule collections on create; closed `test` read oracles, `NumericEffect` field-edit minting, and `copy`/`move` bypasses; enforced `canRead` before returning patched docs; inherited `deps` read rules on plain views; propagated `viewerScoped` transitively; filtered built-in `activity` view by viewer read access.
- **HTTP headers, proxy IP, cookies, and `ROOT_TOKEN` isolation (`src/core/proxy.ts`, `src/core/server.ts`, `src/core/ops.ts`, `src/core/crypto.ts`, `src/core/presence.ts`, `src/server.ts`):** Added `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `HSTS`, and `CSP`; randomized internal `/_shell` bundle path; switched `resolveClientIp` to rightmost `X-Forwarded-For` token; added rate limiting on `POST /auth/action`; guarded `decodeURIComponent` in `parseCookie`; removed plaintext `ROOT_TOKEN` from presence projections and boot logs.

### Fixed
- **Live WS, MCP presence, nested DOM patches & store queues (`src/core/ws-hub.ts`, `src/core/client/dom-patch.ts`, `src/core/store.ts`, `src/core/affordances.ts`):** Wired merged WS + MCP presence into `wsHub`; capped WS subscriptions per socket (64); closed subscribe/publish rev races and stale projected reconnects; added incremental Light DOM patching for nested arrays and depth >= 4 pointers; serialized `store.create()` and guarded cold `store.get()` cache writes; fixed `move.from: "*"` wildcard matching.
- **Packaging & starter polish (`compose.yaml`, `src/app/client.ts`, `skills/patchwork/SKILL.md`, `jsr.json`, `.dockerignore`):** Passed `PATCHWORK_ALLOW_OPEN` in `compose.yaml`, fixed `doc-error` toast reading `detail.message`, fixed `SKILL.md` schema example to pass `validateSchemas()`, included `package.json` in `jsr.json`, and excluded tests and review notes in `.dockerignore`.
- **Security regression suite (`src/core/security.test.ts`):** Added targeted end-to-end regression tests covering prototype pollution, XSS, case bypass, `/mcp` CSRF/limits, capability isolation, rule-engine bypasses, view scoping, proxy IP/cookies/headers, live MCP presence over `/ws`, nested DOM patching, and `SKILL.md` schema validation.

## [0.15.0] - 2026-12-02

### Added
- **Declarative collection views & rollups (`src/core/collection-views.ts`, `src/core/server.ts`):** Added `collectionViews` (`createCollectionView`, `validateCollectionViews`) with `where`, typed `filterParams`, `searchFields` (`?q=`), multi-field `sortBy`, `paginate`, pre-pagination `rollups` (`count` / `sum`), and automatic `read` / `readItem` / `capabilityField` inheritance across SSR, `/ws`, and `/mcp`.
- **Built-in MCP agent guide & developer skill (`src/core/mcp.ts`, `src/core/schema-describe.ts`, `skills/patchwork/SKILL.md`, `package.json`):** Added MCP `initialize` `instructions`, a live `patchwork://guide` resource, and `prompts/list` + `prompts/get` (`patchwork-guide`) tailored to caller permissions. Added `skills/patchwork/SKILL.md` teaching AI coding agents how to build with `patchwork` (shipped in package `files` and preserved by `bun create`).
- **Starter demo polish (`src/app/`, `src/server.ts`):** Migrated `checklist-page` to declarative `collectionViews` with `doneCount`/`remainingCount` rollups, adopted `emitDocPatch` and `getItemKey` in components, wired `doc-error` to toasts, and added a pure-CSS `html[data-sync-state]` live status pill.
- **Rich MCP discovery, live SSE sessions, and agent onboarding (`src/core/schema-describe.ts`, `src/core/mcp.ts`, `src/core/mcp-sessions.ts`, `src/core/mcp-cli.ts`, `src/core/client/agent-row.ts`):** Added tool `annotations`, `resources/templates/list` (including parameterized views), rich schema rule descriptions, `rev` / `expectedRev` conflict checks and `dryRun` diff previews on `patch_document`, live `GET /mcp` SSE `notifications/resources/updated` + `Mcp-Session-Id` + live MCP agent presence, `patchwork-mcp` CLI flags (`--url`, `--token`, `--code`, `--doctor`), and a **Copy MCP config** button on `<agent-row>`.
- **`patchwork/test` story harness & client DX helpers (`src/core/test-harness.ts`, `src/core/client/helpers.ts`, `src/core/client/dom-sync.ts`, `src/core/client/icons.ts`):** Exported `createAppHarness` (`asBdfl`, `asAnon`, `asToken`, `asHolder`, `invite`, `asAgent`, `mcp`, `ssr`, `subscribe`, `openMcpSse`), pure Light DOM helpers (`emitDocPatch`, `readAffordances`, `getItemKey`, `buildAgentMcpConfig`), `data-sync-state` + targeted `doc-error` events, and extensible `patchwork/client/icons` (`addLucideIcons`, `registerLucideIcons(extraIcons)`).
- **Reverse-proxy support, lifecycle hardening, and release manifests (`src/core/proxy.ts`, `src/core/ops.ts`, `src/core/rate-limit.ts`, `jsr.json`):** Added `TRUST_PROXY` and `PUBLIC_ORIGIN` for client IP rate limiting, `Secure` cookies, and `Origin` checks; bounded TTL eviction on `createRateLimiter` extended to `/mcp`, `/ws`, and capability codes; independent `SEAL_KEY` decoupled from `ROOT_TOKEN` with resilient `tryUnsealToken`; live capability revocation on open `/ws` and MCP SSE sessions; `revokedNotes` TTL pruning; fail-closed `NODE_ENV=production` auth guard (`PATCHWORK_ALLOW_OPEN=1`); in-process SSR shell loading/caching; `SIGTERM`/`SIGINT` graceful drain (`drainServer`, `installGracefulShutdown`, `store.flush()`); and pinned `bun-create` release tags.

### Fixed
- **Unified patch evaluation & boot-time schema validation (`src/core/rules-eval.ts`, `src/core/schema.ts`):** Routed all schema-declared patches through `evaluateSchemaPatch` (fixing `{ party }` enforcement on simple schemas) and added boot-time `validateSchemas()` checks.
- **Non-destructive DOM patching (`src/core/client/dom-patch.ts`):** Guarded `insertByOrder` and `syncSlotMap` against redundant DOM re-appends to preserve input focus and avoid extra `connectedCallback` runs.
- **Live `/ws` & persistence hardening (`src/core/ws-hub.ts`, `src/core/client/dom-sync.ts`, `src/core/fs-atomic.ts`, `src/core/store.ts`, `src/core/activity.ts`):** Added per-socket serial projection queues, `serverEpoch` restart handshake, client pong watchdog with jittered backoff, two-phase `.tmp` batch commits + startup orphan `.tmp` sweep, and synchronous `activity.jsonl` hydration + bounded rotation.
- **Rule primitive polish (`src/core/rules-eval.ts`, `src/core/rules-effects.ts`, `src/core/affordances.ts`):** Unified `EditableWhenRule` onto `WhereFilter`, recomputed `product`/`sum` fills on field and nested edits, added `on: "remove"` (+ optional `where`) to `NumericEffect`, and reflected effect bounds truthfully in `allowedMoves` and `canRemove`.

## [0.14.0] - 2026-12-02

### Added
- **Cross-document remove guards & field references (`src/core/rules-checks.ts`, `src/core/schema-types.ts`, `src/core/rules-eval.ts`, `src/core/affordances.ts`, `src/core/ws-hub.ts`):** Added `preventRemoveWhen` on `CollectionSchema` (blocking item deletion while matching items or nested rows in another document still reference it, with plain-English refusal templates and live `canRemove` WebSocket affordance re-sync) and `ref` on `FieldSchema` (validating target existence plus optional `where` predicates, including `{ not: ... }`, so retired items block new references without breaking existing ones).
- **Declarative member role validation (`hasRole` in `src/core/rules-checks.ts`, `src/core/access.ts`, `src/core/doc-access.ts`):** Added `hasRole` on `FieldSchema` checked live against `rolesSource` inside the atomic transaction, resolving human-friendly member names from `members.json` or the roles document (e.g. `"Nora isn't a supplier"`).
- **Importable `patchwork` package (`package.json`, `src/core/index.ts`, `src/core/client/index.ts`, `src/core/mcp-bin.ts`):** Exported `patchwork`, `patchwork/client`, `patchwork/client/members-card`, `patchwork/mcp`, and the `patchwork-mcp` binary. Switched `src/server.ts` and `src/app/*` to import from `patchwork` / `patchwork/client`, resolved default `dataDir` from `process.cwd()/data`, and updated `bun-create` so new apps remove `src/core/` and depend directly on `github:blueshed/patchwork`.

## [0.13.1] - 2026-12-02

### Fixed
- **Strict TypeScript LSP compatibility (`src/core/access.ts`, `src/core/server.ts`, `src/core/rules-eval.ts`):** Broke the circular type import between `access.ts` and `schema-types.ts` via a minimal `CapabilityDocSchema` interface, broke the `docAccess`/`wsHub` circular initializer in `server.ts`, explicitly typed `Set<string>` and `Map<string, ProjectedEntry>` in `/ws` upgrade data, and narrowed nested schema lookup cleanly under `noUncheckedIndexedAccess`.

## [0.13.0] - 2026-12-01

### Added
- **Strict roles, parties, and capability actors (`src/core/access.ts`, `src/core/auth.ts`, `src/core/activity.ts`):** Extended `AccessRule` with `"public"`, `"holder"`, `{ role }`, `{ party }`, and `{ any }`, plus dynamic `RolesSource` resolution from any document and narrow single-item `CapabilityScope` actors (`?code=` / `x-capability-code`, `"holder"` activity kind). Role and party rules are strictly evaluated with no implicit BDFL bypass.
- **Deadlock-free multi-document transactions & viewer-scoped views (`src/core/store.ts`):** Added `store.transaction(docNames, fn)` acquiring per-document locks in sorted name order, validating all staged documents before writing any file, and emitting minimal `diffJson` patches atomically. Extended `ViewDefinition` with `viewerScoped`, `read`, `capability`, and `(actor, roles)` context passed to `compute`.
- **Extended declarative schemas & pre-apply stateful rule engine (`src/core/schema-types.ts`, `src/core/schema.ts`, `src/core/rules-effects.ts`, `src/core/rules-eval.ts`):** Added server-filled fields (`initial`, `sequence`, `secret`, `actor`, cross-doc `copy`, `product`, `sum`) with refusal if supplied by the caller; state-machine `moves` with monotonic `stampField`; `immutable` and state-gated `editableWhen` fields; `nested` collections with immutability; collection `add`/`remove`/`readItem`/`capabilityField`; and atomic cross-document `NumericEffect`s with duplicate-line delta aggregation and templated error messages.
- **Automatic projected UI affordances (`src/core/affordances.ts`):** Automatically projects viewer-specific scalar Light DOM attributes (`allowedMoves`, `canRemove`, `editableFields`, `canAdd*`) onto read snapshots from declared rules — never persisted to disk — so Web Components can hide disallowed controls without duplicating role logic.
- **Unified read/patch pipeline, workspace SSR card filtering, and permission-filtered MCP (`src/core/doc-access.ts`, `src/core/server.ts`, `src/core/mcp.ts`, `src/core/client/dom-sync.ts`):** Unified auth, row projection, affordances, and multi-doc rule transactions across HTTP SSR, `/ws`, and `/mcp`; filtered workspace cards and MCP `list_documents` / `resources/list` / `tools/list` by caller read permissions; added `detail.doc` backing-document patching and `?code=` forwarding to `dom-sync.ts`.
- **Live WebSocket subscription revocation & per-socket delta sync (`src/core/ws-hub.ts`):** Generalized per-socket delta projection for parameterized views, viewer-scoped views, and row/affordance-projected documents. When `rolesSource.doc` or `members` changes, open sockets that lost read access are immediately unsubscribed with `{ type: "revoked-doc", doc, reason }`, while remaining projected subscriptions receive live affordance/row diffs.
- **Co-located story tests (`src/core/access.test.ts`, `src/core/rules.test.ts`, plus extensions to `store.test.ts`, `ws-hub.test.ts`, `mcp.test.ts`):** Added end-to-end coverage for concurrent multi-doc transactions, strict role/party rules, capability links, stateful rules, live WS revocation, projected affordances, and filtered MCP discovery (46 passing tests across 12 files; every file in `src/core/` ≤ 400 lines).

## [0.12.0] - 2026-12-01

### Security
- **Blocked all `on*` and dangerous attributes in `isSafeAttrName` (`src/core/client/dom-attrs.ts`):** Refuses every attribute starting with `on` (including newer HTML events like `oncontentvisibilityautostatechange`, `oncommand`, `onfullscreenchange`, and `onwebkitanimationend`) plus `style`, `srcdoc`, `src`, `href`, `xlink:href`, `action`, `formaction`, and `is`. Renamed transient presence fields from `online`/`onlineCount` to `isOnline`/`activeCount`.

### Added
- **Declarative document schemas (`src/core/schema.ts`, `src/app/views.ts`):** Single schema per document derives pre-apply JSON Patch path rejection (naming the offending path in the error), whole-document validation (replacing `APP_VALIDATORS`), per-document/field/collection write trust rules, and MCP tool/document descriptions.
- **Keyed collections (`src/core/client/dom-patch.ts`, `data/checklist.json`, `src/app/components/checklist-card.ts`):** Collection items are addressed directly by stable `id` (`/items/<id>`, `/items/<id>/done`, `/items/<id>/order`) with live `order` sorting — eliminating array-index races and `test` guards.
- **`<template>` Web Components (`src/core/client/template.ts`, `src/app/components/*`, `src/core/client/members-card.ts`, `src/core/client/member-row.ts`, `src/core/client/agent-row.ts`):** Replaced imperative `document.createElement` boilerplate with cached `<template>` cloning and true slotted `<member-row>` / `<agent-row>` incremental updates.

### Changed
- **Modularized `src/core/` so every source file is under 400 lines:** Split `auth.ts` into `crypto.ts`, `presence.ts`, and `auth.ts`; split `server.ts` into `rate-limit.ts`, `auth-routes.ts`, and `server.ts`; split `dom-patch.ts` with `dom-attrs.ts`; split `members-card.ts` into `members-card.ts`, `member-row.ts`, and `agent-row.ts`.
- **Co-located story-style test suite:** Replaced monolithic `src/server.test.ts` with 10 focused test files alongside their modules (`json-patch`, `schema`, `store`, `dom-patch`, `icons`, `auth`, `ssr`, `ws-hub`, `mcp`, and `app`).
- **Plain-English `readme.md`:** Rewrote documentation with what you can do up front, a simple flow diagram, short scannable sections, and technical reference lower down.

### Removed
- Removed unused `src/core/sqlite-collection.ts`.

## [0.11.0] - 2026-12-01

### Added
- **Renamed project to `patchwork` & added MIT `LICENSE`:** Updated `package.json`, MCP server name (`patchwork-mcp`), Docker volume path (`/var/lib/patchwork`), and `readme.md` for `bun create blueshed/patchwork`.
- **Docker deployment & volume seeding (`Dockerfile`, `.dockerignore`, `compose.yaml`, `.env.example`, `src/core/server.ts`):** Added unauthenticated `GET /health` liveness probe, `PORT` / `HOSTNAME` / `DATA_DIR` env support, automatic first-boot seeding of missing `*.json` starter docs into mounted volumes (`seedDir`, never overwriting existing files or copying `members.json`), and a multi-stage non-root `oven/bun:1-alpine` container with persistent volume.
- **`bun create` template support (`package.json`):** Added `bun-create` `preinstall` / `postinstall` / `start` hooks so `bun create` strips any local `.env*` or runtime `members.json`/`activity.jsonl`, sets the new project's `name` and `version`, installs deps, and runs cleanly out of the box.

## [0.10.0] - 2026-12-01

### Changed
- **Clean `src/core/` vs. `src/app/` architectural split:** Extracted the entire reusable, domain-agnostic live web runtime into `src/core/` (zero imports from `src/app/`) and moved domain views, HTML shell, styles, and UI components into `src/app/`.
- **Decomposed monolithic `src/server.ts` (1,159 LOC -> 31 LOC):** Split server responsibilities into focused core modules: `src/core/ssr.ts` (Light DOM `HtmlNode` + `HTMLRewriter`), `src/core/activity.ts` (JSONL audit log + `activity` view), `src/core/ws-hub.ts` (multiplexed `/ws`, presence, query views, revocation), and `src/core/server.ts` (`createAppServer`). `src/server.ts` is now a thin app entrypoint wiring `src/app/` into `createAppServer`.
- Moved built-in `<members-card>` into `src/core/client/members-card.ts` and updated `package.json` `mcp` script to `bun src/core/mcp.ts`.

## [0.9.1] - 2026-12-01

### Added
- **Transient live presence on `members` (`src/auth.ts`, `src/server.ts`, `src/client/components/members-card.ts`):** Derived active `/ws` session counts per member and agent via `collectPresence()` / `PresenceSnapshot` and projected `onlineCount`, `online`, and `sessions` onto the viewer-scoped `members` document (SSR, live RFC 6902 `/ws` diffs, and `/mcp`) without ever writing presence to `data/members.json`. Added live green/offline presence indicators and `online/total` badge to `<members-card>`.

## [0.9.0] - 2026-12-01

### Added
- **Atomic writes & per-document schema validators (`src/store.ts`, `src/views.ts`):** `JsonDocumentStore` now persists JSON files atomically via temp-file + `rename` (`writeFileAtomic`) and supports `defineValidator` / constructor `validators`, with built-in `APP_VALIDATORS` for `welcome` and `checklist`.
- **Auth & transport hardening (`src/server.ts`, `src/client/dom-sync.ts`):** Same-origin `Origin` checks (`403`) on `POST /auth/action`, `POST /auth/logout`, and `/ws` upgrades; per-IP fixed-window rate limiting (`429`) on failed `/auth/:token` lookups (`maxAuthFailuresPerMinute`); and WebSocket keepalive (`sendPings: true`, `{ type: "ping" }` → `{ type: "pong" }`, 25s client heartbeat).
- **Array-index conflict guards & auto-resync (`src/client/components/checklist-card.ts`, `src/client/dom-sync.ts`):** Item toggle and remove actions emit `{ op: "test", path: "/items/<idx>/id", value }` before mutating, and `createDomSyncClient` automatically re-subscribes on `"Test operation failed"` errors.
- **Lightweight activity/audit log (`src/server.ts`, `.gitignore`):** Records every `/ws`, `/mcp`, and `/auth/action` mutation (actor, kind, doc, summary — zero secrets) to `${dataDir}/activity.jsonl` and exposes the latest 50 entries as a live read-only `activity` derived view.
- **Parameterized paged/filtered views & `bun:sqlite` collection (`src/store.ts`, `src/views.ts`, `src/sqlite-collection.ts`, `src/client/dom-patch.ts`, `src/server.ts`):** Added `parseDocTarget`, `parameterized` views, built-in `checklist-page?page=&limit=&q=&done=` live view across SSR, `/ws`, and `/mcp`, plus `SqliteCollection` (`bun:sqlite` WAL mode) for larger paged datasets.
- **Multi-page SSR routing (`src/server.ts`):** Added `GET /p/:page` rendering any valid document (except `members`) as the root `<main data-doc="<page>">` with recursive Light DOM hydration, `data-rev`, and `authorizeRead` enforcement.
- **Per-document access policies (`src/auth.ts`, `src/server.ts`):** Added `AccessRule`, `DocPolicy`, `DocPolicies`, and `authorizeRead` alongside `authorizeWrite`, wired via `ServerOptions.docPolicies` across SSR, `/p/:page`, `/ws`, and `/mcp`.

### Changed
- Updated `readme.md` to document open vs. link-auth mode (`ROOT_TOKEN`, `AUTH_TOKEN`), `authorizeRead`/`authorizeWrite` & `docPolicies`, Members modal + Sign out, `data-rev` handshake, `/p/:page` routing, parameterized views, `SqliteCollection`, `activity` log, and transport hardening.

## [0.8.3] - 2026-12-01

### Changed
- Made link-based auth opt-in via `ROOT_TOKEN` in `src/server.ts`: when `ROOT_TOKEN` is unset, the app runs completely open (`/`, `/ws`, `/mcp`), hides the `<members-card>` modal button (`src/client/components/members-card.ts`), and still prevents `data/members.json` from ever being exposed or overwritten.

## [0.8.2] - 2026-12-01

### Added
- Added `POST /auth/logout` in `src/server.ts` and a `Sign out` button in the `<members-card>` modal footer (`src/client/components/members-card.ts`, `src/client/icons.ts`) to clear the browser's auth cookie without revoking the member's secret link.

## [0.8.1] - 2026-12-01

### Changed
- Converted `<members-card>` (`src/client/components/members-card.ts`) into a `<wa-dialog light-dismiss>` modal opened from a compact top-right pill button.
- Added `.env`, `.env.*`, and runtime `data/members.json` to `.gitignore`.

### Fixed
- Specified `data: {} as WsData` on `Bun.serve`'s `websocket` handler in `src/server.ts` so TypeScript LSP infers `ServerWebSocket<WsData>` with zero diagnostics.

## [0.8.0] - 2026-11-30

### Added
- Passwordless sign-in by secret link (`/auth/<token>`) with year-long `HttpOnly; SameSite=Lax` cookie auth across HTTP, `/ws`, and `/mcp`, and a minimal short note page for unauthenticated visitors (`src/auth.ts`, `src/server.ts`).
- Shared group document (`data/members.json`) with BDFL (`ROOT_TOKEN`, never stored), 128-bit random member/agent tokens stored only as SHA-256 hashes plus AES-256-GCM-sealed copies (HKDF-derived from `ROOT_TOKEN`), viewer-scoped link projection, and one-time removal farewell notes.
- Single trust function `authorizeWrite` in `src/auth.ts` gating every write (`/ws`, `/mcp`, `/auth/action`, and UI capability flags): invites by name, inviter/BDFL read-only with required reason and BDFL-only undo, inviter/BDFL removal with required reason and invitee promotion, link replacement closing old sessions, and up to 10 revocable labelled agent links per member.
- Pure `<members-card>` Web Component (`src/client/components/members-card.ts`) synced over Light DOM, plus live session-revocation handling in `src/client/dom-sync.ts`.

## [0.7.4] - 2026-11-30

### Changed
- Unified SSR rendering in `src/server.ts` onto `applyPatchToElement` from `src/client/dom-patch.ts` via a minimal `HtmlNode` adapter (`DomElementLike`) and recursive `hydrateNode`, removing the duplicate JSON-to-Light-DOM renderer (`renderDocContent` / `renderSlotItemHtml`).
- Consolidated `VALID_DOC_NAME` into `src/json-patch.ts`, derived MCP `SERVER_INFO.version` from `package.json`, added a `sendError` WebSocket helper in `src/server.ts`, and simplified `listInfo()` in `src/store.ts` and `ws.open` in `src/client/dom-sync.ts`.

## [0.7.3] - 2026-11-30

### Fixed
- Eliminated redundant initial JSON snapshots over `/ws` after SSR by tracking monotonic document/view revisions (`data-rev`) in `src/store.ts`, `src/server.ts`, and `src/client/dom-sync.ts` — matching revisions subscribe silently and only receive live deltas.
- Hardened dynamic element/attribute rendering in `src/client/dom-patch.ts` and `src/server.ts` (`isSafeAttrName` blocking inline `on*` event handlers and `srcdoc`, and `resolveItemTag` restricting tags to custom elements or `div`/`span`/`li`).

## [0.7.2] - 2026-11-30

### Changed
- Moved pure Web Components into `src/client/components/` (`hello-greeting.ts`, `summary-bar.ts`, `checklist-card.ts`, `checklist-item.ts`) to separate UI components from the generic Light DOM runtime in `src/client/`.

## [0.7.1] - 2026-11-30

### Fixed
- Multiplexed all `[data-doc]` document subscriptions and RFC 6902 patches over a single `/ws` WebSocket per page/browser (`src/server.ts`, `src/client/dom-sync.ts`) instead of opening one WebSocket per element.

## [0.7.0] - 2026-11-30

### Added
- RFC 6902 `diffJson()` and exported JSON Pointer/record helpers in `src/json-patch.ts`.
- Unified Document & Derived View graph in `src/store.ts` (`defineView`, cycle detection, topological recomputation with minimal `diffJson` patch emissions, `subscribe`, `listInfo`, and read-only view enforcement).
- `src/views.ts` defining the `summary` derived view from `welcome` + `checklist`, paired with `<summary-bar>` (`src/client/summary-bar.ts`).
- Live `doc://` document links (`data/workspace.json`) with recursive cycle-guarded SSR in `src/server.ts`, link-safe DOM patching in `src/client/dom-patch.ts`, and `MutationObserver`-driven `observeDomDocuments()` in `src/client/dom-sync.ts`.
- Declarative single-field text bindings via `data-field` (used by `<title data-doc="welcome" data-field="greeting">`).

### Changed
- Eliminated duplicated pointer/index/record/tag helpers across `src/json-patch.ts`, `src/client/dom-patch.ts`, and `src/server.ts`.
- Removed all `welcome`-specific special-casing from `src/server.ts` (dropped hardcoded `<title>` logic and legacy `/ws` route), `src/client/hello-greeting.ts` (removed `document.title` side effect), and `src/mcp.ts` (removed `trigger_toast`, `welcome` defaults, and client/type imports).
- Deleted unused `src/types.ts`.

## [0.6.0] - 2026-11-30

### Added
- Light DOM patch applier (`src/client/dom-patch.ts`) translating RFC 6902 JSON Patch operations directly into HTML attributes and slotted child element mutations (`add`, `remove`, `replace`, `move`, `copy`).
- Generic WebSocket-to-DOM sync controller (`src/client/dom-sync.ts`) connecting every `[data-doc]` element to `/ws/:doc`, forwarding bubbling `doc-patch` events, applying incoming patches directly to Light DOM, and dispatching `doc-patched`.
- Pure `<checklist-item>` Web Component (`src/client/checklist-item.ts`) rendering `<wa-checkbox>` and remove button in Shadow DOM from `text` and boolean `done` attributes.

### Changed
- Eliminated `<script id="app-state">` and component-local `this.state` copies — Light DOM is now the single client-side data store and Shadow DOM is pure presentation.
- Updated `src/server.ts` SSR (`HTMLRewriter`) to render primitive attributes (with HTML boolean semantics) and slotted `<itemTag slot="key" ...>` Light DOM children directly from `data/*.json`.
- Refactored `<hello-greeting>` (`src/client/hello-greeting.ts`) and `<checklist-card>` (`src/client/checklist-card.ts`) into transport-agnostic Shadow DOM views observing attributes, `<slot name="items">` (`slotchange`), and child `done` attribute mutations (`MutationObserver`).
- Removed `src/client/synced-element.ts` and `src/client/ws-patch-client.ts`.

## [0.5.0] - 2026-11-30

### Added
- Generic `SyncedElement<T>` base class (`src/client/synced-element.ts`) for drop-in document-backed Web Components (`data-doc="<name>"`) with automatic `#app-state` hydration, WebSocket JSON Patch sync, and `app-toast` event dispatch.
- Second live document module: `data/checklist.json` + `<checklist-card>` (`src/client/checklist-card.ts`) with live checkbox toggling, item creation, and deletion synced across tabs and via MCP.
- `create_document` MCP tool and `JsonDocumentStore.create()` / `JsonDocumentStore.getAll()`.
- `plus` and `trash-2` Lucide icons in `src/client/icons.ts`.

### Changed
- Moved browser files into `src/client/`.
- Made server SSR in `src/server.ts` completely generic across all `[data-doc]` elements and `#app-state` with zero per-document hardcoding.
- Refactored `<hello-greeting>` (`src/client/hello-greeting.ts`) to extend `SyncedElement<WelcomeData>` and reduced `src/client/app.ts` to a thin generic shell.

## [0.4.0] - 2026-11-30

### Added
- Streamable HTTP MCP server at `POST /mcp` (`src/mcp.ts`) and stdio bridge (`bun run mcp`) sharing the live `JsonDocumentStore` and WebSocket broadcast channel.
- MCP tools: `list_documents`, `get_document`, `patch_document`, and `trigger_toast` — every patch persists to `data/*.json` and pushes live updates to all connected browsers.
- MCP resources (`resources/list`, `resources/read`) exposing `doc://<name>` JSON documents.
- Curated Lucide icon set (`home`, `sparkles`, `rocket`, `bell`, `check`, `heart`, `sun`, `moon`, `zap`) in `src/icons.ts`.

### Changed
- Switched `"typecheck"` in `package.json` to Bun's built-in `bun check` and removed the `typescript` dependency.

## [0.3.0] - 2026-11-30

### Added
- `data/welcome.json` storing greeting text, status, icon, button label, and `toastCount`.
- Generic RFC 6902 JSON Patch engine (`src/json-patch.ts`) supporting `add`, `remove`, `replace`, `move`, `copy`, and `test`.
- File-backed `JsonDocumentStore` (`src/store.ts`) with serialized per-document writes and document name validation.
- Generic WebSocket JSON Patch endpoints (`/ws` and `/ws/:doc`) in `src/server.ts` broadcasting applied patches to all connected subscribers.
- Reconnecting browser `PatchClient` (`src/ws-patch-client.ts`) for sending and applying RFC 6902 JSON Patches.
- `toast-count` attribute and `<wa-badge>` counter in `<hello-greeting>`.

### Changed
- Rendered `/` HTML dynamically from `data/welcome.json` via Bun's `HTMLRewriter` while preserving Bun HTML bundling and HMR.
- Updated `src/app.ts` so triggering a toast sends a `/toastCount` JSON Patch and every connected page updates and displays the toast in sync.

## [0.2.0] - 2026-11-30

### Added
- `src/icons.ts` registering Lucide as Web Awesome's default icon library (offline `data:image/svg+xml` data URIs).
- `src/server.test.ts` covering icon serialization/resolution and dev/prod Bun server routes with `bun test`.
- `start`, `typecheck`, and `test` scripts in `package.json`.

### Changed
- Converted `src/app.js` to TypeScript (`src/app.ts`) for full typechecking across `src/`.
- Updated `src/hello-greeting.ts` and `src/styles.css` to use Web Awesome design tokens (`--wa-*`) and `<wa-icon>`.
- Made `src/server.ts` environment-aware (`NODE_ENV !== "production"`) and exported `createServer` for testing.
- Passed the Lucide `home` icon into the Web Awesome toast notification as well.

## [0.1.0] - 2026-11-30

### Added
- Bun HTTP server in `src/server.ts` importing and bundling `src/index.html`.
- `<hello-greeting>` Web Component (`src/hello-greeting.ts`) with `greeting`, `status`, `icon`, and `button-label` attributes.
- Lucide `Home` icon rendered inside `<hello-greeting>`.
- Web Awesome `<wa-toast>` and `<wa-button>` integration with default theme styles (`@awesome.me/webawesome`).
- `dev` script (`bun --hot src/server.ts`) in `package.json`.
- TypeScript configuration (`tsconfig.json`) with `@types/bun` and `typescript`.
- Project task list (`todo.jsonl`) and changelog (`changelog.md`).
