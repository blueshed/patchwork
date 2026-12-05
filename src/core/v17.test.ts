import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMarkdownSkill, validateSchemas, type DocumentSchemas } from "./index.ts";
import { createAppHarness, type AppHarness } from "./test-harness.ts";

const harnesses: AppHarness[] = [];
const tempDirs: string[] = [];

function track(h: AppHarness): AppHarness {
  harnesses.push(h);
  return h;
}

afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()!.stop();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("v0.17 P0 fixes", () => {
  it("validateSchemas accepts safe on* fields and rejects unsafe DOM attribute names", () => {
    expect(() =>
      validateSchemas({
        items: {
          collections: {
            items: {
              kind: "array",
              fields: {
                online: { type: "boolean" },
                onHold: { type: "boolean" },
                oneOff: { type: "boolean" },
              },
            },
          },
        },
      }),
    ).not.toThrow();

    expect(() =>
      validateSchemas({
        bad: {
          collections: {
            items: { kind: "array", fields: { onclick: { type: "string" } } },
          },
        },
      }),
    ).toThrow(/unsafe HTML attribute/i);

    expect(() =>
      validateSchemas({
        bad: {
          collections: {
            items: { kind: "array", fields: { style: { type: "string" } } },
          },
        },
      }),
    ).toThrow(/unsafe HTML attribute/i);
  });

  it("supports custom csp override on createAppServer", async () => {
    const customCsp = "default-src 'self'; connect-src 'self' https://api.example.com";
    const app = track(createAppHarness({ csp: customCsp, rootToken: null }));
    const res = await fetch(`${app.url}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(customCsp);
  });

  it("exposes inline host styles and part='trigger' on <members-card>", () => {
    const src = readFileSync(join(import.meta.dir, "client/members-card.ts"), "utf8");
    expect(src).toContain(":host([inline])");
    expect(src).toContain('part="trigger"');
  });
});

describe("v0.17 P1 rule engine upgrades (bookkeeping workflow)", () => {
  const rolesSource = { doc: "team", collection: "members", memberField: "memberId", roleField: "role" };
  const schemas: DocumentSchemas = {
    team: {
      read: "all",
      write: "bdfl",
      collections: {
        members: {
          kind: "array",
          fields: {
            id: { type: "string", required: true },
            memberId: { type: "string", required: true },
            role: { type: "string" },
          },
        },
      },
    },
    contacts: {
      read: "all",
      collections: {
        contacts: {
          kind: "keyed",
          add: "all",
          fields: {
            name: { type: "string", required: true },
          },
        },
      },
    },
    flows: {
      read: "all",
      collections: {
        flows: {
          kind: "array",
          add: "all",
          removableWhen: { field: "state", equals: "draft" },
          fields: {
            id: { type: "string", required: true },
            whatId: { type: "string", editableWhen: { field: "state", in: ["draft", "pencil"] } },
            contactId: {
              type: "string",
              ref: { doc: "contacts", collection: "contacts" },
              editableWhen: { field: "state", in: ["draft", "pencil"] },
            },
            pencilledBy: { type: "string" },
            inkedBy: { type: "string" },
            reopenReason: { type: "string" },
            state: {
              type: "string",
              enum: ["draft", "pencil", "ink"],
              moves: [
                {
                  from: "draft",
                  to: "pencil",
                  by: { role: "bookkeeper" },
                  stampActor: "pencilledBy",
                },
                {
                  from: ["draft", "pencil"],
                  to: "ink",
                  by: { role: "bookkeeper", humanOnly: true },
                  where: { whatId: { present: true } },
                  whereMessage: "Assign a category (whatId) before inking",
                  stampActor: "inkedBy",
                },
                {
                  from: "ink",
                  to: "pencil",
                  by: { all: ["human", { role: "bookkeeper" }] },
                  where: { reopenReason: { present: true } },
                  whereMessage: "Provide reopenReason to reopen an inked flow",
                },
              ],
            },
          },
          nested: {
            splits: {
              editableWhen: { field: "state", in: ["draft", "pencil"] },
              fields: {
                id: { type: "string", required: true },
                amount: { type: "number", required: true },
              },
            },
          },
        },
      },
    },
    periods: {
      read: "all",
      collections: {
        periods: {
          kind: "array",
          add: "bdfl",
          fields: {
            id: { type: "string", required: true },
            state: {
              type: "string",
              enum: ["open", "closed"],
              moves: [
                {
                  from: "open",
                  to: "closed",
                  by: { all: ["human", { role: "bookkeeper" }] },
                  preventWhen: [
                    {
                      doc: "flows",
                      collection: "flows",
                      where: { state: ["draft", "pencil"] },
                      message: "Cannot close period while uninked flows remain",
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    },
  };

  it("enforces humanOnly, MoveRule where/preventWhen/stampActor, removableWhen, and nested editableWhen", async () => {
    const app = track(
      createAppHarness({
        schemas,
        rolesSource,
        docs: {
          team: { members: [] },
          contacts: { contacts: { c1: { name: "Acme" } } },
          flows: { flows: [] },
          periods: { periods: [{ id: "p1", state: "open" }] },
        },
      }),
    );

    const bdfl = app.asBdfl();
    const sofia = await app.invite("Sofia");
    await bdfl.patch("team", [
      { op: "add", path: "/members/-", value: { id: "t1", memberId: sofia.id, role: "bookkeeper" } },
    ]);
    const sofiaBot = await app.asAgent("Sofia AI", sofia.client);

    // Sofia's AI bot creates a draft flow with a split
    await sofiaBot.client.patch("flows", [
      {
        op: "add",
        path: "/flows/-",
        value: { id: "f1", whatId: "", state: "draft", splits: [{ id: "s1", amount: 50 }] },
      },
    ]);

    // Caller forgery of stampActor field is rejected
    const forged = await sofiaBot.client.tryPatch("flows", [
      { op: "replace", path: "/flows/0/pencilledBy", value: "Fake" },
    ]);
    expect(forged.ok).toBe(false);

    // AI bot CAN pencil (role: "bookkeeper") and server stamps pencilledBy
    const pencilled = await sofiaBot.client.patch<{ flows: Array<Record<string, unknown>> }>("flows", [
      { op: "replace", path: "/flows/0/whatId", value: "cat-office" },
      { op: "replace", path: "/flows/0/state", value: "pencil" },
    ]);
    expect(pencilled.document.flows[0]!.state).toBe("pencil");
    expect(pencilled.document.flows[0]!.pencilledBy).toBe(sofia.id);

    // AI bot CANNOT ink (humanOnly: true) — and affordances reflect it
    const botFlow = pencilled.document.flows[0]!;
    expect(botFlow.allowedMoves).toBe("");
    expect(botFlow.canRemove).toBe(false); // removableWhen: { field: "state", equals: "draft" }
    expect(String(botFlow.editableFields).split(",")).toContain("splits");

    const botInk = await sofiaBot.client.tryPatch("flows", [
      { op: "replace", path: "/flows/0/state", value: "ink" },
    ]);
    expect(botInk.ok).toBe(false);

    // Removing a pencilled flow is blocked (removableWhen: { field: "state", equals: "draft" })
    const removePencilled = await sofia.client.tryPatch("flows", [{ op: "remove", path: "/flows/0" }]);
    expect(removePencilled.ok).toBe(false);

    // Adding a second draft flow without whatId: Sofia cannot ink until whatId is present
    await sofia.client.patch("flows", [
      { op: "add", path: "/flows/-", value: { id: "f2", whatId: "", state: "draft", splits: [] } },
    ]);
    const inkWithoutWhat = await sofia.client.tryPatch("flows", [
      { op: "replace", path: "/flows/1/state", value: "ink" },
    ]);
    expect(inkWithoutWhat.ok).toBe(false);
    if (!inkWithoutWhat.ok) expect(inkWithoutWhat.error).toContain("whatId");

    // Draft flow CAN be removed (removableWhen matches)
    await sofia.client.patch("flows", [{ op: "remove", path: "/flows/1" }]);

    // Period CANNOT be closed while f1 is still pencilled (preventWhen)
    const ws = await sofia.client.subscribe("periods");
    const initPeriods = await ws.nextPatch("periods");
    expect(initPeriods.doc).toBe("periods");

    const closeEarly = await sofia.client.tryPatch("periods", [
      { op: "replace", path: "/periods/0/state", value: "closed" },
    ]);
    expect(closeEarly.ok).toBe(false);
    if (!closeEarly.ok) expect(closeEarly.error).toContain("uninked flows");

    // Sofia (human) inks f1 -> server stamps inkedBy, splits lock, AND periods WS updates allowedMoves!
    const inked = await sofia.client.patch<{ flows: Array<Record<string, unknown>> }>("flows", [
      { op: "replace", path: "/flows/0/state", value: "ink" },
    ]);
    expect(inked.document.flows[0]!.inkedBy).toBe(sofia.id);
    expect(String(inked.document.flows[0]!.editableFields).split(",")).not.toContain("splits");

    // Nested splits are now locked when inked
    const editLockedSplit = await sofia.client.tryPatch("flows", [
      { op: "add", path: "/flows/0/splits/-", value: { id: "s2", amount: 10 } },
    ]);
    expect(editLockedSplit.ok).toBe(false);

    // Live WS update on periods now unlocks "closed"
    const updatedPeriodsPatch = await ws.waitFor(
      (m) => m.type === "patch" && m.doc === "periods" && JSON.stringify(m.patch).includes("closed"),
    );
    expect(updatedPeriodsPatch.doc).toBe("periods");

    // Sofia can now close the period!
    const closed = await sofia.client.patch<{ periods: Array<{ state: string }> }>("periods", [
      { op: "replace", path: "/periods/0/state", value: "closed" },
    ]);
    expect(closed.document.periods[0]!.state).toBe("closed");

    // Reopening an inked flow requires reopenReason in the same patch (atomic set + move)
    const reopenNoReason = await sofia.client.tryPatch("flows", [
      { op: "replace", path: "/flows/0/state", value: "pencil" },
    ]);
    expect(reopenNoReason.ok).toBe(false);

    const reopened = await sofia.client.patch<{ flows: Array<{ state: string; reopenReason: string }> }>("flows", [
      { op: "add", path: "/flows/0/reopenReason", value: "Wrong VAT rate" },
      { op: "replace", path: "/flows/0/state", value: "pencil" },
    ]);
    expect(reopened.document.flows[0]!.state).toBe("pencil");
    expect(reopened.document.flows[0]!.reopenReason).toBe("Wrong VAT rate");
  });
});

describe("v0.17 P1 app-extensible MCP", () => {
  it("appends instructions/guide, serves custom prompts with loadMarkdownSkill, and gates custom tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-skill-"));
    tempDirs.push(dir);
    const skillPath = join(dir, "bookkeeping.md");
    writeFileSync(skillPath, "# Bookkeeping Skill\nAI pencils only; humans ink.\n");

    const app = track(
      createAppHarness({
        docs: { ledger: { flows: [] } },
        mcp: {
          instructions: "DOMAIN RULE: Never ink flows as an AI agent.",
          guide: (ctx) => `## Domain Guide\nCaller: ${ctx.actor?.memberId ?? "anon"}`,
          prompts: [
            {
              name: "bookkeeping-rules",
              description: "Bookkeeping domain rules",
              content: loadMarkdownSkill(skillPath),
            },
            {
              name: "audit-note",
              description: "BDFL-only audit prompt",
              access: "bdfl",
              arguments: [{ name: "period", required: true }],
              content: (_ctx, args) => `Audit period ${args.period}`,
            },
          ],
          tools: [
            {
              name: "ping_domain",
              description: "Echo domain status",
              inputSchema: { type: "object", properties: { msg: { type: "string" } } },
              handler: (args, ctx) => ({ pong: args.msg ?? "ok", by: ctx.actor?.memberId ?? "anon" }),
            },
            {
              name: "admin_rebuild",
              description: "BDFL only tool",
              access: "bdfl",
              inputSchema: { type: "object", properties: {} },
              handler: () => ({ rebuilt: true }),
            },
          ],
        },
      }),
    );

    const bdfl = app.asBdfl();
    const alice = await app.invite("Alice");

    // 1. initialize appends custom instructions
    const init = await alice.client.mcp("initialize");
    expect(String(init.result?.instructions)).toContain("DOMAIN RULE: Never ink flows as an AI agent.");

    // 2. patchwork://guide appends dynamic guide
    const guideRes = await alice.client.mcp("resources/read", { uri: "patchwork://guide" });
    const guideText = (guideRes.result?.contents as Array<{ text: string }>)[0]!.text;
    expect(guideText).toContain(`Caller: ${alice.id}`);

    // 3. prompts/list filters by access rule
    const alicePrompts = (await alice.client.mcp("prompts/list")).result?.prompts as Array<{ name: string }>;
    expect(alicePrompts.map((p) => p.name)).toContain("bookkeeping-rules");
    expect(alicePrompts.map((p) => p.name)).not.toContain("audit-note");

    const bdflPrompts = (await bdfl.mcp("prompts/list")).result?.prompts as Array<{ name: string }>;
    expect(bdflPrompts.map((p) => p.name)).toContain("audit-note");

    // 4. prompts/get loads markdown skill & enforces required args + access
    const skillPrompt = await alice.client.mcp("prompts/get", { name: "bookkeeping-rules" });
    expect((skillPrompt.result?.messages as Array<{ content: { text: string } }>)[0]!.content.text).toContain(
      "AI pencils only; humans ink.",
    );
    const deniedPrompt = await alice.client.mcp("prompts/get", { name: "audit-note", arguments: { period: "2026-Q4" } });
    expect(deniedPrompt.error?.message).toMatch(/access denied/i);

    const missingArg = await bdfl.mcp("prompts/get", { name: "audit-note" });
    expect(missingArg.error?.message).toMatch(/missing required prompt argument/i);

    const bdflAudit = await bdfl.mcp("prompts/get", { name: "audit-note", arguments: { period: "2026-Q4" } });
    expect((bdflAudit.result?.messages as Array<{ content: { text: string } }>)[0]!.content.text).toBe("Audit period 2026-Q4");

    // 5. tools/list and tools/call filter & enforce access
    const aliceTools = (await alice.client.mcp("tools/list")).result?.tools as Array<{ name: string }>;
    expect(aliceTools.map((t) => t.name)).toContain("ping_domain");
    expect(aliceTools.map((t) => t.name)).not.toContain("admin_rebuild");

    const ping = await alice.client.callTool<{ pong: string; by: string }>("ping_domain", { msg: "hi" });
    expect(ping).toEqual({ pong: "hi", by: alice.id });

    await expect(alice.client.callTool("admin_rebuild", {})).rejects.toThrow(/access denied/i);
    expect(await bdfl.callTool<{ rebuilt: boolean }>("admin_rebuild", {})).toEqual({ rebuilt: true });
  });
});

describe("v0.17 P1 attachments & custom onRequest hook", () => {
  it("mints single-use signed upload URLs, validates MIME/size/replay/expiry, serves with nosniff, and supports POST /uploads + onRequest", async () => {
    const app = track(
      createAppHarness({
        attachments: { maxBytes: 128, tokenTtlMs: 30_000 },
        onRequest: async (req, ctx) => {
          const path = new URL(req.url).pathname;
          if (path === "/api/whoami") {
            const actor = await ctx.authenticate();
            return Response.json({ memberId: actor?.memberId ?? null, hasSealKey: Boolean(ctx.sealKey), origin: ctx.origin });
          }
          return null;
        },
      }),
    );

    const alice = await app.invite("Alice");

    // 1. SVG / HTML blocked on request_upload_url
    await expect(
      alice.client.callTool("request_upload_url", { filename: "xss.svg", contentType: "image/svg+xml" }),
    ).rejects.toThrow(/unsupported contenttype/i);

    // 2. Mint signed upload URL for a receipt PDF
    const ticket = await alice.client.callTool<{
      fileId: string;
      uploadUrl: string;
      fileUrl: string;
      method: string;
    }>("request_upload_url", { filename: "receipt.pdf", contentType: "application/pdf", sizeBytes: 64 });
    expect(ticket.method).toBe("PUT");
    expect(ticket.fileUrl).toBe(`/files/${ticket.fileId}`);

    // Wrong Content-Type rejected (415)
    const wrongMime = await fetch(ticket.uploadUrl, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(wrongMime.status).toBe(415);

    // Oversize rejected (413)
    const tooBig = await fetch(ticket.uploadUrl, {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: new Uint8Array(200),
    });
    expect(tooBig.status).toBe(413);

    // Valid PUT succeeds (201)
    const pdfBytes = new TextEncoder().encode("%PDF-1.4 receipt");
    const putOk = await fetch(ticket.uploadUrl, {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: pdfBytes,
    });
    expect(putOk.status).toBe(201);

    // Replay rejected (409)
    const replay = await fetch(ticket.uploadUrl, {
      method: "PUT",
      headers: { "content-type": "application/pdf" },
      body: pdfBytes,
    });
    expect(replay.status).toBe(409);

    // Unauthenticated GET /files/:id returns 401
    const unauthGet = await fetch(`${app.url}${ticket.fileUrl}`);
    expect(unauthGet.status).toBe(401);

    // Authenticated GET /files/:id returns bytes + nosniff + Content-Disposition
    const authGet = await fetch(`${app.url}${ticket.fileUrl}`, { headers: alice.client.headers });
    expect(authGet.status).toBe(200);
    expect(authGet.headers.get("content-type")).toBe("application/pdf");
    expect(authGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(authGet.headers.get("content-disposition")).toContain('inline; filename="receipt.pdf"');
    expect(await authGet.text()).toBe("%PDF-1.4 receipt");

    // Browser POST /uploads (multipart/form-data)
    const form = new FormData();
    form.append("file", new File(["a,b\n1,2\n"], "bank.csv", { type: "text/csv" }));
    const postRes = await fetch(`${app.url}/uploads`, {
      method: "POST",
      headers: alice.client.headers,
      body: form,
    });
    expect(postRes.status).toBe(201);
    const postJson = (await postRes.json()) as { id: string; url: string };
    const csvRes = await fetch(`${app.url}${postJson.url}`, { headers: alice.client.headers });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-disposition")).toContain("attachment;");
    expect(await csvRes.text()).toBe("a,b\n1,2\n");

    // Expired token test (tokenTtlMs: 15ms)
    const shortApp = track(createAppHarness({ attachments: { tokenTtlMs: 15 } }));
    const shortTicket = await shortApp.asBdfl().callTool<{ uploadUrl: string }>("request_upload_url", {
      filename: "late.txt",
      contentType: "text/plain",
    });
    await Bun.sleep(30);
    const expired = await fetch(shortTicket.uploadUrl, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "too late",
    });
    expect(expired.status).toBe(410);

    // Custom onRequest route shares Patchwork auth & sealKey
    const whoRes = await fetch(`${app.url}/api/whoami`, { headers: alice.client.headers });
    expect(whoRes.status).toBe(200);
    expect(await whoRes.json()).toEqual({ memberId: alice.id, hasSealKey: true, origin: app.url });
  });
});

describe("v0.17 P2 atomic multi-doc batch patches", () => {
  const schemas: DocumentSchemas = {
    contacts: {
      read: "all",
      collections: {
        contacts: {
          kind: "keyed",
          add: "all",
          fields: {
            name: { type: "string", required: true },
          },
        },
      },
    },
    flows: {
      read: "all",
      collections: {
        flows: {
          kind: "array",
          add: "all",
          fields: {
            id: { type: "string", required: true },
            contactId: {
              type: "string",
              required: true,
              ref: { doc: "contacts", collection: "contacts" },
            },
          },
        },
      },
    },
  };

  it("commits cross-doc ref creation atomically via MCP patch_documents and rolls back on failure", async () => {
    const app = track(
      createAppHarness({
        schemas,
        docs: { contacts: { contacts: {} }, flows: { flows: [] } },
      }),
    );
    const bdfl = app.asBdfl();

    // 1. Atomic success: add contact c-acme + add flow referencing c-acme in one transaction
    const batch = await bdfl.patchBatch([
      { doc: "contacts", patch: [{ op: "add", path: "/contacts/c-acme", value: { name: "Acme Ltd" } }] },
      { doc: "flows", patch: [{ op: "add", path: "/flows/-", value: { id: "f1", contactId: "c-acme" } }] },
    ]);
    expect(batch.results).toHaveLength(2);
    expect(Object.keys((await bdfl.read<{ contacts: Record<string, unknown> }>("contacts")).contacts)).toEqual(["c-acme"]);
    expect((await bdfl.read<{ flows: Array<{ contactId: string }> }>("flows")).flows[0]!.contactId).toBe("c-acme");

    // 2. Atomic rollback: add contact c-ghost + flow referencing non-existent c-missing -> neither saved!
    await expect(
      bdfl.patchBatch([
        { doc: "contacts", patch: [{ op: "add", path: "/contacts/c-ghost", value: { name: "Ghost" } }] },
        { doc: "flows", patch: [{ op: "add", path: "/flows/-", value: { id: "f2", contactId: "c-missing" } }] },
      ]),
    ).rejects.toThrow(/contactId/i);

    const contactsAfter = await bdfl.read<{ contacts: Record<string, unknown> }>("contacts");
    expect(Object.keys(contactsAfter.contacts)).toEqual(["c-acme"]);
  });

  it("supports atomic batch-patch over WebSocket", async () => {
    const app = track(
      createAppHarness({
        schemas,
        docs: { contacts: { contacts: {} }, flows: { flows: [] } },
      }),
    );
    const bdfl = app.asBdfl();
    const ws = await bdfl.subscribe("flows");
    await ws.nextPatch("flows");

    ws.sendBatchPatch([
      { doc: "contacts", patch: [{ op: "add", path: "/contacts/c-ws", value: { name: "WS Vendor" } }] },
      { doc: "flows", patch: [{ op: "add", path: "/flows/-", value: { id: "f-ws", contactId: "c-ws" } }] },
    ]);

    const update = await ws.waitFor((m) => m.type === "patch" && m.doc === "flows" && JSON.stringify(m.patch).includes("c-ws"));
    expect(update.doc).toBe("flows");
    expect(Object.keys((await bdfl.read<{ contacts: Record<string, unknown> }>("contacts")).contacts)).toEqual(["c-ws"]);
  });
});
