import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isReservedAttribute } from "./client/dom-attrs.ts";
import { applyPatchToElement, type DomElementLike } from "./client/dom-patch.ts";
import { describeSchemasForMcp } from "./schema-describe.ts";
import { validateSchemas, type DocumentSchemas } from "./schema.ts";
import { createAppHarness } from "./test-harness.ts";

class FakeEl implements DomElementLike {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: FakeEl[] = [];
  textContent: string | null = null;
  readonly ownerDocument = { createElement: (t: string) => new FakeEl(t) };
  constructor(tagName: string) { this.tagName = tagName; }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
  removeAttribute(name: string): void { this.attrs.delete(name); }
  getAttributeNames(): string[] { return [...this.attrs.keys()]; }
  appendChild<T extends DomElementLike>(node: T): T { this.children.push(node as unknown as FakeEl); return node; }
  insertBefore<T extends DomElementLike>(node: T, _ref: DomElementLike | null): T { this.children.push(node as unknown as FakeEl); return node; }
  remove(): void {}
}

describe("v0.17.1 <members-card inline> hydration fix", () => {
  test("preserves inline attribute during Light DOM hydration and supports data-inline", () => {
    expect(isReservedAttribute("inline")).toBe(true);

    const el = new FakeEl("members-card");
    el.setAttribute("data-doc", "members");
    el.setAttribute("inline", "");
    applyPatchToElement(el, [
      {
        op: "replace",
        path: "",
        value: {
          canInvite: true,
          activeCount: 1,
          me: { id: "bdfl", name: "Host", isBdfl: true, isAgent: false },
          members: [],
        },
      },
    ]);
    expect(el.getAttribute("inline")).toBe("");
    expect(el.getAttribute("can-invite")).toBe("");

    const source = readFileSync(join(import.meta.dir, "client/members-card.ts"), "utf8");
    expect(source).toContain(":host([inline])");
    expect(source).toContain(":host([data-inline])");
  });
});

describe("v0.18 boot-time validation & MCP schema descriptions", () => {
  const validSchemas: DocumentSchemas = {
    books: {
      collections: {
        items: {
          kind: "keyed",
          readItem: { scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", itemField: "$id" } },
          fields: {
            name: { type: "string", required: true },
            ownerId: { type: "string", fill: { kind: "actor" } },
          },
        },
      },
    },
    "book-members": {
      collections: {
        items: {
          kind: "keyed",
          add: {
            any: [
              { scope: { doc: "books", collection: "items", scopeField: "$id", memberField: "ownerId", itemField: "bookId" } },
              { scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", roleField: "role", roles: ["owner"], itemField: "bookId" } },
            ],
          },
          fields: {
            bookId: { type: "string", required: true, ref: { doc: "books", collection: "items" } },
            memberId: { type: "string", required: true },
            role: { type: "string", enum: ["owner", "accountant"], required: true },
          },
        },
      },
    },
    accounts: {
      collections: {
        items: {
          kind: "keyed",
          fields: {
            bookId: { type: "string", required: true },
            name: { type: "string", required: true },
          },
        },
      },
    },
    flows: {
      collections: {
        items: {
          kind: "keyed",
          fields: {
            bookId: { type: "string", required: true },
            whatId: { type: "string", ref: { doc: "accounts", collection: "items", sameField: "bookId" } },
          },
          nested: {
            splits: {
              fields: {
                whatId: { type: "string", required: true, ref: { doc: "accounts", collection: "items", sameField: "bookId" } },
                amount: { type: "number", required: true },
              },
            },
          },
        },
      },
    },
  };

  test("validateSchemas accepts valid { scope } and sameField/matchFields (including nested parent fallback)", () => {
    expect(() => validateSchemas(validSchemas)).not.toThrow();

    const desc = describeSchemasForMcp(validSchemas);
    expect(desc).toContain("same:bookId");
    expect(desc).toContain("scope:book-members/items($id->bookId)");
  });

  test("validateSchemas rejects broken { scope } rules at boot", () => {
    expect(() =>
      validateSchemas({
        ...validSchemas,
        flows: {
          collections: {
            items: {
              kind: "keyed",
              readItem: { scope: { doc: "book-members", collection: "missingCol", scopeField: "bookId", memberField: "memberId" } },
              fields: { bookId: { type: "string" } },
            },
          },
        },
      }),
    ).toThrow(/collection "book-members\/missingCol" not found/);

    expect(() =>
      validateSchemas({
        ...validSchemas,
        flows: {
          collections: {
            items: {
              kind: "keyed",
              readItem: { scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", roleField: "typoRole", roles: ["owner"] } },
              fields: { bookId: { type: "string" } },
            },
          },
        },
      }),
    ).toThrow(/roleField "typoRole" not found/);

    expect(() =>
      validateSchemas({
        ...validSchemas,
        flows: {
          collections: {
            items: {
              kind: "keyed",
              readItem: { scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", itemField: "typoId" } },
              fields: { bookId: { type: "string" } },
            },
          },
        },
      }),
    ).toThrow(/itemField "typoId" does not exist/);
  });

  test("validateSchemas rejects unknown sameField and matchFields at boot", () => {
    expect(() =>
      validateSchemas({
        accounts: { collections: { items: { kind: "keyed", fields: { bookId: { type: "string" } } } } },
        flows: {
          collections: {
            items: {
              kind: "keyed",
              fields: {
                whatId: { type: "string", ref: { doc: "accounts", collection: "items", sameField: "bookId" } },
              },
            },
          },
        },
      }),
    ).toThrow(/ref match field "bookId" does not exist on item/);

    expect(() =>
      validateSchemas({
        accounts: { collections: { items: { kind: "keyed", fields: { orgId: { type: "string" } } } } },
        flows: {
          collections: {
            items: {
              kind: "keyed",
              fields: {
                tenantId: { type: "string" },
                whatId: { type: "string", ref: { doc: "accounts", collection: "items", matchFields: { tenantId: "missingOrgId" } } },
              },
            },
          },
        },
      }),
    ).toThrow(/target match field "missingOrgId" not found/);
  });
});

describe("v0.18 Multi-Book Hosted Family & Friends (end-to-end)", () => {
  function createBooksApp() {
    const memberOfBook = {
      scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId" },
    };
    const ownerOfBook = {
      scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", roleField: "role", roles: ["owner"] },
    };
    const humanOwnerOfBook = {
      scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", roleField: "role", roles: ["owner"], humanOnly: true },
    };
    const bookCreatorOrOwner = {
      any: [
        { scope: { doc: "books", collection: "items", scopeField: "$id", memberField: "ownerId", itemField: "bookId" } },
        ownerOfBook,
      ],
    };

    const schemas: DocumentSchemas = {
      team: {
        read: "bdfl",
        write: "bdfl",
        collections: {
          members: {
            kind: "keyed",
            fields: {
              memberId: { type: "string", required: true },
              role: { type: "string", enum: ["host"], required: true },
            },
          },
        },
      },
      books: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            readItem: {
              any: [
                { scope: { doc: "books", collection: "items", scopeField: "$id", memberField: "ownerId", itemField: "$id" } },
                { scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", itemField: "$id" } },
              ],
            },
            add: { any: ["bdfl", { role: "host" }] },
            remove: { scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId", roleField: "role", roles: ["owner"], itemField: "$id" } },
            fields: {
              name: { type: "string", required: true },
              ownerId: { type: "string", fill: { kind: "actor" }, immutable: true },
            },
          },
        },
      },
      "book-members": {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            readItem: bookCreatorOrOwner,
            add: bookCreatorOrOwner,
            remove: bookCreatorOrOwner,
            fields: {
              bookId: { type: "string", required: true, immutable: true, ref: { doc: "books", collection: "items" } },
              memberId: { type: "string", required: true, immutable: true },
              role: { type: "string", enum: ["owner", "accountant"], required: true },
            },
          },
        },
      },
      accounts: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            readItem: memberOfBook,
            add: memberOfBook,
            remove: ownerOfBook,
            fields: {
              bookId: { type: "string", required: true, ref: { doc: "books", collection: "items" } },
              name: { type: "string", required: true },
              orgTag: { type: "string" },
            },
          },
        },
      },
      flows: {
        read: "all",
        write: "all",
        collections: {
          items: {
            kind: "keyed",
            readItem: memberOfBook,
            add: memberOfBook,
            remove: ownerOfBook,
            fields: {
              bookId: { type: "string", required: true, ref: { doc: "books", collection: "items" } },
              desc: { type: "string", required: true },
              amount: { type: "number", required: true },
              whatId: { type: "string", ref: { doc: "accounts", collection: "items", sameField: "bookId" } },
              state: {
                type: "string",
                enum: ["draft", "pencil", "ink"],
                required: true,
                moves: [
                  { from: "draft", to: "pencil", by: memberOfBook },
                  { from: "pencil", to: "ink", by: humanOwnerOfBook, stampActor: "inkedBy" },
                ],
              },
              inkedBy: { type: "string", write: "bdfl" },
            },
            nested: {
              splits: {
                editableWhen: { where: { state: { not: "ink" } } },
                fields: {
                  whatId: { type: "string", required: true, ref: { doc: "accounts", collection: "items", sameField: "bookId" } },
                  amount: { type: "number", required: true },
                },
              },
            },
          },
        },
      },
    };

    return createAppHarness({
      docs: {
        team: { members: {} },
        books: { items: {} },
        "book-members": { items: {} },
        accounts: { items: {} },
        flows: { items: {} },
      },
      schemas,
      rolesSource: { doc: "team", collection: "members", memberField: "memberId", roleField: "role" },
      membersVisibility: "circle",
      inviteRule: { any: ["bdfl", { role: "host" }] },
      attachments: {
        upload: memberOfBook,
        read: memberOfBook,
      },
      collectionViews: [
        {
          name: "flows-ledger",
          from: "flows",
          collection: "items",
          rollups: { totalAmount: { op: "sum", field: "amount" } },
          sortBy: { field: "desc", direction: "asc" },
        },
      ],
      views: [
        {
          name: "money-map",
          deps: ["books", "accounts", "flows"],
          projectInputs: true,
          parameterized: true,
          queryParams: ["bookId"],
          read: "all",
          compute: (docs, params) => {
            const filterBook = params.get("bookId");
            const books = ((docs.books as { items?: Record<string, { name: string }> })?.items) ?? {};
            const flows = ((docs.flows as { items?: Record<string, { bookId: string; amount: number }> })?.items) ?? {};
            const visibleBookIds = Object.keys(books).filter((id) => !filterBook || id === filterBook);
            const totals: Record<string, number> = {};
            let grandTotal = 0;
            for (const id of visibleBookIds) totals[id] = 0;
            for (const flow of Object.values(flows)) {
              if (filterBook && flow.bookId !== filterBook) continue;
              totals[flow.bookId] = (totals[flow.bookId] ?? 0) + flow.amount;
              grandTotal += flow.amount;
            }
            return { bookIds: visibleBookIds.sort(), totals, grandTotal };
          },
        },
      ],
    });
  }

  test("enforces strict { scope }, sameField/nested refs, humanOnly, projectInputs, circle directory, inviteRule, live updates, and scoped attachments", async () => {
    const app = createBooksApp();
    try {
      const bdfl = app.asBdfl();

      // 1. BDFL invites Mum, Sofia, spddo; grants host role to Mum & Sofia
      const mum = await app.invite("Mum", bdfl);
      const sofia = await app.invite("Sofia", bdfl);
      const spddo = await app.invite("spddo", bdfl);
      await bdfl.patch("team", [
        { op: "add", path: "/members/m1", value: { memberId: mum.id, role: "host" } },
        { op: "add", path: "/members/m2", value: { memberId: sofia.id, role: "host" } },
      ]);

      // 2. inviteRule lets Mum (host) invite Accountant A & B, and blocks Accountant A from inviting
      const acctA = await app.invite("Accountant A", mum.client);
      const acctB = await app.invite("Accountant B", mum.client);
      await expect(app.invite("Sneaky", acctA.client)).rejects.toThrow(/not allowed to invite/i);

      // Sofia creates an AI agent inheriting Sofia's identity
      const sofiaBot = await app.asAgent("Bookkeeper Bot", sofia.client);

      // 3. Bootstrap books WITHOUT BDFL! Mum creates Book A & B, Sofia creates Book C
      await mum.client.patch("books", [
        { op: "add", path: "/items/book-a", value: { name: "Mum Personal" } },
        { op: "add", path: "/items/book-b", value: { name: "Mum Rental" } },
      ]);
      await mum.client.patch("book-members", [
        { op: "add", path: "/items/bm-mum-a", value: { bookId: "book-a", memberId: mum.id, role: "owner" } },
        { op: "add", path: "/items/bm-a-a", value: { bookId: "book-a", memberId: acctA.id, role: "accountant" } },
        { op: "add", path: "/items/bm-mum-b", value: { bookId: "book-b", memberId: mum.id, role: "owner" } },
        { op: "add", path: "/items/bm-b-b", value: { bookId: "book-b", memberId: acctB.id, role: "accountant" } },
      ]);

      await sofia.client.patch("books", [
        { op: "add", path: "/items/book-c", value: { name: "Blueshed Ltd" } },
      ]);
      await sofia.client.patch("book-members", [
        { op: "add", path: "/items/bm-sofia-c", value: { bookId: "book-c", memberId: sofia.id, role: "owner" } },
      ]);

      // Accounts in each book
      await mum.client.patch("accounts", [
        { op: "add", path: "/items/acc-a", value: { bookId: "book-a", name: "Groceries" } },
        { op: "add", path: "/items/acc-b", value: { bookId: "book-b", name: "Mortgage" } },
      ]);
      await sofia.client.patch("accounts", [
        { op: "add", path: "/items/acc-c", value: { bookId: "book-c", name: "Hosting" } },
      ]);

      // Flows in each book
      await mum.client.patch("flows", [
        { op: "add", path: "/items/f-a1", value: { bookId: "book-a", desc: "Apples", amount: 25, whatId: "acc-a", state: "draft", splits: [] } },
        { op: "add", path: "/items/f-b1", value: { bookId: "book-b", desc: "Roof repair", amount: 400, whatId: "acc-b", state: "draft", splits: [] } },
      ]);
      await sofia.client.patch("flows", [
        { op: "add", path: "/items/f-c1", value: { bookId: "book-c", desc: "Fly.io", amount: 90, whatId: "acc-c", state: "draft", splits: [] } },
      ]);

      // 4. Strict { scope } privacy: BDFL is NOT in any book, sees 0 books & 0 flows, cannot write!
      const bdflBooks = await bdfl.read<{ items: Record<string, unknown> }>("books");
      const bdflFlows = await bdfl.read<{ items: Record<string, unknown> }>("flows");
      expect(Object.keys(bdflBooks.items)).toEqual([]);
      expect(Object.keys(bdflFlows.items)).toEqual([]);
      const bdflWrite = await bdfl.tryPatch("flows", [
        { op: "add", path: "/items/f-bdfl", value: { bookId: "book-a", desc: "Nope", amount: 1, state: "draft" } },
      ]);
      expect(bdflWrite.ok).toBe(false);

      // Mum sees Book A & B only; Accountant A sees Book A only; Sofia sees Book C only
      expect(Object.keys((await mum.client.read<{ items: Record<string, unknown> }>("flows")).items).sort()).toEqual(["f-a1", "f-b1"]);
      expect(Object.keys((await acctA.client.read<{ items: Record<string, unknown> }>("flows")).items)).toEqual(["f-a1"]);
      expect(Object.keys((await sofia.client.read<{ items: Record<string, unknown> }>("flows")).items)).toEqual(["f-c1"]);

      // Cross-book smuggling & read-oracle attacks blocked
      expect((await acctA.client.tryPatch("flows", [
        { op: "add", path: "/items/f-cross", value: { bookId: "book-b", desc: "Sneaky", amount: 5, state: "draft" } },
      ])).ok).toBe(false);
      expect((await acctA.client.tryPatch("flows", [
        { op: "test", path: "/items/f-b1/amount", value: 400 },
      ])).ok).toBe(false);
      expect((await acctA.client.tryPatch("flows", [
        { op: "replace", path: "/items/f-a1/bookId", value: "book-b" },
      ])).ok).toBe(false);

      // 5. Same-scope ref integrity (direct field, edit, bookId move, AND nested splits[] parent fallback!)
      expect((await mum.client.tryPatch("flows", [
        { op: "add", path: "/items/f-bad-ref", value: { bookId: "book-a", desc: "Bad", amount: 10, whatId: "acc-b", state: "draft" } },
      ])).ok).toBe(false);
      expect((await mum.client.tryPatch("flows", [
        { op: "replace", path: "/items/f-a1/whatId", value: "acc-b" },
      ])).ok).toBe(false);
      expect((await mum.client.tryPatch("flows", [
        { op: "replace", path: "/items/f-a1/bookId", value: "book-b" },
      ])).ok).toBe(false);
      // Nested split pointing to same book succeeds; cross-book fails
      await mum.client.patch("flows", [
        { op: "replace", path: "/items/f-a1/splits", value: [{ whatId: "acc-a", amount: 25 }] },
      ]);
      expect((await mum.client.tryPatch("flows", [
        { op: "replace", path: "/items/f-a1/splits", value: [{ whatId: "acc-b", amount: 10 }] },
      ])).ok).toBe(false);

      // 6. { scope } + roles + humanOnly: Sofia's AI bot pencils Book C, cannot ink; Sofia inks!
      await sofiaBot.client.patch("flows", [{ op: "replace", path: "/items/f-c1/state", value: "pencil" }]);
      const botInk = await sofiaBot.client.tryPatch("flows", [{ op: "replace", path: "/items/f-c1/state", value: "ink" }]);
      expect(botInk.ok).toBe(false);
      const inked = await sofia.client.patch<{ items: Record<string, { state: string; inkedBy: string }> }>("flows", [
        { op: "replace", path: "/items/f-c1/state", value: "ink" },
      ]);
      expect(inked.document.items["f-c1"]?.state).toBe("ink");
      expect(inked.document.items["f-c1"]?.inkedBy).toBe(sofia.id);

      // Accountant A (role: accountant) can pencil Book A, cannot ink (requires owner)
      await acctA.client.patch("flows", [{ op: "replace", path: "/items/f-a1/state", value: "pencil" }]);
      expect((await acctA.client.tryPatch("flows", [{ op: "replace", path: "/items/f-a1/state", value: "ink" }])).ok).toBe(false);

      // 7. collectionViews & projectInputs derived views isolate viewers cleanly
      const bdflLedger = await bdfl.read<{ total: number; totalAmount: number }>("flows-ledger");
      expect(bdflLedger.total).toBe(0);
      expect(bdflLedger.totalAmount).toBe(0);

      const acctALedger = await acctA.client.read<{ total: number; totalAmount: number }>("flows-ledger");
      expect(acctALedger.total).toBe(1);
      expect(acctALedger.totalAmount).toBe(25);

      const mumMap = await mum.client.read<{ bookIds: string[]; grandTotal: number }>("money-map");
      expect(mumMap.bookIds).toEqual(["book-a", "book-b"]);
      expect(mumMap.grandTotal).toBe(425);
      expect((await bdfl.read<{ bookIds: string[]; grandTotal: number }>("money-map")).grandTotal).toBe(0);
      // Accountant A cannot bypass projection with ?bookId=book-b
      const acctAMapB = await acctA.client.read<{ bookIds: string[]; grandTotal: number }>("money-map?bookId=book-b");
      expect(acctAMapB.bookIds).toEqual([]);
      expect(acctAMapB.grandTotal).toBe(0);

      // 8. Live WS + MCP SSE invalidation on book-members change!
      const acctAFlowsWs = await acctA.client.subscribe("flows");
      await acctAFlowsWs.nextPatch("flows");
      const acctAMapWs = await acctA.client.subscribe("money-map");
      await acctAMapWs.nextPatch("money-map");
      const acctAMcpSse = await acctA.client.openMcpSse(["doc://money-map"]);

      // Mum grants Accountant A access to Book B
      const flowsBefore = acctAFlowsWs.messages.length;
      const mapBefore = acctAMapWs.messages.length;
      await mum.client.patch("book-members", [
        { op: "add", path: "/items/bm-a-b", value: { bookId: "book-b", memberId: acctA.id, role: "accountant" } },
      ]);
      await acctAFlowsWs.waitFor((m) => acctAFlowsWs.messages.indexOf(m) >= flowsBefore && m.type === "patch" && m.doc === "flows");
      await acctAMapWs.waitFor((m) => acctAMapWs.messages.indexOf(m) >= mapBefore && m.type === "patch" && m.doc === "money-map");
      const sseNote = await acctAMcpSse.nextNotification();
      expect(sseNote.params.uri).toBe("doc://money-map");
      expect((await acctA.client.read<{ grandTotal: number }>("money-map")).grandTotal).toBe(425);

      // Mum revokes Accountant A from Book B -> live WS drops Book B!
      const mapBeforeRevoke = acctAMapWs.messages.length;
      await mum.client.patch("book-members", [{ op: "remove", path: "/items/bm-a-b" }]);
      await acctAMapWs.waitFor((m) => acctAMapWs.messages.indexOf(m) >= mapBeforeRevoke && m.type === "patch" && m.doc === "money-map");
      expect((await acctA.client.read<{ grandTotal: number }>("money-map")).grandTotal).toBe(25);
      acctAFlowsWs.close();
      acctAMapWs.close();
      await acctAMcpSse.close();

      // 9. Scoped member directory (membersVisibility: "circle"), presence, live updates, canInvite, & activity privacy
      const readMembersWs = async (client: typeof bdfl) => {
        const ws = await client.subscribe("members");
        const first = await ws.nextPatch("members");
        const view = (first.patch as Array<{ value: { canInvite: boolean; activeCount: number; members: Array<{ id: string; name: string }> } }>)[0]!.value;
        return { ws, view };
      };

      const bdflMembers = await readMembersWs(bdfl);
      const mumMembers = await readMembersWs(mum.client);
      const acctAMembers = await readMembersWs(acctA.client);
      const sofiaMembers = await readMembersWs(sofia.client);

      expect(bdflMembers.view.canInvite).toBe(true);
      expect(mumMembers.view.canInvite).toBe(true);
      expect(acctAMembers.view.canInvite).toBe(false);

      const idsOf = (v: { members: Array<{ id: string }> }) => v.members.map((m) => m.id).sort();
      // BDFL sees self + all 5 invited members
      expect(idsOf(bdflMembers.view)).toEqual([acctA.id, acctB.id, "bdfl", mum.id, sofia.id, spddo.id].sort());
      // Mum sees BDFL (inviter) + herself + Accountant A & B, NEVER Sofia or spddo!
      expect(idsOf(mumMembers.view)).toEqual([acctA.id, acctB.id, "bdfl", mum.id].sort());
      // Accountant A sees Mum (inviter + Book A collaborator) + self, NEVER Accountant B, Sofia, spddo, or BDFL!
      expect(idsOf(acctAMembers.view)).toEqual([acctA.id, mum.id].sort());
      // Sofia sees BDFL (inviter) + self, NEVER Mum, Accountant A/B, or spddo!
      expect(idsOf(sofiaMembers.view)).toEqual(["bdfl", sofia.id].sort());

      // Presence activeCount only counts visible circle members: Accountant A sees self + Mum (2), NOT Sofia or BDFL!
      expect(acctAMembers.view.activeCount).toBe(2);

      // Live <members-card> update when Mum adds spddo to Book A!
      const acctAMembersBefore = acctAMembers.ws.messages.length;
      await mum.client.patch("book-members", [
        { op: "add", path: "/items/bm-spddo-a", value: { bookId: "book-a", memberId: spddo.id, role: "accountant" } },
      ]);
      const memberPatch = await acctAMembers.ws.waitFor(
        (m) => acctAMembers.ws.messages.indexOf(m) >= acctAMembersBefore && m.type === "patch" && m.doc === "members",
      );
      expect(JSON.stringify(memberPatch.patch)).toContain(spddo.id);

      bdflMembers.ws.close();
      mumMembers.ws.close();
      acctAMembers.ws.close();
      sofiaMembers.ws.close();

      // Activity log in "circle" mode does not leak Sofia's scoped edits to Accountant A
      const acctAActivity = await acctA.client.read<{ entries: Array<{ actor: string; doc: string }> }>("activity");
      expect(acctAActivity.entries.some((e) => e.actor.includes(sofia.id) && e.doc === "flows")).toBe(false);

      // 10. Scoped attachments (MCP request_upload_url + PUT + POST /uploads + GET /files/:id)
      const toolsList = await acctA.client.mcp("tools/list");
      const toolNames = ((toolsList.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(toolNames).toContain("request_upload_url");

      // Allowed for Book A; denied for Book B or missing scope
      const signed = await acctA.client.callTool<{ fileId: string; uploadUrl: string; fileUrl: string; scope: string }>(
        "request_upload_url",
        { filename: "receipt-a.pdf", contentType: "application/pdf", scope: "book-a" },
      );
      expect(signed.scope).toBe("book-a");
      await expect(
        acctA.client.callTool("request_upload_url", { filename: "bad.pdf", contentType: "application/pdf", scope: "book-b" }),
      ).rejects.toThrow(/denied/i);
      await expect(
        acctA.client.callTool("request_upload_url", { filename: "noscope.pdf", contentType: "application/pdf" }),
      ).rejects.toThrow(/denied/i);

      const putRes = await fetch(signed.uploadUrl, {
        method: "PUT",
        headers: { "content-type": "application/pdf" },
        body: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
      });
      expect(putRes.status).toBe(201);
      const metaPath = join(app.dataDir, "files", `${signed.fileId}.meta.json`);
      expect(existsSync(metaPath)).toBe(true);
      expect((JSON.parse(readFileSync(metaPath, "utf8")) as { scope?: string }).scope).toBe("book-a");

      // GET /files/:id — allowed for Book A members (Accountant A & Mum), 403 for Accountant B, Sofia, and BDFL!
      const getAcctA = await fetch(`${app.url}${signed.fileUrl}`, { headers: acctA.client.headers });
      expect(getAcctA.status).toBe(200);
      expect(getAcctA.headers.get("cache-control")).toBe("private, no-cache");
      expect(getAcctA.headers.get("x-content-type-options")).toBe("nosniff");
      expect((await fetch(`${app.url}${signed.fileUrl}`, { headers: mum.client.headers })).status).toBe(200);
      expect((await fetch(`${app.url}${signed.fileUrl}`, { headers: acctB.client.headers })).status).toBe(403);
      expect((await fetch(`${app.url}${signed.fileUrl}`, { headers: sofia.client.headers })).status).toBe(403);
      expect((await fetch(`${app.url}${signed.fileUrl}`, { headers: bdfl.headers })).status).toBe(403);

      // Direct POST /uploads with query param & multipart scope
      const postOk = await fetch(`${app.url}/uploads?scope=book-a`, {
        method: "POST",
        headers: { ...acctA.client.headers, origin: app.url, "content-type": "text/plain", "x-filename": "note.txt" },
        body: "hello book a",
      });
      expect(postOk.status).toBe(201);
      const postBad = await fetch(`${app.url}/uploads?scope=book-b`, {
        method: "POST",
        headers: { ...acctA.client.headers, origin: app.url, "content-type": "text/plain", "x-filename": "note.txt" },
        body: "nope",
      });
      expect(postBad.status).toBe(403);

      const formOk = new FormData();
      formOk.set("scope", "book-a");
      formOk.set("file", new File(["csv,data"], "bank.csv", { type: "text/csv" }));
      const mpOk = await fetch(`${app.url}/uploads`, {
        method: "POST",
        headers: { ...acctA.client.headers, origin: app.url },
        body: formOk,
      });
      expect(mpOk.status).toBe(201);

      const formBad = new FormData();
      formBad.set("scope", "book-b");
      formBad.set("file", new File(["csv,data"], "bank.csv", { type: "text/csv" }));
      const mpBad = await fetch(`${app.url}/uploads`, {
        method: "POST",
        headers: { ...acctA.client.headers, origin: app.url },
        body: formBad,
      });
      expect(mpBad.status).toBe(403);

      // Revoking Accountant A from Book A immediately revokes GET /files/:id!
      await mum.client.patch("book-members", [{ op: "remove", path: "/items/bm-a-a" }]);
      expect((await fetch(`${app.url}${signed.fileUrl}`, { headers: acctA.client.headers })).status).toBe(403);
    } finally {
      app.stop();
    }
  });

  test("matchFields enforces cross-field equality between differently named fields", async () => {
    const app = createAppHarness({
      docs: {
        orgs: { items: { o1: { orgId: "org-1" }, o2: { orgId: "org-2" } } },
        tickets: { items: {} },
      },
      schemas: {
        orgs: { collections: { items: { kind: "keyed", fields: { orgId: { type: "string", required: true } } } } },
        tickets: {
          collections: {
            items: {
              kind: "keyed",
              fields: {
                tenantId: { type: "string", required: true },
                orgRef: { type: "string", required: true, ref: { doc: "orgs", collection: "items", matchFields: { tenantId: "orgId" } } },
              },
            },
          },
        },
      },
    });
    try {
      const bdfl = app.asBdfl();
      await bdfl.patch("tickets", [
        { op: "add", path: "/items/t1", value: { tenantId: "org-1", orgRef: "o1" } },
      ]);
      const bad = await bdfl.tryPatch("tickets", [
        { op: "add", path: "/items/t2", value: { tenantId: "org-1", orgRef: "o2" } },
      ]);
      expect(bad.ok).toBe(false);
    } finally {
      app.stop();
    }
  });
});
