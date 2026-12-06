import type { WikiGraphNode } from "@/features/memory/wiki-graph-model";

const adjacencyCache = new WeakMap<
  ReadonlyMap<string, WikiGraphNode>,
  Map<string, Set<string>>
>();

/**
 * How `fromKey` reaches `toKey` when at least one page sits between them.
 * A direct link, the same page, or no chain is not a path to tell.
 */
export function wikiReach(
  nodes: ReadonlyMap<string, WikiGraphNode>,
  fromKey: string,
  toKey: string,
): WikiGraphNode[] | undefined {
  if (!fromKey || !toKey || fromKey === toKey) return;
  if (!nodes.has(fromKey) || !nodes.has(toKey)) return;
  const adjacency = getAdjacency(nodes);
  const previous = new Map<string, string | null>();
  previous.set(fromKey, null);
  const queue = [fromKey];
  let head = 0;
  let found = false;
  while (head < queue.length && !found) {
    const current = queue[head]!;
    head += 1;
    const neighbors = adjacency.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (previous.has(next)) continue;
      previous.set(next, current);
      if (next === toKey) {
        found = true;
        break;
      }
      queue.push(next);
    }
  }
  if (!previous.has(toKey)) return;
  const keys: string[] = [];
  let cursor: string | null | undefined = toKey;
  while (cursor) {
    keys.push(cursor);
    const before = previous.get(cursor);
    if (before == null) break;
    cursor = before;
  }
  keys.reverse();
  if (keys.length < 3) return;
  return keys.flatMap((key) => {
    const node = nodes.get(key);
    return node ? [node] : [];
  });
}

/** The page key whose document route is `path`. */
export function pageKeyForHref(
  hrefs: ReadonlyMap<string, string>,
  path: string,
): string | undefined {
  for (const [key, href] of hrefs) {
    if (href === path) return key;
  }
  return;
}

function getAdjacency(
  nodes: ReadonlyMap<string, WikiGraphNode>,
): Map<string, Set<string>> {
  const cached = adjacencyCache.get(nodes);
  if (cached) return cached;
  const adjacency = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    let fromNeighbors = adjacency.get(from);
    if (!fromNeighbors) {
      fromNeighbors = new Set<string>();
      adjacency.set(from, fromNeighbors);
    }
    fromNeighbors.add(to);
    let toNeighbors = adjacency.get(to);
    if (!toNeighbors) {
      toNeighbors = new Set<string>();
      adjacency.set(to, toNeighbors);
    }
    toNeighbors.add(from);
  };
  for (const node of nodes.values()) {
    for (const link of node.links) addEdge(node.id, link);
    for (const backlink of node.backlinks) addEdge(node.id, backlink);
  }
  adjacencyCache.set(nodes, adjacency);
  return adjacency;
}
