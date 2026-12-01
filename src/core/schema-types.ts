import type { AccessRule } from "./access.ts";
import type { JsonPatchOperation } from "./json-patch.ts";

export type FieldType = "string" | "number" | "boolean";
export type PatchOp = JsonPatchOperation["op"];

export type FieldFill =
  | { kind: "initial"; value: string | number | boolean }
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
  /** Optional numeric field stamped with a monotonic counter when this move happens. */
  stampField?: string;
}

export interface EditableWhenRule {
  field: string;
  equals?: string | number | boolean;
  in?: ReadonlyArray<string | number | boolean>;
  message?: string;
}

export interface NumericEffect {
  on: "add" | "move";
  /** For on: "move", match source status(es). */
  from?: string | string[];
  /** For on: "move", match destination status(es). */
  to?: string | string[];
  /** Status field name (defaults to the collection's move field or "status"). */
  statusField?: string;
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
  enum?: ReadonlyArray<string | number | boolean>;
  ops?: PatchOp[];
  write?: AccessRule;
  immutable?: boolean | string;
  editableWhen?: EditableWhenRule;
  fill?: FieldFill;
  fillMessage?: string;
  moves?: MoveRule[];
  invalidMoveMessage?: string;
  description?: string;
}

export interface NestedCollectionSchema {
  fields: Record<string, FieldSchema>;
  required?: boolean;
  minItems?: number;
  maxItems?: number;
  immutable?: boolean | string;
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
   * onto read snapshots. Defaults to true when rules (moves/add/remove/editableWhen/readItem)
   * are declared, false otherwise. Set explicitly to force on or off.
   */
  affordances?: boolean;
}

export type DocumentSchemas = Record<string, DocumentSchema>;
