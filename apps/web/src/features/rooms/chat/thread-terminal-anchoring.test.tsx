import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { TestRoomChrome } from "./room-chat.fixtures";
import { ThreadPanel } from "./thread-panel";

const threadCodex: TeamHubActorRef = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent",
  tenant_id: "tenant-northstar",
};

const threadHuman: TeamHubActorRef = {
  display_name: "Maya Chen",
  id: "actor-maya",
  kind: "human",
  tenant_id: "tenant-northstar",
};

function makeThreadReply(
  roomId: string,
  id: string,
  body: string,
  createdAt: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: threadHuman,
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: roomId,
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-northstar",
  };
}

describe("ThreadPanel terminal run anchoring", () => {
  it("anchors an earlier failed Thread run pill above newer Thread replies", async () => {
    const runtime = createTestTeamHubRuntime();
    const roomPage = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}/messages", {
        params: { path: { roomId: "room-all" } },
      }),
    );
    const root = roomPage.items.find((item) => item.id === "message-2");
    if (!root) throw new Error("Fixture root message is missing.");

    const threadRoomId = "room-thread-anchored";
    const threadRoot: TeamHubMessage = {
      ...root,
      thread: {
        latest_reply_at: "2026-07-23T10:05:00Z",
        reply_count: 2,
        room_id: threadRoomId,
      },
    };
    const earlierReply = makeThreadReply(
      threadRoomId,
      "reply-earlier",
      "Earlier thread question",
      "2026-07-23T10:01:00Z",
    );
    const newerReply = makeThreadReply(
      threadRoomId,
      "reply-newer",
      "Later thread comment without mention",
      "2026-07-23T10:05:00Z",
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => ({
      items: params.roomId === threadRoomId ? [earlierReply, newerReply] : [],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/run-statuses",
      ({ params }) => ({
        items:
          params.roomId === threadRoomId
            ? [
                {
                  agent: {
                    display_name: threadCodex.display_name,
                    id: threadCodex.id,
                    kind: "agent" as const,
                  },
                  created_at: "2026-07-23T10:01:05Z",
                  event_ordinal: 1,
                  failure: {
                    account_email: "oldwinter9@gmail.com",
                    code: "rate_limited" as const,
                    runtime_type: "antigravity" as const,
                  },
                  finished_at: "2026-07-23T10:01:15Z",
                  replied: false,
                  room_id: threadRoomId,
                  run_id: "run-thread-old-fail",
                  status: "aborted" as const,
                  updated_at: "2026-07-23T10:01:15Z",
                },
              ]
            : [],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TestRoomChrome>
            <MemoryRouter>
              <ThreadPanel
                accountId="account-jenny"
                mentionOptions={[threadCodex]}
                rootMessage={threadRoot}
                tenantId="tenant-northstar"
              />
            </MemoryRouter>
          </TestRoomChrome>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const earlierEl = await screen.findByText("Earlier thread question");
    const newerEl = await screen.findByText(
      "Later thread comment without mention",
    );
    const pillWrapper = await waitFor(() => {
      const el = container.querySelector(
        '[data-run-status-id="run-thread-old-fail"]',
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });

    expect(pillWrapper).toHaveAttribute(
      "data-terminal-run-anchored",
      "history",
    );
    expect(
      earlierEl.compareDocumentPosition(pillWrapper) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      pillWrapper.compareDocumentPosition(newerEl) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByLabelText("Thread timeline")).toHaveClass(
      "workspace-scrollbar",
      "min-w-0",
      "overflow-x-hidden",
      "overflow-y-auto",
    );
  });
});
