import { describe, expect, it } from "vitest";
import {
  normalizeWikiPageKey,
  queryPersonalKnowledge,
} from "../../src/memory/knowledge-query.js";
import type { ChunkSearchProvider } from "../../src/memory/chunk-index.js";
import {
  wikiPageRawSource,
  type RawSource,
} from "../../src/memory/search/source-store.js";
import { chunkSource } from "../../src/memory/search/chunks.js";

const identity = {
  agent_id: "agent_1",
  tenant_id: "tenant_1",
  user_artifact_owner_actor_id: "human_1",
};

function makeWikiSource(pageKey: string, title: string, markdown: string) {
  return wikiPageRawSource({
    identity,
    pageKey,
    title,
    documentId: `doc_${pageKey.replace(/[^a-z0-9]/giu, "_")}`,
    documentVersionId: `ver_${pageKey.replace(/[^a-z0-9]/giu, "_")}`,
    publishedAt: "2026-12-06T00:00:00.000Z",
    revision: "rev_1",
    markdown,
  });
}

describe("Wiki display-state filtering in knowledge-query", () => {
  it("normalizes page keys consistently", () => {
    expect(normalizeWikiPageKey("/projects/lingerx.md")).toBe(
      "projects/lingerx",
    );
    expect(normalizeWikiPageKey("projects/lingerx/index.md")).toBe(
      "projects/lingerx",
    );
    expect(normalizeWikiPageKey("topics/memory")).toBe("topics/memory");
  });

  it("excludes hidden and archived Wiki pages from search summaries while retaining kept pages", async () => {
    const visibleMarkdown = "# Active Project\n\nQuantum needle active detail.";
    const hiddenMarkdown = "# Hidden Project\n\nQuantum needle hidden detail.";
    const archivedMarkdown =
      "# Archived Project\n\nQuantum needle archived detail.";

    const visibleSource = makeWikiSource(
      "projects/active.md",
      "Active Project",
      visibleMarkdown,
    );
    const hiddenSource = makeWikiSource(
      "projects/hidden.md",
      "Hidden Project",
      hiddenMarkdown,
    );
    const archivedSource = makeWikiSource(
      "projects/archived.md",
      "Archived Project",
      archivedMarkdown,
    );

    const sources: RawSource[] = [visibleSource, hiddenSource, archivedSource];
    const contents = new Map<string, string>([
      [visibleSource.id, visibleMarkdown],
      [hiddenSource.id, hiddenMarkdown],
      [archivedSource.id, archivedMarkdown],
    ]);

    const provider: ChunkSearchProvider = {
      async search() {
        return sources.map((source) => {
          const firstChunk = chunkSource(contents.get(source.id)!)[0]!;
          return {
            chunkId: firstChunk.id,
            mergedChunkIds: [firstChunk.id],
            score: 1,
            sourceId: source.id,
          };
        });
      },
      async hiddenWikiPageKeys() {
        return new Set(["projects/hidden", "projects/archived"]);
      },
      async resolveRawSources(_id, refs) {
        if (!refs.length) return sources;
        const wanted = new Set(refs.map((r) => r.sourceId));
        return sources.filter((source) => wanted.has(source.id));
      },
      async readRawSource(_id, source) {
        return contents.get(source.id);
      },
    };

    const result = await queryPersonalKnowledge(
      "/unused",
      {
        ...identity,
        agent_actor_id: "actor_agent_1",
        query: "Quantum needle",
        scope: "summaries",
      },
      { chunkSearch: provider },
    );

    expect(result.summaries.map((entry) => entry.title)).toEqual([
      "Active Project",
    ]);
  });
});
