import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { MessageTimeline } from "./message-timeline";

function message(
  id: string,
  authorId: string,
  kind: "agent" | "human",
  parentId: string | undefined,
  createdAt: string,
  text: string,
  overrides?: Partial<TeamHubMessage>,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: authorId,
      id: authorId,
      kind,
      tenant_id: "tenant-1",
    },
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: text,
    room_id: "room-1",
    segments: [{ type: "text", content: text }],
    tenant_id: "tenant-1",
    ...(parentId ? { reply_to_message_id: parentId } : {}),
    ...overrides,
  };
}

function renderTimeline(
  messages: TeamHubMessage[],
  options?: { unreadDividerIndex?: number },
) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>
        <MessageTimeline
          canLoadOlder={false}
          currentActorId="human-1"
          loadingOlder={false}
          messages={messages}
          mentionableActorIds={new Set(messages.map((item) => item.author.id))}
          onCancel={vi.fn()}
          onCardDecision={vi.fn()}
          onCloseLinkedSource={vi.fn()}
          onOpenArtifact={vi.fn()}
          onOpenMessageFile={vi.fn()}
          onOpenProfile={vi.fn()}
          onOpenThread={vi.fn()}
          onRetry={vi.fn()}
          pendingMessages={[]}
          presentations={{}}
          tenantId="tenant-1"
          unreadDividerIndex={options?.unreadDividerIndex}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("two agents answering one message", () => {
  it("shows both answers together in a ParallelRepliesGroup with a Side-by-side/Stacked toggle and leaves other answers apart (#567)", () => {
    renderTimeline([
      message(
        "ask",
        "human-1",
        "human",
        undefined,
        "2026-11-16T08:00:00.000Z",
        "What should we ship?",
      ),
      message(
        "codex",
        "agent-codex",
        "agent",
        "ask",
        "2026-11-16T08:01:00.000Z",
        "Ship the brief.",
      ),
      message(
        "lev",
        "agent-lev",
        "agent",
        "ask",
        "2026-11-16T08:06:00.000Z",
        "Ship the notes.",
      ),
      message(
        "other",
        "agent-other",
        "agent",
        "elsewhere",
        "2026-11-16T08:07:00.000Z",
        "A different answer.",
      ),
    ]);
    const pair = document.querySelector("[data-paired-answers='ask']");
    if (!pair) throw new Error("paired answers were not rendered");
    expect(pair).toHaveAttribute("data-parallel-layout", "columns");
    expect(
      [...pair.querySelectorAll("[data-message-id]")].map((row) =>
        row.getAttribute("data-message-id"),
      ),
    ).toEqual(["codex", "lev"]);
    expect(
      pair.compareDocumentPosition(screen.getByText("A different answer.")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      document.querySelector("[data-paired-answers='elsewhere']"),
    ).toBeNull();

    // Toggling to Stacked switches data-parallel-layout cleanly.
    const stackedBtn = within(pair as HTMLElement).getByRole("button", {
      name: "Stacked",
    });
    const sideBySideBtn = within(pair as HTMLElement).getByRole("button", {
      name: "Side-by-side",
    });
    expect(sideBySideBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(stackedBtn);
    expect(pair).toHaveAttribute("data-parallel-layout", "stacked");
    expect(stackedBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(sideBySideBtn);
    expect(pair).toHaveAttribute("data-parallel-layout", "columns");
  });

  it("lifts time and unread dividers outside the parallel group and splits across an interior unread divider (#567)", () => {
    const { container, unmount } = renderTimeline(
      [
        message(
          "ask",
          "human-1",
          "human",
          undefined,
          "2026-11-16T08:00:00.000Z",
          "Morning question",
        ),
        message(
          "codex",
          "agent-codex",
          "agent",
          "ask",
          "2026-11-16T08:10:00.000Z",
          "First parallel reply.",
        ),
        message(
          "lev",
          "agent-lev",
          "agent",
          "ask",
          "2026-11-16T08:12:00.000Z",
          "Second parallel reply.",
        ),
      ],
      { unreadDividerIndex: 1 },
    );

    const pair = container.querySelector("[data-paired-answers='ask']");
    expect(pair).not.toBeNull();
    // Neither conversation time nor unread separator lives inside the parallel group grid.
    expect(pair!.querySelector(".room-conversation-time")).toBeNull();
    expect(pair!.querySelector('[role="separator"]')).toBeNull();
    // Both dividers exist in the timeline above the parallel group.
    const unreadDivider = screen.getByRole("separator", {
      name: "New messages",
    });
    expect(
      unreadDivider.compareDocumentPosition(pair!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    unmount();

    // When the unread divider lands between the two replies, the group splits cleanly.
    const splitView = renderTimeline(
      [
        message(
          "ask",
          "human-1",
          "human",
          undefined,
          "2026-11-16T08:00:00.000Z",
          "Split question",
        ),
        message(
          "codex",
          "agent-codex",
          "agent",
          "ask",
          "2026-11-16T08:01:00.000Z",
          "Before unread.",
        ),
        message(
          "lev",
          "agent-lev",
          "agent",
          "ask",
          "2026-11-16T08:02:00.000Z",
          "After unread.",
        ),
      ],
      { unreadDividerIndex: 2 },
    );
    expect(
      splitView.container.querySelector("[data-paired-answers='ask']"),
    ).toBeNull();
    expect(screen.getByText("Before unread.")).toBeVisible();
    expect(screen.getByText("After unread.")).toBeVisible();
    expect(
      screen.getByRole("separator", { name: "New messages" }),
    ).toBeVisible();
  });

  it("stacks 3+ parallel replies with Agent filter chips and stacks groups containing wide HTML cards (#567)", () => {
    const { unmount } = renderTimeline([
      message(
        "ask",
        "human-1",
        "human",
        undefined,
        "2026-11-16T08:00:00.000Z",
        "Need three perspectives",
      ),
      message(
        "r1",
        "agent-a",
        "agent",
        "ask",
        "2026-11-16T08:01:00.000Z",
        "Alpha reply",
      ),
      message(
        "r2",
        "agent-b",
        "agent",
        "ask",
        "2026-11-16T08:02:00.000Z",
        "Beta reply",
      ),
      message(
        "r3",
        "agent-c",
        "agent",
        "ask",
        "2026-11-16T08:03:00.000Z",
        "Gamma reply",
      ),
    ]);

    const trio = document.querySelector("[data-paired-answers='ask']")!;
    expect(trio).toHaveAttribute("data-parallel-layout", "stacked");
    expect(trio).toHaveAttribute("data-parallel-count", "3");
    expect(
      within(trio as HTMLElement).queryByRole("button", {
        name: "Side-by-side",
      }),
    ).toBeNull();

    // Filtering by a specific Agent hides the other replies until "All" is selected.
    const filterBar = within(trio as HTMLElement).getByRole("group", {
      name: "Filter parallel replies by Agent",
    });
    fireEvent.click(within(filterBar).getByRole("button", { name: "agent-b" }));
    expect(screen.getByText("Beta reply")).toBeVisible();
    expect(screen.queryByText("Alpha reply")).toBeNull();
    expect(screen.queryByText("Gamma reply")).toBeNull();

    fireEvent.click(within(filterBar).getByRole("button", { name: "All" }));
    expect(screen.getByText("Alpha reply")).toBeVisible();
    expect(screen.getByText("Beta reply")).toBeVisible();
    expect(screen.getByText("Gamma reply")).toBeVisible();
    unmount();

    // Wide interactive HTML fragment card forces stacked layout even for 2 replies.
    renderTimeline([
      message(
        "ask-card",
        "human-1",
        "human",
        undefined,
        "2026-11-16T08:00:00.000Z",
        "Build chart",
      ),
      message(
        "card-1",
        "agent-a",
        "agent",
        "ask-card",
        "2026-11-16T08:01:00.000Z",
        "Chart card",
        {
          segments: [
            {
              type: "html_fragment",
              content: "Chart",
              html: "<div>chart</div>",
            },
          ],
        },
      ),
      message(
        "card-2",
        "agent-b",
        "agent",
        "ask-card",
        "2026-11-16T08:02:00.000Z",
        "Text summary",
      ),
    ]);
    const wideGroup = document.querySelector(
      "[data-paired-answers='ask-card']",
    )!;
    expect(wideGroup).toHaveAttribute("data-parallel-layout", "stacked");
    expect(wideGroup).toHaveAttribute("data-parallel-wide", "true");
  });

  it("keeps every message visible when a paired agent answer arrives within the same-moment window", () => {
    renderTimeline([
      message(
        "ask",
        "human-1",
        "human",
        undefined,
        "2026-11-16T08:00:00.000Z",
        "What is the status?",
      ),
      message(
        "agent-a-reply",
        "agent-a",
        "agent",
        "ask",
        "2026-11-16T08:00:02.000Z",
        "Agent A status update.",
      ),
      message(
        "agent-b-reply",
        "agent-b",
        "agent",
        "ask",
        "2026-11-16T08:00:05.000Z",
        "Agent B status update.",
      ),
    ]);

    expect(screen.getByText("What is the status?")).toBeVisible();
    expect(screen.getByText("Agent A status update.")).toBeVisible();
    expect(screen.getByText("Agent B status update.")).toBeVisible();
    const pair = document.querySelector("[data-paired-answers='ask']");
    expect(pair).not.toBeNull();
    expect(
      [...pair!.querySelectorAll("[data-message-id]")].map((row) =>
        row.getAttribute("data-message-id"),
      ),
    ).toEqual(["agent-a-reply", "agent-b-reply"]);
  });
});
