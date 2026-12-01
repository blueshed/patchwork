import { describe, expect, test } from "bun:test";
import { escapeHtml, renderDocumentsHtml, renderNotePage } from "./ssr.ts";

describe("Server-side Light DOM hydration (SSR)", () => {
  const shellHtml = `<!doctype html><html><body><main data-doc="workspace"></main></body></html>`;

  test("hydrates nested doc:// cards, keyed items sorted by order, and data-rev stamps", async () => {
    const docs = {
      workspace: {
        cards: [
          { tag: "checklist-card", ref: "doc://checklist", dataItemTag: "checklist-item" },
        ],
      },
      checklist: {
        title: "Groceries",
        items: {
          b: { text: "Bread", done: true, order: 2 },
          a: { text: "Apples", done: false, order: 1 },
        },
      },
    };

    const res = renderDocumentsHtml(
      new Response(shellHtml, { headers: { "content-type": "text/html" } }),
      docs,
      (name) => (name === "checklist" ? 4 : 1),
    );
    const html = await res.text();

    expect(html).toContain('data-doc="workspace"');
    expect(html).toContain('data-doc="checklist"');
    expect(html).toContain('data-rev="4"');
    expect(html).toContain('title="Groceries"');
    expect(html).toContain("data-items-keyed");

    expect(html.indexOf('text="Apples"')).toBeLessThan(html.indexOf('text="Bread"'));
    expect(html).toContain('data-key="a"');
    expect(html).toContain("done");
  });

  test("switches root main document for /p/:page routes and strips dangerous attributes", async () => {
    const docs = {
      notes: {
        title: 'Safe "quoted" title',
        oncontentvisibilityautostatechange: "alert(1)",
        oncommand: "alert(2)",
        style: "position:fixed",
      },
    };

    const res = renderDocumentsHtml(
      new Response(shellHtml, { headers: { "content-type": "text/html" } }),
      docs,
      () => 2,
      "notes",
    );
    const html = await res.text();

    expect(html).toContain('data-doc="notes"');
    expect(html).toContain('title="Safe &quot;quoted&quot; title"');
    expect(html).not.toContain("oncontentvisibilityautostatechange");
    expect(html).not.toContain("oncommand");
    expect(html).not.toContain("style=");
  });

  test("renders escaped standalone note pages for auth gates and errors", async () => {
    expect(escapeHtml(`<b>"x" & y</b>`)).toBe("&lt;b&gt;&quot;x&quot; &amp; y&lt;/b&gt;");
    const res = renderNotePage("Removed <for> testing", 410);
    expect(res.status).toBe(410);
    expect(await res.text()).toContain("Removed &lt;for&gt; testing");
  });
});
