// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://remote.example.test/"}

import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubSideChatSummary } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import { RoomDeleteDialog } from "../room-delete-dialog";
import { setCleanupScope } from "./cleanup-session";
import { cleanupOnline } from "./use-cleanup-online";
import { beginTeamHubSignOut } from "@/features/teamhub/teamhub-authentication";
import { teamHubSessionQueryKey } from "../bootstrap-queries";
import {
  draftStorageEntries,
  localQueueScopeStorageKey,
  writeRoomComposerDraft,
} from "../room-drafts";
import { SafeDeleteDialog } from "../../routines/clarity-lingerx/safe-delete-dialog";
import { IdleSideChatsDialog } from "./idle-side-chats-dialog";
import { isIdleSideChat } from "./idle-side-chats";

const tenantId = "tenant-northstar";
const parentId = "room-all";
function chat(
  id: string,
  overrides: Partial<TeamHubSideChatSummary> = {},
): TeamHubSideChatSummary {
  return {
    id,
    title: id,
    tenant_id: tenantId,
    side_chat_of_room_id: parentId,
    side_chat_kind: "standard",
    run_state: "idle",
    unread_message_count: 0,
    created_at: "2026-12-05T00:00:00Z",
    updated_at: "2026-12-05T00:00:00Z",
    ...overrides,
  };
}
const empty = new Set<string>();
const protection = {
  runningRoomIds: empty,
  failedRoomIds: empty,
  draftRoomIds: empty,
};

afterEach(() => {
  onlineManager.setOnline(true);
  clearToasts();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("safe cleanup", () => {
  it("protects the active tab, either running signal, unread, failed and draft chats", () => {
    const item = chat("one");
    expect(isIdleSideChat(item, protection)).toBe(true);
    const ids = new Set([item.id]);
    for (const protectedState of [
      { activeRoomId: item.id },
      { runningRoomIds: ids },
      { failedRoomIds: ids },
      { draftRoomIds: ids },
    ]) {
      expect(isIdleSideChat(item, { ...protection, ...protectedState })).toBe(
        false,
      );
    }
    for (const protectedChat of [
      chat("unread", { unread_message_count: 1 }),
      chat("run", { run_state: "running" }),
      chat("private", { side_chat_kind: "btw" }),
      chat("closed", { archived_at: item.created_at }),
      chat("unknown", { side_chat_kind: undefined }),
    ]) {
      expect(isIdleSideChat(protectedChat, protection)).toBe(false);
    }
  });

  function setup(
    items: TeamHubSideChatSummary[],
    archiveParent = false,
    readActivity = (): unknown => ({
      failed_room_ids: ["failed"],
      running_room_ids: ["running"],
    }),
  ) {
    const runtime = createTestTeamHubRuntime();
    const calls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/side-chats", () => ({ items }))
      .on("GET", "/v0/tenants/{tenantId}/room-activity", readActivity)
      .on(
        "PATCH",
        "/v0/rooms/{roomId}/side-chats/{sideChatId}",
        ({ params, body }) => {
          calls.push([params.sideChatId, body]);
          if (params.sideChatId?.startsWith("error"))
            return teamHubErrorResponse(409, "CONFLICT", "Changed");
          return chat(params.sideChatId!);
        },
      )
      .on("PUT", "/v0/rooms/{roomId}/archive", ({ body }) => {
        calls.push(body);
        return {
          ...runtime.seed.rooms[0],
          archived_at: (body as { archived: boolean }).archived
            ? "2026-12-12T00:00:00Z"
            : undefined,
        };
      });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            {archiveParent ? (
              <RoomDeleteDialog
                room={runtime.seed.rooms[0]!}
                tenantId={tenantId}
                onClose={vi.fn()}
              />
            ) : (
              <IdleSideChatsDialog
                parentId={parentId}
                tenantId={tenantId}
                activeRoomId="current"
                runningRoomIds={[]}
                onClose={vi.fn()}
              />
            )}
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    return { calls, view, queryClient };
  }

  it("rechecks only the previewed chats for new messages and activity before archiving", async () => {
    const items = ["unread", "running", "failed", "idle"].map((id) => chat(id));
    const activity = vi
      .fn()
      .mockReturnValue({ running_room_ids: [], failed_room_ids: [] });
    const { calls, view } = setup(items, false, activity);
    await screen.findByText("Archive 4 idle side chats and keep 0 active");
    items[0] = chat("unread", { unread_message_count: 1 });
    items.push(chat("not-previewed"));
    activity.mockReturnValue({
      running_room_ids: ["running"],
      failed_room_ids: ["failed"],
    });
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    view.unmount();
    await waitFor(() =>
      expect(calls).toEqual([["idle", { archive_if_idle: true }]]),
    );
  });

  it("does not archive from a stale preview when an activity recheck fails", async () => {
    const activity = vi
      .fn()
      .mockReturnValue({ running_room_ids: [], failed_room_ids: [] });
    const { calls } = setup([chat("idle")], false, activity);
    await screen.findByText("Archive 1 idle side chat and keep 0 active");
    activity.mockReturnValue(teamHubErrorResponse(503, "UNAVAILABLE", "Busy"));
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(getToastsSnapshot()[0]?.message).toMatch(
        /Could not check side chats/,
      ),
    );
    expect(calls).toEqual([]);
  });

  it("rechecks drafts, previews protected counts and undoes only successful archives after unmount", async () => {
    const { calls, view } = setup([
      ...["current", "failed", "running", "draft", "idle", "error"].map((id) =>
        chat(id),
      ),
      chat("unread", { unread_message_count: 3 }),
      chat("private", { side_chat_kind: "btw" }),
    ]);
    await screen.findByText("Archive 3 idle side chats and keep 4 active");
    const scope = { tenantId, roomId: "draft", accountId: "account-jenny" };
    const draft = {
      body: "unsent note",
      mentions: [],
      documentContexts: [],
      documentReferences: [],
      skillReferences: [],
    };
    act(() => writeRoomComposerDraft(scope, draft));
    await screen.findByText("Archive 2 idle side chats and keep 5 active");
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(getToastsSnapshot()[0]?.durationMs).toBe(6000));
    expect(calls).toEqual([
      ["idle", { archive_if_idle: true }],
      ["error", { archive_if_idle: true }],
    ]);
    view.unmount();
    writeRoomComposerDraft(scope, { ...draft, body: "" });
    const undo = getToastsSnapshot()[0]!.action!;
    undo.onClick();
    undo.onClick();
    await waitFor(() =>
      expect(calls.slice(2)).toEqual([["idle", { archived: false }]]),
    );
  });

  it("disables cleanup when no idle chat is eligible", async () => {
    const { calls } = setup([chat("current"), chat("running")]);
    await screen.findByText("Archive 0 idle side chats and keep 2 active");
    expect(screen.getByRole("button", { name: "Archive" })).toBeDisabled();
    expect(calls).toEqual([]);
  });

  it.each([true, false])(
    "confirms only active standard children and sends the owner choice (%s)",
    async (keep) => {
      const { calls } = setup(
        [
          chat("one"),
          chat("hidden", { ephemeral: true }),
          chat("two"),
          chat("private", { side_chat_kind: "btw" }),
          chat("archived", { archived_at: "2026-12-05T00:00:00Z" }),
          chat("unrelated", { side_chat_of_room_id: "other" }),
        ],
        true,
      );
      fireEvent.click(screen.getByRole("button", { name: "Archive instead" }));
      const box = await screen.findByRole("checkbox", {
        name: /Keep 2 side chats/,
      });
      expect(box).toBeChecked();
      expect(screen.getByText(/Undo restores only the parent/)).toBeVisible();
      const button = screen.getByRole("button", { name: "Archive" });
      act(() => onlineManager.setOnline(false));
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(calls).toEqual([]);
      act(() => onlineManager.setOnline(true));
      if (!keep) fireEvent.click(box);
      fireEvent.click(button);
      await waitFor(() =>
        expect(calls).toEqual([
          keep
            ? { archived: true, keep_child_side_chats: true }
            : { archived: true },
        ]),
      );
      await waitFor(() => expect(getToastsSnapshot()[0]?.action).toBeDefined());
      act(() => getToastsSnapshot()[0]!.action!.onClick());
      await waitFor(() => expect(calls[1]).toEqual({ archived: false }));
    },
  );

  it("does not restore a parent from the previous Tenant's toast", async () => {
    const { calls, queryClient } = setup([chat("one")], true);
    fireEvent.click(screen.getByRole("button", { name: "Archive instead" }));
    expect(
      await screen.findByRole("checkbox", {
        name: "Keep 1 side chat as an independent chat",
      }),
    ).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(getToastsSnapshot()[0]?.action).toBeDefined());
    const undo = getToastsSnapshot()[0]!.action!;
    setCleanupScope(queryClient, "another-tenant", "account-jenny");
    expect(getToastsSnapshot()).toHaveLength(0);
    await act(async () => undo.onClick());
    expect(calls).toEqual([{ archived: true, keep_child_side_chats: true }]);
  });

  it("allows loopback in airplane mode while blocking remote hosts", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(cleanupOnline(hostname)).toBe(true);
    }
    expect(cleanupOnline("localhost.example.org")).toBe(false);
    onlineManager.setOnline(false);
    expect(cleanupOnline("127.0.0.1")).toBe(true);
    expect(cleanupOnline("remote.example.test")).toBe(false);
  });

  it.each([
    ["another-account", tenantId, 1, 1],
    ["account-jenny", "another-tenant", 1, 1],
    ["account-jenny", tenantId, 0, 1],
    ["account-jenny", tenantId, 1, 0],
  ] as const)(
    "checks only this owner's nonempty local queue (%s, %s, %i)",
    async (accountId, ownerTenant, size, idle) => {
      localStorage.setItem(
        "linger.local-queued-prompts-owner.v1",
        JSON.stringify({ accountId, tenantId: ownerTenant }),
      );
      localStorage.setItem(
        localQueueScopeStorageKey({
          accountId,
          tenantId: ownerTenant,
          roomId: parentId,
          sideChatId: "idle",
        }),
        JSON.stringify({
          items: Array.from({ length: size }, () => ({ body: "draft" })),
        }),
      );
      setup([chat("idle")]);
      await screen.findByText(
        idle
          ? "Archive 1 idle side chat and keep 0 active"
          : "Archive 0 idle side chats and keep 1 active",
      );
    },
  );

  it("keeps the list and button stable during the 5s poll and blocks on failure", async () => {
    vi.useFakeTimers();
    let finishPoll!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finishPoll = resolve;
    });
    const read = vi
      .fn()
      .mockReturnValueOnce({ running_room_ids: [], failed_room_ids: [] })
      .mockReturnValueOnce(pending);
    setup([chat("idle")], false, read);
    await act(() => vi.advanceTimersByTimeAsync(10));
    const list = screen.getByRole("list");
    const button = screen.getByRole("button", { name: "Archive" });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("list")).toBe(list);
    expect(button).toBeEnabled();
    finishPoll(teamHubErrorResponse(503, "UNAVAILABLE", "Busy"));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(button).toBeDisabled();
    expect(screen.getByText(/Could not check side chats/)).toBeVisible();
  });

  it("protects a side chat with only a block-quote draft", async () => {
    writeRoomComposerDraft(
      { accountId: "account-jenny", roomId: "quoted", tenantId },
      {
        blockQuote: {
          kind: "code",
          markdown: "```ts\nconst x = 1;\n```",
          messageId: "msg-1",
          start: 0,
        },
        body: "",
        documentContexts: [],
        documentReferences: [],
        mentions: [],
        skillReferences: [],
      },
    );
    const { calls } = setup([chat("quoted"), chat("idle")]);
    await screen.findByText("Archive 1 idle side chat and keep 1 active");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(calls).toEqual([["idle", { archive_if_idle: true }]]),
    );
  });

  it("refreshes cross-tab drafts and explains an empty final recheck", async () => {
    writeRoomComposerDraft(
      {
        accountId: "account-jenny",
        roomId: "idle",
        tenantId,
        threadId: "thread",
      },
      {
        body: "writing",
        mentions: [],
        documentContexts: [],
        documentReferences: [],
        skillReferences: [],
      },
    );
    const [key, value] = draftStorageEntries()[0]!;
    const { calls } = setup([chat("idle")]);
    await screen.findByText("Archive 0 idle side chats and keep 1 active");
    localStorage.removeItem(key);
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    await screen.findByText("Archive 1 idle side chat and keep 0 active");
    localStorage.setItem(key, value);
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(calls).toEqual([]);
    expect(getToastsSnapshot()[0]?.message).toMatch(/Nothing was archived/);
  });

  it("reports a fully failed batch without offering Undo", async () => {
    setup([chat("error1"), chat("error2")]);
    await screen.findByText("Archive 2 idle side chats and keep 0 active");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(getToastsSnapshot()[0]?.message).toBe(
        "Could not archive 2 side chats.",
      ),
    );
    expect(getToastsSnapshot()[0]?.action).toBeUndefined();
  });

  it.each(["account", "tenant", "logout", "session"])(
    "invalidates an old undo on %s change",
    async (change) => {
      const { queryClient, calls } = setup([chat("idle")]);
      await screen.findByText("Archive 1 idle side chat and keep 0 active");
      setCleanupScope(queryClient, tenantId, "account-jenny");
      queryClient.setQueryData(teamHubSessionQueryKey, { id: "old" });
      fireEvent.click(screen.getByRole("button", { name: "Archive" }));
      await waitFor(() =>
        expect(getToastsSnapshot()[0]?.message).toBe(
          "Archived 1 side chat. Undo within 6 seconds.",
        ),
      );
      const undo = getToastsSnapshot()[0]!.action!;
      if (change === "logout") beginTeamHubSignOut()();
      else if (change === "session")
        queryClient.setQueryData(teamHubSessionQueryKey, { id: "new" });
      else {
        setCleanupScope(
          queryClient,
          change === "tenant" ? "other" : tenantId,
          change === "account" ? "other" : "account-jenny",
        );
        expect(getToastsSnapshot()).toHaveLength(0);
        setCleanupScope(queryClient, tenantId, "account-jenny");
      }
      await act(async () => undo.onClick());
      expect(calls).toHaveLength(1);
    },
  );

  it("keeps an inactive schedule unchanged and lets users close offline", () => {
    onlineManager.setOnline(false);
    const close = vi.fn();
    const change = vi.fn();
    render(
      <SafeDeleteDialog
        name="Completed"
        confirmLabel="Delete now"
        busy={false}
        canPause={false}
        onClose={close}
        onDelete={change}
        onPause={change}
      />,
    );
    expect(screen.getByRole("radio", { name: /Keep records/ })).toBeChecked();
    expect(screen.queryByText(/restart this schedule/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep records" }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(change).not.toHaveBeenCalled();
  });

  it("blocks both automation actions offline", () => {
    onlineManager.setOnline(false);
    const change = vi.fn();
    render(
      <SafeDeleteDialog
        name="Daily notes"
        confirmLabel="Delete now"
        busy={false}
        canPause
        onClose={vi.fn()}
        onDelete={change}
        onPause={change}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Pause automation" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: /Delete the schedule/ }));
    expect(screen.getByRole("button", { name: "Delete now" })).toBeDisabled();
    expect(change).not.toHaveBeenCalled();
  });
});
