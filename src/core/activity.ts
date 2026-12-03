import { readFileSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isCapabilityActor, type Actor } from "./auth.ts";
import { writeFileAtomic } from "./fs-atomic.ts";
import { isRecord } from "./json-patch.ts";
import type { JsonDocumentStore, ViewDefinition } from "./store.ts";

export const ACTIVITY_DOC = "activity";
const DEFAULT_MAX_ENTRIES = 50;
const DEFAULT_MAX_LOG_LINES = 500;

export interface ActivityEntry {
  at: string;
  actor: string;
  actorKind: "member" | "agent" | "holder" | "open";
  doc: string;
  summary: string;
}

export interface ActivityLogOptions {
  maxEntries?: number;
  maxLogLines?: number;
  canViewEntry?: (entry: ActivityEntry, actor: Actor | null, roles?: ReadonlySet<string>) => boolean;
}

export interface ActivityLog {
  view: ViewDefinition;
  record: (
    store: JsonDocumentStore,
    actor: Actor | null,
    doc: string,
    summary: string,
  ) => Promise<void>;
}

const VALID_KINDS = new Set(["member", "agent", "holder", "open"]);

function isActivityEntry(value: unknown): value is ActivityEntry {
  return (
    isRecord(value) &&
    typeof value.at === "string" &&
    typeof value.actor === "string" &&
    typeof value.actorKind === "string" &&
    VALID_KINDS.has(value.actorKind) &&
    typeof value.doc === "string" &&
    typeof value.summary === "string"
  );
}

function hydrateEntries(logPath: string, maxEntries: number): { entries: ActivityEntry[]; lineCount: number } {
  try {
    const raw = readFileSync(logPath, "utf8");
    const lines = raw.split("\n");
    const entries: ActivityEntry[] = [];
    let lineCount = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      lineCount += 1;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isActivityEntry(parsed)) entries.push(parsed);
      } catch {
        // Ignore truncated or malformed trailing line
      }
    }
    if (entries.length > maxEntries) {
      entries.splice(0, entries.length - maxEntries);
    }
    return { entries, lineCount };
  } catch {
    return { entries: [], lineCount: 0 };
  }
}

export function createActivityLog(dataDir: string, options: ActivityLogOptions = {}): ActivityLog {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxLogLines = Math.max(maxEntries, options.maxLogLines ?? DEFAULT_MAX_LOG_LINES);
  const retainLines = Math.max(maxEntries, Math.floor(maxLogLines / 2));
  const logPath = join(dataDir, "activity.jsonl");

  const hydrated = hydrateEntries(logPath, maxEntries);
  const entries: ActivityEntry[] = hydrated.entries;
  let diskLines = hydrated.lineCount;
  let writeQueue: Promise<void> = Promise.resolve();

  const view: ViewDefinition = {
    name: ACTIVITY_DOC,
    deps: [],
    read: "all",
    viewerScoped: true,
    compute: (_deps, _params, ctx) => {
      const visible =
        ctx?.authEnabled && options.canViewEntry
          ? entries.filter((e) => options.canViewEntry!(e, ctx.actor ?? null, ctx.roles))
          : [...entries];
      return { count: visible.length, entries: visible };
    },
  };

  async function persistLine(line: string): Promise<void> {
    await appendFile(logPath, line);
    diskLines += 1;
    if (diskLines > maxLogLines) {
      const raw = await readFile(logPath, "utf8");
      const kept = raw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-retainLines);
      await writeFileAtomic(logPath, `${kept.join("\n")}\n`);
      diskLines = kept.length;
    }
  }

  async function record(
    store: JsonDocumentStore,
    actor: Actor | null,
    doc: string,
    summary: string,
  ): Promise<void> {
    const actorKind: ActivityEntry["actorKind"] = !actor
      ? "open"
      : isCapabilityActor(actor)
        ? "holder"
        : actor.isAgent
          ? "agent"
          : "member";

    const entry: ActivityEntry = {
      at: new Date().toISOString(),
      actor: !actor
        ? "open"
        : actor.isAgent && actor.agentLabel
          ? `${actor.memberId} (${actor.agentLabel})`
          : actor.memberId,
      actorKind,
      doc,
      summary,
    };
    entries.push(entry);
    if (entries.length > maxEntries) {
      entries.splice(0, entries.length - maxEntries);
    }

    const line = `${JSON.stringify(entry)}\n`;
    writeQueue = writeQueue
      .catch(() => undefined)
      .then(() => persistLine(line))
      .catch(() => undefined);
    await writeQueue;
    await store.refreshView(ACTIVITY_DOC);
  }

  return { view, record };
}
