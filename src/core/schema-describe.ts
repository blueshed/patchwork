import type { AccessRule } from "./access.ts";
import { ruleUsesScope } from "./scope.ts";
import type {
  CollectionSchema,
  DocumentSchemas,
  EditableWhenRule,
  FieldFill,
  FieldPredicate,
  FieldSchema,
  NumericEffect,
  WhereFilter,
} from "./schema-types.ts";

function formatRule(rule: AccessRule): string {
  if (typeof rule === "string") return rule;
  if (Array.isArray(rule)) return rule.join("|");
  if ("role" in rule) return `role:${rule.role}${rule.humanOnly ? "(human)" : ""}`;
  if ("party" in rule) return `party:${rule.party}${rule.humanOnly ? "(human)" : ""}`;
  if ("scope" in rule) {
    const s = rule.scope;
    const roles = s.roles?.length ? `:${s.roles.join("|")}` : "";
    const human = s.humanOnly ? "(human)" : "";
    return `scope:${s.doc}/${s.collection}(${s.itemField ?? s.scopeField}->${s.scopeField}${roles})${human}`;
  }
  if ("any" in rule) return rule.any.map(formatRule).join("|");
  if ("all" in rule) return rule.all.map(formatRule).join("&");
  return "restricted";
}

function formatPredicate(pred: FieldPredicate): string {
  if (Array.isArray(pred)) return pred.join("|");
  if (typeof pred === "object" && pred !== null && "present" in pred) {
    return pred.present ? "!=empty" : "=empty";
  }
  if (typeof pred === "object" && pred !== null && "not" in pred) {
    const inner = Array.isArray(pred.not) ? pred.not.join("|") : String(pred.not);
    return `!=${inner}`;
  }
  return `=${String(pred)}`;
}

function formatWhere(where: WhereFilter): string {
  return Object.entries(where)
    .map(([k, v]) => `${k}${formatPredicate(v)}`)
    .join("&");
}

function formatEditableWhen(rule: EditableWhenRule): string {
  if ("where" in rule) return formatWhere(rule.where);
  if (rule.equals !== undefined) return `${rule.field}=${String(rule.equals)}`;
  if (rule.in) return `${rule.field}=${rule.in.join("|")}`;
  return rule.field;
}

function formatFill(fill: FieldFill): string {
  switch (fill.kind) {
    case "initial": return `initial(${String(fill.value)})`;
    case "sequence": return "sequence";
    case "secret": return "secret";
    case "actor": return "actor";
    case "copy": return `copy(${fill.fromDoc}/${fill.fromCollection}.${fill.fromField})`;
    case "sum": return `sum(${fill.arrayField}.${fill.itemField})`;
    case "product": return `product(${fill.leftField}*${fill.rightField})`;
  }
}

function formatFieldTags(f: FieldSchema): string {
  const tags: string[] = [];
  if (f.immutable) tags.push("immutable");
  if (f.ref) {
    const w = f.ref.where ? ` where ${formatWhere(f.ref.where)}` : "";
    const sf = f.ref.sameField
      ? ` same:${Array.isArray(f.ref.sameField) ? f.ref.sameField.join(",") : f.ref.sameField}`
      : "";
    const mf = f.ref.matchFields
      ? ` match:${Object.entries(f.ref.matchFields).map(([k, v]) => `${k}=${v}`).join(",")}`
      : "";
    tags.push(`ref:${f.ref.doc}/${f.ref.collection}${w}${sf}${mf}`);
  }
  if (f.hasRole) {
    const role = typeof f.hasRole === "string" ? f.hasRole : f.hasRole.role;
    tags.push(`hasRole:${role}`);
  }
  if (f.editableWhen) tags.push(`editableWhen:${formatEditableWhen(f.editableWhen)}`);
  if (f.moves?.length) {
    const moves = f.moves.map((m) => {
      const from = Array.isArray(m.from) ? m.from.join("|") : m.from;
      const w = m.where ? ` where ${formatWhere(m.where)}` : "";
      const sa = m.stampActor ? ` stampActor:${m.stampActor}` : "";
      return `${from}->${m.to}(${formatRule(m.by)}${w}${sa})`;
    });
    tags.push(`moves:${moves.join(",")}`);
  }
  return tags.length > 0 ? `[${tags.join("; ")}]` : "";
}

function formatEffect(eff: NumericEffect): string {
  const trigger =
    eff.on === "move"
      ? `move(${Array.isArray(eff.from) ? eff.from.join("|") : (eff.from ?? "*")}->${Array.isArray(eff.to) ? eff.to.join("|") : (eff.to ?? "*")})`
      : eff.where
        ? `${eff.on}(${formatWhere(eff.where)})`
        : eff.on;
  const delta =
    typeof eff.delta === "number"
      ? `${eff.delta >= 0 ? "+" : ""}${eff.delta}`
      : `${eff.delta.sign === -1 ? "-" : "+"}${eff.delta.field}`;
  const bounds: string[] = [];
  if (eff.min !== undefined) bounds.push(`min:${eff.min}`);
  if (eff.max !== undefined) bounds.push(`max:${eff.max}`);
  const bStr = bounds.length > 0 ? ` ${bounds.join(",")}` : "";
  return `${trigger}->${eff.targetDoc}.${eff.targetField}(${delta}${bStr})`;
}

function describeCollection(name: string, c: CollectionSchema): string {
  const itemFields: string[] = [];
  const serverFilled: string[] = [];

  for (const [k, f] of Object.entries(c.fields)) {
    if (f.fill) {
      const extra = f.moves?.length ? ` ${formatFieldTags(f)}` : "";
      serverFilled.push(`${k}=${formatFill(f.fill)}${extra}`);
    } else {
      const base = `${k}:${f.enum ? f.enum.join("|") : f.type}`;
      const tags = formatFieldTags(f);
      itemFields.push(tags ? `${base}${tags}` : base);
    }
  }

  for (const [nk, n] of Object.entries(c.nested ?? {})) {
    const nf = Object.entries(n.fields)
      .filter(([, f]) => !f.fill)
      .map(([k, f]) => {
        const base = `${k}:${f.type}`;
        const tags = formatFieldTags(f);
        return tags ? `${base}${tags}` : base;
      })
      .join(", ");
    const nTags: string[] = [];
    if (n.immutable) nTags.push("immutable");
    if (n.editableWhen) nTags.push(`editableWhen:${formatEditableWhen(n.editableWhen)}`);
    const tagStr = nTags.length ? `[${nTags.join("; ")}]` : "";
    itemFields.push(`${nk}:[{ ${nf} }]${tagStr}`);
  }

  const seg = c.kind === "keyed" ? "<id>" : "<index>";
  const notes: string[] = [];
  if (serverFilled.length > 0) notes.push(`server-filled: ${serverFilled.join(", ")}`);
  if (c.readItem && ruleUsesScope(c.readItem)) notes.push(`readItem: ${formatRule(c.readItem)}`);
  if (c.removableWhen) notes.push(`removableWhen: ${formatEditableWhen(c.removableWhen)}`);
  if (c.preventRemoveWhen?.length) {
    notes.push(`preventRemoveWhen: ${c.preventRemoveWhen.map((g) => `${g.doc}/${g.collection}`).join(", ")}`);
  }
  if (c.effects?.length) {
    notes.push(`effects: ${c.effects.map(formatEffect).join(", ")}`);
  }
  const suffix = notes.length > 0 ? ` (${notes.join("; ")})` : "";
  return `/${name}/${seg} { ${itemFields.join(", ")} }${suffix}`;
}

export function describeSchemasForMcp(
  schemas: DocumentSchemas,
  allowedDocs?: ReadonlySet<string>,
): string {
  const entries = Object.entries(schemas).filter(([docName]) => !allowedDocs || allowedDocs.has(docName));
  if (entries.length === 0) return "";

  const lines: string[] = ["Declared documents and editable paths:"];
  for (const [docName, schema] of entries) {
    const parts: string[] = [];
    for (const [name, f] of Object.entries(schema.fields ?? {})) {
      const base = `/${name} (${f.type}${f.required ? ", required" : ""})`;
      const tags = f.fill ? `[server-filled:${formatFill(f.fill)}]` : formatFieldTags(f);
      parts.push(tags ? `${base} ${tags}` : base);
    }
    for (const [name, c] of Object.entries(schema.collections ?? {})) {
      parts.push(describeCollection(name, c));
    }
    const desc = schema.description ? ` — ${schema.description}` : "";
    lines.push(`- ${docName}${desc}: ${parts.join("; ")}`);
  }
  return lines.join("\n");
}

export const MCP_GUIDE_URI = "patchwork://guide";
export const MCP_GUIDE_PROMPT = "patchwork-guide";

export const MCP_INSTRUCTIONS = [
  "You are connected to a live Patchwork multiplayer JSON document server.",
  "1. Start with list_documents or read patchwork://guide to inspect accessible documents, read-only views, current revisions (rev), and schema rules.",
  "2. Read a document with get_document (or doc://<name>) before editing. Query parameterized views with ?param=value (see resources/templates/list).",
  "3. Edit writable documents using patch_document with RFC 6902 JSON Patch operations. Pass expectedRev to prevent clobbering concurrent edits, and dryRun: true to preview schema fills/effects without saving.",
  "4. Never send server-filled fields (sequence, secret, actor, copy, product, sum) and respect projected item affordances (allowedMoves, canRemove, editableFields).",
  "5. Subscribe to live updates via resources/subscribe on doc://<name> while holding an open GET /mcp SSE stream (Mcp-Session-Id).",
].join("\n");

export interface GuideDocSummary {
  name: string;
  kind: "document" | "view";
  deps?: string[];
  parameterized?: boolean;
  queryParams?: string[];
}

export function buildMcpGuide(
  docs: GuideDocSummary[],
  schemas?: DocumentSchemas,
): string {
  const lines: string[] = [
    "# Patchwork Live App Guide",
    "",
    MCP_INSTRUCTIONS,
    "",
    "## Accessible Documents & Views",
  ];
  if (docs.length === 0) {
    lines.push("- (No readable documents for this caller)");
  } else {
    for (const d of docs) {
      if (d.kind === "view") {
        const params = d.parameterized && d.queryParams?.length ? ` (query params: ${d.queryParams.join(", ")})` : "";
        const deps = d.deps?.length ? ` — derived from ${d.deps.join(", ")}` : "";
        lines.push(`- \`doc://${d.name}\` [read-only view]${params}${deps}`);
      } else {
        lines.push(`- \`doc://${d.name}\` [writable JSON document]`);
      }
    }
  }
  if (schemas) {
    const allowed = new Set(docs.map((d) => d.name));
    const described = describeSchemasForMcp(schemas, allowed);
    if (described) {
      lines.push("", "## Schema & Rule Details", described);
    }
  }
  return lines.join("\n");
}
