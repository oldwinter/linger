import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubMessageMeetingNotesSegment,
  TeamHubMessageSegment,
  TeamHubVoiceCapture,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useDocumentCardMetadata } from "../files/use-document-card-metadata";
import { messageBodyBlocks, messageBodyRuns } from "./message-body-blocks";
import { MessageMeetingNotes } from "./message-meeting-notes";
import { MessageReactionBar } from "./message-reactions/message-reaction-bar";
import {
  hasOwnReaction,
  toggleMessageReaction,
} from "./message-reactions/reaction-state";
import { RoomNoticeRow } from "./room-notice-row";

const humanActor: TeamHubActorRef = {
  id: "actor_human",
  tenant_id: "tenant-1",
  kind: "human",
  display_name: "Ada",
};

const agentActor: TeamHubActorRef = {
  id: "actor_agent",
  tenant_id: "tenant-1",
  kind: "agent",
  display_name: "Nova",
};

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    id: "msg_1",
    tenant_id: "tenant-1",
    room_id: "room_1",
    author: humanActor,
    message_kind: "conversation",
    raw_message: "hello",
    segments: [],
    created_at: "2026-11-01T10:00:00Z",
    room_seq: 1,
    ...overrides,
  } as TeamHubMessage;
}

afterEach(() => {
  cleanup();
});

describe("Core chat timeline Go nil-slice guards (#612)", () => {
  it("guards segments: null and attachments: null in useDocumentCardMetadata", () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(
      () =>
        useDocumentCardMetadata(
          runtime.client,
          "tenant-1",
          [],
          [
            {
              segments: null as unknown as TeamHubMessageSegment[],
              attachments: null as unknown as TeamHubMessage["attachments"],
            },
          ],
        ),
      { wrapper },
    );

    expect(result.current.metadata).toEqual({});
    expect(result.current.loadingIds.size).toBe(0);
  });

  it("guards null segments, blocks, and attachments in messageBodyBlocks / messageBodyRuns", () => {
    expect(
      messageBodyBlocks(null as unknown as TeamHubMessageSegment[]),
    ).toEqual([]);
    expect(
      messageBodyRuns(
        null as unknown as ReturnType<typeof messageBodyBlocks>,
        null as unknown as Array<{ document: { id: string } }>,
      ),
    ).toEqual([]);
  });

  it("guards reaction.actor_ids: null and reactions: null in reaction-state helpers and MessageReactionBar", async () => {
    const nullReactionMessage = makeMessage({
      reactions: [
        {
          reaction_id: "heart",
          actor_ids: null as unknown as string[],
        },
      ],
    });

    expect(hasOwnReaction(nullReactionMessage, "heart", "actor_human")).toBe(
      false,
    );
    expect(
      hasOwnReaction(
        makeMessage({
          reactions: null as unknown as TeamHubMessage["reactions"],
        }),
        "heart",
        "actor_human",
      ),
    ).toBe(false);

    expect(
      toggleMessageReaction(
        nullReactionMessage.reactions,
        "heart",
        "actor_human",
        true,
      ),
    ).toEqual([{ reaction_id: "heart", actor_ids: ["actor_human"] }]);
    expect(
      toggleMessageReaction(
        nullReactionMessage.reactions,
        "heart",
        "actor_human",
        false,
      ),
    ).toBeUndefined();

    render(
      <MessageReactionBar
        actorDisplayNames={{ actor_human: "Ada" }}
        actorKinds={{ actor_human: "human" }}
        currentActorId="actor_human"
        error={false}
        message={nullReactionMessage}
        onToggle={vi.fn()}
      />,
    );

    await waitFor(() => {
      const chip = document.querySelector('[data-reaction-id="heart"]');
      expect(chip).not.toBeNull();
      expect(chip).toHaveAttribute("data-reactor-count", "0");
      expect(chip).toHaveAttribute("aria-pressed", "false");
    });
  });

  it("guards agent_profile_changed room_notice with changes: null (both with and without instructions_changed)", () => {
    const onOpenProfile = vi.fn();
    const withInstructions = makeMessage({
      message_kind: "room_notice",
      raw_message: "Nova updated",
      notice: {
        type: "agent_profile_changed",
        agent: agentActor,
        initialized: false,
        instructions_changed: true,
        changes: null as unknown as never[],
      },
    });

    const { rerender } = render(
      <RoomNoticeRow
        currentActorId="actor_human"
        message={withInstructions}
        onOpenProfile={onOpenProfile}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Show changes/i });
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: /Hide changes/i })).toBeVisible();

    const withoutInstructions = makeMessage({
      message_kind: "room_notice",
      raw_message: "Nova updated",
      notice: {
        type: "agent_profile_changed",
        agent: agentActor,
        initialized: false,
        instructions_changed: false,
        changes: null as unknown as never[],
      },
    });
    rerender(
      <RoomNoticeRow
        currentActorId="actor_human"
        message={withoutInstructions}
        onOpenProfile={onOpenProfile}
      />,
    );
    expect(screen.queryByRole("button", { name: /Show changes/i })).toBeNull();
  });

  it("guards quick_notes.sections[i].bullets: null and sections: null in MessageMeetingNotes", async () => {
    const segment: TeamHubMessageMeetingNotesSegment = {
      type: "meeting_notes",
      content: "Meeting summary",
      capture_id: "capture_nil",
    };

    const renderNotes = (quickNotes: TeamHubVoiceCapture["quick_notes"]) => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/voice-captures/{captureSessionId}", () => ({
        id: "capture_nil",
        tenant_id: "tenant-1",
        status: "completed",
        quick_notes: quickNotes,
      }));
      runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
        items: null as unknown as never[],
      }));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter([
        {
          path: "/",
          element: (
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <MessageMeetingNotes segment={segment} tenantId="tenant-1" />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          ),
        },
      ]);
      return render(<RouterProvider router={router} />);
    };

    renderNotes({
      state: "ready",
      title: "Weekly Sync",
      sections: [
        {
          heading: "Highlights",
          bullets: null as unknown as string[],
        },
      ],
    });

    expect(await screen.findByText("Weekly Sync")).toBeVisible();
    expect(screen.getByText("Highlights")).toBeVisible();

    cleanup();
    renderNotes({
      state: "ready",
      title: "No sections yet",
      sections: null as unknown as NonNullable<
        NonNullable<TeamHubVoiceCapture["quick_notes"]>["sections"]
      >,
    });

    expect(await screen.findByRole("status")).toBeVisible();
  });
});
