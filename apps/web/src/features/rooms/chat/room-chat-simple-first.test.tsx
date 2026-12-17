import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import {
  makeComputerSummary,
  makeTenantSummary,
} from "@/features/local-models/health-checkup/checkup-test-support";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { actorRef, messageEvent } from "@/test/teamhub-seed";

import {
  appendCommittedMessage,
  createTestTeamHubRuntime,
  message,
  renderRoomChat,
  testQueryClient,
} from "./room-chat.fixtures";

const mode = vi.hoisted(() => ({
  pending: 0,
  crew: false,
  suggestCrew: false,
}));
afterEach(() => {
  mode.pending = 0;
  vi.restoreAllMocks();
  mode.crew = false;
  mode.suggestCrew = false;
  localStorage.clear();
});

vi.mock("../interface-mode/workspace-context", () => ({
  useInterfaceMode: () => ({
    simple: true,
    pending: mode.pending,
    renderCrewProactiveCard: mode.crew
      ? (busy: boolean) =>
          !busy && mode.suggestCrew ? <div data-testid="crew-card" /> : null
      : undefined,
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

  function fileTurn() {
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
    const answer = {
      ...message("reply", "Here are the next steps."),
      room_id: roomId,
      created_at: "2026-07-23T10:00:01Z",
    };
    return { runtime, request, answer, roomId };
  }

  it.each([false, true])(
    "recovers suggestions and saved routines after a past failure (saved=%s)",
    async (saved) => {
      const { runtime, roomId, request, answer } = fileTurn();
      runtime.seed.messagesByRoom.set(roomId, [request, answer]);
      runtime.seed.eventsByRoom.set(roomId, [
        messageEvent(request, 1),
        messageEvent(answer, 2),
      ]);
      if (saved) {
        localStorage.setItem(
          "linger.meeting-routine.v1:account-jenny:tenant-northstar:room-dm-codex",
          "saved",
        );
        runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
          items: [
            {
              id: "saved",
              room_id: roomId,
              created_by_actor_id: "actor-jenny",
              mention_actor_id: "actor-codex",
              name: "Weekly report",
              instruction: "Prepare a report",
              cadence: {
                kind: "weekly",
                weekdays: ["friday"],
                hour: 17,
                minute: 0,
                timezone: "UTC",
              },
              enabled: true,
              revision: 1,
              created_at: request.created_at,
              updated_at: answer.created_at,
            },
          ],
        }));
      }
      const failure: TeamHubRunStatus = {
        agent: { id: "actor-codex", display_name: "Codex", kind: "agent" },
        id: "old-failure",
        run_id: "old-failure",
        room_id: roomId,
        status: "aborted",
        replied: false,
        revision: 1,
        failure: { code: "authentication_required" },
        created_at: "2026-07-21T12:00:00Z",
        updated_at: "2026-07-21T12:00:10Z",
      };
      let publish!: (runs: TeamHubRunStatus[]) => void;
      await renderRoomChat(
        {
          ...runtime,
          runStatuses: {
            subscribe(input) {
              publish = input.onCollection;
              publish([failure]);
              return () => undefined;
            },
          },
        },
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-dm-codex/chat",
      );
      expect(await screen.findByText("Here are the next steps.")).toBeVisible();
      const name = saved ? "Manage" : "Set as an Automation";
      expect(await screen.findByRole("button", { name })).toBeVisible();
      const current = {
        ...failure,
        id: "new",
        run_id: "new",
        created_at: request.created_at,
        updated_at: answer.created_at,
      };
      act(() => publish([failure, current]));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name })).toBeNull(),
      );
      act(() =>
        publish([
          failure,
          { ...current, revision: 2, status: "active", failure: undefined },
        ]),
      );
      expect(screen.queryByRole("button", { name })).toBeNull();
      act(() =>
        publish([
          failure,
          {
            ...current,
            revision: 3,
            status: "completed",
            replied: true,
            failure: undefined,
          },
        ]),
      );
      expect(await screen.findByRole("button", { name })).toBeVisible();
    },
  );

  it.each([false, true])(
    "prioritizes a rollback warning in Another Me over optional crew suggestions (card=%s)",
    async (suggestCrew) => {
      vi.spyOn(document, "hasFocus").mockReturnValue(true);
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      mode.crew = true;
      mode.suggestCrew = suggestCrew;
      const runtime = createTestTeamHubRuntime();
      const roomId = "room-another-me";
      const answer = {
        ...message("answer", "Here is the finished report."),
        room_id: roomId,
        author: runtime.seed.rooms.find((room) => room.id === roomId)!
          .direct_peer!,
      };
      runtime.seed.messagesByRoom.set(roomId, [answer]);
      runtime.seed.eventsByRoom.set(roomId, [messageEvent(answer, 1)]);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-health/summary",
        () =>
          makeTenantSummary({
            computers: [
              makeComputerSummary({
                status: "regressed",
                rollback_recommended: true,
              }),
            ],
          }),
      );
      await renderRoomChat(
        runtime,
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-another-me/chat",
      );
      expect(
        await screen.findByText("Here is the finished report."),
      ).toBeVisible();
      expect(
        await screen.findByTestId(
          "simple-mode-checkup-notice",
          {},
          { timeout: 5000 },
        ),
      ).toBeVisible();
      expect(screen.queryByTestId("crew-card")).toBeNull();
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-health/dismiss",
        () => ({ ok: true, report_status: "dismissed" }),
      );
      fireEvent.click(screen.getByTestId("simple-notice-ignore-button"));
      expect(screen.queryByTestId("simple-mode-checkup-notice")).toBeNull();
      if (suggestCrew)
        expect(await screen.findByTestId("crew-card")).toBeVisible();
      else expect(screen.queryByTestId("crew-card")).toBeNull();
    },
  );

  it("only offers automation after the attachment gets an answer and remembers dismissal", async () => {
    const { runtime, answer, roomId } = fileTurn();
    const cache = testQueryClient();
    const router = await renderRoomChat(
      runtime,
      cache,
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    expect(await screen.findByText("Organize these notes")).toBeVisible();
    const offer = { name: "Set as an Automation" };
    expect(screen.queryByRole("button", offer)).toBeNull();
    runtime.seed.messagesByRoom.get(roomId)!.push(answer);
    runtime.seed.eventsByRoom.get(roomId)!.push(messageEvent(answer, 2));
    appendCommittedMessage(cache, answer);
    expect(await screen.findByText("Here are the next steps.")).toBeVisible();
    const schedule = await screen.findByRole("button", offer);
    expect(schedule).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(schedule);
    const meeting = screen.getByRole("menuitem", {
      name: "Summarize meeting tasks",
    });
    expect(meeting).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(meeting);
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
    const dismiss = within(screen.getByTestId("automation-offer")).getByRole(
      "button",
      {
        name: "Don't suggest automations in this chat",
      },
    );
    expect(dismiss).toHaveAttribute("data-voice-risk", "never");
    expect(dismiss).not.toHaveAttribute("data-voice-close");
    fireEvent.click(dismiss);
    expect(screen.getByLabelText("Message Room")).toHaveFocus();
    expect(screen.queryByRole("button", offer)).toBeNull();
    expect(
      runtime.server.requestsTo("POST", "/v0/rooms/{roomId}/routines"),
    ).toHaveLength(0);
    expect(
      window.localStorage.getItem(
        "linger.meeting-routine.v1:account-jenny:tenant-northstar:room-dm-codex:dismissed",
      ),
    ).toBe("1");
    await act(() => router.navigate("/t/tenant-northstar/documents/document"));
    expect(await screen.findByText("Unified Document")).toBeVisible();
    await act(() => router.navigate(-1));
    expect(await screen.findByText("Here are the next steps.")).toBeVisible();
    expect(screen.queryByRole("button", offer)).toBeNull();
  });

  it("offers a blank editor for an existing receipt result and yields to drafts and approvals", async () => {
    const { runtime, roomId, request, answer } = fileTurn();
    request.attachments[0]!.filename = "receipt.pdf";
    request.raw_message = "Check this receipt";
    request.segments = message("receipt", request.raw_message).segments;
    runtime.seed.messagesByRoom.set(roomId, [request, answer]);
    runtime.seed.eventsByRoom.set(roomId, [
      messageEvent(request, 1),
      messageEvent(answer, 2),
    ]);
    await renderRoomChat(
      runtime,
      testQueryClient(),
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
    const offer = { name: "Set as an Automation" };
    expect(await screen.findByRole("button", offer)).toBeVisible();
    const composer = screen.getByLabelText("Message Room");
    fireEvent.change(composer, { target: { value: "Keep my draft" } });
    await waitFor(() => expect(screen.queryByRole("button", offer)).toBeNull());
    mode.pending = 1;
    fireEvent.change(composer, { target: { value: "" } });
    expect(screen.queryByRole("button", offer)).toBeNull();
    mode.pending = 0;
    fireEvent.change(composer, { target: { value: "x" } });
    fireEvent.change(composer, { target: { value: "" } });
    fireEvent.click(await screen.findByRole("button", offer));
    const blank = screen.getByRole("menuitem", {
      name: "Start with a blank automation",
    });
    expect(blank).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(blank);
    expect(await screen.findByLabelText("Instruction")).toHaveValue("");
    expect(screen.queryByText(/past week.*Results go to/)).toBeNull();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
    );
    expect(screen.queryByLabelText("Instruction")).toBeNull();
    expect(screen.getByText("Here are the next steps.")).toBeVisible();
    expect(
      runtime.server.requestsTo("POST", "/v0/rooms/{roomId}/routines"),
    ).toHaveLength(0);
    expect(
      runtime.server.requestsTo("PATCH", "/v0/routines/{routineId}"),
    ).toHaveLength(0);
  });

  it.each([false, true])(
    "removes a staged file exactly once and keeps the draft (cleanup fails=%s)",
    async (fails) => {
      const runtime = createTestTeamHubRuntime();
      const route =
        "/v0/rooms/{roomId}/message-attachment-uploads/{attachmentUploadId}";
      runtime.server.on("DELETE", route, () =>
        fails
          ? teamHubErrorResponse(
              500,
              "cleanup_failed",
              "Temporary cleanup failure",
            )
          : undefined,
      );
      vi.spyOn(runtime.client, "uploadMessageAttachment").mockResolvedValue({
        id: "staged",
        room_id: "room-dm-codex",
        status: "available",
        sha256: "a".repeat(64),
        created_at: "2026-07-23T10:00:00Z",
        expires_at: "2026-07-24T10:00:00Z",
        filename: "notes.txt",
        media_type: "text/plain",
        size_bytes: 5,
      });
      await renderRoomChat(
        runtime,
        testQueryClient(),
        "/t/tenant-northstar/rooms/room-dm-codex/chat",
      );
      const field = await screen.findByLabelText("Message Room");
      fireEvent.change(field, { target: { value: "Keep my draft" } });
      fireEvent.change(screen.getByLabelText("Choose message attachments"), {
        target: {
          files: [new File(["notes"], "notes.txt", { type: "text/plain" })],
        },
      });
      const remove = await screen.findByRole("button", {
        name: "Remove notes.txt",
      });
      await waitFor(() =>
        expect(runtime.client.uploadMessageAttachment).toHaveBeenCalledOnce(),
      );
      fireEvent.click(remove);
      await waitFor(() =>
        expect(runtime.server.requestsTo("DELETE", route)).toHaveLength(1),
      );
      if (fails) {
        expect(
          await screen.findByText(
            /Attachment cleanup failed.*Temporary cleanup failure/,
          ),
        ).toBeVisible();
      } else {
        expect(screen.queryByText(/Attachment cleanup failed/)).toBeNull();
      }
      expect(field).toHaveValue("Keep my draft");
      expect(remove).not.toBeInTheDocument();
      expect(
        runtime.server
          .requestsTo("DELETE", route)
          .map((request) => new URL(request.url).pathname),
      ).toEqual(["/v0/rooms/room-dm-codex/message-attachment-uploads/staged"]);
    },
  );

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
