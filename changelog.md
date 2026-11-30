# Changelog

All notable changes to this project will be documented in this file.

## [0.1.0] - 2026-11-30

### Added
- Bun HTTP server in `src/server.ts` importing and bundling `src/index.html`.
- `<hello-greeting>` Web Component (`src/hello-greeting.ts`) with `greeting`, `status`, `icon`, and `button-label` attributes.
- Lucide `Home` icon rendered inside `<hello-greeting>`.
- Web Awesome `<wa-toast>` and `<wa-button>` integration with default theme styles (`@awesome.me/webawesome`).
- `dev` script (`bun --hot src/server.ts`) in `package.json`.
- TypeScript configuration (`tsconfig.json`) with `@types/bun` and `typescript`.
- Project task list (`todo.jsonl`) and changelog (`changelog.md`).
