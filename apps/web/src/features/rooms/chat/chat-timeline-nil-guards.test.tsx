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

import { referencedMessageActors } from "@/features/teamhub/teamhub-message-content";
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
import { MessageTimeline } from "./message-timeline";
import { resolveRoomMessagePresentations } from "./room-message-presentations";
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

  it("renders MessageTimeline end-to-end with resolveRoomMessagePresentations and malformed Go nil fields without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/voice-captures/{captureSessionId}", () => ({
      id: "capture_timeline_nil",
      tenant_id: "tenant-1",
      status: "completed",
      quick_notes: {
        state: "ready",
        title: "Timeline Sync Notes",
        sections: [
          {
            heading: "Action items",
            bullets: null as unknown as string[],
          },
        ],
      },
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/memory", () => ({
      items: null as unknown as never[],
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/pinned-widgets", () => ({
      items: [],
    }));

    const messages: TeamHubMessage[] = [
      makeMessage({
        id: "msg_nil_segments",
        author: agentActor,
        attachments: null as unknown as TeamHubMessage["attachments"],
        context_messages: null as unknown as TeamHubMessage["context_messages"],
        reactions: null as unknown as TeamHubMessage["reactions"],
        raw_message: "Nil segments payload",
        segments: null as unknown as TeamHubMessageSegment[],
        created_at: "2026-11-01T10:00:00Z",
        room_seq: 1,
      }),
      makeMessage({
        id: "msg_nil_reaction_actors",
        author: humanActor,
        raw_message: "Message with nil reaction actors",
        segments: [
          { content: "Message with nil reaction actors", type: "text" },
        ],
        reactions: [
          {
            reaction_id: "+1",
            actor_ids: null as unknown as string[],
          },
        ],
        created_at: "2026-11-01T10:01:00Z",
        room_seq: 2,
      }),
      makeMessage({
        id: "msg_nil_notice_changes",
        author: humanActor,
        message_kind: "room_notice",
        raw_message: "Nova updated",
        segments: null as unknown as TeamHubMessageSegment[],
        notice: {
          type: "agent_profile_changed",
          agent: agentActor,
          initialized: false,
          instructions_changed: true,
          changes: null as unknown as never[],
        },
        created_at: "2026-11-01T10:02:00Z",
        room_seq: 3,
      }),
      makeMessage({
        id: "msg_nil_meeting_bullets",
        author: agentActor,
        raw_message: "Meeting summary",
        segments: [
          {
            type: "meeting_notes",
            content: "Meeting summary",
            capture_id: "capture_timeline_nil",
          },
        ],
        created_at: "2026-11-01T10:03:00Z",
        room_seq: 4,
      }),
      makeMessage({
        id: "msg_nil_html_fragment",
        author: agentActor,
        raw_message: "Empty HTML widget",
        segments: [
          {
            type: "html_fragment",
            content: "Empty HTML widget",
            html: null as unknown as string,
          },
        ],
        created_at: "2026-11-01T10:04:00Z",
        room_seq: 5,
      }),
      makeMessage({
        id: "msg_healthy_reference",
        author: humanActor,
        raw_message: "@Nova all systems healthy",
        segments: [
          {
            content: "@Nova",
            target: agentActor.id,
            target_type: "agent",
            type: "reference",
          },
          { content: " all systems healthy", type: "text" },
        ],
        created_at: "2026-11-01T10:05:00Z",
        room_seq: 6,
      }),
    ];

    expect(
      referencedMessageActors(messages[0]!.segments, [humanActor, agentActor]),
    ).toEqual([]);

    const presentations = resolveRoomMessagePresentations({
      deliveryPresentations: {},
      mentionOptions: [humanActor, agentActor],
      messages,
      roomMessagePresentations: {},
    });

    expect(presentations["msg_nil_segments"]).toEqual({
      attachments: [],
      mentions: [],
    });
    expect(presentations["msg_healthy_reference"]?.mentions).toEqual([
      agentActor,
    ]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter([
      {
        path: "/",
        element: (
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MessageTimeline
                actorDisplayNames={{
                  [humanActor.id]: humanActor.display_name,
                  [agentActor.id]: agentActor.display_name,
                }}
                actorKinds={{
                  [humanActor.id]: "human",
                  [agentActor.id]: "agent",
                }}
                canLoadOlder={false}
                currentActorId={humanActor.id}
                loadingOlder={false}
                messages={messages}
                onCancel={vi.fn()}
                onCardDecision={vi.fn()}
                onCloseLinkedSource={vi.fn()}
                onOpenArtifact={vi.fn()}
                onOpenMessageFile={vi.fn().mockResolvedValue(undefined)}
                onOpenProfile={vi.fn()}
                onRetry={vi.fn()}
                onToggleReaction={vi.fn().mockResolvedValue(undefined)}
                pendingMessages={[]}
                presentations={presentations}
                tenantId="tenant-1"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        ),
      },
    ]);

    const { container } = render(<RouterProvider router={router} />);

    expect(
      container.querySelector('article[data-message-id="msg_nil_segments"]'),
    ).not.toBeNull();
    expect(screen.getByText("Message with nil reaction actors")).toBeVisible();
    expect(
      container.querySelector(
        'article[data-message-id="msg_nil_html_fragment"]',
      ),
    ).not.toBeNull();
    expect(screen.getByText(/all systems healthy/i)).toBeVisible();
    expect(await screen.findByText("Timeline Sync Notes")).toBeVisible();
    expect(screen.getByText("Action items")).toBeVisible();

    await waitFor(() => {
      const chip = container.querySelector('[data-reaction-id="+1"]');
      expect(chip).not.toBeNull();
      expect(chip).toHaveAttribute("data-reactor-count", "0");
    });

    cleanup();

    const emptyRouter = createMemoryRouter([
      {
        path: "/",
        element: (
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MessageTimeline
                canLoadOlder={false}
                currentActorId={humanActor.id}
                loadingOlder={false}
                messages={null as unknown as TeamHubMessage[]}
                onCancel={vi.fn()}
                onCardDecision={vi.fn()}
                onCloseLinkedSource={vi.fn()}
                onOpenArtifact={vi.fn()}
                onOpenMessageFile={vi.fn().mockResolvedValue(undefined)}
                onOpenProfile={vi.fn()}
                onRetry={vi.fn()}
                pendingMessages={null as unknown as never[]}
                presentations={null as unknown as never}
                tenantId="tenant-1"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        ),
      },
    ]);
    render(<RouterProvider router={emptyRouter} />);
  });
});
