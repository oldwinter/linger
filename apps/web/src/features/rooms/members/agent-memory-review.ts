import type {
  TeamHubAgentMemoryRevision,
  TeamHubAgentMemoryState,
  TeamHubAgentMemoryUpdateRequest,
} from "@/features/teamhub/teamhub-types";

export type Review = NonNullable<TeamHubAgentMemoryUpdateRequest["review"]>;
export type Fact = NonNullable<
  TeamHubAgentMemoryState["review_facts"]
>[number] & {
  text: string;
  origin?: TeamHubAgentMemoryRevision;
};

// Only compare fields supplied by the server. Never infer a contradiction
// from similar prose, different sections, or two citations for one value.
export function memoryConflicts(
  state: TeamHubAgentMemoryState,
  history: readonly TeamHubAgentMemoryRevision[],
) {
  const lines = state.memory.split("\n");
  const facts = new Map<string, Fact>();
  const groups = new Map<string, Fact[]>();
  const reserved = new Set(state.reviews?.flatMap((review) => review.fact_ids));
  const available: Fact[] = [];
  const introduced = new Map<string, TeamHubAgentMemoryRevision>();
  for (const revision of history) {
    if (
      revision.revision > state.revision ||
      typeof revision.before_memory !== "string" ||
      typeof revision.after_memory !== "string"
    )
      continue;
    const existing = new Set(revision.before_memory.split("\n"));
    for (const line of revision.after_memory.split("\n")) {
      if (!existing.has(line) && !introduced.has(line))
        introduced.set(line, revision);
    }
  }
  for (const source of state.review_facts ?? []) {
    const text = lines[source.line];
    if (!text || facts.has(source.id)) continue;
    const origin = introduced.get(text);
    const fact = { ...source, text, ...(origin ? { origin } : {}) };
    facts.set(fact.id, fact);
    if (reserved.has(fact.id)) continue;
    available.push(fact);
    if (!fact.topic) continue;
    const key = JSON.stringify([
      fact.section,
      fact.topic.toLowerCase().replace(/\s+/gu, " "),
    ]);
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }
  const conflicts = [...groups.values()].filter(
    (group) => new Set(group.map((f) => f.value_key)).size > 1,
  );
  return { facts, available, conflicts };
}
