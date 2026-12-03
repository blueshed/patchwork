import { afterEach, describe, expect, test } from "bun:test";
import type { RolesSource } from "./access.ts";
import { buildAgentMcpConfig } from "./client/helpers.ts";
import type { CollectionViewDefinition } from "./collection-views.ts";
import { parseMcpCliArgs, runMcpDoctor } from "./mcp-cli.ts";
import type { DocumentSchemas } from "./schema.ts";
import { createAppHarness, type AppHarness } from "./test-harness.ts";

const harnesses: AppHarness[] = [];

afterEach(() => {
  while (harnesses.length > 0) harnesses.pop()!.stop();
});

const ROLES_SOURCE: RolesSource = { doc: "team", collection: "members", memberField: "memberId", rolesField: "roles" };

const CAFE_SCHEMAS: DocumentSchemas = {
  workspace: { read: "all", write: "bdfl", fields: { title: { type: "string" } } },
  team: {
    read: "all",
    write: "bdfl",
    collections: {
      members: {
        kind: "keyed",
        fields: {
          memberId: { type: "string", required: true },
          name: { type: "string", required: true },
          roles: { type: "string" },
        },
      },
    },
  },
  menu: {
    read: "all",
    write: "all",
    collections: {
      items: {
        kind: "keyed",
        preventRemoveWhen: [{ doc: "supplies", collection: "items", keyField: "itemId" }],
        fields: {
          name: { type: "string", required: true, immutable: true },
          stock: { type: "number", required: true, min: 0 },
          status: { type: "string", enum: ["active", "retired"], fill: { kind: "initial", value: "active" } },
        },
      },
    },
  },
  supplies: {
    read: { any: ["all", "holder"] },
    write: "all",
    collections: {
      items: {
        kind: "keyed",
        capabilityField: "code",
        readItem: { any: [{ role: "buyer" }, { party: "supplier" }, "holder"] },
        fields: {
          itemId: { type: "string", required: true, ref: { doc: "menu", collection: "items", where: { status: "active" } } },
          supplier: { type: "string", required: true, hasRole: "supplier" },
          qty: { type: "number", required: true, min: 1 },
          note: { type: "string", editableWhen: { where: { status: "ordered" } } },
          code: { type: "string", fill: { kind: "secret" } },
          status: {
            type: "string",
            enum: ["ordered", "delivered"],
            fill: { kind: "initial", value: "ordered" },
            moves: [{ from: "ordered", to: "delivered", by: { party: "supplier" } }],
          },
        },
        effects: [
          {
            on: "move",
            statusField: "status",
            from: "ordered",
            to: "delivered",
            targetDoc: "menu",
            targetCollection: "items",
            keyField: "itemId",
            targetField: "stock",
            delta: { field: "qty", sign: 1 },
          },
        ],
      },
    },
  },
};

const COLLECTION_VIEWS: CollectionViewDefinition[] = [
  {
    name: "supply-board",
    from: "supplies",
    collection: "items",
    filterParams: { status: "status" },
    searchFields: ["note"],
    paginate: { defaultLimit: 5 },
    rollups: { totalQty: { op: "sum", field: "qty" } },
  },
];

describe("Track 3 (#60–#63): MCP discovery, live SSE + presence, CLI doctor, and patchwork/test harness", () => {
  test("#60: exposes rich schema descriptions, tool hints, URI templates, expectedRev, and dryRun", async () => {
    const h = createAppHarness({
      schemas: CAFE_SCHEMAS,
      rolesSource: ROLES_SOURCE,
      collectionViews: COLLECTION_VIEWS,
      docs: {
        workspace: { title: "Cafe" },
        team: { members: { bdfl: { memberId: "bdfl", name: "Peter", roles: "buyer, supplier" } } },
        menu: { items: { cro: { name: "Croissant", stock: 10, status: "active" } } },
        supplies: { items: {} },
      },
    });
    harnesses.push(h);
    const bdfl = h.asBdfl();

    // 1. initialize advertises resources.subscribe: true and returns Mcp-Session-Id
    const init = await bdfl.mcp("initialize");
    expect(init.sessionId).toBeTruthy();
    expect((init.result?.capabilities as { resources: { subscribe: boolean }; prompts?: object }).resources.subscribe).toBe(true);
    expect((init.result?.capabilities as { prompts?: object }).prompts).toBeDefined();
    expect(String(init.result?.instructions ?? "")).toContain("expectedRev");

    // 1b. Built-in patchwork://guide resource and patchwork-guide prompt
    const resList = await bdfl.mcp("resources/list");
    expect((resList.result?.resources as Array<{ uri: string }>).some((r) => r.uri === "patchwork://guide")).toBe(true);
    const guideRes = await bdfl.mcp("resources/read", { uri: "patchwork://guide" });
    const guideText = ((guideRes.result?.contents as Array<{ text: string }>)[0]?.text) ?? "";
    expect(guideText).toContain("doc://supplies");
    expect(guideText).toContain("moves:ordered->delivered");

    const promptsRes = await bdfl.mcp("prompts/list");
    expect((promptsRes.result?.prompts as Array<{ name: string }>).some((p) => p.name === "patchwork-guide")).toBe(true);
    const promptGet = await bdfl.mcp("prompts/get", { name: "patchwork-guide" });
    const promptText = ((promptGet.result?.messages as Array<{ content: { text: string } }>)[0]?.content.text) ?? "";
    expect(promptText).toContain("Patchwork Live App Guide");

    // 2. tools/list has tool annotations and rich schema rules (moves, ref, hasRole, immutable, fills, effects, preventRemoveWhen)
    const toolsRes = await bdfl.mcp("tools/list");
    const tools = toolsRes.result?.tools as Array<{
      name: string;
      description: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    const getDocTool = tools.find((t) => t.name === "get_document")!;
    const patchTool = tools.find((t) => t.name === "patch_document")!;
    expect(getDocTool.annotations?.readOnlyHint).toBe(true);
    expect(patchTool.annotations?.destructiveHint).toBe(true);
    expect(patchTool.description).toContain("immutable");
    expect(patchTool.description).toContain("ref:menu/items where status=active");
    expect(patchTool.description).toContain("hasRole:supplier");
    expect(patchTool.description).toContain("editableWhen:status=ordered");
    expect(patchTool.description).toContain("moves:ordered->delivered(party:supplier)");
    expect(patchTool.description).toContain("server-filled:");
    expect(patchTool.description).toContain("preventRemoveWhen: supplies/items");
    expect(patchTool.description).toContain("effects: move(ordered->delivered)->menu.stock(+qty)");

    // 3. resources/templates/list includes doc://{name} and parameterized supply-board template
    const tplRes = await bdfl.mcp("resources/templates/list");
    const templates = tplRes.result?.resourceTemplates as Array<{ uriTemplate: string }>;
    expect(templates.map((t) => t.uriTemplate)).toContain("doc://{name}");
    expect(templates.map((t) => t.uriTemplate)).toContain("doc://supply-board{?status,q,page,limit}");

    // 4. dryRun evaluates rules and returns diff + preview WITHOUT mutating disk or rev
    await bdfl.read("menu"); // ensure menu loaded at rev 1
    const dry = await bdfl.patch<{ items: { cro: { stock: number } } }>(
      "menu",
      [{ op: "replace", path: "/items/cro/stock", value: 99 }],
      { dryRun: true },
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.wouldChange).toBe(true);
    expect(dry.document.items.cro.stock).toBe(99);
    expect(dry.rev).toBe(1);
    const stillTen = await bdfl.read<{ items: { cro: { stock: number } } }>("menu");
    expect(stillTen.items.cro.stock).toBe(10);

    // 5. expectedRev accepts matching rev (1 -> 2) and refuses stale rev (1)
    const okPatch = await bdfl.patch<{ items: { cro: { stock: number } } }>(
      "menu",
      [{ op: "replace", path: "/items/cro/stock", value: 15 }],
      { expectedRev: 1 },
    );
    expect(okPatch.rev).toBe(2);
    expect(okPatch.document.items.cro.stock).toBe(15);

    const stale = await bdfl.tryPatch(
      "menu",
      [{ op: "replace", path: "/items/cro/stock", value: 20 }],
      { expectedRev: 1 },
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toContain("Revision conflict");
  });

  test("#61: live MCP SSE delivers notifications/resources/updated and counts active MCP agent in live presence", async () => {
    const h = createAppHarness({
      schemas: CAFE_SCHEMAS,
      rolesSource: ROLES_SOURCE,
      collectionViews: COLLECTION_VIEWS,
      docs: {
        workspace: { title: "Cafe" },
        team: { members: { bdfl: { memberId: "bdfl", name: "Peter", roles: "buyer, supplier" } } },
        menu: { items: { cro: { name: "Croissant", stock: 10, status: "active" } } },
        supplies: { items: {} },
      },
    });
    harnesses.push(h);

    const bdfl = h.asBdfl();
    const bot = await h.asAgent("Stock Bot", bdfl);

    // Before SSE connects, Stock Bot is offline in members presence
    const membersBefore = await bdfl.read<{ agents: Array<{ id: string; isOnline: boolean; sessions: number }> }>("members");
    expect(membersBefore.agents.find((a) => a.id === bot.id)?.isOnline).toBe(false);

    // Stock Bot opens live MCP SSE session subscribed to doc://menu
    const sse = await bot.client.openMcpSse(["doc://menu"]);

    // Now Stock Bot shows up online with 1 active session in live presence!
    const membersOnline = await bdfl.read<{ agents: Array<{ id: string; isOnline: boolean; sessions: number }> }>("members");
    const onlineBot = membersOnline.agents.find((a) => a.id === bot.id)!;
    expect(onlineBot.isOnline).toBe(true);
    expect(onlineBot.sessions).toBe(1);

    // BDFL patches menu -> Stock Bot receives live notifications/resources/updated over SSE!
    await bdfl.patch("menu", [{ op: "replace", path: "/items/cro/stock", value: 25 }]);
    const notif = await sse.nextNotification();
    expect(notif.method).toBe("notifications/resources/updated");
    expect(notif.params.uri).toBe("doc://menu");

    // Closing the MCP session drops Stock Bot back offline immediately
    await sse.close();
    const membersAfter = await bdfl.read<{ agents: Array<{ id: string; isOnline: boolean; sessions: number }> }>("members");
    expect(membersAfter.agents.find((a) => a.id === bot.id)?.isOnline).toBe(false);
  });

  test("#62 & #63: CLI flags, --doctor, Copy MCP config builder, and concise human+agent+holder story", async () => {
    // CLI arg parsing
    const parsed = parseMcpCliArgs(["--url", "http://localhost:4000", "--token=abc", "--code", "xyz", "--doctor"]);
    expect(parsed).toEqual({ url: "http://localhost:4000", token: "abc", code: "xyz", doctor: true, help: false });

    // Copy MCP config JSON generator
    const cfg = JSON.parse(buildAgentMcpConfig("https://cafe.example.com", "/auth/tok-123", "Stock Bot")) as {
      mcpServers: { "patchwork-stock-bot": { command: string; args: string[] } };
    };
    expect(cfg.mcpServers["patchwork-stock-bot"].command).toBe("bunx");
    expect(cfg.mcpServers["patchwork-stock-bot"].args).toEqual([
      "patchwork-mcp",
      "--url",
      "https://cafe.example.com/mcp",
      "--token",
      "tok-123",
    ]);

    // Story via createAppHarness: BDFL, invited supplier Nick, agent bot, and capability holder
    const h = createAppHarness({
      schemas: CAFE_SCHEMAS,
      rolesSource: ROLES_SOURCE,
      collectionViews: COLLECTION_VIEWS,
      docs: {
        workspace: { title: "Cafe" },
        team: { members: { bdfl: { memberId: "bdfl", name: "Peter", roles: "buyer" } } },
        menu: { items: { cro: { name: "Croissant", stock: 5, status: "active" } } },
        supplies: { items: {} },
      },
    });
    harnesses.push(h);

    const bdfl = h.asBdfl();
    const nick = await h.invite("Nick");
    await bdfl.patch("team", [
      { op: "add", path: "/members/nick", value: { memberId: nick.id, name: "Nick", roles: "supplier" } },
    ]);

    // BDFL orders 12 croissants from Nick; server fills secret capability code
    const added = await bdfl.patch<{ items: { s1: { code: string; status: string } } }>("supplies", [
      { op: "add", path: "/items/s1", value: { itemId: "cro", supplier: nick.id, qty: 12, note: "Morning" } },
    ]);
    const code = added.document.items.s1.code;
    expect(code.length).toBeGreaterThan(16);

    // Doctor check succeeds with Nick's token AND with the capability code, and fails with a bad token
    const okDoc = await runMcpDoctor({ url: h.url, token: nick.token });
    expect(okDoc.ok).toBe(true);
    expect(okDoc.documents).toContain("supplies");

    const codeDoc = await runMcpDoctor({ url: h.url, code });
    expect(codeDoc.ok).toBe(true);
    expect(codeDoc.documents).toContain("supplies");
    expect(codeDoc.documents).toContain("supply-board");

    const badDoc = await runMcpDoctor({ url: h.url, token: "wrong-token" });
    expect(badDoc.ok).toBe(false);
    expect(badDoc.error).toContain("401");

    // Holder reads their single supply via capability code and cannot mark it delivered
    const holder = h.asHolder(code);
    const holderBoard = await holder.read<{ total: number; totalQty: number }>("supply-board");
    expect(holderBoard.total).toBe(1);
    expect(holderBoard.totalQty).toBe(12);
    const refused = await holder.tryPatch("supplies", [{ op: "replace", path: "/items/s1/status", value: "delivered" }]);
    expect(refused.ok).toBe(false);

    // Nick's agent delivers s1 -> menu stock jumps 5 -> 17
    const nickBot = await h.asAgent("Nick Bot", nick.client);
    await nickBot.client.patch("supplies", [{ op: "replace", path: "/items/s1/status", value: "delivered" }]);
    const menu = await bdfl.read<{ items: { cro: { stock: number } } }>("menu");
    expect(menu.items.cro.stock).toBe(17);
  });
});
