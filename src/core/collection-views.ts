import { isCapabilityActor, matchesAccessRule, type AccessRule } from "./access.ts";
import { isRecord, VALID_DOC_NAME } from "./json-patch.ts";
import { matchesWhere } from "./rules-checks.ts";
import type { CollectionSchema, DocumentSchemas, FieldSchema, WhereFilter } from "./schema-types.ts";
import type { ViewContext, ViewDefinition } from "./store.ts";

export interface CollectionViewSort {
  field: string;
  direction?: "asc" | "desc";
}

export interface CollectionViewRollup {
  op: "count" | "sum";
  /** Required when `op === "sum"`. */
  field?: string;
  /** Optional filter applied to visible matched items before aggregating. */
  where?: WhereFilter;
}

export interface CollectionViewDefinition {
  name: string;
  /** Source document name. */
  from: string;
  /** Collection field name on the source document (e.g. `"orders"`, `"supplies"`). */
  collection: string;
  /** Static filter applied after per-row access checks. */
  where?: WhereFilter;
  /** Map of query param name -> item field name for exact-match filtering (e.g. `{ status: "status" }`). */
  filterParams?: Record<string, string>;
  /** Item field names searched case-insensitively via `?q=`. */
  searchFields?: string[];
  /** Sort specification (single or multi-field). Ties break stably on item key/index. */
  sortBy?: CollectionViewSort | CollectionViewSort[];
  /** Optional pagination via `?page=` and `?limit=`. */
  paginate?: { defaultLimit: number; maxLimit?: number };
  /** Output key for the items array (default `"items"`). */
  itemsField?: string;
  /** Key name injected onto keyed rows when absent (default `"id"`, or `false` to omit). */
  idField?: string | false;
  /** Named rollups computed across all visible matched rows before pagination. */
  rollups?: Record<string, CollectionViewRollup>;
  /** Optional explicit read policy (defaults to source document schema's `read`). */
  read?: AccessRule;
  /** Optional explicit capability flag (defaults to `Boolean(sourceCol.capabilityField)`). */
  capability?: boolean;
}

interface RawRow {
  key: string;
  index: number;
  item: Record<string, unknown>;
}

function roundNumber(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function normalizeSorts(sortBy: CollectionViewDefinition["sortBy"]): CollectionViewSort[] {
  if (!sortBy) return [];
  return Array.isArray(sortBy) ? sortBy : [sortBy];
}

function matchesParamValue(
  rawItemVal: unknown,
  rawParam: string,
  fieldSchema: FieldSchema | undefined,
): boolean {
  const type = fieldSchema?.type;
  if (type === "number" || (type === undefined && typeof rawItemVal === "number")) {
    const parsed = Number(rawParam);
    return Number.isFinite(parsed) && rawItemVal === parsed;
  }
  if (type === "boolean" || (type === undefined && typeof rawItemVal === "boolean")) {
    if (rawParam !== "true" && rawParam !== "false") return false;
    return rawItemVal === (rawParam === "true");
  }
  return rawItemVal !== undefined && rawItemVal !== null && String(rawItemVal) === rawParam;
}

function readRowField(row: RawRow, field: string, idField: string | false): unknown {
  if (field in row.item) return row.item[field];
  if (idField !== false && field === idField) return row.key;
  return undefined;
}

function compareValues(a: unknown, b: unknown): number {
  const aMissing = a === undefined || a === null;
  const bMissing = b === undefined || b === null;
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a).localeCompare(String(b));
}

function parsePositiveInt(raw: string | null, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

function assertFieldExists(
  viewName: string,
  col: CollectionSchema,
  field: string,
  context: string,
  idField: string | false,
): void {
  if (field in col.fields) return;
  if (col.kind === "keyed" && idField !== false && field === idField) return;
  throw new Error(
    `Collection view "${viewName}": ${context} references unknown field "${field}"`,
  );
}

/**
 * Boot-time self-check for declarative collection views. Catches typos in source doc/collection
 * names, field references, sum rollup types, pagination bounds, and output key collisions.
 */
export function validateCollectionViews(
  views: CollectionViewDefinition[],
  schemas?: DocumentSchemas,
): void {
  const seen = new Set<string>();
  for (const def of views) {
    if (!VALID_DOC_NAME.test(def.name)) {
      throw new Error(`Collection view has invalid name "${def.name}"`);
    }
    if (seen.has(def.name)) {
      throw new Error(`Collection view "${def.name}" is declared more than once`);
    }
    seen.add(def.name);

    if (!VALID_DOC_NAME.test(def.from)) {
      throw new Error(`Collection view "${def.name}" has invalid source doc "${def.from}"`);
    }
    if (!def.collection || !def.collection.trim()) {
      throw new Error(`Collection view "${def.name}" must specify a collection name`);
    }

    const itemsField = def.itemsField ?? "items";
    const idField = def.idField === undefined ? "id" : def.idField;

    if (def.paginate) {
      if (!Number.isInteger(def.paginate.defaultLimit) || def.paginate.defaultLimit < 1) {
        throw new Error(`Collection view "${def.name}": paginate.defaultLimit must be a positive integer`);
      }
      if (
        def.paginate.maxLimit !== undefined &&
        (!Number.isInteger(def.paginate.maxLimit) || def.paginate.maxLimit < def.paginate.defaultLimit)
      ) {
        throw new Error(`Collection view "${def.name}": paginate.maxLimit must be >= defaultLimit`);
      }
    }

    const reserved = new Set<string>([itemsField, "total"]);
    if (def.searchFields?.length) reserved.add("q");
    if (def.paginate) {
      reserved.add("page");
      reserved.add("limit");
      reserved.add("totalPages");
    }

    const sourceSchema = schemas?.[def.from];
    if (schemas && !sourceSchema) {
      throw new Error(`Collection view "${def.name}": unknown source document "${def.from}"`);
    }
    const sourceCol = sourceSchema?.collections?.[def.collection];
    if (sourceSchema && !sourceCol) {
      throw new Error(
        `Collection view "${def.name}": unknown collection "${def.collection}" on "${def.from}"`,
      );
    }

    if (sourceCol) {
      if (def.where) {
        for (const field of Object.keys(def.where)) {
          assertFieldExists(def.name, sourceCol, field, "where", idField);
        }
      }
      for (const [param, field] of Object.entries(def.filterParams ?? {})) {
        assertFieldExists(def.name, sourceCol, field, `filterParams["${param}"]`, idField);
      }
      for (const field of def.searchFields ?? []) {
        assertFieldExists(def.name, sourceCol, field, "searchFields", idField);
      }
      for (const sort of normalizeSorts(def.sortBy)) {
        assertFieldExists(def.name, sourceCol, sort.field, "sortBy", idField);
      }
    }

    for (const [rollupName, rollup] of Object.entries(def.rollups ?? {})) {
      if (reserved.has(rollupName)) {
        throw new Error(
          `Collection view "${def.name}": rollup "${rollupName}" collides with reserved field "${rollupName}"`,
        );
      }
      if (rollup.op === "sum") {
        if (!rollup.field) {
          throw new Error(`Collection view "${def.name}": sum rollup "${rollupName}" requires a field`);
        }
        if (sourceCol) {
          const fieldDef = sourceCol.fields[rollup.field];
          if (!fieldDef) {
            throw new Error(
              `Collection view "${def.name}": sum rollup "${rollupName}" references unknown field "${rollup.field}"`,
            );
          }
          if (fieldDef.type !== "number") {
            throw new Error(
              `Collection view "${def.name}": sum rollup "${rollupName}" field "${rollup.field}" must be type "number"`,
            );
          }
        }
      }
      if (sourceCol && rollup.where) {
        for (const field of Object.keys(rollup.where)) {
          assertFieldExists(def.name, sourceCol, field, `rollups["${rollupName}"].where`, idField);
        }
      }
    }
  }
}

/**
 * Compiles a declarative collection view into a `ViewDefinition` that automatically
 * inherits source `read`, `readItem`, and `capabilityField` access rules.
 */
export function createCollectionView(
  def: CollectionViewDefinition,
  schemas?: DocumentSchemas,
): ViewDefinition {
  const sourceSchema = schemas?.[def.from];
  const sourceCol = sourceSchema?.collections?.[def.collection];
  const itemsField = def.itemsField ?? "items";
  const idField = def.idField === undefined ? "id" : def.idField;
  const sorts = normalizeSorts(def.sortBy);
  const filterEntries = Object.entries(def.filterParams ?? {});
  const searchFields = def.searchFields ?? [];
  const rollupEntries = Object.entries(def.rollups ?? {});

  const inheritedRead = def.read ?? sourceSchema?.read;
  const inheritedCapability = def.capability ?? Boolean(sourceCol?.capabilityField);
  const viewerScoped = Boolean(sourceCol?.readItem || sourceCol?.capabilityField || inheritedCapability);
  const queryParams = [
    ...Object.keys(def.filterParams ?? {}),
    ...(searchFields.length > 0 ? ["q"] : []),
    ...(def.paginate ? ["page", "limit"] : []),
  ];
  const parameterized = queryParams.length > 0;

  return {
    name: def.name,
    deps: [def.from],
    read: inheritedRead,
    capability: inheritedCapability,
    viewerScoped,
    parameterized,
    ...(queryParams.length > 0 ? { queryParams } : {}),
    compute(docs: Record<string, unknown>, params: URLSearchParams, ctx?: ViewContext): unknown {
      const sourceDoc = docs[def.from];
      const rawCol = isRecord(sourceDoc) ? sourceDoc[def.collection] : undefined;
      const isArray = Array.isArray(rawCol);

      const rows: RawRow[] = [];
      if (isArray) {
        for (let i = 0; i < rawCol.length; i++) {
          const item = rawCol[i];
          if (isRecord(item)) rows.push({ key: String(i), index: i, item });
        }
      } else if (isRecord(rawCol)) {
        let i = 0;
        for (const [key, item] of Object.entries(rawCol)) {
          if (isRecord(item)) rows.push({ key, index: i++, item });
        }
      }

      const actor = ctx?.actor ?? null;
      const roles = ctx?.roles;
      const enforceRowAccess = Boolean(ctx?.authEnabled || actor);

      const visible = enforceRowAccess
        ? rows.filter(({ key, item }) => {
            if (isCapabilityActor(actor)) {
              const cap = actor!.capability!;
              if (cap.doc !== def.from || cap.collection !== def.collection) return false;
              if (sourceCol?.readItem) {
                return matchesAccessRule(sourceCol.readItem, actor, {
                  doc: def.from,
                  collection: def.collection,
                  itemId: key,
                  item,
                  roles,
                });
              }
              return cap.itemId === key;
            }
            if (sourceCol?.readItem) {
              return matchesAccessRule(sourceCol.readItem, actor, {
                doc: def.from,
                collection: def.collection,
                itemId: key,
                item,
                roles,
              });
            }
            return true;
          })
        : rows;

      const q = (params.get("q") ?? "").trim();
      const needle = q.toLowerCase();

      const matched = visible.filter((row) => {
        if (def.where && !matchesWhere(def.where, row.item)) return false;
        for (const [paramName, fieldName] of filterEntries) {
          const paramVal = params.get(paramName)?.trim();
          if (!paramVal) continue;
          const fieldVal = readRowField(row, fieldName, idField);
          if (!matchesParamValue(fieldVal, paramVal, sourceCol?.fields[fieldName])) return false;
        }
        if (needle && searchFields.length > 0) {
          const hit = searchFields.some((field) => {
            const val = readRowField(row, field, idField);
            return val !== undefined && val !== null && String(val).toLowerCase().includes(needle);
          });
          if (!hit) return false;
        }
        return true;
      });

      const total = matched.length;
      const rollupValues: Record<string, number> = {};
      for (const [rollupName, rollup] of rollupEntries) {
        const subset = rollup.where
          ? matched.filter((row) => matchesWhere(rollup.where!, row.item))
          : matched;
        if (rollup.op === "count") {
          rollupValues[rollupName] = subset.length;
        } else {
          let sum = 0;
          for (const row of subset) {
            const v = row.item[rollup.field!];
            if (typeof v === "number" && Number.isFinite(v)) sum += v;
          }
          rollupValues[rollupName] = roundNumber(sum);
        }
      }

      const sorted = sorts.length > 0
        ? [...matched].sort((a, b) => {
            for (const sort of sorts) {
              const av = readRowField(a, sort.field, idField);
              const bv = readRowField(b, sort.field, idField);
              const cmp = compareValues(av, bv);
              if (cmp !== 0) return sort.direction === "desc" ? -cmp : cmp;
            }
            return isArray ? a.index - b.index : a.key.localeCompare(b.key);
          })
        : matched;

      let pageRows = sorted;
      let paginationOut: Record<string, number> | undefined;
      if (def.paginate) {
        const maxLimit = def.paginate.maxLimit ?? Math.max(def.paginate.defaultLimit, 100);
        const requestedLimit = parsePositiveInt(params.get("limit"), def.paginate.defaultLimit);
        const limit = Math.min(maxLimit, Math.max(1, requestedLimit));
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const page = Math.min(totalPages, parsePositiveInt(params.get("page"), 1));
        const start = (page - 1) * limit;
        pageRows = sorted.slice(start, start + limit);
        paginationOut = { page, limit, totalPages };
      }

      const items = pageRows.map((row) => {
        if (!isArray && idField !== false && !(idField in row.item)) {
          return { [idField]: row.key, ...row.item };
        }
        return { ...row.item };
      });

      return {
        [itemsField]: items,
        total,
        ...(searchFields.length > 0 ? { q } : {}),
        ...(paginationOut ?? {}),
        ...rollupValues,
      };
    },
  };
}
