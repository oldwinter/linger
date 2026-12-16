import { createHash } from "node:crypto";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { renderGraphVisualization } from "../../src/memory/graph/visualize.js";
import { wikiGraph, wikiNode } from "./wiki-graph-fixture.js";
describe("native Wiki graph visualization", () => {
  it("embeds native nodes and edges and escapes script-breaking content", () => {
    const graph = wikiGraph([
      wikiNode("topics/a", {
        title: "</script><script>bad()</script>",
        type: "Topic",
        body: "private body",
      }),
    ]);
    graph.root = "internal-agent";
    const html = renderGraphVisualization(graph, { embedded: true });
    expect(html).not.toContain("</script><script>bad()");
    expect(html).not.toContain('"root":"internal-agent"');
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("node.body");
    expect(html).not.toContain("subjectKey");
    expect(html).not.toContain("similar_to");
    expect(html).toContain('aria-label="Node type filters"');
    expect(html).toContain("checkbox.checked=true");
    expect(html).toContain('"Topic":"#8b5cf6"');
  });
  it("omits the view-reset control and handler while retaining zoom and pan", () => {
    const html = renderGraphVisualization(wikiGraph([wikiNode("topics/a")]));
    expect(html).not.toContain("Reset view");
    expect(html).not.toContain('id="reset"');
    expect(html).not.toContain("querySelector('#reset')");
    expect(html).not.toContain("cdn.jsdelivr.net");
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain('aria-label="Search graph"');
    expect(html).toContain('aria-label="Node type filters"');
  });
  it("renders, filters, zooms and opens details using just the hashed inline script", () => {
    const html = renderGraphVisualization(
      wikiGraph(
        [
          wikiNode("topics/a", { title: "Alpha", body: "Local content" }),
          wikiNode("projects/b", { title: "Beta" }),
        ],
        [{ source: "topics/a", target: "projects/b" }],
      ),
    );
    const dom = new JSDOM(html, {
      runScripts: "dangerously",
      pretendToBeVisual: true,
    });
    try {
      const { document } = dom.window;
      expect(document.querySelectorAll("[src], [href]")).toHaveLength(0);
      expect(document.scripts).toHaveLength(1);
      const hash = createHash("sha256")
        .update(document.scripts[0]!.textContent)
        .digest("base64");
      expect(
        document.querySelector("meta[http-equiv]")?.getAttribute("content"),
      ).toContain(`script-src 'sha256-${hash}';`);
      expect(document.querySelectorAll("circle")).toHaveLength(2);
      expect(document.querySelectorAll("line")).toHaveLength(1);
      const svg = document.querySelector("svg")!;
      svg.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: -200 }));
      expect(svg.querySelector("g")?.getAttribute("transform")).toContain(
        "scale(1.",
      );
      svg
        .querySelector("circle")!
        .dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key: "Enter" }),
        );
      expect(document.querySelector("#details pre")?.textContent).toBe(
        "Local content",
      );
      const input = document.querySelector("input")!;
      input.value = "beta";
      input.dispatchEvent(new dom.window.Event("input"));
      expect(document.querySelectorAll("circle")).toHaveLength(1);
      expect(document.querySelectorAll("line")).toHaveLength(0);
      document.getElementById("select-none")!.click();
      expect(document.querySelectorAll("circle")).toHaveLength(0);
      document.getElementById("select-all")!.click();
      expect(document.querySelector("circle")?.getAttribute("aria-label")).toBe(
        "Beta",
      );
    } finally {
      dom.window.close();
    }
  });
  it("embeds indexed timeline events with script-safe titles", () => {
    const html = renderGraphVisualization(wikiGraph([wikiNode("topics/a")]), {
      events: [{ id: "one", day: "2026-09-01", title: "</script>Event" }],
    });
    expect(html).toContain(
      '"timelineEvents":[{"id":"one","day":"2026-09-01","title":"\\u003c/script>Event"}]',
    );
    expect(html).not.toContain("</script>Event");
  });
  it("uses native directed source and target fields", () => {
    const graph = wikiGraph(
      [wikiNode("a"), wikiNode("b")],
      [{ source: "a", target: "b" }],
    );
    expect(renderGraphVisualization(graph)).toContain(
      '"edges":[{"source":"a","target":"b","strength":0.5,"kinds":["link"],"weights":{"link":0.5}}]',
    );
  });
  it("draws one edge per pair carrying every tie between the pages", () => {
    const graph = {
      ...wikiGraph(
        [wikiNode("a"), wikiNode("b"), wikiNode("c")],
        [{ source: "a", target: "b" }],
      ),
      inferredEdges: [
        {
          source: "b",
          target: "a",
          kind: "mention" as const,
          weight: 0.7,
          count: 1,
        },
        {
          source: "a",
          target: "c",
          kind: "mention" as const,
          weight: 0.4,
          count: 1,
        },
        {
          source: "c",
          target: "a",
          kind: "mention" as const,
          weight: 0.9,
          count: 1,
        },
      ],
    };
    expect(renderGraphVisualization(graph)).toContain(
      '"edges":[' +
        '{"source":"a","target":"b","strength":0.7,"kinds":["link","mention"],"weights":{"link":0.5,"mention":0.7}},' +
        '{"source":"a","target":"c","kind":"mention","strength":0.9,"kinds":["mention"],"weights":{"mention":0.9}}]',
    );
  });
});
