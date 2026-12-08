import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import {
  documentSourceKindLabel,
  documentSourceLabel,
  documentSourceLabels,
} from "./document-source-label";
import { documentSourceMessages } from "./document-sources.messages";
import type { LibraryRowDocument } from "./library-document-results";
import {
  libraryFolderBackPath,
  type LibraryBackItem,
} from "./library-folder-back";
import { visibleLibraryDocuments } from "./library-visible-documents";

// Covers commits:
// - a592335e3 (library-document-source-labels-boundary, library-visible-documents-non-array-from)
// - 82605ad60 (library-folder-back-routing-and-encoding)

describe("documentSourceLabel / documentSourceLabels boundary invariants [a592335e3]", () => {
  const sourceItemArb = fc.oneof(
    fc.constant(null),
    fc.constant(undefined),
    fc.string({ maxLength: 10 }),
    fc.integer(),
    fc.record({
      binding_kind: fc.constantFrom(
        "wiki_page",
        "wiki_source",
        "room",
        "task",
        "work_item",
        "other",
      ),
      label: fc.oneof(
        fc.constant(undefined),
        fc.constant(""),
        fc.constant("   \t "),
        fc.constantFrom("Engineering", "Design", "Ops"),
      ),
    }),
  );

  it("never throws on null/non-array/malformed sources, deduplicates wiki sources to at most 1, and returns undefined for blank non-wiki labels", () => {
    const wikiText = translate(documentSourceMessages.personalWiki);

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.constant("not-array"),
          fc.constant(123),
          fc.constant({ binding_kind: "room" }),
          fc.array(sourceItemArb, { maxLength: 12 }),
        ),
        (rawSources) => {
          const labels = documentSourceLabels(
            rawSources as unknown as Parameters<typeof documentSourceLabels>[0],
            translate,
            (src) => documentSourceKindLabel(src.binding_kind, translate),
          );

          expect(Array.isArray(labels)).toBe(true);
          if (!Array.isArray(rawSources)) {
            expect(labels).toEqual([]);
            return;
          }

          // Count valid objects
          const validObjects: { binding_kind: string; label?: string }[] = [];
          for (const item of rawSources) {
            if (item && typeof item === "object") {
              validObjects.push(item);
            }
          }
          const wikiCount = validObjects.filter(
            (s) =>
              s.binding_kind === "wiki_page" ||
              s.binding_kind === "wiki_source",
          ).length;
          const nonWikiCount = validObjects.length - wikiCount;

          // At most one wiki entry; every non-wiki object preserved with multiplicity
          expect(labels.length).toBe(nonWikiCount + (wikiCount > 0 ? 1 : 0));

          // Check documentSourceLabel for every valid object
          for (const src of validObjects) {
            const single = documentSourceLabel(
              src as unknown as Parameters<typeof documentSourceLabel>[0],
              translate,
            );
            if (
              src.binding_kind === "wiki_page" ||
              src.binding_kind === "wiki_source"
            ) {
              expect(single).toBe(wikiText);
            } else if (!src.label || src.label.trim() === "") {
              expect(single).toBeUndefined();
            } else {
              expect(single).toBe(src.label);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("visibleLibraryDocuments non-array from boundary [a592335e3]", () => {
  const makeRowDoc = (
    id: string,
    title: string,
    from: unknown,
    mediaType: string,
    updatedAt: string,
  ): LibraryRowDocument =>
    ({
      capabilities: { manage: true, read: true },
      created_at: updatedAt,
      from,
      id,
      media_type: mediaType,
      owner: {
        display_name: "Owner",
        id: "owner-1",
        kind: "human",
        tenant_id: "tenant-1",
      },
      representation: "markdown",
      tenant_id: "tenant-1",
      title,
      updated_at: updatedAt,
    }) as unknown as LibraryRowDocument;

  it("never throws when document.from is missing, null, primitive, or object, and returns a subset of input documents", () => {
    const rawFromArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      fc.constant("broken-string"),
      fc.constant(99),
      fc.constant({ binding_kind: "room", label: "General" }),
      fc.array(
        fc.record({
          binding_kind: fc.constantFrom("room", "wiki_page", "task"),
          label: fc.option(fc.constantFrom("General", "Alpha", "Beta"), {
            nil: undefined,
          }),
        }),
        { maxLength: 4 },
      ),
    );

    const docSpecArb = fc.record({
      from: rawFromArb,
      id: fc.stringMatching(/^doc-[0-9]{1,3}$/),
      mediaType: fc.constantFrom(
        "text/markdown",
        "application/pdf",
        "image/png",
      ),
      title: fc.constantFrom("Roadmap", "Alpha Spec", "Design Notes", "Budget"),
      updatedAt: fc.constantFrom(
        "2026-06-01T00:00:00Z",
        "2026-06-02T00:00:00Z",
        "2026-06-03T00:00:00Z",
      ),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(docSpecArb, { maxLength: 10, selector: (d) => d.id }),
        fc.constantFrom("all", "doc", "pdf", "image"),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(""),
          fc.constantFrom("roadmap", "alpha", "general", "nonexistent-xyz"),
        ),
        fc.constantFrom("updated", "name"),
        (specs, fileType, query, sortBy) => {
          const docs = specs.map((s) =>
            makeRowDoc(s.id, s.title, s.from, s.mediaType, s.updatedAt),
          );
          const result = visibleLibraryDocuments(docs, {
            fileType,
            query,
            sortBy,
          });

          const inputIds = new Set(docs.map((d) => d.id));
          expect(result.length).toBeLessThanOrEqual(docs.length);
          for (const item of result) {
            expect(inputIds.has(item.id)).toBe(true);
          }

          // When query targets a known source label in a valid array and fileType is "all",
          // every doc having that label in an array `from` must appear in result.
          if (fileType === "all" && query === "general") {
            const resultIds = new Set(result.map((d) => d.id));
            for (const doc of docs) {
              if (
                Array.isArray(doc.from) &&
                doc.from.some((s) => s.label === "General")
              ) {
                expect(resultIds.has(doc.id)).toBe(true);
              }
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("libraryFolderBackPath routing and encoding [82605ad60]", () => {
  const specialIdArb = fc
    .array(fc.constantFrom("a", "1", "/", "?", "&", "#", "%", " ", "-", "_"), {
      minLength: 1,
      maxLength: 12,
    })
    .map((parts) => parts.join(""));

  const itemArb: fc.Arbitrary<LibraryBackItem> = fc.record({
    document_id: fc.option(specialIdArb, { nil: undefined }),
    node_kind: fc.constantFrom("document", "folder"),
    parent_id: fc.option(specialIdArb, { nil: undefined }),
  });

  it("encodes tenant/folder safely, routes meetings subpaths to tab=meetings, prefers owned over shared, and preserves tab=shared", () => {
    fc.assert(
      fc.property(
        specialIdArb,
        fc.option(specialIdArb, { nil: undefined }),
        fc.array(itemArb, { maxLength: 6 }),
        fc.array(itemArb, { maxLength: 6 }),
        fc.option(
          fc.constantFrom(
            "/t/t1/library",
            "/t/t1/library/meetings",
            "/t/t1/library/meetings/m-1",
            "/t/t1/library/carry-decision",
            "/t/t1/library/up-next",
            "/t/t1/library/documents/d-1",
          ),
          { nil: undefined },
        ),
        (tenantId, documentId, ownedItems, sharedItems, pathname) => {
          const path = libraryFolderBackPath(tenantId, ownedItems, documentId, {
            pathname,
            sharedItems,
          });
          const expectedHome = `/t/${encodeURIComponent(tenantId)}/library`;
          expect(path.startsWith(expectedHome)).toBe(true);

          const parsed = new URL(path, "https://app.invalid");
          expect(parsed.hash).toBe("");

          const isMeetingsPath = Boolean(
            pathname &&
            /^\/t\/[^/]+\/library\/(?:meetings|carry-decision|up-next)/.test(
              pathname,
            ),
          );
          if (isMeetingsPath) {
            expect(path).toBe(`${expectedHome}?tab=meetings`);
            expect(parsed.searchParams.get("tab")).toBe("meetings");
            expect(parsed.searchParams.get("folder")).toBeNull();
            return;
          }

          if (!documentId) {
            expect(path).toBe(expectedHome);
            return;
          }

          const ownedMatch = ownedItems.find(
            (i) => i.node_kind === "document" && i.document_id === documentId,
          );
          if (ownedMatch) {
            expect(parsed.searchParams.get("tab")).toBeNull();
            expect(parsed.searchParams.get("folder")).toBe(
              ownedMatch.parent_id ? ownedMatch.parent_id : null,
            );
            return;
          }

          const sharedMatch = sharedItems.find(
            (i) => i.node_kind === "document" && i.document_id === documentId,
          );
          if (sharedMatch) {
            expect(parsed.searchParams.get("tab")).toBe("shared");
            expect(parsed.searchParams.get("folder")).toBe(
              sharedMatch.parent_id ? sharedMatch.parent_id : null,
            );
            return;
          }

          expect(path).toBe(expectedHome);
        },
      ),
      { numRuns: 150 },
    );
  });
});
