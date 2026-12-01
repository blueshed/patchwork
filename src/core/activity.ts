import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { isCapabilityActor, type Actor } from "./auth.ts";
import type { JsonDocumentStore, ViewDefinition } from "./store.ts";

export const ACTIVITY_DOC = "activity";
const MAX_ACTIVITY_ENTRIES = 50;

export interface ActivityEntry {
  at: string;
  actor: string;
  actorKind: "member" | "agent" | "holder" | "open";
  doc: string;
  summary: string;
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

export function createActivityLog(dataDir: string): ActivityLog {
  const entries: ActivityEntry[] = [];
  const logPath = join(dataDir, "activity.jsonl");

  const view: ViewDefinition = {
    name: ACTIVITY_DOC,
    deps: [],
    compute: () => ({
      count: entries.length,
      entries: [...entries],
    }),
  };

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
    if (entries.length > MAX_ACTIVITY_ENTRIES) {
      entries.splice(0, entries.length - MAX_ACTIVITY_ENTRIES);
    }
    await appendFile(logPath, `${JSON.stringify(entry)}\n`).catch(() => undefined);
    await store.refreshView(ACTIVITY_DOC);
  }

  return { view, record };
}
