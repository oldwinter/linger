// @vitest-environment jsdom
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRoomDocumentCursorRenderer } from "./room-document-presence-model";
import {
  bindRemoteReadingPlace,
  readingPlace,
  readingPlaceDelta,
} from "./room-document-reading-place";

// Covers commits:
// - 5288c572e (css-ident-escape-fallback)
// - fd65469fe (room-document-cursor-weakref-pruning, remote-reading-place-raf-coalescing-and-disposal)

function cssomEscapeSpec(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x0000) {
      out += "\uFFFD";
    } else if (
      (code >= 0x0001 && code <= 0x001f) ||
      code === 0x007f ||
      (i === 0 && code >= 0x30 && code <= 0x39) ||
      (i === 1 && code >= 0x30 && code <= 0x39 && value.charCodeAt(0) === 0x2d)
    ) {
      out += `\\${code.toString(16)} `;
    } else if (i === 0 && value.length === 1 && code === 0x002d) {
      out += `\\${value[i]}`;
    } else if (
      code >= 0x0080 ||
      code === 0x002d ||
      code === 0x005f ||
      (code >= 0x0030 && code <= 0x0039) ||
      (code >= 0x0041 && code <= 0x005a) ||
      (code >= 0x0061 && code <= 0x007a)
    ) {
      out += value[i];
    } else {
      out += `\\${value[i]}`;
    }
  }
  return out;
}

describe("room-document-reading-place CSS ident escape fallback [5288c572e]", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const bmpBlockIdPieceArb = fc.constantFrom(
    "0",
    "9",
    "-",
    "_",
    "a",
    "Z",
    ":",
    ".",
    "[",
    "]",
    '"',
    "'",
    "\\",
    " ",
    "#",
    "(",
    ")",
    "!",
    "\u6587\u6863",
    "\u0001",
    "\u001f",
    "\u007f",
  );

  const bmpBlockIdArb = fc.oneof(
    fc
      .array(bmpBlockIdPieceArb, { minLength: 1, maxLength: 10 })
      .map((parts) => parts.join("")),
    fc.constantFrom(
      "-",
      "-0",
      "-9abc",
      "0abc",
      'foo"bar[baz="1"]',
      "a\\b\\c",
      "block:1.2#3",
      "   ",
    ),
  );

  it("matches exact data-id blocks without selector syntax errors or injection even when globalThis.CSS is absent", () => {
    vi.stubGlobal("CSS", undefined);

    fc.assert(
      fc.property(
        bmpBlockIdArb,
        fc.integer({ min: 10, max: 300 }),
        fc.integer({ min: 1, max: 120 }),
        (blockId, initialOffset, shiftPx) => {
          const scrollport = document.createElement("div");
          scrollport.scrollTop = 100;
          scrollport.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;

          // Decoy block that should never be matched by injection
          const decoy = document.createElement("div");
          decoy.className = "bn-block-outer";
          decoy.dataset.id = "decoy-block-id";
          decoy.getBoundingClientRect = () => ({ top: 9999 }) as DOMRect;

          const target = document.createElement("div");
          target.className = "bn-block-outer";
          target.dataset.id = blockId;
          target.getBoundingClientRect = () =>
            ({ top: initialOffset + shiftPx }) as DOMRect;

          scrollport.append(decoy, target);

          // Should never throw SyntaxError and should measure exact shift of target block
          const delta = readingPlaceDelta(scrollport, {
            blockId,
            offset: initialOffset,
          });
          expect(delta).toBe(shiftPx);

          // Non-existent blockId with metacharacters must never accidentally match decoy
          const missingDelta = readingPlaceDelta(scrollport, {
            blockId: `${blockId}-missing"] , .bn-block-outer[data-id="decoy-block-id`,
            offset: initialOffset,
          });
          expect(missingDelta).toBeUndefined();
        },
      ),
      { numRuns: 80 },
    );
  });

  it("matches the CSSOM escape-an-ident specification for arbitrary UTF-16 strings including NUL, controls, and astral emoji", () => {
    vi.stubGlobal("CSS", undefined);

    const anyUtf16Arb = fc.oneof(
      fc.string({ maxLength: 24 }),
      fc
        .array(
          fc.constantFrom(
            "\u0000",
            "\u0001",
            "\u001f",
            "\u007f",
            "-",
            "0",
            "9",
            '"',
            "\\",
            "[",
            "]",
            "\u6587",
            "\u{1F4C4}",
          ),
          { minLength: 1, maxLength: 12 },
        )
        .map((parts) => parts.join("")),
    );

    fc.assert(
      fc.property(anyUtf16Arb, (blockId) => {
        const scrollport = document.createElement("div");
        scrollport.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
        let capturedSelector = "";
        const spy = vi
          .spyOn(scrollport, "querySelector")
          .mockImplementation((selector: string) => {
            capturedSelector = selector;
            return null;
          });

        expect(() =>
          readingPlaceDelta(scrollport, { blockId, offset: 10 }),
        ).not.toThrow();
        spy.mockRestore();

        const expectedEscaped = cssomEscapeSpec(blockId);
        expect(capturedSelector).toBe(
          `.bn-block-outer[data-id="${expectedEscaped}"]`,
        );
        expect(capturedSelector).not.toContain("\u0000");
      }),
      { numRuns: 100 },
    );
  });
});

describe("createRoomDocumentCursorRenderer WeakRef pruning and disposal [fd65469fe]", () => {
  const actorIdArb = fc.constantFrom("actor-1", "actor-2", "actor-3");
  const nameArb = fc.constantFrom("Alice", "Bob", "Carol", "Dave", "Eve");

  type CursorStep =
    | { actorId: string; attach: boolean; kind: "render" }
    | { actorId: string; kind: "detach-last" }
    | { kind: "set-names"; names: [string, string][] };

  const stepArb: fc.Arbitrary<CursorStep> = fc.oneof(
    fc.record({
      actorId: actorIdArb,
      attach: fc.boolean(),
      kind: fc.constant("render" as const),
    }),
    fc.record({
      actorId: actorIdArb,
      kind: fc.constant("detach-last" as const),
    }),
    fc.record({
      kind: fc.constant("set-names" as const),
      names: fc.array(fc.tuple(actorIdArb, nameArb), {
        minLength: 1,
        maxLength: 3,
      }),
    }),
  );

  it("updates connected cursors, prunes detached cursors on re-render for same actor, and stops mutating after destroy()", () => {
    fc.assert(
      fc.property(
        fc.array(stepArb, { minLength: 1, maxLength: 24 }),
        (steps) => {
          const host = document.createElement("div");
          document.body.append(host);
          const renderer = createRoomDocumentCursorRenderer();

          const created: {
            actorId: string;
            el: HTMLElement;
            pruned: boolean;
          }[] = [];

          try {
            for (const step of steps) {
              if (step.kind === "render") {
                // Earlier detached cursors for this actor will be pruned by renderCursor
                for (const item of created) {
                  if (!item.el.isConnected && item.actorId === step.actorId) {
                    item.pruned = true;
                  }
                }
                const el = renderer.renderCursor({
                  actorId: step.actorId,
                  color: "#3d618b",
                  name: "Initial",
                });
                if (step.attach) {
                  host.append(el);
                }
                created.push({ actorId: step.actorId, el, pruned: false });
              } else if (step.kind === "detach-last") {
                const match = [...created]
                  .reverse()
                  .find(
                    (item) =>
                      item.actorId === step.actorId && item.el.isConnected,
                  );
                match?.el.remove();
              } else {
                const nameMap = new Map(step.names);
                const beforePruned = created.map((item) =>
                  item.el
                    .querySelector<HTMLElement>(
                      ".bn-collaboration-cursor__label",
                    )
                    ?.getAttribute("data-collaborator-name"),
                );
                renderer.setNames(nameMap);

                created.forEach((item, idx) => {
                  const label = item.el.querySelector<HTMLElement>(
                    ".bn-collaboration-cursor__label",
                  );
                  const actualName = label?.getAttribute(
                    "data-collaborator-name",
                  );
                  if (item.pruned) {
                    // Pruned detached cursor must never be mutated again
                    expect(actualName).toBe(beforePruned[idx]);
                  } else if (item.el.isConnected) {
                    const expected = nameMap.get(item.actorId);
                    if (expected !== undefined) {
                      expect(actualName).toBe(expected);
                    }
                  }
                });
              }
            }

            // After destroy(), setNames must mutate zero previously created elements
            const snapshotBeforeDestroy = created.map((item) =>
              item.el
                .querySelector<HTMLElement>(".bn-collaboration-cursor__label")
                ?.getAttribute("data-collaborator-name"),
            );
            renderer.destroy();
            renderer.setNames(
              new Map([
                ["actor-1", "Mutated-1"],
                ["actor-2", "Mutated-2"],
                ["actor-3", "Mutated-3"],
              ]),
            );
            created.forEach((item, idx) => {
              const actualName = item.el
                .querySelector<HTMLElement>(".bn-collaboration-cursor__label")
                ?.getAttribute("data-collaborator-name");
              expect(actualName).toBe(snapshotBeforeDestroy[idx]);
            });
          } finally {
            renderer.destroy();
            host.remove();
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("bindRemoteReadingPlace rAF coalescing and disposal [fd65469fe]", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type ScrollEventStep =
    | { burst: number; kind: "scroll" }
    | { kind: "flush-raf" }
    | { deltaPx: number; kind: "local-edit" }
    | { deltaPx: number; kind: "remote-edit" };

  const stepArb: fc.Arbitrary<ScrollEventStep> = fc.oneof(
    fc.record({
      burst: fc.integer({ min: 1, max: 8 }),
      kind: fc.constant("scroll" as const),
    }),
    fc.constant({ kind: "flush-raf" as const }),
    fc.record({
      deltaPx: fc.integer({ min: 5, max: 80 }),
      kind: fc.constant("local-edit" as const),
    }),
    fc.record({
      deltaPx: fc.integer({ min: 5, max: 80 }),
      kind: fc.constant("remote-edit" as const),
    }),
  );

  it("coalesces bursty scroll events into one rAF, ignores local edits, and cancels rAF cleanly on disposal", () => {
    fc.assert(
      fc.property(
        fc.array(stepArb, { minLength: 1, maxLength: 18 }),
        (steps) => {
          const pendingRafs = new Map<number, FrameRequestCallback>();
          let nextRafId = 1;
          let rafScheduleCount = 0;
          let rafCancelCount = 0;

          vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(
            (cb) => {
              rafScheduleCount += 1;
              const id = nextRafId++;
              pendingRafs.set(id, cb);
              return id;
            },
          );
          vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(
            (id) => {
              rafCancelCount += 1;
              pendingRafs.delete(id);
            },
          );

          let blockTop = 4;
          let measureCalls = 0;
          const scrollport = document.createElement("div");
          scrollport.scrollTop = 200;
          scrollport.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;

          const block = document.createElement("div");
          block.className = "bn-block-outer";
          block.dataset.id = "block-1";
          block.getBoundingClientRect = () => {
            measureCalls += 1;
            return { top: blockTop } as DOMRect;
          };
          scrollport.append(block);

          // Sanity check readingPlace reads the anchored block
          expect(readingPlace(scrollport)).toEqual({
            blockId: "block-1",
            offset: 4,
          });

          const listenerBox: {
            current:
              | ((
                  editor: unknown,
                  context: {
                    getChanges: () => Array<{ source: { type: string } }>;
                  },
                ) => void)
              | null;
          } = { current: null };
          let unsubscribed = false;

          const dispose = bindRemoteReadingPlace(
            {
              onChange: (cb) => {
                listenerBox.current = cb;
                return () => {
                  unsubscribed = true;
                  listenerBox.current = null;
                };
              },
            },
            scrollport,
          );

          for (const step of steps) {
            if (step.kind === "scroll") {
              const beforeScheduled = rafScheduleCount;
              const hadPending = pendingRafs.size > 0;
              for (let i = 0; i < step.burst; i += 1) {
                scrollport.dispatchEvent(new Event("scroll"));
              }
              // Coalesced into at most one pending rAF
              expect(pendingRafs.size).toBe(1);
              expect(rafScheduleCount - beforeScheduled).toBe(
                hadPending ? 0 : 1,
              );
            } else if (step.kind === "flush-raf") {
              const batch = [...pendingRafs.entries()];
              pendingRafs.clear();
              for (const [, cb] of batch) {
                cb(16);
              }
            } else if (step.kind === "local-edit") {
              const scrollBefore = scrollport.scrollTop;
              const measuresBefore = measureCalls;
              blockTop += step.deltaPx;
              listenerBox.current?.(null, {
                getChanges: () => [{ source: { type: "local" } }],
              });
              // Local edits must never touch scrollTop or re-measure readingPlace
              expect(scrollport.scrollTop).toBe(scrollBefore);
              expect(measureCalls).toBe(measuresBefore);
            } else {
              const scrollBefore = scrollport.scrollTop;
              blockTop += step.deltaPx;
              listenerBox.current?.(null, {
                getChanges: () => [{ source: { type: "yjs-remote" } }],
              });
              // Remote edit adjusts scrollTop when block shifted from saved readingPlace
              expect(Number.isFinite(scrollport.scrollTop)).toBe(true);
              expect(scrollport.scrollTop).toBeGreaterThanOrEqual(scrollBefore);
            }
          }

          // Trigger one pending scroll before dispose to verify cancellation
          scrollport.dispatchEvent(new Event("scroll"));
          const hadPendingAtDispose = pendingRafs.size > 0;
          const cancelBefore = rafCancelCount;
          dispose();

          expect(unsubscribed).toBe(true);
          if (hadPendingAtDispose) {
            expect(rafCancelCount).toBe(cancelBefore + 1);
          }
          expect(pendingRafs.size).toBe(0);

          // Post-disposal scroll events schedule zero rAFs and never mutate scrollTop
          const rafAfterDispose = rafScheduleCount;
          const scrollAfterDispose = scrollport.scrollTop;
          scrollport.dispatchEvent(new Event("scroll"));
          expect(rafScheduleCount).toBe(rafAfterDispose);
          expect(scrollport.scrollTop).toBe(scrollAfterDispose);
        },
      ),
      { numRuns: 50 },
    );
  });
});
