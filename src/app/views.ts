import { isRecord } from "../core/json-patch.ts";
import type { DocumentSchemas } from "../core/schema.ts";
import type { ViewDefinition } from "../core/store.ts";

export const APP_SCHEMAS: DocumentSchemas = {
  welcome: {
    description: "Greeting banner and shared toast counter",
    fields: {
      greeting: { type: "string", required: true, nonEmpty: true },
      status: { type: "string" },
      icon: { type: "string" },
      buttonLabel: { type: "string" },
      toastCount: { type: "number", min: 0 },
    },
  },
  checklist: {
    description: "Shared checklist with items keyed by id",
    fields: {
      title: { type: "string", nonEmpty: true },
      icon: { type: "string" },
    },
    collections: {
      items: {
        kind: "keyed",
        description: "Checklist items keyed by stable id",
        fields: {
          text: { type: "string", required: true, nonEmpty: true },
          done: { type: "boolean", required: true },
          order: { type: "number" },
        },
      },
    },
  },
  workspace: {
    description: "Page layout linking cards via doc:// refs",
    collections: {
      cards: {
        kind: "array",
        description: "Ordered card elements on the page",
        fields: {
          tag: { type: "string", required: true, nonEmpty: true },
          ref: { type: "string", required: true, nonEmpty: true },
          dataItemTag: { type: "string" },
          dataItemsTag: { type: "string" },
          dataMembersTag: { type: "string" },
          dataAgentsTag: { type: "string" },
        },
      },
    },
  },
};

interface NormalizedItem {
  id: string;
  text: string;
  done: boolean;
  order: number;
}

function readChecklistItems(checklist: unknown): NormalizedItem[] {
  if (!isRecord(checklist) || !isRecord(checklist.items)) return [];
  return Object.entries(checklist.items)
    .filter(([, value]) => isRecord(value))
    .map(([id, value], idx) => {
      const rec = value as Record<string, unknown>;
      return {
        id,
        text: typeof rec.text === "string" ? rec.text : "",
        done: rec.done === true,
        order: typeof rec.order === "number" ? rec.order : idx + 1,
      };
    })
    .sort((a, b) =>
      a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id),
    );
}

export const APP_VIEWS: ViewDefinition[] = [
  {
    name: "summary",
    deps: ["welcome", "checklist"],
    compute({ welcome, checklist }) {
      const items = readChecklistItems(checklist);
      const done = items.filter((item) => item.done).length;
      const total = items.length;
      const toastCount =
        isRecord(welcome) && typeof welcome.toastCount === "number"
          ? welcome.toastCount
          : 0;
      const title =
        isRecord(welcome) && typeof welcome.greeting === "string"
          ? welcome.greeting
          : "Summary";

      return {
        title,
        done,
        total,
        remaining: total - done,
        allDone: total > 0 && done === total,
        toastCount,
      };
    },
  },
  {
    name: "checklist-page",
    deps: ["checklist"],
    parameterized: true,
    compute({ checklist }, params) {
      const allItems = readChecklistItems(checklist);
      const q = (params.get("q") ?? "").trim().toLowerCase();
      const doneFilter = params.get("done");
      const filtered = allItems.filter((item) => {
        if (doneFilter === "true" && !item.done) return false;
        if (doneFilter === "false" && item.done) return false;
        if (q && !item.text.toLowerCase().includes(q)) return false;
        return true;
      });

      const rawLimit = Number(params.get("limit") ?? 25);
      const limit = Number.isInteger(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), 100)
        : 25;
      const total = filtered.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const rawPage = Number(params.get("page") ?? 1);
      const page = Number.isInteger(rawPage)
        ? Math.min(Math.max(rawPage, 1), totalPages)
        : 1;
      const offset = (page - 1) * limit;

      return {
        page,
        limit,
        total,
        totalPages,
        q,
        items: filtered.slice(offset, offset + limit),
      };
    },
  },
];
