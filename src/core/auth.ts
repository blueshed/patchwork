import { generateToken, hashesEqual, hashToken, sealToken } from "./crypto.ts";
import { isRecord, type JsonPatchOperation } from "./json-patch.ts";

export {
  AUTH_COOKIE_MAX_AGE,
  AUTH_COOKIE_NAME,
  buildAuthCookie,
  buildClearAuthCookie,
  deriveSealKey,
  extractRequestToken,
  generateToken,
  hashesEqual,
  hashToken,
  parseCookie,
  sealToken,
  unsealToken,
} from "./crypto.ts";
export {
  collectPresence,
  projectMembersForActor,
  type PresenceSnapshot,
} from "./presence.ts";

export const MEMBERS_DOC = "members";
export const MAX_AGENT_LINKS = 10;

export interface MemberRecord {
  id: string;
  name: string;
  invitedBy: string | null;
  readOnlyBy?: string | null;
  readOnlyReason?: string | null;
  tokenHash?: string;
  tokenSealed?: string;
}

export interface AgentLinkRecord {
  id: string;
  memberId: string;
  label: string;
  tokenHash: string;
  tokenSealed: string;
}

export interface MembersDocument {
  members: MemberRecord[];
  agents: AgentLinkRecord[];
  revokedNotes: Record<string, string>;
}

export interface Actor {
  memberId: string;
  isBdfl: boolean;
  isAgent: boolean;
  agentId?: string;
  agentLabel?: string;
  tokenHash: string;
}

export type WriteIntent =
  | { kind: "doc-create"; doc: string }
  | { kind: "doc-patch"; doc: string; patch: JsonPatchOperation[] }
  | { kind: "invite"; name: string }
  | { kind: "set-readonly"; targetId: string; reason: string }
  | { kind: "clear-readonly"; targetId: string }
  | { kind: "remove-member"; targetId: string; reason: string }
  | { kind: "replace-link"; targetId: string }
  | { kind: "create-agent"; label: string }
  | { kind: "revoke-agent"; agentId: string };

export type AccessRule = "all" | "bdfl" | string[];

export interface DocPolicy {
  read?: AccessRule;
  write?: AccessRule;
}

export type DocPolicies = Record<string, DocPolicy>;

export type GroupAction = Exclude<
  WriteIntent,
  { kind: "doc-create" } | { kind: "doc-patch" }
>;

export interface GroupActionResult {
  next: MembersDocument;
  id?: string;
  link?: string;
  revokeSockets?: {
    memberId?: string;
    tokenHash?: string;
    reason: string;
  };
}

function matchesAccessRule(
  rule: AccessRule | undefined,
  memberId: string,
  isBdfl: boolean,
): boolean {
  if (!rule || rule === "all") return true;
  if (rule === "bdfl") return isBdfl;
  return isBdfl || rule.includes(memberId);
}

export function createInitialMembersDoc(): MembersDocument {
  return {
    members: [{ id: "bdfl", name: "BDFL", invitedBy: null }],
    agents: [],
    revokedNotes: {},
  };
}

export function findBdfl(doc: MembersDocument): MemberRecord | undefined {
  return doc.members.find((m) => m.invitedBy === null);
}

export function resolveActor(
  token: string,
  doc: MembersDocument,
  rootToken: string,
): Actor | null {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const rootHash = hashToken(rootToken);

  if (hashesEqual(tokenHash, rootHash)) {
    const bdfl = findBdfl(doc);
    if (!bdfl) return null;
    return { memberId: bdfl.id, isBdfl: true, isAgent: false, tokenHash };
  }

  for (const member of doc.members) {
    if (member.invitedBy !== null && member.tokenHash && hashesEqual(member.tokenHash, tokenHash)) {
      return { memberId: member.id, isBdfl: false, isAgent: false, tokenHash };
    }
  }

  for (const agent of doc.agents) {
    if (hashesEqual(agent.tokenHash, tokenHash)) {
      const owner = doc.members.find((m) => m.id === agent.memberId);
      if (!owner) return null;
      return {
        memberId: owner.id,
        isBdfl: owner.invitedBy === null,
        isAgent: true,
        agentId: agent.id,
        agentLabel: agent.label,
        tokenHash,
      };
    }
  }

  return null;
}

export function authorizeRead(
  actor: Actor | null,
  doc: MembersDocument,
  targetDoc: string,
  policies?: DocPolicies,
): void {
  if (!actor) throw new Error("Authentication required");
  const actingMember = doc.members.find((m) => m.id === actor.memberId);
  if (!actingMember) throw new Error("Member not found");
  const bdfl = findBdfl(doc);
  const actorIsBdfl = bdfl !== undefined && actingMember.id === bdfl.id;
  if (!matchesAccessRule(policies?.[targetDoc]?.read, actingMember.id, actorIsBdfl)) {
    throw new Error(`Read access denied for "${targetDoc}"`);
  }
}

/** Single trust function that EVERY write in the system goes through. */
export function authorizeWrite(
  actor: Actor | null,
  doc: MembersDocument,
  intent: WriteIntent,
  policies?: DocPolicies,
): void {
  if (!actor) throw new Error("Authentication required");
  const actingMember = doc.members.find((m) => m.id === actor.memberId);
  if (!actingMember) throw new Error("Member not found");

  const bdfl = findBdfl(doc);
  const actorIsBdfl = bdfl !== undefined && actingMember.id === bdfl.id;

  if (actingMember.readOnlyBy) {
    throw new Error(
      actingMember.readOnlyReason
        ? `You are read-only: ${actingMember.readOnlyReason}`
        : "You are read-only",
    );
  }

  if (intent.kind === "doc-create" || intent.kind === "doc-patch") {
    if (intent.doc === MEMBERS_DOC) {
      if (actor.isAgent) throw new Error("Agent links cannot change the group");
      throw new Error("Group membership must be updated through member actions");
    }
    if (!matchesAccessRule(policies?.[intent.doc]?.write, actingMember.id, actorIsBdfl)) {
      throw new Error(`Write access denied for "${intent.doc}"`);
    }
    return;
  }

  if (actor.isAgent) throw new Error("Agent links cannot change the group");

  switch (intent.kind) {
    case "invite": {
      if (!intent.name.trim()) throw new Error("Member name is required");
      return;
    }
    case "set-readonly": {
      if (!intent.reason.trim()) throw new Error("A reason is required");
      const target = doc.members.find((m) => m.id === intent.targetId);
      if (!target) throw new Error("Member not found");
      if (target.invitedBy === null) throw new Error("Cannot make the BDFL read-only");
      if (!actorIsBdfl && target.invitedBy !== actingMember.id) {
        throw new Error("You can only make people you invited read-only");
      }
      if (!actorIsBdfl && bdfl && target.readOnlyBy === bdfl.id) {
        throw new Error("Only the BDFL can undo what the BDFL did");
      }
      return;
    }
    case "clear-readonly": {
      const target = doc.members.find((m) => m.id === intent.targetId);
      if (!target) throw new Error("Member not found");
      if (!target.readOnlyBy) throw new Error("Member is not read-only");
      if (bdfl && target.readOnlyBy === bdfl.id && !actorIsBdfl) {
        throw new Error("Only the BDFL can undo what the BDFL did");
      }
      if (!actorIsBdfl && target.invitedBy !== actingMember.id) {
        throw new Error("You can only change read-only status for people you invited");
      }
      return;
    }
    case "remove-member": {
      if (!intent.reason.trim()) throw new Error("A reason is required");
      const target = doc.members.find((m) => m.id === intent.targetId);
      if (!target) throw new Error("Member not found");
      if (target.id === actingMember.id) throw new Error("Nobody can remove themselves");
      if (target.invitedBy === null) throw new Error("Nobody can remove the BDFL");
      if (!actorIsBdfl && target.invitedBy !== actingMember.id) {
        throw new Error("You can only remove people you invited");
      }
      return;
    }
    case "replace-link": {
      const target = doc.members.find((m) => m.id === intent.targetId);
      if (!target) throw new Error("Member not found");
      if (target.invitedBy === null) {
        throw new Error("The BDFL link is ROOT_TOKEN and cannot be replaced here");
      }
      if (!actorIsBdfl && target.id !== actingMember.id && target.invitedBy !== actingMember.id) {
        throw new Error("You can only replace your own link or links of people you invited");
      }
      return;
    }
    case "create-agent": {
      if (!intent.label.trim()) throw new Error("Agent label is required");
      const existingCount = doc.agents.filter((a) => a.memberId === actingMember.id).length;
      if (existingCount >= MAX_AGENT_LINKS) {
        throw new Error(`Maximum of ${MAX_AGENT_LINKS} agent links reached`);
      }
      return;
    }
    case "revoke-agent": {
      const agent = doc.agents.find((a) => a.id === intent.agentId);
      if (!agent) throw new Error("Agent link not found");
      if (!actorIsBdfl && agent.memberId !== actingMember.id) {
        throw new Error("You can only revoke your own agent links");
      }
      return;
    }
  }
}

export function canWrite(actor: Actor | null, doc: MembersDocument, intent: WriteIntent): boolean {
  try {
    authorizeWrite(actor, doc, intent);
    return true;
  } catch {
    return false;
  }
}

export function parseGroupAction(raw: unknown): GroupAction | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") return null;
  switch (raw.kind) {
    case "invite":
      return typeof raw.name === "string" ? { kind: "invite", name: raw.name } : null;
    case "set-readonly":
      return typeof raw.targetId === "string" && typeof raw.reason === "string"
        ? { kind: "set-readonly", targetId: raw.targetId, reason: raw.reason }
        : null;
    case "clear-readonly":
      return typeof raw.targetId === "string" ? { kind: "clear-readonly", targetId: raw.targetId } : null;
    case "remove-member":
      return typeof raw.targetId === "string" && typeof raw.reason === "string"
        ? { kind: "remove-member", targetId: raw.targetId, reason: raw.reason }
        : null;
    case "replace-link":
      return typeof raw.targetId === "string" ? { kind: "replace-link", targetId: raw.targetId } : null;
    case "create-agent":
      return typeof raw.label === "string" ? { kind: "create-agent", label: raw.label } : null;
    case "revoke-agent":
      return typeof raw.agentId === "string" ? { kind: "revoke-agent", agentId: raw.agentId } : null;
    default:
      return null;
  }
}

export function applyGroupAction(
  actor: Actor | null,
  current: MembersDocument,
  action: GroupAction,
  sealKey: Buffer,
): GroupActionResult {
  authorizeWrite(actor, current, action);
  const resolvedActor = actor!;
  const next = structuredClone(current);

  switch (action.kind) {
    case "invite": {
      const id = crypto.randomUUID();
      const token = generateToken();
      next.members.push({
        id,
        name: action.name.trim(),
        invitedBy: resolvedActor.memberId,
        tokenHash: hashToken(token),
        tokenSealed: sealToken(token, sealKey),
      });
      return { next, id, link: `/auth/${token}` };
    }
    case "set-readonly": {
      const target = next.members.find((m) => m.id === action.targetId)!;
      target.readOnlyBy = resolvedActor.memberId;
      target.readOnlyReason = action.reason.trim();
      return { next, id: target.id };
    }
    case "clear-readonly": {
      const target = next.members.find((m) => m.id === action.targetId)!;
      delete target.readOnlyBy;
      delete target.readOnlyReason;
      return { next, id: target.id };
    }
    case "remove-member": {
      const target = next.members.find((m) => m.id === action.targetId)!;
      const reason = action.reason.trim();
      for (const member of next.members) {
        if (member.invitedBy === target.id) member.invitedBy = target.invitedBy;
      }
      next.members = next.members.filter((m) => m.id !== target.id);
      next.agents = next.agents.filter((a) => a.memberId !== target.id);
      if (target.tokenHash) next.revokedNotes[target.tokenHash] = reason;
      return { next, id: target.id, revokeSockets: { memberId: target.id, reason } };
    }
    case "replace-link": {
      const target = next.members.find((m) => m.id === action.targetId)!;
      const oldTokenHash = target.tokenHash;
      const token = generateToken();
      target.tokenHash = hashToken(token);
      target.tokenSealed = sealToken(token, sealKey);
      return {
        next,
        id: target.id,
        link: `/auth/${token}`,
        ...(oldTokenHash
          ? { revokeSockets: { tokenHash: oldTokenHash, reason: "Your sign-in link was replaced." } }
          : {}),
      };
    }
    case "create-agent": {
      const id = crypto.randomUUID();
      const token = generateToken();
      next.agents.push({
        id,
        memberId: resolvedActor.memberId,
        label: action.label.trim(),
        tokenHash: hashToken(token),
        tokenSealed: sealToken(token, sealKey),
      });
      return { next, id, link: `/auth/${token}` };
    }
    case "revoke-agent": {
      const agent = next.agents.find((a) => a.id === action.agentId)!;
      next.agents = next.agents.filter((a) => a.id !== action.agentId);
      return {
        next,
        id: agent.id,
        revokeSockets: { tokenHash: agent.tokenHash, reason: "This agent link was revoked." },
      };
    }
  }
}
