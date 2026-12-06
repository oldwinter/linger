import { describe, expect, it } from "vitest";

import type { WikiGraphNode } from "@/features/memory/wiki-graph-model";

import { pageKeyForHref, wikiReach } from "./wiki-reach";

function node(id: string, title: string, links: string[] = []): WikiGraphNode {
  return {
    backlinks: [],
    body: "",
    category: "Project",
    description: "",
    id,
    links,
    size: 1,
    tags: [],
    title,
  };
}

describe("wikiReach", () => {
  const monday = node("meetings/monday", "Monday", ["people/maya"]);
  const maya = node("people/maya", "Maya", ["projects/alpha"]);
  const alpha = node("projects/alpha", "Alpha");
  const nodes = new Map([
    [monday.id, monday],
    [maya.id, maya],
    [alpha.id, alpha],
  ]);

  it("names the page between the one you left and this one", () => {
    expect(
      wikiReach(nodes, "meetings/monday", "projects/alpha")?.map(
        (page) => page.title,
      ),
    ).toEqual(["Monday", "Maya", "Alpha"]);
  });

  it("stays quiet for a direct link, the same page, or no chain", () => {
    const direct = new Map([
      ["a", node("a", "A", ["b"])],
      ["b", node("b", "B")],
    ]);
    expect(wikiReach(direct, "a", "b")).toBeUndefined();
    expect(
      wikiReach(nodes, "projects/alpha", "projects/alpha"),
    ).toBeUndefined();
    expect(wikiReach(nodes, "projects/alpha", "missing")).toBeUndefined();
  });

  it("finds shortest paths across a 500-node undirected graph quickly", () => {
    const large = new Map<string, WikiGraphNode>();
    for (let index = 0; index < 500; index += 1) {
      const id = `pages/node-${index}`;
      const links: string[] = [];
      // Alternate edge directions to exercise both outgoing and incoming edges.
      if (index % 2 === 0 && index + 1 < 500) {
        links.push(`pages/node-${index + 1}`);
      }
      if (index % 2 === 1 && index - 1 >= 0) {
        links.push(`pages/node-${index - 1}`);
      }
      if (index % 2 === 1 && index + 1 < 500) {
        links.push(`pages/node-${index + 1}`);
      }
      if (index % 50 === 0 && index + 50 < 500) {
        links.push(`pages/node-${index + 50}`);
      }
      large.set(id, node(id, `Node ${index}`, links));
    }

    const startedAt = performance.now();
    const path = wikiReach(large, "pages/node-0", "pages/node-499");
    const reversePath = wikiReach(large, "pages/node-499", "pages/node-0");
    const elapsedMs = performance.now() - startedAt;

    expect(path).toBeDefined();
    expect(path![0]!.id).toBe("pages/node-0");
    expect(path!.at(-1)!.id).toBe("pages/node-499");
    // Shortest path jumps 0 -> 50 -> ... -> 450 (9 hops) + 450..499 (49 hops) = 59 nodes.
    expect(path).toHaveLength(59);
    expect(reversePath).toHaveLength(59);
    expect(elapsedMs).toBeLessThan(100);
  });
});

describe("pageKeyForHref", () => {
  it("finds the page key for a document route", () => {
    const hrefs = new Map([
      ["people/maya", "/t/tenant/documents/maya"],
      ["projects/alpha", "/t/tenant/documents/alpha"],
    ]);
    expect(pageKeyForHref(hrefs, "/t/tenant/documents/maya")).toBe(
      "people/maya",
    );
    expect(pageKeyForHref(hrefs, "/t/tenant/documents/nope")).toBeUndefined();
  });
});
