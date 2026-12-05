import index from "./app/index.html";
import { APP_COLLECTION_VIEWS, APP_SCHEMAS, APP_VIEWS } from "./app/views.ts";
import {
  createAppServer,
  installGracefulShutdown,
  resolveRootToken,
  type AppServerOptions,
} from "patchwork";

export type { ActivityEntry } from "patchwork";
export type ServerOptions = Omit<AppServerOptions, "html">;

export function createServer(options: ServerOptions = {}) {
  return createAppServer({
    html: index,
    views: APP_VIEWS,
    collectionViews: APP_COLLECTION_VIEWS,
    schemas: APP_SCHEMAS,
    ...options,
  });
}

if (import.meta.main) {
  const rootToken = resolveRootToken();
  const server = createServer({ rootToken });
  installGracefulShutdown(server, {
    onShutdown: (signal) => console.log(`Received ${signal}, draining server...`),
  });
  console.log(`Server running at ${server.url}`);
  console.log(`MCP endpoint at ${new URL("/mcp", server.url)}`);
  if (rootToken) {
    if (process.env.NODE_ENV === "production") {
      console.log(`Auth enabled (sign in via ${server.url.origin}/auth/<ROOT_TOKEN>)`);
    } else {
      console.log(`Auth enabled — sign in at ${server.url.origin}/auth/${rootToken}`);
    }
  } else {
    console.log("Auth disabled (set ROOT_TOKEN to enable link sign-in)");
  }
}
