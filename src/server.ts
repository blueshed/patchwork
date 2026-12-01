import index from "./app/index.html";
import { APP_VALIDATORS, APP_VIEWS } from "./app/views.ts";
import {
  createAppServer,
  resolveRootToken,
  type AppServerOptions,
} from "./core/server.ts";

export type { ActivityEntry } from "./core/server.ts";
export type ServerOptions = Omit<AppServerOptions, "html">;

export function createServer(options: ServerOptions = {}) {
  return createAppServer({
    html: index,
    views: APP_VIEWS,
    validators: APP_VALIDATORS,
    ...options,
  });
}

if (import.meta.main) {
  const rootToken = resolveRootToken();
  const server = createServer({ rootToken });
  console.log(`Server running at ${server.url}`);
  console.log(`MCP endpoint at ${new URL("/mcp", server.url)}`);
  if (rootToken) {
    console.log(`BDFL link: ${new URL(`/auth/${rootToken}`, server.url)}`);
  } else {
    console.log("Auth disabled (set ROOT_TOKEN to enable link sign-in)");
  }
}
