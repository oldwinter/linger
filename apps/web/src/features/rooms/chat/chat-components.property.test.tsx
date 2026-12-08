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
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { htmlFragmentSizeMessageType } from "./html-fragment-host";
import { MessageForwardDialog } from "./message-forward-dialog";
import { HtmlFragmentFrame, maxFragmentHeight } from "./message-html-fragment";

// Covers commits:
// - f2202d0d6 (web-chat-html-fragment-size-clamping)
// - f32cec594 (message-forward-idempotent-partial-retry)

describe("HtmlFragmentFrame postMessage size clamping [f2202d0d6]", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("ignores non-finite heights, clamps finite heights to [48, maxFragmentHeight], and clamps positive widths to (0, 4000]", () => {
    // Ensure iframe renders immediately without waiting for IntersectionObserver
    vi.stubGlobal("IntersectionObserver", undefined);

    const { container } = render(
      <HtmlFragmentFrame
        source="<!DOCTYPE html><html><body>Hi</body></html>"
        title="Chart"
        widgetHtml="<p>Hi</p>"
      />,
    );

    const iframe = container.querySelector<HTMLIFrameElement>(
      "iframe[data-html-fragment]",
    )!;
    const host = iframe.parentElement!;
    expect(iframe).not.toBeNull();

    let expectedHeight = 48;
    let expectedWidth: number | null = null;

    const numOrBadArb = fc.oneof(
      fc.double({ min: -500, max: 15_000, noNaN: false }),
      fc.constantFrom(
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        0,
        -10,
        48,
        8000,
        8001,
        4000,
        4001,
      ),
    );

    fc.assert(
      fc.property(
        numOrBadArb,
        fc.oneof(numOrBadArb, fc.constant(null), fc.constant(undefined)),
        (height, width) => {
          act(() => {
            window.dispatchEvent(
              new MessageEvent("message", {
                data: {
                  height,
                  type: htmlFragmentSizeMessageType,
                  width,
                },
                source: iframe.contentWindow,
              }),
            );
          });

          if (typeof height === "number" && Number.isFinite(height)) {
            expectedHeight = Math.min(
              maxFragmentHeight,
              Math.max(48, Math.ceil(height)),
            );
            expectedWidth =
              typeof width === "number" && Number.isFinite(width) && width > 0
                ? Math.min(4000, Math.ceil(width))
                : null;
          }

          expect(iframe.style.height).toBe(`${expectedHeight + 2}px`);
          if (expectedWidth !== null) {
            expect(host.style.width).toBe(
              `min(${expectedWidth + 2}px, var(--chat-card-width))`,
            );
          } else {
            expect(host.style.width).toBe("var(--chat-card-width)");
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("MessageForwardDialog idempotent partial retry [f32cec594]", () => {
  afterEach(() => {
    cleanup();
  });

  it("reuses identical Idempotency-Key per target across retries, skips confirmed targets, and closes iff zero remain", async () => {
    const targetOutcomeArb = fc.record({
      id: fc.constantFrom("agent-a", "agent-b", "agent-c"),
      round1Ok: fc.boolean(),
      round2Ok: fc.boolean(),
      toggleBeforeRetry: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(targetOutcomeArb, {
          maxLength: 3,
          minLength: 1,
          selector: (item) => item.id,
        }),
        async (targetSpecs) => {
          cleanup();
          const runtime = createTestTeamHubRuntime();
          const message = runtime.seed.messagesByRoom.get("room-all")![0]!;
          const tenantId = message.tenant_id;
          const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
          });
          const onClose = vi.fn();

          let round = 0;
          const keysByTarget = new Map<string, Set<string>>();
          const callsByTarget = new Map<string, number>();
          const outcomeById = new Map<string, (typeof targetSpecs)[number]>(
            targetSpecs.map((spec) => [spec.id, spec]),
          );

          runtime.server.on("GET", "/v0/tenants/{tenantId}/actors", () => ({
            items: targetSpecs.map((spec) => ({
              display_name: `Agent ${spec.id}`,
              id: spec.id,
              kind: "agent",
              tenant_id: tenantId,
            })),
            page: { has_more: false },
          }));

          runtime.server.on(
            "POST",
            "/v0/rooms/{roomId}/messages/{messageId}/forward",
            ({ body, request }) => {
              const payload = body as {
                target: { id: string; kind: string };
              };
              const targetKey = `${payload.target.kind}:${payload.target.id}`;
              const idemKey = request.headers.get("Idempotency-Key") ?? "";
              expect(idemKey).not.toBe("");
              const existingKeys = keysByTarget.get(targetKey) ?? new Set();
              existingKeys.add(idemKey);
              keysByTarget.set(targetKey, existingKeys);
              callsByTarget.set(
                targetKey,
                (callsByTarget.get(targetKey) ?? 0) + 1,
              );

              const spec = outcomeById.get(payload.target.id)!;
              const succeeds = round === 1 ? spec.round1Ok : spec.round2Ok;
              if (!succeeds) {
                return teamHubErrorResponse(503, "SERVICE_UNAVAILABLE");
              }
              return Response.json({ items: [] }, { status: 201 });
            },
          );

          render(
            <QueryClientProvider client={queryClient}>
              <MessageForwardDialog
                client={runtime.client}
                message={message}
                onClose={onClose}
                tenantId={tenantId}
              />
            </QueryClientProvider>,
          );

          // Wait for agent targets to load and select all of them
          for (const spec of targetSpecs) {
            const btn = await screen.findByRole("button", {
              name: new RegExp(`^Agent ${spec.id}\\s*Select$`),
            });
            fireEvent.click(btn);
          }

          // Round 1
          round = 1;
          fireEvent.click(screen.getByRole("button", { name: /^Forward$/i }));

          const round1Failures = targetSpecs.filter((s) => !s.round1Ok);
          if (round1Failures.length === 0) {
            await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
          } else {
            await waitFor(() =>
              expect(screen.getByRole("alert")).toBeInTheDocument(),
            );
            expect(onClose).not.toHaveBeenCalled();

            // Confirmed targets from round 1 must be disabled and immune to re-toggling
            for (const confirmed of targetSpecs.filter((s) => s.round1Ok)) {
              const btn = screen.getByRole("button", {
                name: new RegExp(`^Agent ${confirmed.id}\\s*Forwarded$`),
              });
              expect(btn).toBeDisabled();
            }

            // Optionally deselect and reselect failed targets to verify key retention
            for (const failed of round1Failures) {
              if (failed.toggleBeforeRetry) {
                fireEvent.click(
                  screen.getByRole("button", {
                    name: new RegExp(`^Agent ${failed.id}\\s*Selected$`),
                  }),
                );
                fireEvent.click(
                  screen.getByRole("button", {
                    name: new RegExp(`^Agent ${failed.id}\\s*Select$`),
                  }),
                );
              }
            }

            // Round 2 retry
            round = 2;
            fireEvent.click(screen.getByRole("button", { name: /^Forward$/i }));

            const round2Failures = round1Failures.filter((s) => !s.round2Ok);
            if (round2Failures.length === 0) {
              await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
            } else {
              await waitFor(() => {
                for (const stillFailing of round2Failures) {
                  expect(callsByTarget.get(`agent:${stillFailing.id}`)).toBe(2);
                }
              });
              expect(onClose).not.toHaveBeenCalled();
            }
          }

          // Invariant checks across all targets:
          const distinctKeys = new Set<string>();
          for (const spec of targetSpecs) {
            const key = `agent:${spec.id}`;
            const usedKeys = keysByTarget.get(key);
            expect(usedKeys?.size).toBe(1);
            for (const k of usedKeys ?? []) {
              distinctKeys.add(k);
            }
            if (spec.round1Ok) {
              expect(callsByTarget.get(key)).toBe(1);
            }
          }
          expect(distinctKeys.size).toBe(targetSpecs.length);
        },
      ),
      { numRuns: 15 },
    );
  });
});
