import { createRunStatusTransport } from "@/features/teamhub/run-status-transport";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoom } from "@/features/teamhub/teamhub-types";
import { defineGlobalProperty } from "@/test/global-properties";
import { acceptRoomUpdates } from "@/test/teamhub-test-runtime";
import {
  createTestStorage,
  createTestTeamHubRuntime,
  loadedRoomChatQueryClient,
  renderRoomChat,
} from "../chat/room-chat.fixtures";
import { browserRoomMessageOutbox } from "../chat/room-message-outbox";
import {
  clearAllLocalQueuedPrompts,
  enqueueLocalQueueItem,
  getLocalQueueSnapshot,
} from "../chat/model-recovery-lingerx/local-queue-storage";
import { createRoomProjection } from "../chat/room-projection";
import { writeRoomComposerDraft } from "../room-drafts";
import { useRoomRename } from "../room-nav-actions";
import {
  roomMembersQueryKey,
  roomQueryKey,
  withRoomCapabilities,
} from "../room-queries";
import { applyRoomArchiveResult } from "../use-room-archive";
import { roster } from "./membership";

const tenantId = "tenant-northstar";
const roomId = "room-all";
const scope = {
  accountId: "account-jenny",
  roomId,
  tenantId,
  sideChatId: null,
};
const caps = { supports_membership_review: true, supports_chat_sharing: true };
const stamp = "2026-12-25T01:00:00Z";
beforeEach(async () => {
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: createTestStorage(),
  });
  await browserRoomMessageOutbox.clearAccount(scope.accountId);
});
afterEach(() => {
  cleanup();
  clearAllLocalQueuedPrompts();
});

async function chat() {
  const runtime = createTestTeamHubRuntime();
  runtime.seed.runStatusesByRoom.set(roomId, []);
  runtime.runStatuses = createRunStatusTransport(runtime);
  const { seed, server } = runtime;
  server.on("GET", "/v0/tenants/{tenantId}/trust-network/exchanges", () => ({
    items: [],
  }));
  server.on("GET", "/v0/tenants/{tenantId}/trust-network/peers", () => ({
    items: [],
  }));
  const cache = await loadedRoomChatQueryClient(runtime);
  const key = roomQueryKey(tenantId, roomId);
  const room = cache.getQueryData<TeamHubRoom>(key)!;
  cache.setQueryData(key, { ...room, ...caps });
  const detail = () => cache.getQueryData<TeamHubRoom>(key)!;
  const posts = () => server.requestsTo("POST", "/v0/rooms/{roomId}/messages");
  const members = seed.membersByRoom.get(roomId)!;
  return { cache, key, runtime, room, detail, posts, members, server };
}

it("keeps original-chat approval mounted and guards sends across title, rename and restore writes", async () => {
  const { cache, runtime, room, detail, posts, members, server } = await chat();
  acceptRoomUpdates(runtime);
  server.on("GET", "/v0/tenants/{tenantId}/trust-network/peers", () => ({
    items: [{ id: "p", display_name: "Sam", status: "active" }],
  }));
  server.on("GET", "/v0/tenants/{tenantId}/trust-network/exchanges", () => ({
    items: [
      {
        id: "pending",
        peer_id: "p",
        origin_room_id: roomId,
        direction: "outbound",
        protocol: "task_sync",
        status: "pending_owner_approval",
        payload_sha256: "a".repeat(64),
        payload_preview: { title: "Travel plan" },
        disclosure_summary: "Task",
        created_at: stamp,
        updated_at: stamp,
      },
    ],
  }));
  await renderRoomChat(runtime, cache);
  const card = await screen.findByText("Travel plan");
  const projection = createRoomProjection({
    queryClient: cache,
    tenantId,
    roomId,
  });
  await act(async () =>
    projection.applyEvent({
      event_id: "title",
      event_type: "room.updated",
      occurred_at: stamp,
      room_seq: 1,
      room_id: roomId,
      tenant_id: tenantId,
      payload: {
        kind: "room.updated",
        room: { ...room, name: "Automatic title" },
      },
    }),
  );
  expect(detail()).toMatchObject({ ...caps, name: "Automatic title" });
  expect(screen.getByText("Travel plan")).toBe(card);
  const rename = renderHook(() => useRoomRename(tenantId), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={cache}>
        <TeamHubRuntimeProvider runtime={runtime}>
          {children}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    ),
  });
  await act(async () => {
    await rename.result.current.mutateAsync({ roomId, name: "Renamed" });
  });
  expect(detail()).toMatchObject({ ...caps, name: "Renamed" });
  expect(screen.getByText("Travel plan")).toBe(card);
  await act(async () =>
    applyRoomArchiveResult(cache, tenantId, { ...room, name: "Restored" }),
  );
  expect(detail()).toMatchObject({ ...caps, name: "Restored" });
  expect(screen.getByText("Travel plan")).toBe(card);
  const reads = server.requestsTo("GET", "/v0/rooms/{roomId}/members").length;
  fireEvent.change(screen.getByLabelText("Message Room"), {
    target: { value: "Check tickets" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(await posts()[0]!.json()).toMatchObject({
    expected_membership: roster(members),
  });
  expect(server.requestsTo("GET", "/v0/rooms/{roomId}/members")).toHaveLength(
    reads,
  );
  const off = {
    supports_membership_review: false,
    supports_chat_sharing: false,
  };
  expect(withRoomCapabilities({ ...room, ...off }, detail())).toMatchObject(
    off,
  );
  await act(async () =>
    applyRoomArchiveResult(cache, tenantId, { ...room, archived_at: stamp }),
  );
  expect(detail()).toMatchObject({ ...caps, archived_at: stamp });
  await act(async () => applyRoomArchiveResult(cache, tenantId, room));
  expect(detail()).toMatchObject(caps);
  expect(detail().archived_at).toBeUndefined();
  expect(await screen.findByText("Travel plan")).toBeVisible();
});

it.each(["document", "reply", "text"])(
  "only offers editing when the held %s can be restored intact",
  async (kind) => {
    const { cache, runtime, posts } = await chat();
    const body = "Review this draft";
    await browserRoomMessageOutbox.put({
      scope,
      clientId: "pending",
      idempotencyKey: "original",
      status: "failed",
      createdAt: Date.now(),
      heldByPerson: true,
      reviewRequired: true,
      body,
      wireBody: body,
      attachmentInputs: [],
      attachments: [],
      contextDocumentVersionIds: kind === "document" ? ["version"] : [],
      contextMessages:
        kind === "reply" ? [runtime.seed.messagesByRoom.get(roomId)![0]!] : [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });
    await renderRoomChat(runtime, cache);
    const edit = await screen.findByRole("button", {
      name: "Edit before sending",
    });
    if (kind === "text") {
      fireEvent.click(edit);
      await waitFor(() =>
        expect(screen.getByLabelText("Message Room")).toHaveValue(body),
      );
      expect(await browserRoomMessageOutbox.list(scope)).toHaveLength(0);
    } else {
      expect(edit).toBeDisabled();
      expect(
        screen.getByRole("button", { name: "Continue sending" }),
      ).toBeEnabled();
      expect(await browserRoomMessageOutbox.list(scope)).toHaveLength(1);
    }
    expect(posts()).toHaveLength(0);
  },
);

it("releases just the reviewed queue item while the composer is held", async () => {
  const { cache, runtime, posts, members } = await chat();
  expect(
    enqueueLocalQueueItem(scope, {
      body: "Queued tickets",
      expectedMembership: [],
    }),
  ).toMatchObject({ ok: true });
  await renderRoomChat(runtime, cache);
  await screen.findByText("Continue sending");
  const editor = screen.getByLabelText("Message Room");
  fireEvent.change(editor, { target: { value: "Private draft" } });
  const joined = [
    ...members,
    {
      ...members[1]!,
      actor: {
        ...members[1]!.actor,
        id: "new-participant",
        display_name: "Sam",
      },
    },
  ];
  act(() => {
    cache.setQueryData(roomMembersQueryKey(tenantId, roomId), {
      items: joined,
      page: { has_more: false },
    });
  });
  await waitFor(() =>
    expect(screen.getAllByText("Continue sending")).toHaveLength(2),
  );
  const queued = screen
    .getAllByRole("alert")
    .find((row) => row.textContent?.includes("Queued tickets"))!;
  const release = within(queued).getByText("Continue sending");
  expect(release).toBeEnabled();
  expect(getLocalQueueSnapshot(scope).pauseReason).toBeNull();
  fireEvent.click(release);
  await waitFor(() =>
    expect(screen.getAllByText("Continue sending")).toHaveLength(1),
  );
  await waitFor(() => expect(posts()).toHaveLength(1));
  expect(await posts()[0]!.json()).toMatchObject({
    raw_message: "Queued tickets",
    expected_membership: roster(joined),
  });
  await waitFor(() =>
    expect(getLocalQueueSnapshot(scope).items).toHaveLength(0),
  );
  expect(getLocalQueueSnapshot(scope).pauseReason).not.toBe("send_failed");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(editor).toHaveValue("Private draft");
  expect(screen.getByText("Continue sending")).toBeVisible();
  expect(posts()).toHaveLength(1);
});

it("holds block quote-only drafts through member joins and body removal", async () => {
  const { cache, runtime, posts, members } = await chat();
  const source = runtime.seed.messagesByRoom.get(roomId)![0]!;
  const markdown = "| Topic | Detail |\n| --- | --- |\n| Hold | Private |";
  source.raw_message = markdown;
  source.segments = [{ type: "text", content: markdown }];
  writeRoomComposerDraft(scope, {
    body: "",
    blockQuote: {
      kind: "table",
      markdown,
      messageId: source.id,
      start: 0,
    },
    documentContexts: [],
    documentReferences: [],
    mentions: [],
    skillReferences: [],
  });
  await renderRoomChat(runtime, cache);
  expect(await screen.findByLabelText("Quoted table")).toBeVisible();

  const joined = [
    ...members,
    {
      ...members[1]!,
      actor: {
        ...members[1]!.actor,
        id: "new-participant",
        display_name: "Sam",
      },
    },
  ];
  act(() => {
    cache.setQueryData(roomMembersQueryKey(tenantId, roomId), {
      items: joined,
      page: { has_more: false },
    });
  });
  await screen.findByText("Continue sending");
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  expect(posts()).toHaveLength(0);

  const editor = screen.getByLabelText("Message Room");
  fireEvent.change(editor, { target: { value: "See table" } });
  fireEvent.change(editor, { target: { value: "" } });
  expect(screen.getByText("Continue sending")).toBeVisible();
  expect(screen.getByLabelText("Quoted table")).toBeVisible();
});
