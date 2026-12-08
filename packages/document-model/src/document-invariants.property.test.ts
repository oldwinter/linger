// Regression commits: b0e377626
import { BlockNoteEditor, type PartialBlock } from "@blocknote/core";
import * as Y from "yjs";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  getSharedBlockNoteEditor,
  withDisposableBlockRenderers,
  writeBlocksToYXmlFragment,
} from "./blocknote-runtime.js";
import {
  applyRoomDocumentSemanticMutation,
  exportRoomDocumentRevision,
  fingerprintRoomDocumentState,
  inspectRoomDocumentState,
  readRoomDocumentBlocks,
  RoomDocumentModelError,
} from "./index.js";
import { replaceWorkingCopyBlocks } from "./working-copy.js";
import type { RoomDocumentSemanticBlock } from "./semantic-blocks.js";

interface SimpleBlockSpec {
  id: string;
  kind: "paragraph" | "heading";
  level?: 1 | 2 | 3;
  text: string;
  children: SimpleBlockSpec[];
}

function toSemanticBlock(spec: SimpleBlockSpec): RoomDocumentSemanticBlock {
  if (spec.kind === "heading") {
    return {
      id: spec.id,
      type: "heading",
      props: { level: spec.level ?? 2 },
      content: spec.text,
      children: spec.children.map(toSemanticBlock),
    };
  }
  return {
    id: spec.id,
    type: "paragraph",
    content: spec.text,
    children: spec.children.map(toSemanticBlock),
  };
}

function buildDoc(blocks: RoomDocumentSemanticBlock[], clientID = 1001): Y.Doc {
  const doc = new Y.Doc({ gc: true });
  doc.clientID = clientID;
  writeBlocksToYXmlFragment(blocks, doc.getXmlFragment("prosemirror"));
  return doc;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (
        item !== null &&
        typeof item === "object" &&
        "text" in item &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        return (item as { text: string }).text;
      }
      return "";
    })
    .join("");
}

interface TreeSummary {
  id: string;
  type: string;
  text: string;
  level?: unknown;
  children: TreeSummary[];
}

function summarizeBlocks(
  blocks: readonly {
    id?: string;
    type?: string;
    props?: Record<string, unknown>;
    content?: unknown;
    children?: readonly unknown[];
  }[],
): TreeSummary[] {
  return blocks.map((block) => ({
    id: block.id ?? "",
    type: block.type ?? "",
    text: extractText(block.content),
    ...(block.type === "heading" ? { level: block.props?.level } : {}),
    children: summarizeBlocks(
      (block.children ?? []) as readonly {
        id?: string;
        type?: string;
        props?: Record<string, unknown>;
        content?: unknown;
        children?: readonly unknown[];
      }[],
    ),
  }));
}

function findBlockContainer(
  node: Y.XmlFragment | Y.XmlElement,
  targetId: string,
): Y.XmlElement | undefined {
  if (
    node instanceof Y.XmlElement &&
    node.nodeName === "blockContainer" &&
    node.getAttribute("id") === targetId
  ) {
    return node;
  }
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement) {
      const found = findBlockContainer(child, targetId);
      if (found) return found;
    }
  }
  return undefined;
}

function findOwnXmlText(container: Y.XmlElement): Y.XmlText | undefined {
  const visit = (node: Y.XmlElement): Y.XmlText | undefined => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) return child;
      if (child instanceof Y.XmlElement && child.nodeName !== "blockGroup") {
        const found = visit(child);
        if (found) return found;
      }
    }
    return undefined;
  };
  return visit(container);
}

function anchorComment(
  doc: Y.Doc,
  blockId: string,
  threadId: string,
): Y.RelativePosition {
  const container = findBlockContainer(
    doc.getXmlFragment("prosemirror"),
    blockId,
  );
  if (!container) {
    throw new Error(`Missing container for ${blockId}`);
  }
  const text = findOwnXmlText(container);
  if (!text || text.length === 0) {
    throw new Error(`Missing non-empty Y.XmlText for ${blockId}`);
  }
  text.format(0, Math.min(text.length, 3), {
    comment: { threadId, orphan: false },
  });
  return Y.createRelativePositionFromTypeIndex(text, Math.min(1, text.length));
}

const safeTextArb = fc
  .string({
    unit: fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-".split(
        "",
      ),
    ),
    minLength: 2,
    maxLength: 18,
  })
  .map((value) => `t${value.trim() || "x"}`);

interface FlatNodeInput {
  id: string;
  kind: "paragraph" | "heading";
  level: 1 | 2 | 3;
  text: string;
  parentIndex: number;
}

function buildForestFromFlat(
  nodes: readonly FlatNodeInput[],
): SimpleBlockSpec[] {
  const roots: SimpleBlockSpec[] = [];
  const created: SimpleBlockSpec[] = [];
  const depths: number[] = [];
  for (const node of nodes) {
    const spec: SimpleBlockSpec = {
      id: node.id,
      kind: node.kind,
      ...(node.kind === "heading" ? { level: node.level } : {}),
      text: node.text,
      children: [],
    };
    const parentIdx =
      created.length > 0 && node.parentIndex >= 0
        ? node.parentIndex % created.length
        : -1;
    // Keep depth <= 2 so trees are diverse yet fast.
    if (parentIdx >= 0 && depths[parentIdx]! < 2) {
      created[parentIdx]!.children.push(spec);
      depths.push(depths[parentIdx]! + 1);
    } else {
      roots.push(spec);
      depths.push(0);
    }
    created.push(spec);
  }
  if (roots.length === 0 && created.length > 0) {
    roots.push(created[0]!);
  }
  return roots;
}

const initialTreeArb = fc
  .array(
    fc.record({
      kind: fc.constantFrom<"paragraph" | "heading">("paragraph", "heading"),
      level: fc.constantFrom<1 | 2 | 3>(1, 2, 3),
      text: safeTextArb,
      parentIndex: fc.integer({ min: -2, max: 6 }),
    }),
    { minLength: 2, maxLength: 10 },
  )
  .map((items) =>
    buildForestFromFlat(
      items.map((item, idx) => ({
        ...item,
        id: `init_${idx}`,
      })),
    ),
  );

describe("document-model working-copy Fenwick reconciliation invariants (b0e377626)", () => {
  it("reconciles arbitrary deletions, insertions, permutations, reparentings, and prop/content edits deterministically", () => {
    fc.assert(
      fc.property(
        initialTreeArb,
        fc.array(
          fc.record({
            keep: fc.boolean(),
            editText: fc.boolean(),
            newText: safeTextArb,
            changeKind: fc.boolean(),
            newKind: fc.constantFrom<"paragraph" | "heading">(
              "paragraph",
              "heading",
            ),
            newLevel: fc.constantFrom<1 | 2 | 3>(1, 2, 3),
            sortKey: fc.integer({ min: 0, max: 1000 }),
            reparentIndex: fc.integer({ min: -3, max: 8 }),
            injectUndefinedProp: fc.boolean(),
          }),
          { minLength: 10, maxLength: 10 },
        ),
        fc.array(
          fc.record({
            kind: fc.constantFrom<"paragraph" | "heading">(
              "paragraph",
              "heading",
            ),
            level: fc.constantFrom<1 | 2 | 3>(1, 2, 3),
            text: safeTextArb,
            sortKey: fc.integer({ min: 0, max: 1000 }),
            reparentIndex: fc.integer({ min: -3, max: 8 }),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        (initialSpecs, mutations, additions) => {
          const initialBlocks = initialSpecs.map(toSemanticBlock);
          const docA = buildDoc(initialBlocks, 1001);
          const docB = new Y.Doc({ gc: true });
          try {
            const initialBytes = Y.encodeStateAsUpdate(docA);
            Y.applyUpdate(docB, initialBytes);
            // Assign an identical fresh clientID on both docs after applying
            // initialBytes so Yjs does not observe a clientID collision.
            docA.clientID = 2002;
            docB.clientID = 2002;

            const flatInitial: SimpleBlockSpec[] = [];
            const flatten = (specs: readonly SimpleBlockSpec[]) => {
              for (const s of specs) {
                flatInitial.push(s);
                flatten(s.children);
              }
            };
            flatten(initialSpecs);

            const candidates: {
              sortKey: number;
              node: FlatNodeInput;
              injectUndefinedProp: boolean;
            }[] = [];

            flatInitial.forEach((orig, idx) => {
              const m = mutations[idx % mutations.length]!;
              if (!m.keep) return;
              const kind = m.changeKind ? m.newKind : orig.kind;
              const level = m.changeKind ? m.newLevel : (orig.level ?? 2);
              const text = m.editText ? m.newText : orig.text;
              candidates.push({
                sortKey: m.sortKey,
                injectUndefinedProp: m.injectUndefinedProp,
                node: {
                  id: orig.id,
                  kind,
                  level,
                  text,
                  parentIndex: m.reparentIndex,
                },
              });
            });

            additions.forEach((add, idx) => {
              candidates.push({
                sortKey: add.sortKey,
                injectUndefinedProp: false,
                node: {
                  id: `added_${idx}`,
                  kind: add.kind,
                  level: add.level,
                  text: add.text,
                  parentIndex: add.reparentIndex,
                },
              });
            });

            candidates.sort((a, b) => a.sortKey - b.sortKey);
            const targetSpecs = buildForestFromFlat(
              candidates.map((c) => c.node),
            );
            const injectMap = new Map(
              candidates.map((c) => [c.node.id, c.injectUndefinedProp]),
            );

            const toSupplied = (
              specs: readonly SimpleBlockSpec[],
            ): RoomDocumentSemanticBlock[] =>
              specs.map((spec) => {
                const block = toSemanticBlock(spec);
                if (injectMap.get(spec.id)) {
                  // Reorder keys and inject undefined fields (which match omitted
                  // keys after normalization) to exercise equal()/equalOwnBlock().
                  const reversedProps: Record<string, unknown> = {
                    backgroundColor: "default",
                    textColor: "default",
                    textAlignment: "left",
                    ...(block.props ?? {}),
                    optionalUndefined: undefined,
                  };
                  return {
                    ...block,
                    props: reversedProps,
                    children: toSupplied(spec.children),
                  };
                }
                return {
                  ...block,
                  children: toSupplied(spec.children),
                };
              });

            const supplied = toSupplied(targetSpecs);
            replaceWorkingCopyBlocks(docA, supplied);
            replaceWorkingCopyBlocks(docB, supplied);

            const expectedSummary = summarizeBlocks(
              targetSpecs.map(toSemanticBlock),
            );
            const actualA = summarizeBlocks(
              readRoomDocumentBlocks(Y.encodeStateAsUpdate(docA)),
            );
            const actualB = summarizeBlocks(
              readRoomDocumentBlocks(Y.encodeStateAsUpdate(docB)),
            );

            expect(actualA).toEqual(expectedSummary);
            expect(actualB).toEqual(expectedSummary);
            expect(fingerprintRoomDocumentState(docA)).toBe(
              fingerprintRoomDocumentState(docB),
            );
          } finally {
            docA.destroy();
            docB.destroy();
          }
        },
      ),
      { numRuns: 35 },
    );
  });

  it("preserves comment anchors on unchanged non-reordered blocks and rejects deleting, moving, or editing commented blocks", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 3, max: 8 }),
        fc.integer({ min: 0, max: 7 }),
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        fc.array(safeTextArb, { minLength: 1, maxLength: 4 }),
        fc.constantFrom<"delete" | "edit" | "move_sibling" | "reparent">(
          "delete",
          "edit",
          "move_sibling",
          "reparent",
        ),
        (count, rawTargetIdx, dropFlags, insertedTexts, forbiddenAction) => {
          const targetIdx = rawTargetIdx % count;
          const initialBlocks: RoomDocumentSemanticBlock[] = Array.from(
            { length: count },
            (_, idx) => ({
              id: `blk_${idx}`,
              type: "paragraph",
              props: { textColor: "default", backgroundColor: "default" },
              content: `Original text ${idx}`,
              children: [],
            }),
          );

          const doc = buildDoc(initialBlocks);
          try {
            const commentedId = `blk_${targetIdx}`;
            const anchor = anchorComment(doc, commentedId, "thread_guard");
            const baseBytes = Y.encodeStateAsUpdate(doc);
            const beforeAbs = Y.createAbsolutePositionFromRelativePosition(
              anchor,
              doc,
            );
            expect(beforeAbs).not.toBeNull();

            // 1) Safe mutation: delete arbitrary non-commented siblings, insert new siblings,
            //    and supply the commented block with reordered keys + explicit undefined props.
            const safeNext: RoomDocumentSemanticBlock[] = [];
            for (let i = 0; i < insertedTexts.length; i++) {
              safeNext.push({
                id: `pre_${i}`,
                type: "paragraph",
                content: insertedTexts[i]!,
                children: [],
              });
            }
            for (let i = 0; i < count; i++) {
              if (i === targetIdx) {
                safeNext.push({
                  id: commentedId,
                  type: "paragraph",
                  props: {
                    backgroundColor: "default",
                    textColor: "default",
                    textAlignment: "left",
                    ...({ optionalUndefined: undefined } as Record<
                      string,
                      unknown
                    >),
                  },
                  content: `Original text ${i}`,
                  children: [],
                });
              } else if (!dropFlags[i]) {
                safeNext.push({
                  id: `blk_${i}`,
                  type: "paragraph",
                  content: `Edited sibling ${i}`,
                  children: [],
                });
              }
            }

            const safeResult = applyRoomDocumentSemanticMutation({
              mutationId: "safe-reconcile",
              schemaVersion: "blocknote-semantic-v1",
              currentTitle: "Doc",
              stateBytes: baseBytes,
              allowedDocumentAssetIds: [],
              operations: [{ kind: "replace_body_blocks", blocks: safeNext }],
            });
            expect(safeResult.status).toBe("applied");
            if (safeResult.status !== "applied") return;
            expect(safeResult.completeReferences.documentThreadIds).toEqual([
              "thread_guard",
            ]);

            const safeDoc = new Y.Doc({ gc: true });
            try {
              Y.applyUpdate(safeDoc, baseBytes);
              const beforeInSafe = Y.createAbsolutePositionFromRelativePosition(
                anchor,
                safeDoc,
              );
              Y.applyUpdate(safeDoc, safeResult.update);
              const afterInSafe = Y.createAbsolutePositionFromRelativePosition(
                anchor,
                safeDoc,
              );
              expect(afterInSafe).not.toBeNull();
              expect(afterInSafe!.type).toBe(beforeInSafe!.type);
              expect(afterInSafe!.index).toBe(beforeInSafe!.index);
            } finally {
              safeDoc.destroy();
            }

            // 2) Forbidden mutation on the commented block must fail with validation_failed.
            const forbiddenBlocks = structuredClone(initialBlocks);
            if (forbiddenAction === "delete") {
              forbiddenBlocks.splice(targetIdx, 1);
            } else if (forbiddenAction === "edit") {
              forbiddenBlocks[targetIdx] = {
                id: commentedId,
                type: "paragraph",
                props: { textColor: "default", backgroundColor: "default" },
                content: "Mutated commented content",
                children: [],
              };
            } else if (forbiddenAction === "move_sibling") {
              if (targetIdx > 0) {
                // Moving a commented block ahead of an earlier surviving sibling
                // requires cloning/deleting the commented block itself -> must reject.
                const [moved] = forbiddenBlocks.splice(targetIdx, 1);
                forbiddenBlocks.unshift(moved!);
              } else {
                // When targetIdx === 0 is placed after non-commented siblings, moving
                // the non-commented siblings before it keeps blk_0 anchored in place.
                // Verify it still preserves the exact Yjs relative anchor instead of dropping it.
                const [first] = forbiddenBlocks.splice(0, 1);
                forbiddenBlocks.push(first!);
                const movedDoc = new Y.Doc({ gc: true });
                try {
                  Y.applyUpdate(movedDoc, baseBytes);
                  const beforeMove =
                    Y.createAbsolutePositionFromRelativePosition(
                      anchor,
                      movedDoc,
                    );
                  replaceWorkingCopyBlocks(movedDoc, forbiddenBlocks);
                  const afterMove =
                    Y.createAbsolutePositionFromRelativePosition(
                      anchor,
                      movedDoc,
                    );
                  expect(afterMove).not.toBeNull();
                  expect(afterMove!.type).toBe(beforeMove!.type);
                  expect(afterMove!.index).toBe(beforeMove!.index);
                  expect(
                    inspectRoomDocumentState(Y.encodeStateAsUpdate(movedDoc))
                      .completeReferences.documentThreadIds,
                  ).toEqual(["thread_guard"]);
                } finally {
                  movedDoc.destroy();
                }
                return;
              }
            } else {
              // Reparent commented block under another sibling.
              const [moved] = forbiddenBlocks.splice(targetIdx, 1);
              forbiddenBlocks[0]!.children = [moved!];
            }

            let caught: unknown;
            try {
              const scratch = new Y.Doc({ gc: true });
              try {
                Y.applyUpdate(scratch, baseBytes);
                replaceWorkingCopyBlocks(scratch, forbiddenBlocks);
              } finally {
                scratch.destroy();
              }
            } catch (error) {
              caught = error;
            }
            expect(caught).toBeInstanceOf(RoomDocumentModelError);
            expect((caught as RoomDocumentModelError).code).toBe(
              "validation_failed",
            );
          } finally {
            doc.destroy();
          }
        },
      ),
      { numRuns: 35 },
    );
  });
});

describe("document-model disposable block renderers invariants (b0e377626)", () => {
  it("executes registered destroy hooks in strict LIFO order across arbitrary nested succeeding and throwing scopes without leaking listeners", () => {
    // Warm shared editor once so subsequent operations never instantiate a new editor.
    const shared = getSharedBlockNoteEditor();

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            depth: fc.integer({ min: 1, max: 3 }),
            failInner: fc.boolean(),
            failOuter: fc.boolean(),
            blocks: fc.array(
              fc.constantFrom<
                "paragraph" | "image" | "video" | "audio" | "file"
              >("paragraph", "image", "video", "audio", "file"),
              { minLength: 1, maxLength: 4 },
            ),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        (steps) => {
          const added = new Map<string, number>();
          const addedSeq: { type: string; listener: unknown }[] = [];
          const removedSeq: { type: string; listener: unknown }[] = [];
          const origAdd = window.addEventListener.bind(window);
          const origRemove = window.removeEventListener.bind(window);
          const addSpy = vi
            .spyOn(window, "addEventListener")
            .mockImplementation((type, listener, ...rest) => {
              added.set(type, (added.get(type) ?? 0) + 1);
              addedSeq.push({ type, listener });
              return origAdd(type, listener, ...rest);
            });
          const removeSpy = vi
            .spyOn(window, "removeEventListener")
            .mockImplementation((type, listener, ...rest) => {
              added.set(type, (added.get(type) ?? 0) - 1);
              removedSeq.push({ type, listener });
              return origRemove(type, listener, ...rest);
            });
          const createSpy = vi.spyOn(BlockNoteEditor, "create");

          try {
            for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
              const step = steps[stepIdx]!;
              addedSeq.length = 0;
              removedSeq.length = 0;
              const partialBlocks: PartialBlock[] = step.blocks.map(
                (kind, idx) =>
                  kind === "paragraph"
                    ? {
                        id: `s${stepIdx}_b${idx}`,
                        type: "paragraph",
                        content: `Text ${stepIdx}_${idx}`,
                      }
                    : {
                        id: `s${stepIdx}_b${idx}`,
                        type: kind,
                        props: {
                          url: `document-asset:asset_${stepIdx}_${idx}`,
                          caption: `cap ${idx}`,
                        },
                      },
              );

              const runNested = (remainingDepth: number): string =>
                withDisposableBlockRenderers((editor) => {
                  expect(editor).toBe(shared);
                  const html = editor.blocksToFullHTML(partialBlocks);
                  if (remainingDepth > 1) {
                    try {
                      runNested(remainingDepth - 1);
                    } catch {
                      // Inner error must not break outer cleanup or stack discipline.
                    }
                  }
                  if (remainingDepth === 1 && step.failInner) {
                    throw new Error("inner scope failure");
                  }
                  if (remainingDepth === step.depth && step.failOuter) {
                    throw new Error("outer scope failure");
                  }
                  return html;
                });

              try {
                const html = runNested(step.depth);
                expect(html.length).toBeGreaterThan(0);
              } catch {
                // Expected when failInner or failOuter triggered.
              }

              // Every listener added inside this nested step must be removed with
              // zero net leaks, and distinct renderer batches (tracked by first-seen
              // mousemove listener identity) must be destroyed in strict LIFO order.
              expect(removedSeq).toHaveLength(addedSeq.length);
              const addedMouseMoves = addedSeq
                .filter((entry) => entry.type === "mousemove")
                .map((entry) => entry.listener);
              const removedMouseMoves = removedSeq
                .filter((entry) => entry.type === "mousemove")
                .map((entry) => entry.listener);
              expect(removedMouseMoves).toEqual([...addedMouseMoves].reverse());
            }

            // Net window listeners added vs removed must be 0 across all scopes.
            for (const net of added.values()) {
              expect(net).toBe(0);
            }
            expect(createSpy).not.toHaveBeenCalled();

            // Shared editor must still parse and serialize cleanly after throwing scopes.
            const htmlAfter = withDisposableBlockRenderers((editor) =>
              editor.blocksToFullHTML([
                { id: "post_ok", type: "paragraph", content: "Healthy" },
              ]),
            );
            expect(htmlAfter).toContain("Healthy");
          } finally {
            addSpy.mockRestore();
            removeSpy.mockRestore();
            createSpy.mockRestore();
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("disposes renderers during HTML/Markdown exports and replace_body_html validation failures with zero leaked window listeners", async () => {
    getSharedBlockNoteEditor();

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<"paragraph" | "image" | "video" | "audio" | "file">(
            "paragraph",
            "image",
            "video",
            "audio",
            "file",
          ),
          { minLength: 1, maxLength: 4 },
        ),
        fc.constantFrom<"html" | "markdown">("html", "markdown"),
        fc.boolean(),
        async (blockKinds, format, duplicateIdInHtml) => {
          const blocks: RoomDocumentSemanticBlock[] = blockKinds.map(
            (kind, idx) =>
              kind === "paragraph"
                ? {
                    id: `m_${idx}`,
                    type: "paragraph",
                    content: `Body ${idx}`,
                    children: [],
                  }
                : {
                    id: `m_${idx}`,
                    type: kind,
                    props: {
                      url: `document-asset:asset_${idx}`,
                      caption: `cap ${idx}`,
                    },
                    children: [],
                  },
          );
          const doc = buildDoc(blocks);
          const netListeners = new Map<string, number>();
          const origAdd = window.addEventListener.bind(window);
          const origRemove = window.removeEventListener.bind(window);
          const addSpy = vi
            .spyOn(window, "addEventListener")
            .mockImplementation((type, listener, ...rest) => {
              netListeners.set(type, (netListeners.get(type) ?? 0) + 1);
              return origAdd(type, listener, ...rest);
            });
          const removeSpy = vi
            .spyOn(window, "removeEventListener")
            .mockImplementation((type, listener, ...rest) => {
              netListeners.set(type, (netListeners.get(type) ?? 0) - 1);
              return origRemove(type, listener, ...rest);
            });

          try {
            const bytes = Y.encodeStateAsUpdate(doc);
            const hash = fingerprintRoomDocumentState(doc);
            const inspection = inspectRoomDocumentState(bytes);
            const exported = await exportRoomDocumentRevision({
              revisionId: "rev_pbt",
              schemaVersion: 1,
              state: {
                stateBytes: bytes,
                bytesSha256: hash,
                stateHash: hash,
                stateHashVersion: 1,
                stateVector: Y.encodeStateVector(doc),
                completeReferences: inspection.completeReferences,
                warnings: [],
              },
              assetManifest: inspection.completeReferences.documentAssetIds.map(
                (assetId) => ({
                  id: assetId,
                  mediaType: "image/png",
                  sizeBytes: 64,
                  sha256: "0".repeat(64),
                  title: `${assetId}.png`,
                }),
              ),
              format,
            });
            expect(exported.bytes.byteLength).toBeGreaterThan(0);

            // Also exercise replace_body_html with a validation failure (duplicate or missing data-id).
            const badHtml = duplicateIdInHtml
              ? `<div class="bn-block-outer" data-id="dup"><p>a</p></div><div class="bn-block-outer" data-id="dup"><p>b</p></div>`
              : `<p>missing stable id</p>`;
            expect(() =>
              applyRoomDocumentSemanticMutation({
                mutationId: "bad-html",
                schemaVersion: "blocknote-semantic-v1",
                currentTitle: "Doc",
                stateBytes: bytes,
                allowedDocumentAssetIds:
                  inspection.completeReferences.documentAssetIds,
                operations: [{ kind: "replace_body_html", html: badHtml }],
              }),
            ).toThrow(RoomDocumentModelError);

            for (const net of netListeners.values()) {
              expect(net).toBe(0);
            }
          } finally {
            addSpy.mockRestore();
            removeSpy.mockRestore();
            doc.destroy();
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});
