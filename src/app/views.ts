import {
  isRecord,
  type CollectionViewDefinition,
  type DocumentSchemas,
  type ViewDefinition,
} from "patchwork";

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

export const APP_COLLECTION_VIEWS: CollectionViewDefinition[] = [
  {
    name: "checklist-page",
    from: "checklist",
    collection: "items",
    filterParams: { done: "done" },
    searchFields: ["text"],
    sortBy: { field: "order", direction: "asc" },
    paginate: { defaultLimit: 25, maxLimit: 100 },
    rollups: {
      doneCount: { op: "count", where: { done: true } },
      remainingCount: { op: "count", where: { done: false } },
    },
  },
];

export const APP_VIEWS: ViewDefinition[] = [
  {
    name: "summary",
    deps: ["welcome", "checklist"],
    compute({ welcome, checklist }) {
      const rawItems =
        isRecord(checklist) && isRecord(checklist.items)
          ? Object.values(checklist.items).filter(isRecord)
          : [];
      const done = rawItems.filter((item) => item.done === true).length;
      const total = rawItems.length;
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
