export interface StdioBridgeOptions {
  endpoint?: string;
  token?: string;
  code?: string;
  input?: ReadableStream<Uint8Array>;
  write?: (chunk: string) => void;
}

export interface ParsedMcpCliArgs {
  url?: string;
  token?: string;
  code?: string;
  doctor: boolean;
  help: boolean;
}

export interface DoctorReport {
  ok: boolean;
  endpoint: string;
  healthUrl: string;
  healthOk: boolean;
  authEnabled?: boolean;
  serverName?: string;
  serverVersion?: string;
  documents: string[];
  error?: string;
}

export function normalizeMcpEndpoint(rawUrl?: string): string {
  const base = (
    rawUrl ??
    process.env.PATCHWORK_URL ??
    process.env.PATCHWORK_SERVER_URL ??
    process.env.HELLO_SERVER_URL ??
    "http://localhost:3000"
  ).replace(/\/$/, "");
  return base.endsWith("/mcp") ? base : `${base}/mcp`;
}

export function parseMcpCliArgs(argv: string[]): ParsedMcpCliArgs {
  const out: ParsedMcpCliArgs = { doctor: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--doctor") {
      out.doctor = true;
    } else if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--url" && argv[i + 1]) {
      out.url = argv[++i]!;
    } else if (arg.startsWith("--url=")) {
      out.url = arg.slice("--url=".length);
    } else if (arg === "--token" && argv[i + 1]) {
      out.token = argv[++i]!;
    } else if (arg.startsWith("--token=")) {
      out.token = arg.slice("--token=".length);
    } else if (arg === "--code" && argv[i + 1]) {
      out.code = argv[++i]!;
    } else if (arg.startsWith("--code=")) {
      out.code = arg.slice("--code=".length);
    }
  }
  return out;
}

function buildAuthHeaders(token?: string, code?: string, sessionId?: string | null): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(code ? { "x-capability-code": code } : {}),
    ...(sessionId ? { "mcp-session-id": sessionId } : {}),
  };
}

export async function runMcpDoctor(options: {
  url?: string;
  token?: string;
  code?: string;
} = {}): Promise<DoctorReport> {
  const endpoint = normalizeMcpEndpoint(options.url);
  const healthUrl = `${endpoint.replace(/\/mcp$/, "")}/health`;
  const token = options.token ?? process.env.PATCHWORK_TOKEN ?? process.env.AUTH_TOKEN ?? process.env.ROOT_TOKEN;
  const code = options.code ?? process.env.PATCHWORK_CODE;

  let healthOk = false;
  let authEnabled: boolean | undefined;
  try {
    const healthRes = await fetch(healthUrl);
    healthOk = healthRes.ok;
    if (healthRes.ok) {
      const healthBody = (await healthRes.json()) as { auth?: boolean };
      authEnabled = healthBody.auth;
    }
  } catch (error) {
    return {
      ok: false,
      endpoint,
      healthUrl,
      healthOk: false,
      documents: [],
      error: `Failed to reach ${healthUrl}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  try {
    const initRes = await fetch(endpoint, {
      method: "POST",
      headers: buildAuthHeaders(token, code),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    if (!initRes.ok) {
      return {
        ok: false,
        endpoint,
        healthUrl,
        healthOk,
        authEnabled,
        documents: [],
        error: `MCP initialize returned HTTP ${initRes.status}`,
      };
    }
    const sessionId = initRes.headers.get("mcp-session-id");
    const initBody = (await initRes.json()) as {
      result?: { serverInfo?: { name?: string; version?: string } };
      error?: { message?: string };
    };
    if (initBody.error) {
      return {
        ok: false,
        endpoint,
        healthUrl,
        healthOk,
        authEnabled,
        documents: [],
        error: initBody.error.message ?? "MCP initialize failed",
      };
    }

    const listRes = await fetch(endpoint, {
      method: "POST",
      headers: buildAuthHeaders(token, code, sessionId),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_documents", arguments: {} },
      }),
    });
    const listBody = (await listRes.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    let documents: string[] = [];
    const text = listBody.result?.content?.[0]?.text;
    if (text) {
      const parsed = JSON.parse(text) as { documents?: Array<{ name: string }> };
      documents = (parsed.documents ?? []).map((d) => d.name);
    }

    if (sessionId) {
      await fetch(endpoint, { method: "DELETE", headers: buildAuthHeaders(token, code, sessionId) }).catch(() => undefined);
    }

    return {
      ok: healthOk,
      endpoint,
      healthUrl,
      healthOk,
      authEnabled,
      serverName: initBody.result?.serverInfo?.name,
      serverVersion: initBody.result?.serverInfo?.version,
      documents,
    };
  } catch (error) {
    return {
      ok: false,
      endpoint,
      healthUrl,
      healthOk,
      authEnabled,
      documents: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runStdioBridge(options: StdioBridgeOptions = {}): Promise<void> {
  const endpoint = normalizeMcpEndpoint(options.endpoint);
  const token = options.token ?? process.env.PATCHWORK_TOKEN ?? process.env.AUTH_TOKEN ?? process.env.ROOT_TOKEN;
  const code = options.code ?? process.env.PATCHWORK_CODE;
  const reader = (options.input ?? Bun.stdin.stream()).getReader();
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const decoder = new TextDecoder();
  let buffer = "";
  let sessionId: string | null = null;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);

        if (line) {
          try {
            const res: Response = await fetch(endpoint, {
              method: "POST",
              headers: buildAuthHeaders(token, code, sessionId),
              body: line,
            });
            const returnedSession: string | null = res.headers.get("mcp-session-id");
            if (returnedSession) sessionId = returnedSession;
            if (res.status !== 202) {
              const text = await res.text();
              if (text) write(`${text}\n`);
            }
          } catch (error) {
            let id: string | number | null = null;
            try {
              const parsed = JSON.parse(line) as { id?: string | number | null };
              if (parsed.id !== undefined) id = parsed.id;
            } catch {
              // ignore parse failure
            }
            const failure = {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32000,
                message: `Failed to reach ${endpoint}: ${error instanceof Error ? error.message : String(error)}`,
              },
            };
            write(`${JSON.stringify(failure)}\n`);
          }
        }

        newlineIdx = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
    if (sessionId) {
      await fetch(endpoint, { method: "DELETE", headers: buildAuthHeaders(token, code, sessionId) }).catch(() => undefined);
    }
  }
}

export async function runMcpCli(argv: string[]): Promise<number> {
  const args = parseMcpCliArgs(argv);
  if (args.help) {
    process.stdout.write(
      "Usage: patchwork-mcp [--url <server-url>] [--token <bearer-token>] [--code <capability-code>] [--doctor]\n",
    );
    return 0;
  }
  if (args.doctor) {
    const report = await runMcpDoctor({ url: args.url, token: args.token, code: args.code });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }
  await runStdioBridge({ endpoint: args.url, token: args.token, code: args.code });
  return 0;
}
