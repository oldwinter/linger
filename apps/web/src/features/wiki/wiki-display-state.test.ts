import { describe, expect, it } from "vitest";
import {
  filterWikiGraph,
  formatWikiCollectionLabel,
  isWikiPageHidden,
  wikiCollection,
  wikiPageKey,
  wikiPagePath,
} from "./wiki-display-state";
import { getTranslation } from "@/i18n/language";
import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";
import {
  nodeMoments,
  type WikiGraphData,
  type WikiGraphNode,
} from "@/features/memory/wiki-graph-model";

function node(
  id: string,
  category = "Project",
  links: string[] = [],
  backlinks: string[] = [],
): WikiGraphNode {
  return {
    id,
    category,
    title: id,
    links,
    backlinks,
    body: "",
    description: "",
    tags: [],
    size: 1,
  };
}
const meeting = "sessions/2026-09-24/capture_session_meeting";

describe("Wiki display decisions", () => {
  it("hides deleted pages with their edges and links and keeps the source graph intact", () => {
    const graph: WikiGraphData = {
      types: ["Project", "Contact", "Session"],
      nodes: [
        node(meeting, "Session", ["projects/a", "contacts/b"]),
        node("projects/a", "Project", [], [meeting]),
        node("contacts/b", "Contact", [], [meeting]),
      ],
      edges: [
        { source: meeting, target: "projects/a" },
        { source: meeting, target: "contacts/b" },
      ],
    };
    const snapshot = structuredClone(graph);
    const shown = filterWikiGraph(graph, { "contacts/b": "delete" });
    expect(shown.nodes.map((n) => n.id)).toEqual([meeting, "projects/a"]);
    expect(shown.nodes.find((n) => n.id === meeting)?.links).toEqual([
      "projects/a",
    ]);
    expect(shown.edges).toEqual([{ source: meeting, target: "projects/a" }]);
    expect(nodeMoments(shown).has("projects/a")).toBe(false);
    expect(nodeMoments(shown).get(meeting)).toEqual([{ day: "2026-09-24" }]);
    expect(graph).toEqual(snapshot);
  });

  it("hides both server-persisted hidden and archived states while keeping kept pages visible", () => {
    const graph: WikiGraphData = {
      types: ["Project", "Contact", "Topic"],
      nodes: [
        node("projects/a", "Project", ["contacts/b", "topics/c"]),
        node("contacts/b", "Contact", [], ["projects/a"]),
        node("topics/c", "Topic", [], ["projects/a"]),
      ],
      edges: [
        { source: "projects/a", target: "contacts/b" },
        { source: "projects/a", target: "topics/c" },
      ],
    };
    const decisions = {
      "projects/a": "keep" as const,
      "contacts/b": "hidden" as const,
      "topics/c": "archived" as const,
    };
    expect(isWikiPageHidden(decisions, "/projects/a.md")).toBe(false);
    expect(isWikiPageHidden(decisions, "/contacts/b.md")).toBe(true);
    expect(isWikiPageHidden(decisions, "topics/c")).toBe(true);
    const shown = filterWikiGraph(graph, decisions);
    expect(shown.nodes.map((n) => n.id)).toEqual(["projects/a"]);
    expect(shown.edges).toEqual([]);
  });

  it("handles malformed graph payloads with null/missing arrays without throwing", () => {
    const malformed = {
      types: [],
      nodes: [
        {
          id: "projects/ok",
          type: "Project",
          links: null,
          backlinks: undefined,
        },
      ],
      edges: null,
    } as unknown as WikiGraphData;
    const filtered = filterWikiGraph(malformed, {});
    expect(filtered.nodes).toHaveLength(1);
    expect(filtered.nodes[0]?.links).toEqual([]);
    expect(filtered.nodes[0]?.backlinks).toEqual([]);
    expect(filtered.edges).toEqual([]);

    const empty = filterWikiGraph(
      { types: [], nodes: null, edges: undefined } as unknown as WikiGraphData,
      {},
    );
    expect(empty.nodes).toEqual([]);
    expect(empty.edges).toEqual([]);
  });

  it("ignores null entries in document.from and null titles in wikiPagePath (#1732)", () => {
    const doc = {
      from: [
        null,
        { binding_kind: "wiki_page", page_key: "projects/alpha.md" },
      ],
      title: null,
    } as unknown as TeamHubDocument;
    expect(wikiPagePath(doc)).toBe("projects/alpha.md");
    expect(wikiCollection(doc)).toBe("projects");

    const fallback = {
      from: [null],
      title: null,
    } as unknown as TeamHubDocument;
    expect(wikiPagePath(fallback)).toBe("");
    expect(wikiCollection(fallback)).toBeNull();
  });

  it("guards missing, null, non-string, and blank collections in formatWikiCollectionLabel", () => {
    const { t } = getTranslation();
    expect(formatWikiCollectionLabel(undefined, t)).toBe("Other pages");
    expect(formatWikiCollectionLabel(null, t)).toBe("Other pages");
    expect(formatWikiCollectionLabel("", t)).toBe("Other pages");
    expect(formatWikiCollectionLabel("   ", t)).toBe("Other pages");
    expect(formatWikiCollectionLabel(123 as unknown as string, t)).toBe(
      "Other pages",
    );
    expect(formatWikiCollectionLabel("  Topics  ", t)).toBe("Topics");
    expect(formatWikiCollectionLabel("people", t)).toBe("People");
    expect(formatWikiCollectionLabel("companies", t)).toBe("Companies");
    expect(formatWikiCollectionLabel("  glossary  ", t)).toBe("glossary");
  });

  it("guards non-string paths in wikiPageKey and non-string page_key in wikiPagePath", () => {
    expect(wikiPageKey(undefined as unknown as string)).toBe("");
    expect(wikiPageKey(null as unknown as string)).toBe("");
    const docWithNumericKey = {
      from: [{ binding_kind: "wiki_page", page_key: 42 }],
      title: "Fallback Title",
    } as unknown as TeamHubDocument;
    expect(wikiPagePath(docWithNumericKey)).toBe("Fallback Title");
  });
});
