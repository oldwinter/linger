import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import fc from "fast-check";
import type { RefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubPocketNotePage } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import PocketNotePanel, {
  setPocketNoteTimingsForTest,
} from "./pocket-note-panel";

// Covers commits:
// - fbb508fc9 (pocket-note-panel-viewport-clamping)
// - 9db4331d8 (pocket-note-single-flight-save-coalescing)

const PANEL_WIDTH = 360;
const PANEL_HEIGHT = 440;
const PANEL_GAP = 12;

interface DeferredResponse {
  promise: Promise<Response>;
  reject: (reason?: unknown) => void;
  resolve: (response: Response) => void;
}

function createDeferredResponse(): DeferredResponse {
  let resolve!: (response: Response) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeRect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    toJSON: () => ({}),
    top,
    width,
    x: left,
    y: top,
  };
}

function setDocumentAndViewport({
  clientWidth,
  innerHeight,
  innerWidth,
  visualViewport,
}: {
  clientWidth: number;
  innerHeight: number;
  innerWidth: number;
  visualViewport: { height: number; width: number } | null;
}) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: innerWidth,
    writable: true,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: innerHeight,
    writable: true,
  });
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    value: clientWidth,
  });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: visualViewport
      ? {
          addEventListener: vi.fn(),
          height: visualViewport.height,
          removeEventListener: vi.fn(),
          width: visualViewport.width,
        }
      : undefined,
  });
}

describe("PocketNotePanel viewport clamping [fbb508fc9]", () => {
  const origInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const origInnerHeight = Object.getOwnPropertyDescriptor(
    window,
    "innerHeight",
  );
  const origClientWidth = Object.getOwnPropertyDescriptor(
    document.documentElement,
    "clientWidth",
  );
  const origVisualViewport = Object.getOwnPropertyDescriptor(
    window,
    "visualViewport",
  );

  beforeEach(() => {
    Object.defineProperties(Range.prototype, {
      getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
      getClientRects: { configurable: true, value: () => [] },
    });
  });

  afterEach(() => {
    cleanup();
    if (origInnerWidth) {
      Object.defineProperty(window, "innerWidth", origInnerWidth);
    }
    if (origInnerHeight) {
      Object.defineProperty(window, "innerHeight", origInnerHeight);
    }
    if (origClientWidth) {
      Object.defineProperty(
        document.documentElement,
        "clientWidth",
        origClientWidth,
      );
    } else {
      delete (document.documentElement as unknown as Record<string, unknown>)
        .clientWidth;
    }
    if (origVisualViewport) {
      Object.defineProperty(window, "visualViewport", origVisualViewport);
    } else {
      delete (window as unknown as Record<string, unknown>).visualViewport;
    }
  });

  it("clamps panel width, height, left, and top within viewport bounds across all viewports, visualViewports, and anchor rects", () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
      items: [],
      page: { has_more: false },
      today: "2026-10-01",
    }));

    const rectSpecArb = fc.record({
      height: fc.integer({ min: 0, max: 120 }),
      left: fc.integer({ min: -200, max: 1600 }),
      top: fc.integer({ min: -200, max: 1200 }),
      width: fc.integer({ min: 0, max: 200 }),
    });

    const anchorModeArb = fc.oneof(
      fc.constant({ kind: "null" as const }),
      fc.constant({ kind: "hidden" as const }),
      fc.record({
        kind: fc.constant("visible" as const),
        sidebar: fc.option(rectSpecArb, { nil: null }),
        trigger: rectSpecArb,
      }),
    );

    const scenarioArb = fc.record({
      anchorMode: anchorModeArb,
      clientWidth: fc.oneof(fc.constant(0), fc.integer({ min: 20, max: 1400 })),
      innerHeight: fc.oneof(
        fc.constant(0),
        fc.constantFrom(10, 24, 120, 320, 464, 600, 900),
        fc.integer({ min: 1, max: 1200 }),
      ),
      innerWidth: fc.oneof(
        fc.constantFrom(0, 12, 24, 180, 320, 384, 639, 640, 1024, 1440),
        fc.integer({ min: 0, max: 1600 }),
      ),
      visualViewport: fc.option(
        fc.record({
          height: fc.double({ min: 1, max: 1200, noNaN: true }),
          width: fc.double({ min: 1, max: 1600, noNaN: true }),
        }),
        { nil: null },
      ),
    });

    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        cleanup();
        setDocumentAndViewport({
          clientWidth: scenario.clientWidth,
          innerHeight: scenario.innerHeight,
          innerWidth: scenario.innerWidth,
          visualViewport: scenario.visualViewport,
        });

        let anchor: HTMLButtonElement | null = null;
        let wrapper: HTMLDivElement | null = null;

        if (scenario.anchorMode.kind !== "null") {
          anchor = document.createElement("button");
          if (scenario.anchorMode.kind === "hidden") {
            anchor.getBoundingClientRect = () => makeRect(9999, 9999, 0, 0);
            document.body.appendChild(anchor);
          } else {
            const { sidebar, trigger } = scenario.anchorMode;
            anchor.getBoundingClientRect = () =>
              makeRect(
                trigger.left,
                trigger.top,
                trigger.width,
                trigger.height,
              );
            if (sidebar) {
              wrapper = document.createElement("div");
              wrapper.className = "app-secondary-navigation";
              wrapper.getBoundingClientRect = () =>
                makeRect(
                  sidebar.left,
                  sidebar.top,
                  sidebar.width,
                  sidebar.height,
                );
              wrapper.appendChild(anchor);
              document.body.appendChild(wrapper);
            } else {
              document.body.appendChild(anchor);
            }
          }
        }

        const closeRef: RefObject<(() => void) | undefined> = {
          current: undefined,
        };
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });

        render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <PocketNotePanel
                accountId="account-1"
                anchor={anchor}
                closeRef={closeRef}
                onClose={vi.fn()}
                tenantId="tenant-1"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        const dialog = document.querySelector<HTMLElement>(
          '[role="dialog"][aria-label="Pocket notes"]',
        );
        expect(dialog).not.toBeNull();

        const width = Number.parseFloat(dialog!.style.width);
        const height = Number.parseFloat(dialog!.style.height);
        const left = Number.parseFloat(dialog!.style.left);
        const top = Number.parseFloat(dialog!.style.top);

        const layoutWidth =
          scenario.clientWidth > 0
            ? Math.min(scenario.innerWidth, scenario.clientWidth)
            : scenario.innerWidth;
        const viewportWidth = scenario.visualViewport
          ? Math.min(layoutWidth, Math.floor(scenario.visualViewport.width))
          : layoutWidth;
        const viewportHeight = scenario.visualViewport
          ? Math.min(
              scenario.innerHeight,
              Math.floor(scenario.visualViewport.height),
            )
          : scenario.innerHeight;

        expect(Number.isFinite(width)).toBe(true);
        expect(Number.isFinite(height)).toBe(true);
        expect(Number.isFinite(left)).toBe(true);
        expect(Number.isFinite(top)).toBe(true);

        const expectedMaxWidth = Math.min(
          PANEL_WIDTH,
          Math.max(0, viewportWidth - PANEL_GAP * 2),
        );
        expect(width).toBeGreaterThanOrEqual(0);
        expect(width).toBeLessThanOrEqual(expectedMaxWidth);

        if (viewportHeight > 0) {
          const expectedMaxHeight = Math.min(
            PANEL_HEIGHT,
            Math.max(0, viewportHeight - PANEL_GAP * 2),
          );
          expect(height).toBeGreaterThanOrEqual(0);
          expect(height).toBeLessThanOrEqual(expectedMaxHeight);
        }

        if (viewportWidth >= PANEL_GAP * 2) {
          expect(left).toBeGreaterThanOrEqual(PANEL_GAP);
          expect(left + width).toBeLessThanOrEqual(viewportWidth - PANEL_GAP);
        }
        if (viewportHeight >= PANEL_GAP * 2) {
          expect(top).toBeGreaterThanOrEqual(PANEL_GAP);
          expect(top + height).toBeLessThanOrEqual(viewportHeight - PANEL_GAP);
        }

        if (scenario.anchorMode.kind === "hidden") {
          expect(top).toBe(PANEL_GAP);
        }

        wrapper?.remove();
        anchor?.remove();
      }),
      { numRuns: 35 },
    );
  });
});

describe("PocketNotePanel single-flight save coalescing [9db4331d8]", () => {
  beforeEach(() => {
    setPocketNoteTimingsForTest({ autosaveDelayMs: 5 });
    Object.defineProperties(Range.prototype, {
      getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
      getClientRects: { configurable: true, value: () => [] },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("enforces at most one in-flight PUT, coalesces concurrent edits sequentially, and blocks close on failure until saved", async () => {
    const editTokenArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);
    const scenarioArb = fc.record({
      failFirstAttempt: fc.boolean(),
      followUpEdits: fc.array(editTokenArb, { maxLength: 4, minLength: 1 }),
      initialEdit: editTokenArb,
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        cleanup();
        localStorage.clear();

        const runtime = createTestTeamHubRuntime();
        const initialPage: TeamHubPocketNotePage = {
          items: [
            {
              date: "2026-10-01",
              text: "",
              updated_at: "2026-10-01T10:00:00Z",
            },
          ],
          page: { has_more: false },
          today: "2026-10-01",
        };
        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/me/pocket-notes",
          () => initialPage,
        );

        let inFlight = 0;
        let maxInFlight = 0;
        const sentPayloads: string[] = [];
        const pendingSaves: Array<{
          deferred: DeferredResponse;
          text: string;
        }> = [];
        let revision = 0;

        runtime.server.on(
          "PUT",
          "/v0/tenants/{tenantId}/me/pocket-notes/today",
          ({ body }) => {
            const payload = body as { text: string };
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            sentPayloads.push(payload.text);
            const deferred = createDeferredResponse();
            pendingSaves.push({ deferred, text: payload.text });
            return deferred.promise.finally(() => {
              inFlight -= 1;
            });
          },
        );

        const closeRef: RefObject<(() => void) | undefined> = {
          current: undefined,
        };
        const onClose = vi.fn();
        const anchor = document.createElement("button");
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });

        render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <PocketNotePanel
                accountId="account-1"
                anchor={anchor}
                closeRef={closeRef}
                onClose={onClose}
                tenantId="tenant-1"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        const editor = await screen.findByRole("textbox", {
          name: /Today.*note/i,
        });

        const pasteIntoEditor = (chunk: string) => {
          fireEvent.paste(editor, {
            clipboardData: {
              getData: (mime: string) => (mime === "text/plain" ? chunk : ""),
            },
          });
        };

        // Trigger initial edit and immediately request close -> starts PUT #1
        pasteIntoEditor(scenario.initialEdit);
        act(() => {
          closeRef.current?.();
        });

        await waitFor(() => expect(pendingSaves.length).toBe(1));
        expect(maxInFlight).toBe(1);

        // Apply multiple edits AND a duplicate close while PUT #1 is still in flight
        for (const chunk of scenario.followUpEdits) {
          pasteIntoEditor(chunk);
        }
        act(() => {
          closeRef.current?.();
        });

        // Still strictly single-flight: no second PUT may start while PUT #1 is pending
        expect(pendingSaves.length).toBe(1);
        expect(maxInFlight).toBe(1);

        const expectedFinalText = [
          scenario.initialEdit,
          ...scenario.followUpEdits,
        ].join("");

        if (scenario.failFirstAttempt) {
          // Reject PUT #1: panel must stay open (onClose not called) and show retry
          const first = pendingSaves.shift()!;
          await act(async () => {
            first.deferred.resolve(
              teamHubErrorResponse(503, "SERVICE_UNAVAILABLE"),
            );
          });

          await waitFor(() =>
            expect(
              screen.getByRole("button", { name: "Retry saving note" }),
            ).toBeInTheDocument(),
          );
          expect(onClose).not.toHaveBeenCalled();

          // Request close again to trigger retry save with the latest text
          act(() => {
            closeRef.current?.();
          });
          await waitFor(() => expect(pendingSaves.length).toBe(1));
          const retry = pendingSaves.shift()!;
          expect(retry.text).toBe(expectedFinalText);
          revision += 1;
          await act(async () => {
            retry.deferred.resolve(
              Response.json({
                date: "2026-10-01",
                text: retry.text,
                updated_at: `2026-10-01T10:00:0${revision}Z`,
              }),
            );
          });
        } else {
          // Resolve PUT #1 -> follow-up PUT #2 must fire sequentially with latest text
          const first = pendingSaves.shift()!;
          revision += 1;
          await act(async () => {
            first.deferred.resolve(
              Response.json({
                date: "2026-10-01",
                text: first.text,
                updated_at: `2026-10-01T10:00:0${revision}Z`,
              }),
            );
          });

          await waitFor(() => expect(pendingSaves.length).toBe(1));
          expect(maxInFlight).toBe(1);
          const second = pendingSaves.shift()!;
          expect(second.text).toBe(expectedFinalText);
          revision += 1;
          await act(async () => {
            second.deferred.resolve(
              Response.json({
                date: "2026-10-01",
                text: second.text,
                updated_at: `2026-10-01T10:00:0${revision}Z`,
              }),
            );
          });
        }

        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(maxInFlight).toBe(1);
        expect(sentPayloads[sentPayloads.length - 1]).toBe(expectedFinalText);
      }),
      { numRuns: 15 },
    );
  });
});
