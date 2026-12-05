import type { AccessContext } from "./access.ts";
import {
  canWrite,
  MAX_AGENT_LINKS,
  type Actor,
  type MembersDocument,
} from "./auth.ts";
import { tryUnsealToken } from "./crypto.ts";

export type MembersVisibility = "all" | "circle";

export interface PresenceSnapshot {
  memberSessions: ReadonlyMap<string, number>;
  agentSessions: ReadonlyMap<string, number>;
}

export interface ProjectMembersOptions {
  /** When set, restricts the visible member directory and online presence count to these IDs. */
  visibleMemberIds?: ReadonlySet<string>;
  /** Optional access context (roles, docs, inviteRule) used to compute truthful `canInvite`. */
  inviteCtx?: AccessContext;
}

/** Counts open live sessions per member and per agent link (never persisted). */
export function collectPresence(actors: Iterable<Actor | null>): PresenceSnapshot {
  const memberSessions = new Map<string, number>();
  const agentSessions = new Map<string, number>();
  for (const actor of actors) {
    if (!actor) continue;
    if (actor.isAgent && actor.agentId) {
      agentSessions.set(actor.agentId, (agentSessions.get(actor.agentId) ?? 0) + 1);
    } else {
      memberSessions.set(actor.memberId, (memberSessions.get(actor.memberId) ?? 0) + 1);
    }
  }
  return { memberSessions, agentSessions };
}

export function mergePresence(...snapshots: PresenceSnapshot[]): PresenceSnapshot {
  const memberSessions = new Map<string, number>();
  const agentSessions = new Map<string, number>();
  for (const snap of snapshots) {
    for (const [k, v] of snap.memberSessions) memberSessions.set(k, (memberSessions.get(k) ?? 0) + v);
    for (const [k, v] of snap.agentSessions) agentSessions.set(k, (agentSessions.get(k) ?? 0) + v);
  }
  return { memberSessions, agentSessions };
}

export function projectMembersForActor(
  doc: MembersDocument,
  actor: Actor,
  rootToken: string,
  sealKey: Buffer,
  presence?: PresenceSnapshot,
  opts?: ProjectMembersOptions,
): Record<string, unknown> {
  const viewer = doc.members.find((m) => m.id === actor.memberId);
  const nameById = new Map(doc.members.map((m) => [m.id, m.name]));
  const visibleIds = opts?.visibleMemberIds;
  const visibleMembers = visibleIds ? doc.members.filter((m) => visibleIds.has(m.id)) : doc.members;

  const members = visibleMembers.map((m) => {
    const isBdfl = m.invitedBy === null;
    const isReadOnly = Boolean(m.readOnlyBy);
    const sessions = presence?.memberSessions.get(m.id) ?? 0;
    const canSeeLink =
      !actor.isAgent &&
      (actor.isBdfl || m.id === actor.memberId || m.invitedBy === actor.memberId);

    let link = "";
    if (canSeeLink && !isBdfl && m.tokenSealed) {
      const unsealed = tryUnsealToken(m.tokenSealed, sealKey);
      if (unsealed) link = `/auth/${unsealed}`;
    }

    const entry: Record<string, unknown> = {
      id: m.id,
      name: m.name,
      isBdfl,
      isSelf: m.id === actor.memberId,
      isReadOnly,
      isOnline: sessions > 0,
      sessions,
      canReplaceLink: canWrite(actor, doc, { kind: "replace-link", targetId: m.id }),
      canSetReadonly:
        !isReadOnly &&
        canWrite(actor, doc, { kind: "set-readonly", targetId: m.id, reason: "x" }),
      canClearReadonly:
        isReadOnly &&
        canWrite(actor, doc, { kind: "clear-readonly", targetId: m.id }),
      canRemove: canWrite(actor, doc, { kind: "remove-member", targetId: m.id, reason: "x" }),
    };

    if (m.invitedBy && (!visibleIds || actor.isBdfl || visibleIds.has(m.invitedBy))) {
      entry.invitedBy = m.invitedBy;
      entry.invitedByName = nameById.get(m.invitedBy) ?? m.invitedBy;
    }
    if (m.readOnlyBy) {
      entry.readOnlyBy = m.readOnlyBy;
      if (!visibleIds || actor.isBdfl || visibleIds.has(m.readOnlyBy)) {
        entry.readOnlyByName = nameById.get(m.readOnlyBy) ?? m.readOnlyBy;
      }
    }
    if (m.readOnlyReason) entry.readOnlyReason = m.readOnlyReason;
    if (link) entry.link = link;
    return entry;
  });

  const visibleAgents = actor.isAgent
    ? []
    : doc.agents
        .filter((a) => actor.isBdfl || a.memberId === actor.memberId)
        .map((a) => {
          const sessions = presence?.agentSessions.get(a.id) ?? 0;
          const unsealed = tryUnsealToken(a.tokenSealed, sealKey);
          return {
            id: a.id,
            memberId: a.memberId,
            ownerName: nameById.get(a.memberId) ?? a.memberId,
            showOwner: actor.isBdfl && a.memberId !== actor.memberId,
            label: a.label,
            isOnline: sessions > 0,
            sessions,
            link: unsealed ? `/auth/${unsealed}` : "",
            canRevoke: canWrite(actor, doc, { kind: "revoke-agent", agentId: a.id }),
          };
        });

  const ownAgentCount = doc.agents.filter((a) => a.memberId === actor.memberId).length;
  const activeCount = visibleMembers.reduce(
    (acc, m) => acc + ((presence?.memberSessions.get(m.id) ?? 0) > 0 ? 1 : 0),
    0,
  );

  return {
    viewerId: actor.memberId,
    activeCount,
    viewerName: viewer?.name ?? actor.memberId,
    viewerIsBdfl: actor.isBdfl,
    viewerIsAgent: actor.isAgent,
    viewerAgentLabel: actor.agentLabel ?? "",
    viewerReadOnly: Boolean(viewer?.readOnlyBy),
    viewerReadOnlyReason: viewer?.readOnlyReason ?? "",
    canInvite: canWrite(actor, doc, { kind: "invite", name: "x" }, opts?.inviteCtx),
    canCreateAgent: canWrite(actor, doc, { kind: "create-agent", label: "x" }),
    ownAgentCount,
    maxAgentLinks: MAX_AGENT_LINKS,
    members,
    agents: visibleAgents,
  };
}
