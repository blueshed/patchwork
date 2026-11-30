import { isRecord } from "./json-patch.ts";
import type { ViewDefinition } from "./store.ts";

export const APP_VIEWS: ViewDefinition[] = [
  {
    name: "summary",
    deps: ["welcome", "checklist"],
    compute({ welcome, checklist }) {
      const items =
        isRecord(checklist) && Array.isArray(checklist.items)
          ? checklist.items
          : [];
      const done = items.filter((item) => isRecord(item) && item.done === true).length;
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
];
