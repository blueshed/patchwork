export {
  isCapabilityActor,
  matchesAccessRule,
  resolveActorRoles,
  resolveCapabilityActor,
  resolveMemberNameFromRolesDoc,
  resolveMemberRoles,
  type AccessContext,
  type AccessRule,
  type CapabilityDocSchema,
  type CapabilityScope,
  type DocPolicies,
  type DocPolicy,
  type RolesSource,
} from "./access.ts";

export { ACTIVITY_DOC, type ActivityEntry } from "./activity.ts";

export {
  attachDocumentAffordances,
  computeItemAffordances,
  schemaUsesAffordances,
  type ItemAffordances,
} from "./affordances.ts";

export {
  authorizeRead,
  authorizeWrite,
  MEMBERS_DOC,
  type Actor,
  type AgentLinkRecord,
  type MemberRecord,
  type MembersDocument,
  type PresenceSnapshot,
  type WriteIntent,
} from "./auth.ts";

export {
  applyPatch,
  decodePointerSegment,
  diffJson,
  encodePointerSegment,
  isJsonPatch,
  isRecord,
  parsePointer,
  VALID_DOC_NAME,
  type JsonPatchOperation,
} from "./json-patch.ts";

export { handleMcpMessage, runStdioBridge, type McpContext } from "./mcp.ts";

export { collectGuardDocs, matchesWhere } from "./rules-checks.ts";
export { collectRuleDocs } from "./rules-effects.ts";
export {
  evaluateSchemaPatch,
  projectDocumentForActor,
  schemaNeedsPerSocketProjection,
  type EvaluatePatchInput,
  type EvaluatePatchResult,
} from "./rules-eval.ts";

export {
  describeSchemasForMcp,
  hasStatefulRules,
  policiesFromSchemas,
  validateDocumentWithSchema,
  validatePatchWithSchema,
  validatorFromSchema,
  type CollectionSchema,
  type DocumentSchema,
  type DocumentSchemas,
  type EditableWhenRule,
  type FieldFill,
  type FieldPredicate,
  type FieldRefRule,
  type FieldRoleRule,
  type FieldSchema,
  type FieldType,
  type MoveRule,
  type NestedCollectionSchema,
  type NumericEffect,
  type PatchOp,
  type RemoveGuard,
  type ScalarValue,
  type WhereFilter,
} from "./schema.ts";

export {
  createAppServer,
  resolveRootToken,
  type AppServerOptions,
} from "./server.ts";

export { escapeHtml, renderDocumentsHtml, renderNotePage } from "./ssr.ts";

export {
  JsonDocumentStore,
  parseDocTarget,
  type DocumentInfo,
  type DocumentValidator,
  type ViewContext,
  type ViewDefinition,
} from "./store.ts";
