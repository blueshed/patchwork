// Probes behind feedback/0.18.0.md. Run: bun feedback/probes.ts
// Each prints what 0.18.0 does; nothing here asserts, and nothing outside a temp folder is written.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonDocumentStore } from "../src/core/store.ts";
import { createAppHarness } from "../src/core/test-harness.ts";

const say = (label: string, value: unknown) => console.log(`${label}\n    ${JSON.stringify(value)}`);

// 1, 2, 3: a move's rules skipped by an add; an item field's read rule; a sequence reused
{
  const h = createAppHarness({
    docs: { flows: { items: {} } },
    schemas: {
      flows: {
        collections: {
          items: {
            kind: "keyed",
            fields: {
              title: { type: "string", required: true },
              cost: { type: "number", read: "bdfl" },
              no: { type: "number", fill: { kind: "sequence" } },
              inkedBy: { type: "string" },
              state: {
                type: "string",
                enum: ["draft", "pencil", "ink", "void"],
                moves: [
                  { from: "draft", to: "pencil", by: "all" },
                  { from: "pencil", to: "ink", by: "human", stampActor: "inkedBy" },
                  { from: "ink", to: "void", by: "bdfl" },
                ],
              },
            },
          },
        },
      },
    },
  });
  try {
    const boss = h.asBdfl();
    const ann = await h.invite("Ann");
    const bot = await h.asAgent("claude", ann.client);
    await boss.patch("flows", [{ op: "add", path: "/items/a", value: { title: "A", cost: 99, state: "draft" } }]);

    const added = await bot.client.tryPatch<{ items: Record<string, { state: string; inkedBy?: string }> }>("flows", [
      { op: "add", path: "/items/z", value: { title: "Z", state: "ink" } },
    ]);
    say(
      "1. An agent adds a flow already in ink (pencil -> ink is by: human, stampActor: inkedBy):",
      added.ok ? { added: true, state: added.data.document.items.z?.state, inkedBy: added.data.document.items.z?.inkedBy ?? null } : added,
    );
    await bot.client.patch("flows", [{ op: "replace", path: "/items/a/state", value: "pencil" }]);
    say("   The same agent inking by the move:", await bot.client.tryPatch("flows", [{ op: "replace", path: "/items/a/state", value: "ink" }]));

    const seen = await ann.client.read<{ items: Record<string, { cost?: number }> }>("flows");
    say('2. A member reads an item field declared read: "bdfl":', { cost: seen.items.a?.cost ?? null });

    await boss.patch("flows", [{ op: "add", path: "/items/b", value: { title: "B", state: "draft" } }]);
    const b = (await boss.read<{ items: Record<string, { no: number }> }>("flows")).items.b?.no;
    await boss.patch("flows", [{ op: "remove", path: "/items/b" }]);
    const c = await boss.patch<{ items: Record<string, { no: number }> }>("flows", [
      { op: "add", path: "/items/c", value: { title: "C", state: "draft" } },
    ]);
    say("3. Sequence numbers: b's, then (b removed) c's:", [b, c.document.items.c?.no]);
  } finally {
    h.stop();
  }
}

// 4: expectedRev across a restart
{
  const dir = mkdtempSync(join(tmpdir(), "patchwork-probe-"));
  writeFileSync(join(dir, "note.json"), JSON.stringify({ text: "one" }));
  const first = new JsonDocumentStore(dir);
  await first.get("note");
  const read = first.getRevision("note");
  await first.patch("note", [{ op: "replace", path: "/text", value: "two" }]);
  const second = new JsonDocumentStore(dir);
  await second.get("note");
  say("4. Rev an agent read; rev after someone else's write; rev after a restart:", [
    read,
    first.getRevision("note"),
    second.getRevision("note"),
  ]);
}

// 5: one row of a nested collection
{
  const h = createAppHarness({
    docs: { flows: { items: { f1: { title: "F", splits: [{ what: "a", amount: 1 }, { what: "b", amount: 2 }] } } } },
    schemas: {
      flows: {
        collections: {
          items: {
            kind: "keyed",
            fields: { title: { type: "string" } },
            nested: { splits: { fields: { what: { type: "string" }, amount: { type: "number" } } } },
          },
        },
      },
    },
  });
  try {
    const boss = h.asBdfl();
    say("5. One split's amount replaced:", await boss.tryPatch("flows", [{ op: "replace", path: "/items/f1/splits/0/amount", value: 5 }]));
    say("   One split appended:", await boss.tryPatch("flows", [{ op: "add", path: "/items/f1/splits/-", value: { what: "c", amount: 3 } }]));
  } finally {
    h.stop();
  }
}

// 6: what one field's write costs as a document grows, over a socket
for (const scoped of [false, true])
  for (const n of [1_000, 10_000, 50_000]) {
    const items: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) items[`f${i}`] = { title: `Flow ${i}`, bookId: `b${i % 50}`, amount: i, state: "draft" };
    const h = createAppHarness({
      docs: { flows: { items }, "book-members": { items: { m1: { bookId: "b1", memberId: "bdfl" } } } },
      schemas: {
        "book-members": {
          collections: { items: { kind: "keyed", fields: { bookId: { type: "string" }, memberId: { type: "string" } } } },
        },
        flows: {
          collections: {
            items: {
              kind: "keyed",
              ...(scoped
                ? { readItem: { scope: { doc: "book-members", collection: "items", scopeField: "bookId", memberField: "memberId" } } }
                : {}),
              fields: { title: { type: "string" }, bookId: { type: "string" }, amount: { type: "number" }, state: { type: "string" } },
            },
          },
        },
      },
    });
    try {
      const ws = await h.asBdfl().subscribe("flows");
      const times: number[] = [];
      for (let i = 0; i < 6; i++) {
        const from = ws.messages.length,
          t = performance.now();
        ws.sendPatch("flows", [{ op: "replace", path: "/items/f1/title", value: `x${i}` }]);
        await ws.waitFor((m) => ws.messages.indexOf(m) >= from && (m.type === "patch" || m.type === "error"), 30_000);
        times.push(performance.now() - t);
      }
      const ms = times.slice(1).reduce((a, b) => a + b, 0) / 5;
      say(`6. ${n} rows, ${scoped ? "one book of 50 seen (readItem scope)" : "every row shared"}: ms per one-field write`, Math.round(ms));
      ws.close();
    } finally {
      h.stop();
    }
  }
