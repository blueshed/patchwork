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
  type ScopedAccessRule,
} from "./access.ts";

export { ACTIVITY_DOC, type ActivityEntry } from "./activity.ts";

export {
  attachDocumentAffordances,
  computeItemAffordances,
  schemaUsesAffordances,
  type ItemAffordances,
} from "./affordances.ts";

export {
  DEFAULT_ATTACHMENT_MAX_BYTES,
  DEFAULT_ATTACHMENT_MIME_TYPES,
  DEFAULT_UPLOAD_TOKEN_TTL_MS,
  type AttachmentMetadata,
  type AttachmentsOptions,
} from "./attachments.ts";

export {
  authorizeRead,
  authorizeWrite,
  DEFAULT_REVOKED_NOTE_TTL_MS,
  MAX_REVOKED_NOTES,
  MEMBERS_DOC,
  pruneRevokedNotes,
  resolveSealKey,
  tryUnsealToken,
  type Actor,
  type AgentLinkRecord,
  type MemberRecord,
  type MembersDocument,
  type MembersVisibility,
  type PresenceSnapshot,
  type ProjectMembersOptions,
  type WriteIntent,
} from "./auth.ts";

export {
  createCollectionView,
  validateCollectionViews,
  type CollectionViewDefinition,
  type CollectionViewRollup,
  type CollectionViewSort,
} from "./collection-views.ts";

export type {
  BatchPatchEntry,
  BatchPatchOptions,
  BatchPatchResultItem,
  PatchDocumentOptions,
} from "./doc-access.ts";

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
export {
  normalizeMcpEndpoint,
  parseMcpCliArgs,
  runMcpCli,
  runMcpDoctor,
  type DoctorReport,
  type ParsedMcpCliArgs,
} from "./mcp-cli.ts";
export {
  loadMarkdownSkill,
  type McpExtContext,
  type McpExtensionOptions,
  type McpPromptArgument,
  type McpPromptDefinition,
  type McpToolDefinition,
} from "./mcp-ext.ts";

export {
  assertProductionAuthConfig,
  createShellLoader,
  drainServer,
  installGracefulShutdown,
  type GracefulShutdownOptions,
  type HtmlShellSource,
  type ShellLoader,
} from "./ops.ts";

export {
  DEFAULT_HTML_CSP,
  isSameOrigin,
  isSecureRequest,
  resolveClientIp,
  resolveEffectiveOrigin,
  resolvePublicOrigin,
  resolveTrustProxy,
  type ProxyConfig,
} from "./proxy.ts";

export { createRateLimiter, DEFAULT_MAX_RATE_LIMIT_ENTRIES, type RateLimiter } from "./rate-limit.ts";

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
  policiesFromSchemas,
  validateDocumentWithSchema,
  validateSchemas,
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
  collectAllScopeRules,
  collectSchemaScopeRules,
  computeVisibleCircleMemberIds,
  extractScopeRules,
  matchesScopedRule,
  ruleUsesScope,
} from "./scope.ts";

export {
  createAppServer,
  resolveRootToken,
  type AppServerOptions,
  type CustomRouteContext,
  type CustomRouteHandler,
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
