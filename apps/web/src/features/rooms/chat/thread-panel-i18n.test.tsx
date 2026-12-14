import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import {
  acceptRoomMessages,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { TestRoomChrome } from "./room-chat.fixtures";
import { ThreadPanel } from "./thread-panel";

const codex: TeamHubActorRef = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent",
  tenant_id: "tenant-northstar",
};

const lev8: TeamHubActorRef = {
  display_name: "Lev8 GTM",
  id: "actor-lev8",
  kind: "agent",
  tenant_id: "tenant-northstar",
};

const jenny: TeamHubActorRef = {
  display_name: "Jenny Bin",
  id: "actor-jenny",
  kind: "human",
  tenant_id: "tenant-northstar",
};

const maya: TeamHubActorRef = {
  display_name: "Maya Chen",
  id: "actor-maya",
  kind: "human",
  tenant_id: "tenant-northstar",
};

function authorReply(
  author: TeamHubActorRef,
  roomId: string,
  id: string,
  body: string,
  minute: number,
): TeamHubMessage {
  return {
    attachments: [],
    author,
    created_at: `2026-07-23T10:0${minute}:00Z`,
    id,
    message_kind: "conversation",
    raw_message: body,
    room_id: roomId,
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-northstar",
  };
}

async function renderThreadWithReplies(
  repliesForRoom: (roomId: string) => TeamHubMessage[],
) {
  const runtime = createTestTeamHubRuntime();
  acceptRoomMessages(runtime);
  const page = await teamHubData(
    runtime.client.api.GET("/v0/rooms/{roomId}/messages", {
      params: { path: { roomId: "room-all" } },
    }),
  );
  const fixture = page.items.find((item) => item.id === "message-2");
  if (!fixture) throw new Error("Fixture Message message-2 is missing.");
  const root = { ...fixture, raw_message: "Thread root" };
  const seeded = createTestTeamHubRuntime(runtime.seed);
  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/messages",
    ({ params, request }) =>
      params.roomId === root.room_id
        ? seeded.server.fetch(request)
        : {
            items: repliesForRoom(params.roomId!),
            page: { has_more: false },
            snapshot_room_seq: 0,
          },
  );
  return render(
    wrap(
      runtime,
      <ThreadPanel
        accountId="account-jenny"
        mentionOptions={[codex]}
        rootMessage={root}
        tenantId="tenant-northstar"
      />,
    ),
  );
}

function wrap(runtime: TeamHubRuntime, ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <TestRoomChrome>
          <MemoryRouter>{ui}</MemoryRouter>
        </TestRoomChrome>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
}

describe("ThreadPanel reply count localization (#1217)", () => {
  it("renders English reply counts for zero, one, and multiple replies in header and tooltip", async () => {
    const emptyView = await renderThreadWithReplies(() => []);
    const emptySummary = await screen.findByText("No replies \u00b7 Codex");
    expect(emptySummary).toBeVisible();
    expect(emptySummary).toHaveAttribute("title", "No replies \u00b7 Codex");
    emptyView.unmount();

    const singleView = await renderThreadWithReplies((roomId) => [
      authorReply(lev8, roomId, "reply-1", "First reply.", 1),
    ]);
    const singleSummary = await screen.findByText(
      "1 reply \u00b7 Codex, Lev8 GTM",
    );
    expect(singleSummary).toBeVisible();
    expect(singleSummary).toHaveAttribute(
      "title",
      "1 reply \u00b7 Codex, Lev8 GTM",
    );
    singleView.unmount();
  });

  it("renders Simplified Chinese reply counts for zero, one, and multiple replies in header and tooltip", async () => {
    try {
      await setLanguage("zh-CN");

      const multiView = await renderThreadWithReplies((roomId) => [
        authorReply(lev8, roomId, "reply-lev8", "From Lev8.", 1),
        authorReply(jenny, roomId, "reply-jenny", "From Jenny.", 2),
        authorReply(maya, roomId, "reply-maya", "From Maya.", 3),
      ]);
      const multiSummary = await screen.findByText(
        "3 \u6761\u56de\u590d \u00b7 Codex, Lev8 GTM +2",
      );
      expect(multiSummary).toBeVisible();
      expect(multiSummary).toHaveAttribute(
        "title",
        "3 \u6761\u56de\u590d \u00b7 Codex, Lev8 GTM, Jenny Bin, Maya Chen",
      );
      multiView.unmount();

      const singleView = await renderThreadWithReplies((roomId) => [
        authorReply(lev8, roomId, "reply-1", "First reply.", 1),
      ]);
      const singleSummary = await screen.findByText(
        "1 \u6761\u56de\u590d \u00b7 Codex, Lev8 GTM",
      );
      expect(singleSummary).toBeVisible();
      expect(singleSummary).toHaveAttribute(
        "title",
        "1 \u6761\u56de\u590d \u00b7 Codex, Lev8 GTM",
      );
      singleView.unmount();

      const emptyView = await renderThreadWithReplies(() => []);
      const emptySummary = await screen.findByText(
        "\u6682\u65e0\u56de\u590d \u00b7 Codex",
      );
      expect(emptySummary).toBeVisible();
      expect(emptySummary).toHaveAttribute(
        "title",
        "\u6682\u65e0\u56de\u590d \u00b7 Codex",
      );
      emptyView.unmount();
    } finally {
      await setLanguage("en");
    }
  });
});
