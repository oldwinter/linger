import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type {
  TeamHubMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

import { MessageTimeline } from "./message-timeline";

function timelineMessage(
  id: string,
  body: string,
  createdAt: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: "human-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-1",
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

function terminalRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
    created_at: "2026-08-14T00:00:00Z",
    id: "run-status-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "run-1",
    status: "aborted",
    updated_at: "2026-08-14T00:00:01Z",
    ...overrides,
  };
}

function anchoredTimelineElement(
  messages: TeamHubMessage[],
  props: {
    pendingMessages?: ComponentProps<typeof MessageTimeline>["pendingMessages"];
    runStatuses?: ComponentProps<typeof MessageTimeline>["runStatuses"];
    voiceLiveDraft?: ComponentProps<typeof MessageTimeline>["voiceLiveDraft"];
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <MessageTimeline
          canLoadOlder={false}
          currentActorId="human-1"
          loadingOlder={false}
          mentionableActorIds={new Set(messages.map((item) => item.author.id))}
          messages={messages}
          onCancel={vi.fn()}
          onCardDecision={vi.fn()}
          onCloseLinkedSource={vi.fn()}
          onOpenArtifact={vi.fn()}
          onOpenMessageFile={vi.fn()}
          onOpenProfile={vi.fn()}
          onOpenThread={vi.fn()}
          onRetry={vi.fn()}
          pendingMessages={props.pendingMessages ?? []}
          presentations={{}}
          runStatuses={props.runStatuses}
          tenantId="tenant-1"
          voiceLiveDraft={props.voiceLiveDraft}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("Chronological anchoring of terminal run-status pills", () => {
  it("anchors an earlier failed run pill above a newer unrelated message and keeps expanded details across incoming messages", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T04:12:10Z"));
    try {
      const msg1 = timelineMessage(
        "msg-decision",
        "Approved the deployment plan",
        "2026-12-15T04:09:10Z",
      );
      const msg2 = timelineMessage(
        "msg-unmentioned",
        "Checking in without mentioning any agent",
        "2026-12-15T04:12:06Z",
      );
      const failedRun = terminalRunStatus({
        agent: {
          display_name: "Mission Control",
          id: "agent-mc",
          kind: "agent",
        },
        created_at: "2026-12-15T04:09:11Z",
        failure: {
          account_email: "oldwinter9@gmail.com",
          code: "rate_limited",
          detail: "Antigravity quota resets at 2026-12-20T01:10:23Z",
          executable_override: "~/.lingerx/tools/agy-locked",
          executable_override_source: "env",
          quota_resets_at: "2026-12-20T01:10:23Z",
          runtime_type: "antigravity",
          runtime_version: "1.5.16",
        },
        finished_at: "2026-12-15T04:09:15Z",
        id: "rs-mc-old",
        run_id: "run-mc-old",
        status: "aborted",
        updated_at: "2026-12-15T04:09:15Z",
      });

      const view = render(
        anchoredTimelineElement([msg1, msg2], {
          runStatuses: [failedRun],
        }),
      );

      const earlierMsgEl = screen.getByText("Approved the deployment plan");
      const pillWrapper = view.container.querySelector(
        '[data-run-status-id="rs-mc-old"]',
      ) as HTMLElement;
      const newerMsgEl = screen.getByText(
        "Checking in without mentioning any agent",
      );
      expect(pillWrapper).not.toBeNull();
      expect(pillWrapper).toHaveAttribute(
        "data-terminal-run-anchored",
        "history",
      );
      expect(
        within(pillWrapper).getByTestId("terminal-run-timestamp"),
      ).toHaveAttribute("dateTime", "2026-12-15T04:09:15Z");

      // Strict DOM order: earlier message -> historical failed pill -> newer message.
      expect(
        earlierMsgEl.compareDocumentPosition(pillWrapper) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        pillWrapper.compareDocumentPosition(newerMsgEl) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // Expand inline failure diagnostics and verify account, reset countdown, and CLI override.
      fireEvent.click(
        within(pillWrapper).getByTestId("failed-run-details-toggle"),
      );
      // Diagnostics load lazily once the notice expands.
      await act(async () => {
        await import("../runtime-status/failure-diagnostics-card");
      });
      const detailsPanel = within(pillWrapper).getByTestId(
        "failed-run-details-panel",
      );
      expect(detailsPanel).toHaveTextContent("oldwinter9@gmail.com");
      expect(detailsPanel).toHaveTextContent("4d 20h");
      expect(detailsPanel).toHaveTextContent("~/.lingerx/tools/agy-locked");
      expect(detailsPanel).toHaveTextContent("LINGER_ANTIGRAVITY_PATH");

      // Incoming third message preserves both chronological anchor and expanded panel state.
      const msg3 = timelineMessage(
        "msg-third",
        "Another follow-up note",
        "2026-12-15T04:13:00Z",
      );
      view.rerender(
        anchoredTimelineElement([msg1, msg2, msg3], {
          runStatuses: [failedRun],
        }),
      );
      expect(
        view.container.querySelectorAll('[data-run-status-id="rs-mc-old"]'),
      ).toHaveLength(1);
      expect(screen.getByTestId("failed-run-details-panel")).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed pill for the latest message below it and anchors an older failed pill above a pending message", () => {
    const msg1 = timelineMessage(
      "msg-1",
      "First prompt",
      "2026-12-15T04:09:10Z",
    );
    const failedRun = terminalRunStatus({
      agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
      created_at: "2026-12-15T04:09:11Z",
      failure: { code: "rate_limited", runtime_type: "codex" },
      finished_at: "2026-12-15T04:09:15Z",
      id: "rs-codex",
      run_id: "run-codex",
      status: "aborted",
      updated_at: "2026-12-15T04:09:15Z",
    });

    // When no newer message follows, the failed pill stays at the bottom as latest.
    const view = render(
      anchoredTimelineElement([msg1], { runStatuses: [failedRun] }),
    );
    const latestWrapper = view.container.querySelector(
      '[data-run-status-id="rs-codex"]',
    ) as HTMLElement;
    expect(latestWrapper).toHaveAttribute(
      "data-terminal-run-anchored",
      "latest",
    );
    expect(
      within(latestWrapper).queryByTestId("terminal-run-timestamp"),
    ).toBeNull();
    expect(
      screen.getByText("First prompt").compareDocumentPosition(latestWrapper) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Once a newer optimistic pending message is sent, the older failed pill stays strictly above it.
    view.rerender(
      anchoredTimelineElement([msg1], {
        pendingMessages: [
          {
            attachments: [],
            body: "Pending follow-up message",
            clientId: "pending-1",
            contextMessages: [],
            createdAt: Date.parse("2026-12-15T04:12:06Z"),
            mentions: [],
            status: "sending",
          },
        ],
        runStatuses: [failedRun],
      }),
    );
    const anchoredAbovePending = view.container.querySelector(
      '[data-run-status-id="rs-codex"]',
    ) as HTMLElement;
    const pendingEl = screen.getByText("Pending follow-up message");
    expect(anchoredAbovePending).toHaveAttribute(
      "data-terminal-run-anchored",
      "history",
    );
    expect(
      anchoredAbovePending.compareDocumentPosition(pendingEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps an older failed run pill stably above a timestamped voice draft and through conversion to a pending message", () => {
    const msg1 = timelineMessage(
      "msg-1",
      "Earlier message",
      "2026-12-15T04:09:10Z",
    );
    const failedRun = terminalRunStatus({
      agent: { display_name: "Codex", id: "agent-1", kind: "agent" },
      created_at: "2026-12-15T04:09:11Z",
      failure: { code: "rate_limited", runtime_type: "codex" },
      finished_at: "2026-12-15T04:09:15Z",
      id: "rs-before-voice",
      run_id: "run-before-voice",
      status: "aborted",
      updated_at: "2026-12-15T04:09:15Z",
    });
    const voiceStartedAt = Date.parse("2026-12-15T04:12:06Z");

    const view = render(
      anchoredTimelineElement([msg1], {
        runStatuses: [failedRun],
        voiceLiveDraft: {
          actor: {
            display_name: "Alice",
            id: "human-1",
            kind: "human",
            tenant_id: "tenant-1",
          },
          startedAt: voiceStartedAt,
          statusLabel: "Listening",
          text: "Speaking a new follow-up",
        },
      }),
    );

    const pillAboveDraft = view.container.querySelector(
      '[data-run-status-id="rs-before-voice"]',
    ) as HTMLElement;
    const draftEl = screen.getByText("Speaking a new follow-up");
    expect(pillAboveDraft).not.toBeNull();
    expect(pillAboveDraft).toHaveAttribute(
      "data-terminal-run-anchored",
      "history",
    );
    expect(
      pillAboveDraft.compareDocumentPosition(draftEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // When the voice draft converts into a pending message, the older pill remains stably above it.
    view.rerender(
      anchoredTimelineElement([msg1], {
        pendingMessages: [
          {
            attachments: [],
            body: "Speaking a new follow-up",
            clientId: "pending-from-voice",
            contextMessages: [],
            createdAt: voiceStartedAt,
            mentions: [],
            status: "sending",
          },
        ],
        runStatuses: [failedRun],
      }),
    );

    const pillsAfterConvert = view.container.querySelectorAll(
      '[data-run-status-id="rs-before-voice"]',
    );
    expect(pillsAfterConvert).toHaveLength(1);
    const pendingEl = screen.getByText("Speaking a new follow-up");
    expect(
      (pillsAfterConvert[0] as HTMLElement).compareDocumentPosition(pendingEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
