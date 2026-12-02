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
  type DocPatchedEventDetail,
  type DocPatchEventDetail,
  type DocRevokedEventDetail,
  type DomSyncClient,
  type DomSyncOptions,
  type SyncTarget,
} from "./dom-sync.ts";

export {
  AVAILABLE_ICONS,
  iconNodeToSvg,
  registerLucideIcons,
  resolveLucideIcon,
} from "./icons.ts";

export { htmlTemplate } from "./template.ts";
