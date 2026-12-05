import type { AccessRule } from "./access.ts";
import type { JsonPatchOperation } from "./json-patch.ts";

export type FieldType = "string" | "number" | "boolean";
export type PatchOp = JsonPatchOperation["op"];
export type ScalarValue = string | number | boolean;

export type FieldPredicate =
  | ScalarValue
  | ReadonlyArray<ScalarValue>
  | { not: ScalarValue | ReadonlyArray<ScalarValue> }
  | { present: boolean };

export type WhereFilter = Record<string, FieldPredicate>;

export type FieldFill =
  | { kind: "initial"; value: ScalarValue }
  | { kind: "sequence"; start?: number }
  | { kind: "secret" }
  | { kind: "actor" }
  | {
      kind: "copy";
      fromDoc: string;
      fromCollection: string;
      keyField: string;
      fromField: string;
      missingMessage?: string;
    }
  | { kind: "sum"; arrayField: string; itemField: string }
  | { kind: "product"; leftField: string; rightField: string };

export interface MoveRule {
  from: string | string[];
  to: string;
  by: AccessRule;
  /** Optional item precondition (evaluated on post-patch item) required for this move. */
  where?: WhereFilter;
  /** Refusal message when `where` is not satisfied. */
  whereMessage?: string;
  /** Cross-document guards that block this move while matching records exist elsewhere. */
  preventWhen?: RemoveGuard[];
  /** Optional numeric field stamped with a monotonic counter when this move happens. */
  stampField?: string;
  /** Optional string field stamped server-side with the acting member's ID when this move happens. */
  stampActor?: string;
}

export type EditableWhenRule =
  | {
      where: WhereFilter;
      message?: string;
    }
  | {
      field: string;
      equals?: ScalarValue;
      in?: ReadonlyArray<ScalarValue>;
      message?: string;
    };

export interface FieldRefRule {
  /** Target document name (e.g. "menu"). */
  doc: string;
  /** Target keyed collection name (e.g. "items"). */
  collection: string;
  /** Optional predicate the referenced target item must satisfy (e.g. `{ status: "active" }`). */
  where?: WhereFilter;
  /** Require source item (or parent item for nested rows) and referenced target item to share equal value(s) on these field(s), e.g. `"bookId"`. */
  sameField?: string | string[];
  /** Require source item field (`key`) to match referenced target item field (`value`, or `"$id"`). */
  matchFields?: Record<string, string>;
  /** Refusal template when target is missing; supports `{value}`, `{field}`, `{doc}`, `{collection}`. */
  missingMessage?: string;
  /** Refusal template when target fails `where` or `sameField`/`matchFields`; supports `{value}`, `{field}`, `{id}`, and target scalar fields. */
  message?: string;
}

export interface FieldRoleRule {
  /** Role name the referenced member id must hold in `rolesSource` (e.g. "supplier"). */
  role: string;
  /** Refusal template supporting `{value}`, `{name}`, `{role}`, `{field}`. */
  message?: string;
}

export interface RemoveGuard {
  /** Referencing document name (e.g. "orders" or "supplies"). */
  doc: string;
  /** Referencing collection name (e.g. "items"). */
  collection: string;
  /** Optional nested array field inside each referencing item (e.g. "lines"). */
  forEach?: string;
  /** Optional field on the referencing item (or nested row) holding the key of this item. Omit to match any item satisfying `where`. */
  keyField?: string;
  /** Optional predicate on the referencing outer item (e.g. `{ status: ["open", "making", "ready"] }`). */
  where?: WhereFilter;
  /** Refusal template supporting `{id}`, `{count}`, and scalar fields on the item being guarded. */
  message?: string;
}

export interface NumericEffect {
  on: "add" | "move" | "remove";
  /** For on: "move", match source status(es). */
  from?: string | string[];
  /** For on: "move", match destination status(es). */
  to?: string | string[];
  /** Status field name (defaults to the collection's move field or "status"). */
  statusField?: string;
  /** Optional predicate the triggering item must satisfy for this effect to run. */
  where?: WhereFilter;
  /** Optional nested array field to iterate (e.g. "lines"). */
  forEach?: string;
  targetDoc: string;
  targetCollection: string;
  /** Field on the item (or nested line) holding the target item id. */
  keyField: string;
  /** Numeric field on the target item to increment/decrement. */
  targetField: string;
  /** Constant delta or field-derived delta with sign (default +1). */
  delta: number | { field: string; sign?: 1 | -1 };
  min?: number;
  max?: number;
  missingMessage?: string;
  /** Error template supporting {current}, {need}, {next}, {delta}, {id}, and target item fields. */
  message?: string;
}

export interface FieldSchema {
  type: FieldType;
  required?: boolean;
  nonEmpty?: boolean;
  integer?: boolean;
  min?: number;
  max?: number;
  enum?: ReadonlyArray<ScalarValue>;
  ops?: PatchOp[];
  read?: AccessRule;
  write?: AccessRule;
  immutable?: boolean | string;
  editableWhen?: EditableWhenRule;
  fill?: FieldFill;
  fillMessage?: string;
  moves?: MoveRule[];
  invalidMoveMessage?: string;
  /** Requires this string value to exist in another document's keyed collection (and optionally match `where` / `sameField` / `matchFields`). */
  ref?: FieldRefRule;
  /** Requires this string value to be a member id currently holding the given role in `rolesSource`. */
  hasRole?: string | FieldRoleRule;
  description?: string;
}

export interface NestedCollectionSchema {
  fields: Record<string, FieldSchema>;
  required?: boolean;
  minItems?: number;
  maxItems?: number;
  immutable?: boolean | string;
  /** Conditional editing gate evaluated against the parent item (e.g. lock splits once inked). */
  editableWhen?: EditableWhenRule;
  description?: string;
}

export interface CollectionSchema {
  kind: "array" | "keyed";
  fields: Record<string, FieldSchema>;
  nested?: Record<string, NestedCollectionSchema>;
  allowAdd?: boolean;
  allowRemove?: boolean;
  allowMove?: boolean;
  add?: AccessRule;
  remove?: AccessRule;
  /** Conditional delete gate evaluated against the item being removed (e.g. only draft/pencil items). */
  removableWhen?: EditableWhenRule;
  /** Refuses removing an item while matching items in another collection still reference it. */
  preventRemoveWhen?: RemoveGuard[];
  readItem?: AccessRule;
  /** Secret field on keyed items that grants capability ("holder") access to that single item. */
  capabilityField?: string;
  write?: AccessRule;
  effects?: NumericEffect[];
  description?: string;
}

export interface DocumentSchema {
  description?: string;
  read?: AccessRule;
  write?: AccessRule;
  fields?: Record<string, FieldSchema>;
  collections?: Record<string, CollectionSchema>;
  /**
   * Project viewer-specific UI affordances (allowedMoves, canRemove, editableFields, canAdd*)
   * onto read snapshots. Defaults to true when rules (moves/add/remove/editableWhen/removableWhen/readItem/preventRemoveWhen)
   * are declared, false otherwise. Set explicitly to force on or off.
   */
  affordances?: boolean;
}

export type DocumentSchemas = Record<string, DocumentSchema>;
