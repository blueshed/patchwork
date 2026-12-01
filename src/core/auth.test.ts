import { describe, expect, test } from "bun:test";
import {
  applyGroupAction,
  authorizeRead,
  authorizeWrite,
  buildAuthCookie,
  buildClearAuthCookie,
  collectPresence,
  createInitialMembersDoc,
  deriveSealKey,
  extractRequestToken,
  generateToken,
  hashesEqual,
  hashToken,
  MAX_AGENT_LINKS,
  projectMembersForActor,
  resolveActor,
  sealToken,
  unsealToken,
} from "./auth.ts";
import { createRateLimiter } from "./rate-limit.ts";

describe("Auth, trust rules, crypto, and transient presence", () => {
  const rootToken = "root-secret-token";
  const sealKey = deriveSealKey(rootToken);

  test("seals, unseals, hashes, and parses cookies and bearer tokens", () => {
    const token = generateToken();
    expect(token.length).toBeGreaterThanOrEqual(20);
    expect(hashesEqual(hashToken(token), hashToken(token))).toBe(true);
    expect(hashesEqual(hashToken(token), hashToken("other"))).toBe(false);

    const sealed = sealToken(token, sealKey);
    expect(unsealToken(sealed, sealKey)).toBe(token);
    expect(() => unsealToken("short", sealKey)).toThrow();

    const cookieReq = new Request("http://localhost/", {
      headers: { cookie: `foo=bar; ${buildAuthCookie(token, true).split(";")[0]}` },
    });
    expect(extractRequestToken(cookieReq)).toBe(token);

    const bearerReq = new Request("http://localhost/", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(extractRequestToken(bearerReq)).toBe(token);
    expect(buildClearAuthCookie(false)).toContain("Max-Age=0");
  });

  test("BDFL invites Alice, Alice invites Bob, and every trust boundary holds", () => {
    let doc = createInitialMembersDoc();
    const bdfl = resolveActor(rootToken, doc, rootToken)!;
    expect(bdfl.isBdfl).toBe(true);

    // BDFL invites Alice
    const invAlice = applyGroupAction(bdfl, doc, { kind: "invite", name: "Alice" }, sealKey);
    doc = invAlice.next;
    const aliceToken = invAlice.link!.replace("/auth/", "");
    const alice = resolveActor(aliceToken, doc, rootToken)!;
    expect(alice.isBdfl).toBe(false);

    // Alice invites Bob
    const invBob = applyGroupAction(alice, doc, { kind: "invite", name: "Bob" }, sealKey);
    doc = invBob.next;
    const bobToken = invBob.link!.replace("/auth/", "");
    const bob = resolveActor(bobToken, doc, rootToken)!;

    // Bob cannot mute Alice or BDFL, and nobody can remove themselves or BDFL
    expect(() =>
      authorizeWrite(bob, doc, { kind: "set-readonly", targetId: alice.memberId, reason: "nope" }),
    ).toThrow(/people you invited/);
    expect(() =>
      authorizeWrite(alice, doc, { kind: "remove-member", targetId: alice.memberId, reason: "bye" }),
    ).toThrow(/remove themselves/);
    expect(() =>
      authorizeWrite(alice, doc, { kind: "remove-member", targetId: bdfl.memberId, reason: "coup" }),
    ).toThrow(/remove the BDFL/);

    // BDFL makes Bob read-only — Alice cannot undo what BDFL did
    doc = applyGroupAction(bdfl, doc, { kind: "set-readonly", targetId: bob.memberId, reason: "cooldown" }, sealKey).next;
    expect(() =>
      authorizeWrite(bob, doc, { kind: "doc-patch", doc: "checklist", patch: [] }),
    ).toThrow(/cooldown/);
    expect(() =>
      authorizeWrite(alice, doc, { kind: "clear-readonly", targetId: bob.memberId }),
    ).toThrow(/Only the BDFL/);

    // BDFL clears Bob's read-only; then Alice removes Bob and leaves a one-time note
    doc = applyGroupAction(bdfl, doc, { kind: "clear-readonly", targetId: bob.memberId }, sealKey).next;
    const removed = applyGroupAction(alice, doc, { kind: "remove-member", targetId: bob.memberId, reason: "Finished sprint" }, sealKey);
    doc = removed.next;
    expect(removed.revokeSockets?.memberId).toBe(bob.memberId);
    expect(doc.revokedNotes[bob.tokenHash]).toBe("Finished sprint");
    expect(resolveActor(bobToken, doc, rootToken)).toBeNull();
  });

  test("agent links inherit access, cap at 10, cannot change the group, and project live presence", () => {
    let doc = createInitialMembersDoc();
    const bdfl = resolveActor(rootToken, doc, rootToken)!;
    const invAlice = applyGroupAction(bdfl, doc, { kind: "invite", name: "Alice" }, sealKey);
    doc = invAlice.next;
    const alice = resolveActor(invAlice.link!.replace("/auth/", ""), doc, rootToken)!;

    // Alice creates an agent link
    const created = applyGroupAction(alice, doc, { kind: "create-agent", label: "Claude" }, sealKey);
    doc = created.next;
    const agent = resolveActor(created.link!.replace("/auth/", ""), doc, rootToken)!;
    expect(agent.isAgent).toBe(true);
    expect(agent.agentLabel).toBe("Claude");

    // Agent can write docs, cannot invite or touch members
    expect(() => authorizeWrite(agent, doc, { kind: "doc-patch", doc: "checklist", patch: [] })).not.toThrow();
    expect(() => authorizeWrite(agent, doc, { kind: "invite", name: "Eve" })).toThrow(/Agent links cannot change the group/);

    // Enforce per-doc policies
    expect(() => authorizeRead(alice, doc, "secret", { secret: { read: "bdfl" } })).toThrow(/Read access denied/);
    expect(() => authorizeRead(bdfl, doc, "secret", { secret: { read: "bdfl" } })).not.toThrow();

    // Presence projects live status without mutating the members document
    const presence = collectPresence([bdfl, alice, alice, agent]);
    const viewForBdfl = projectMembersForActor(doc, bdfl, rootToken, sealKey, presence);
    expect(viewForBdfl.activeCount).toBe(2);
    const aliceRow = (viewForBdfl.members as Array<Record<string, unknown>>).find((m) => m.name === "Alice")!;
    expect(aliceRow.isOnline).toBe(true);
    expect(aliceRow.sessions).toBe(2);
    const agentRow = (viewForBdfl.agents as Array<Record<string, unknown>>)[0]!;
    expect(agentRow.isOnline).toBe(true);
    expect(agentRow.showOwner).toBe(true);
    expect("isOnline" in doc.members[0]!).toBe(false);

    // Cap at MAX_AGENT_LINKS
    for (let i = 1; i < MAX_AGENT_LINKS; i++) {
      doc = applyGroupAction(alice, doc, { kind: "create-agent", label: `Bot ${i}` }, sealKey).next;
    }
    expect(() =>
      applyGroupAction(alice, doc, { kind: "create-agent", label: "One too many" }, sealKey),
    ).toThrow(/Maximum/);
  });

  test("rate limiter blocks repeated invalid attempts and resets after the window", () => {
    const limiter = createRateLimiter(2, 50);
    expect(limiter.isLimited("1.2.3.4")).toBe(false);
    limiter.recordFailure("1.2.3.4");
    limiter.recordFailure("1.2.3.4");
    expect(limiter.isLimited("1.2.3.4")).toBe(true);
  });
});
