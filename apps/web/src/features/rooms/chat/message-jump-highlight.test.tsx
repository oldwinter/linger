// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LiveCenterActionHomeStrip } from "@/features/action-home/action-home-hosts";
import type { ActionHomeItem } from "@/features/action-home/types";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TestRoomChrome } from "./room-chat.fixtures";
import { readSourceJumpNonce } from "../source-jump";
import { useOpenRoomMessage } from "../use-open-room-message";
import { DecisionAnswerReceiptBubble } from "./decision-answer-receipt-bubble";
import { RoomChat } from "./room-chat";

const chatSurfaceCss = readFileSync(
  resolve(import.meta.dirname, "../../../app/room-chat-surface.css"),
  "utf8",
);
const visualThemeCss = readFileSync(
  resolve(import.meta.dirname, "../../../app/visual-theme.css"),
  "utf8",
);

const FOCUS_TOKENS = [
  "--chat-focus-surface-start",
  "--chat-focus-surface-mid",
  "--chat-focus-surface-end",
  "--chat-focus-border",
  "--chat-focus-specular",
  "--chat-focus-shadow",
] as const;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("chat message jump-target spotlight styling", () => {
  it("defines calibrated warm spotlight tokens across Light, Town Dark, and Pure Black themes", () => {
    const darkIdx = visualThemeCss.indexOf(':root[data-theme="dark"] {');
    const blackIdx = visualThemeCss.indexOf(
      ':root[data-theme="dark"][data-theme-variant="black"] {',
    );
    expect(darkIdx).toBeGreaterThan(0);
    expect(blackIdx).toBeGreaterThan(darkIdx);

    const lightBlock = visualThemeCss.slice(0, darkIdx);
    const darkBlock = visualThemeCss.slice(darkIdx, blackIdx);
    const blackBlock = visualThemeCss.slice(blackIdx);

    for (const token of FOCUS_TOKENS) {
      expect(lightBlock, `missing Light ${token}`).toContain(`${token}:`);
      expect(darkBlock, `missing Dark ${token}`).toContain(`${token}:`);
      expect(blackBlock, `missing Pure Black ${token}`).toContain(`${token}:`);
    }
  });

  it("replaces the cold-blue left-border hook with a symmetric spotlight and non-stuck reduced-motion fade", () => {
    const focusStart = chatSurfaceCss.indexOf(".message-row-focused {");
    const searchHighlightStart = chatSurfaceCss.indexOf(
      "::highlight(search-term)",
    );
    expect(focusStart).toBeGreaterThan(0);
    expect(searchHighlightStart).toBeGreaterThan(focusStart);

    const focusSection = chatSurfaceCss.slice(focusStart, searchHighlightStart);

    // Must not regress to the old cyan/blue inset left-bar hook.
    expect(focusSection).not.toContain("--town-info");
    expect(focusSection).not.toContain("--app-info");
    expect(focusSection).not.toMatch(/inset\s+[1-4]px\s+0\s+0/u);

    // Ensures positioned context (including receipt rows) and symmetric breathing outset.
    expect(focusSection).toMatch(
      /\.message-row-focused\s*\{[^}]*position:\s*relative;/u,
    );
    expect(focusSection).toMatch(
      /\.message-row-focused::after\s*\{[^}]*inset:\s*-6px\s+-12px;/u,
    );
    expect(focusSection).toContain("var(--chat-focus-border)");
    expect(focusSection).toContain("var(--chat-focus-shadow)");

    // Compact activity rows and narrow/mobile containers stay within timeline gutters.
    expect(focusSection).toContain(
      ".message-row-focused.agent-activity-row-focused::after",
    );
    expect(chatSurfaceCss).toMatch(
      /@container \(max-width: 560px\)[\s\S]*?\.message-row-focused:not\(\.agent-activity-row-focused\)::after\s*\{[^}]*inset:\s*-5px\s+-8px;/u,
    );
    expect(chatSurfaceCss).toMatch(
      /@media \(pointer: coarse\), \(max-width: 48rem\)[\s\S]*?\.message-row-focused:not\(\.agent-activity-row-focused\)::after\s*\{[^}]*inset:\s*-5px\s+-8px;/u,
    );

    // Right-aligned messages mirror the warm gradient direction.
    expect(focusSection).toContain('[data-current-actor="true"]');
    expect(focusSection).toContain('[data-receipt-align="own"]');
    expect(focusSection).toContain("264deg");

    // Odd/even pulse keyframes allow clean re-triggering.
    expect(focusSection).toContain(
      '.message-row-focused[data-focus-pulse="odd"]::after',
    );
    expect(focusSection).toContain("@keyframes message-row-focus-spotlight");
    expect(focusSection).toContain(
      "@keyframes message-row-focus-spotlight-alt",
    );

    // Reduced motion must fade out cleanly (never `animation: none` leaving opacity: 1 forever).
    const reducedIdx = focusSection.indexOf(
      "@media (prefers-reduced-motion: reduce)",
    );
    expect(reducedIdx).toBeGreaterThan(0);
    const reducedBlock = focusSection.slice(reducedIdx);
    expect(reducedBlock).not.toContain("animation: none");
    expect(reducedBlock).toContain("message-row-focus-spotlight-reduced");
    expect(reducedBlock).toContain("message-row-focus-spotlight-reduced-alt");
  });
});

describe("chat message jump-target repeat focus lifecycle", () => {
  it("re-scrolls and alternates focus pulse on repeated Action Home review clicks", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomId = "room-all";

    const reviewItem: ActionHomeItem = {
      can_mute: false,
      category: "decision_connection_auth",
      context_label: "Codex",
      created_at: "2026-12-20T15:17:00Z",
      decision: {
        can_quick_approve: false,
        decision_id: "dec-auth-1",
        expected_version: 1,
        kind: "connection_auth",
        message_id: "message-2",
        room_id: roomId,
        room_name: "All Hands",
      },
      fact: "Please connect and authorize your GitHub account so I can continue.",
      id: "decision:dec-auth-1",
      priority: "high",
      source: "needs_you",
      verb_kind: "review",
    };

    runtime.server.on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
      counts: {
        connector_alert: 0,
        due_followup: 0,
        look_around: 0,
        muted: 0,
        needs_you: 1,
        total: 1,
      },
      generated_at: "2026-12-20T15:18:00Z",
      items: [reviewItem],
      muted_rules: [],
    }));

    const scrolledIds: string[] = [];
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.messageId) {
          scrolledIds.push(this.dataset.messageId);
          const timeline = this.closest<HTMLElement>(
            '[aria-label="Room timeline"]',
          );
          if (timeline) timeline.scrollTop = 300;
        }
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const router = createMemoryRouter(
      [
        {
          element: (
            <div style={{ display: "flex" }}>
              <LiveCenterActionHomeStrip tenantId={tenantId} />
              <TestRoomChrome>
                <Suspense fallback={<div>Loading…</div>}>
                  <RoomChat />
                </Suspense>
              </TestRoomChrome>
            </div>
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/${roomId}/chat`] },
    );

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RouterProvider router={router} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText(/Reviewed the checklist/);
      const reviewBtn = await screen.findByTestId(
        `action-home-primary-${reviewItem.id}`,
      );

      // 1st click on "Review details": scrolls to message-2 and attaches a fresh jump nonce.
      fireEvent.click(reviewBtn);
      await waitFor(() => expect(scrolledIds).toEqual(["message-2"]));
      const target = screen
        .getAllByRole("article")
        .find((el) => el.dataset.messageId === "message-2")!;
      expect(target).toHaveClass("message-row-focused");
      expect(target).toHaveAttribute("data-focused-message", "true");
      const firstPulse = target.getAttribute("data-focus-pulse");
      const firstNonce = Number(target.getAttribute("data-focus-nonce"));
      expect(firstPulse).toMatch(/^(odd|even)$/u);
      expect(firstNonce).toBeGreaterThan(0);

      // User scrolls away manually.
      const timeline = screen.getByLabelText("Room timeline");
      timeline.scrollTop = 0;
      fireEvent.scroll(timeline);

      // 2nd click on the SAME Action Home card: re-scrolls and flips pulse to restart spotlight.
      fireEvent.click(reviewBtn);
      await waitFor(() =>
        expect(scrolledIds).toEqual(["message-2", "message-2"]),
      );
      expect(target.getAttribute("data-focus-pulse")).not.toBe(firstPulse);
      expect(Number(target.getAttribute("data-focus-nonce"))).toBeGreaterThan(
        firstNonce,
      );
    } finally {
      scrollSpy.mockRestore();
      queryClient.clear();
    }
  });

  it("applies focus spotlight classes and pulse attributes on DecisionAnswerReceiptBubble", () => {
    const { container, rerender } = render(
      <DecisionAnswerReceiptBubble
        focused
        focusNonce={1}
        receipt={{
          isOwn: true,
          items: [
            {
              answers: [{ raw: "Approve release" }],
              isMultiSelect: false,
              key: "q1",
              question: "Proceed with release?",
            },
          ],
          messageIds: ["msg-receipt-1"],
        }}
      />,
    );

    const row = container.querySelector(".decision-answer-receipt-row")!;
    expect(row).toHaveClass("message-row-focused");
    expect(row).toHaveAttribute("data-focused-message", "true");
    expect(row).toHaveAttribute("data-focus-pulse", "odd");

    rerender(
      <DecisionAnswerReceiptBubble
        focused
        focusNonce={2}
        receipt={{
          isOwn: true,
          items: [
            {
              answers: [{ raw: "Approve release" }],
              isMultiSelect: false,
              key: "q1",
              question: "Proceed with release?",
            },
          ],
          messageIds: ["msg-receipt-1"],
        }}
      />,
    );
    expect(row).toHaveAttribute("data-focus-pulse", "even");
  });

  it("attaches monotonic sourceJumpNonce on repeated useOpenRoomMessage calls", async () => {
    const observedNonces: Array<number | null> = [];

    function Harness() {
      const openMessage = useOpenRoomMessage("tenant-1");
      const location = useLocation();
      observedNonces.push(readSourceJumpNonce(location.state));
      return (
        <button onClick={() => openMessage("msg-42", "room-1")} type="button">
          Jump
        </button>
      );
    }

    const router = createMemoryRouter(
      [{ element: <Harness />, path: "/t/:tenantId/rooms/:roomId/chat" }],
      { initialEntries: ["/t/tenant-1/rooms/room-1/chat"] },
    );

    render(<RouterProvider router={router} />);
    const btn = screen.getByRole("button", { name: "Jump" });

    fireEvent.click(btn);
    await waitFor(() => expect(observedNonces.at(-1)).toBeTypeOf("number"));
    const first = observedNonces.at(-1)!;

    fireEvent.click(btn);
    await waitFor(() => expect(observedNonces.at(-1)).toBeGreaterThan(first));
  });
});
