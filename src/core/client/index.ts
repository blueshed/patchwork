export {
  decodePointerSegment,
  encodePointerSegment,
  isJsonPatch,
  isRecord,
  parsePointer,
  type JsonPatchOperation,
} from "../json-patch.ts";

export {
  isReservedAttribute,
  isSafeAttrName,
  parseDocRef,
  resolveItemTag,
  setJsonAttribute,
  toKebabCase,
  type DomElementLike,
} from "./dom-attrs.ts";

export { applyPatchToElement } from "./dom-patch.ts";

export {
  createDomSyncClient,
  observeDomDocuments,
  renderClosedPage,
  type AppToastDetail,
  type DocErrorEventDetail,
  type DocPatchedEventDetail,
  type DocPatchEventDetail,
  type DocRevokedEventDetail,
  type DomSyncClient,
  type DomSyncOptions,
  type SyncState,
  type SyncTarget,
} from "./dom-sync.ts";

export {
  buildAgentMcpConfig,
  emitDocPatch,
  getItemKey,
  readAffordances,
  type ElementAffordances,
} from "./helpers.ts";

export {
  addLucideIcons,
  AVAILABLE_ICONS,
  CORE_ICONS,
  getAvailableIcons,
  iconNodeToSvg,
  registerLucideIcons,
  resolveLucideIcon,
} from "./icons.ts";

export { htmlTemplate } from "./template.ts";
