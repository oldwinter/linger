import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { WikiGraphNode } from "@/features/memory/wiki-graph-model";

import { wikiReach } from "./wiki-reach";

// Covers commit fd65469fe (wiki-reach-bfs-shortest-path-and-adjacency-symmetry).

function oracleUndirectedDistance(
  nodes: ReadonlyMap<string, WikiGraphNode>,
  fromKey: string,
  toKey: string,
): number | undefined {
  if (!nodes.has(fromKey) || !nodes.has(toKey)) return undefined;
  if (fromKey === toKey) return 0;

  const adj = new Map<string, Set<string>>();
  const add = (a: string, b: string) => {
    if (a === b || !nodes.has(a) || !nodes.has(b)) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };
  for (const node of nodes.values()) {
    for (const l of node.links) add(node.id, l);
    for (const b of node.backlinks) add(node.id, b);
  }

  const dist = new Map<string, number>([[fromKey, 0]]);
  const queue = [fromKey];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i]!;
    const d = dist.get(cur)!;
    for (const nxt of adj.get(cur) ?? []) {
      if (dist.has(nxt)) continue;
      if (nxt === toKey) return d + 1;
      dist.set(nxt, d + 1);
      queue.push(nxt);
    }
  }
  return undefined;
}

describe("wikiReach BFS shortest path and undirected symmetry [fd65469fe]", () => {
  const nodeIds = ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"] as const;
  const edgeTargetArb = fc.constantFrom(...nodeIds, "dangling-x", "dangling-y");

  const graphArb = fc
    .subarray([...nodeIds], { minLength: 1 })
    .chain((presentIds) =>
      fc
        .array(
          fc.record({
            backlinks: fc.array(edgeTargetArb, { maxLength: 3 }),
            links: fc.array(edgeTargetArb, { maxLength: 3 }),
          }),
          { minLength: presentIds.length, maxLength: presentIds.length },
        )
        .map((specs) => {
          const map = new Map<string, WikiGraphNode>();
          presentIds.forEach((id, idx) => {
            map.set(id, {
              backlinks: specs[idx]!.backlinks,
              id,
              kind: "page",
              label: id,
              links: specs[idx]!.links,
              path: `/t/t1/wiki/${id}`,
            } as unknown as WikiGraphNode);
          });
          return map;
        }),
    );

  it("matches exact undirected BFS shortest-path length, returns simple valid paths of length >= 3, and is symmetric", () => {
    fc.assert(
      fc.property(
        graphArb,
        fc.constantFrom(...nodeIds, "missing-node", ""),
        fc.constantFrom(...nodeIds, "missing-node", ""),
        (graph, fromKey, toKey) => {
          const forward = wikiReach(graph, fromKey, toKey);
          const backward = wikiReach(graph, toKey, fromKey);
          const dist = oracleUndirectedDistance(graph, fromKey, toKey);

          if (dist === undefined || dist <= 1) {
            expect(forward).toBeUndefined();
            expect(backward).toBeUndefined();
            return;
          }

          expect(forward).toBeDefined();
          expect(backward).toBeDefined();
          expect(forward!.length).toBe(dist + 1);
          expect(backward!.length).toBe(dist + 1);
          expect(forward!.length).toBeGreaterThanOrEqual(3);

          // Path endpoints and simplicity (no repeated nodes)
          expect(forward![0]!.id).toBe(fromKey);
          expect(forward!.at(-1)!.id).toBe(toKey);
          expect(new Set(forward!.map((n) => n.id)).size).toBe(forward!.length);

          // Every consecutive pair must be joined by a link or backlink edge in either direction
          for (let i = 0; i < forward!.length - 1; i += 1) {
            const u = forward![i]!;
            const v = forward![i + 1]!;
            const connected =
              u.links.includes(v.id) ||
              u.backlinks.includes(v.id) ||
              v.links.includes(u.id) ||
              v.backlinks.includes(u.id);
            expect(connected).toBe(true);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
