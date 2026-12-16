import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { actorRef, messageEvent } from "@/test/teamhub-seed";

import {
  appendCommittedMessage,
  createTestTeamHubRuntime,
  message,
  renderRoomChat,
  testQueryClient,
} from "./room-chat.fixtures";

vi.mock("../interface-mode/workspace-context", () => ({
  useInterfaceMode: () => ({
    simple: true,
    anotherMeRoomId: "room-another-me",
    ComposerTools: () => null,
    Invitation: () => null,
  }),
}));

vi.mock("@/features/action-home/action-home-hosts", () => ({
  SimpleHomeActionDesk: () => <div data-testid="action-desk" />,
  SimpleChatActionStrip: () => <div data-testid="action-strip" />,
}));

async function openEmptyRoom(roomId: string) {
  const runtime = createTestTeamHubRuntime();
  runtime.server
    .on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [],
      page: { has_more: false },
      snapshot_room_seq: 1,
    }))
    .on("GET", "/v0/rooms/{roomId}/work-items", () => ({
      items: [],
      page: { has_more: false },
    }));
  await renderRoomChat(
    runtime,
    testQueryClient(),
    `/t/tenant-northstar/rooms/${roomId}/chat`,
  );
}

describe("Simple first chat", () => {
  it("scrolls the full pane outside Another Me's centered welcome and cards", async () => {
    await openEmptyRoom("room-another-me");
    expect(await screen.findByText("What would you like to do?")).toBeVisible();
    expect(await screen.findByTestId("action-desk")).toBeVisible();
    expect(
      await screen.findByRole("button", {
        name: "Try organizing meeting notes",
      }),
    ).toBeVisible();
    const cards = await screen.findByTestId("onboarding-lx-inline-starters");
    expect(cards.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(screen.getByText("Other ways to start"));
    expect(
      within(cards).getByText("Chat directly with Another Me"),
    ).toBeVisible();
    const column = screen.getByTestId("room-chat-file-drop-target");
    expect(column).toContainElement(cards);
    expect(column).toHaveClass("room-chat-column", "shrink-0", "w-full");
    expect(column).not.toHaveClass("first-chat");
    const pane = column.parentElement!;
    expect(pane).toHaveClass(
      "first-chat",
      "flex-1",
      "min-h-0",
      "overflow-y-auto",
    );
    expect(pane).not.toHaveClass("room-chat-column");
    const css = readFileSync(
      resolve(import.meta.dirname, "../../../app/room-chat-surface.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.app-shell\[data-interface="simple"\] \.room-chat-column\s*\{[^}]*max-width: 52rem;[^}]*margin-inline: auto;/u,
    );
  });

  it("only offers automation after the attachment gets an answer and remembers dismissal", async () => {
    const runtime = createTestTeamHubRuntime();
    const roomId = "room-dm-codex";
    const request = {
      ...message("notes", "Organize these notes"),
      room_id: roomId,
      author: actorRef(runtime.seed.actors[0]!),
      attachments: [
        {
          id: "attachment-1",
          document_id: "doc-notes",
          document_version_id: "version-notes",
          available: true,
          filename: "notes.txt",
          media_type: "text/plain",
          size_bytes: 12,
          sha256: "a".repeat(64),
        },
      ],
    };
    runtime.seed.messagesByRoom.set(roomId, [request]);
    runtime.seed.eventsByRoom.set(roomId, [messageEvent(request, 1)]);
    const cache = testQueryClient();
    await renderRoomChat(
      runtime,
      cache,
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    expect(await screen.findByText("Organize these notes")).toBeVisible();
    const offer = { name: "Set as an Automation" };
    expect(screen.queryByRole("button", offer)).toBeNull();
    const answer = {
      ...message("reply", "Here are the next steps."),
      room_id: roomId,
      created_at: "2026-07-23T10:00:01Z",
    };
    appendCommittedMessage(cache, answer);
    expect(await screen.findByText("Here are the next steps.")).toBeVisible();
    const schedule = await screen.findByRole("button", offer);
    fireEvent.click(schedule);
    expect(await screen.findByLabelText("Instruction")).toBeVisible();
    // Native Escape dispatches cancel on the owning dialog.
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { cancelable: true }),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("Instruction")).toBeNull(),
    );
    expect(screen.getByText("Here are the next steps.")).toBeVisible();
    fireEvent.click(
      within(schedule.parentElement!).getByRole("button", { name: "Close" }),
    );
    expect(screen.queryByRole("button", offer)).toBeNull();
    expect(
      runtime.server.requestsTo("POST", "/v0/rooms/{roomId}/routines"),
    ).toHaveLength(0);
    expect(
      window.localStorage.getItem(
        "linger.meeting-routine.v1:account-jenny:tenant-northstar:room-dm-codex:dismissed",
      ),
    ).toBe("1");
  });

  it("shows the dedicated helper and scopes starter drafts to its brief", async () => {
    await openEmptyRoom("room-dm-codex");
    const intro = within(await screen.findByTestId("room-empty-state"));
    expect(await intro.findByRole("heading", { name: "Codex" })).toBeVisible();
    expect(intro.getByRole("img", { name: /Codex/ })).toBeVisible();
    const description =
      "Coding Agent for repository analysis and implementation.";
    expect(intro.getByText(description)).toBeVisible();
    expect(screen.queryByText("What would you like to do?")).toBeNull();
    expect(screen.queryByTestId("action-desk")).toBeNull();
    expect(screen.queryByTestId("action-strip")).toBeNull();
    expect(screen.queryByTestId("onboarding-lx-inline-starters")).toBeNull();
    expect(screen.queryByText("Chat directly with Another Me")).toBeNull();
    const prompt = "Draft a quick plan and assign next steps";
    fireEvent.click(intro.getByRole("button", { name: prompt }));
    expect(screen.getByLabelText("Message Room")).toHaveValue(
      `${description}\n\n${prompt}`,
    );
    await waitFor(() =>
      expect(screen.queryByTestId("room-empty-state-starters")).toBeNull(),
    );
    fireEvent.change(screen.getByLabelText("Message Room"), {
      target: { value: "" },
    });
    expect(
      await screen.findByTestId("room-empty-state-starters"),
    ).toBeVisible();
  });
});
