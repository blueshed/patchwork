import { isRecord } from "../core/json-patch.ts";
import type { DocumentValidator, ViewDefinition } from "../core/store.ts";

export const APP_VALIDATORS: Record<string, DocumentValidator> = {
  welcome(data) {
    if (!isRecord(data)) {
      throw new Error("welcome document must be a JSON object");
    }
    if ("greeting" in data && typeof data.greeting !== "string") {
      throw new Error("welcome.greeting must be a string");
    }
    if ("toastCount" in data && typeof data.toastCount !== "number") {
      throw new Error("welcome.toastCount must be a number");
    }
  },
  checklist(data) {
    if (!isRecord(data)) {
      throw new Error("checklist document must be a JSON object");
    }
    if (!Array.isArray(data.items)) {
      throw new Error("checklist.items must be an array");
    }
    for (const item of data.items) {
      if (
        !isRecord(item) ||
        typeof item.id !== "string" ||
        typeof item.text !== "string"
      ) {
        throw new Error(
          "Each checklist item must be an object with string id and text",
        );
      }
    }
  },
};

export const APP_VIEWS: ViewDefinition[] = [
  {
    name: "summary",
    deps: ["welcome", "checklist"],
    compute({ welcome, checklist }) {
      const items =
        isRecord(checklist) && Array.isArray(checklist.items)
          ? checklist.items
          : [];
      const done = items.filter(
        (item) => isRecord(item) && item.done === true,
      ).length;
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
      const allItems =
        isRecord(checklist) && Array.isArray(checklist.items)
          ? checklist.items.filter(isRecord)
          : [];
      const q = (params.get("q") ?? "").trim().toLowerCase();
      const doneFilter = params.get("done");
      const filtered = allItems.filter((item) => {
        if (doneFilter === "true" && item.done !== true) return false;
        if (doneFilter === "false" && item.done === true) return false;
        if (q && !String(item.text ?? "").toLowerCase().includes(q)) {
          return false;
        }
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
