import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import {
  getLocalQueueAuthEpoch,
  notifyCommittedIdempotencyKey,
} from "@/features/rooms/room-drafts";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { TeamHubTestServer } from "@/test/teamhub-test-server";

import type { MessageComposition } from "../message-composer";
import {
  LocalQueueBar,
  type LocalQueueEnqueueFn,
  type LocalQueueBarProps,
  type LocalQueueSendOptions,
} from "./local-queue-bar";
import {
  clearAllLocalQueuedPrompts,
  enqueueLocalQueueItem,
  getLocalQueueRuntimeState,
  getLocalQueueSnapshot,
  LOCAL_QUEUE_OWNER_KEY,
  localQueueStorageKey,
  type LocalQueueScope,
  reconcileCommittedLocalQueueItem,
  resetLocalQueueMemoryForReloadTest,
  setLocalQueuePauseReason,
  tryRemoveLocalQueueItem,
  updateLocalQueueRuntimeState,
} from "./local-queue-storage";
import { enqueueDeferredLocalQueue } from "./model-recovery-composer-slot";
import {
  releaseModelSwitchLock,
  tryAcquireModelSwitchLock,
} from "./model-recovery-turn-store";

function makeCommittingSendSpy() {
  let seq = 1;
  return vi.fn(
    async (
      composition: MessageComposition,
      _options?: LocalQueueSendOptions,
    ) => {
      composition.onCommitted?.(`msg-committed-${seq++}`);
    },
  );
}

const SCOPE: LocalQueueScope = {
  accountId: "acct-alice",
  roomId: "room-ops",
  sideChatId: null,
  tenantId: "tenant-northstar",
};

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: { display_name: "Sol", id: "actor-sol", kind: "agent" },
    created_at: "2026-12-23T12:00:00Z",
    id: "rs-1",
    replied: false,
    revision: 1,
    room_id: "room-ops",
    run_id: "run-1",
    status: "active",
    updated_at: "2026-12-23T12:00:05Z",
    ...overrides,
  };
}

describe("LocalQueueBar", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAllLocalQueuedPrompts();
  });

  afterEach(() => {
    cleanup();
    clearAllLocalQueuedPrompts();
  });

  it.each([{ accountId: "acct-b" }, { tenantId: "tenant-b" }])(
    "can enqueue on first mount under a new owner %j and reload paused",
    (change) => {
      enqueueLocalQueueItem(SCOPE, { body: "Previous owner" });
      const oldKey = localQueueStorageKey(SCOPE);
      resetLocalQueueMemoryForReloadTest();
      const next = { ...SCOPE, ...change };
      // A render read must neither clear the old queue nor claim the new owner.
      expect(getLocalQueueSnapshot(next).items).toEqual([]);
      expect(window.localStorage.getItem(oldKey)).not.toBeNull();
      const enqueueRef: { current: LocalQueueEnqueueFn | null } = {
        current: null,
      };
      const send = makeCommittingSendSpy();
      const mount = () =>
        render(
          <LocalQueueBar
            agentWorking
            canCompose
            enqueueRef={enqueueRef}
            onSendMessage={send}
            runStatuses={[]}
            scope={next}
          />,
        );
      const first = mount();
      expect(window.localStorage.getItem(oldKey)).toBeNull();
      act(() => {
        expect(
          enqueueRef.current?.({ body: "New draft", files: [], mentions: [] }),
        ).toEqual({ ok: true });
      });
      expect(screen.getByText("New draft")).toBeVisible();
      first.unmount();
      resetLocalQueueMemoryForReloadTest();
      mount();
      expect(screen.getByText("New draft")).toBeVisible();
      expect(screen.getByTestId("local-queue-resume")).toBeVisible();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "keeps a retry error only for the failed item after read access returns (cleared=%s)",
    async (cleared) => {
      const key = localQueueStorageKey(SCOPE);
      const added = enqueueLocalQueueItem(SCOPE, { body: "Pending" });
      if (!added.ok) throw new Error("expected enqueue");
      let reject!: (cause: Error) => void;
      const pending = new Promise<never>((_, fail) => {
        reject = fail;
      });
      const send = vi.fn(() => pending);
      const view = () => (
        <LocalQueueBar
          agentWorking
          canCompose
          onSendMessage={send}
          runStatuses={[makeRunStatus()]}
          scope={SCOPE}
        />
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByTestId(`local-queue-steer-${added.item.id}`));
      expect(send).toHaveBeenCalledOnce();
      if (cleared) window.localStorage.removeItem(key);
      const read = Storage.prototype.getItem;
      const denied = vi
        .spyOn(Storage.prototype, "getItem")
        .mockImplementation(function (this: Storage, k) {
          if (k === key) throw new Error("Read denied");
          return read.call(this, k);
        });
      await act(async () => {
        reject(new Error("Delivery failed"));
      });
      denied.mockRestore();
      rerender(view());
      if (cleared) {
        expect(screen.queryByTestId("local-queue-bar")).toBeNull();
      } else {
        expect(screen.getByText("Pending")).toBeVisible();
        expect(screen.getByTestId("local-queue-error")).toBeVisible();
        expect(screen.getByTestId("local-queue-resume")).toBeVisible();
      }
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "remove",
    "edit",
    "new guard",
    "paused",
    "posted",
    "new retry",
    "declined",
  ])(
    "settles only the matching attempt when a tab changes a nonempty queue (%s)",
    async (change) => {
      const first = enqueueLocalQueueItem(SCOPE, { body: "First" });
      if (!first.ok) throw new Error("expected enqueue");
      enqueueLocalQueueItem(SCOPE, { body: "Tail" });
      const guard = {
        baselineRunIds: [],
        observedNewRunId: "prior",
        observedNewRunCreatedAtMs: 2000,
        serverCausalFloorMs: 1000,
      };
      const newer = { ...guard, observedNewRunId: "newer" };
      updateLocalQueueRuntimeState(SCOPE, (r) => ({
        ...r,
        pendingCompletionCausalGuard: guard,
      }));
      let release!: () => void;
      const wait = new Promise<void>((done) => {
        release = done;
      });
      let allowed: boolean | undefined;
      const send = vi.fn<LocalQueueBarProps["onSendMessage"]>(
        async (message) => {
          if (change === "posted") allowed = message.validateQueuedSend();
          await wait;
          if (change === "declined") return false;
          if (change !== "posted") allowed = message.validateQueuedSend();
          throw new Error("Unconfirmed");
        },
      );
      render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          onSendMessage={send}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );
      expect(send).toHaveBeenCalledOnce();
      const runtime = () => getLocalQueueRuntimeState(SCOPE);
      const key = first.item.idempotencyKey;
      expect(runtime().dispatchAttemptsByKey[key]?.observingActiveSend).toBe(
        true,
      );
      expect(runtime().pendingCompletionCausalGuard).toBeNull();
      if (change === "new retry") {
        act(() =>
          notifyCommittedIdempotencyKey({
            idempotencyKey: key,
            kind: "retry_started",
            roomId: SCOPE.roomId,
          }),
        );
      }
      const latest = runtime().dispatchAttemptsByKey[key];
      const storageKey = localQueueStorageKey(SCOPE);
      const record = JSON.parse(window.localStorage.getItem(storageKey)!);
      if (change === "edit") {
        record.items[0].body = "Edited";
        record.items[0].idempotencyKey = "new-key";
      } else if (change !== "paused") record.items.shift();
      record.pausedReason = "reply_failed";
      window.localStorage.setItem(storageKey, JSON.stringify(record));
      await act(async () => {
        if (change === "new guard")
          updateLocalQueueRuntimeState(SCOPE, (r) => ({
            ...r,
            pendingCompletionCausalGuard: newer,
          }));
        release();
        await wait;
      });
      expect(runtime().inFlightItemId).toBeNull();
      if (change !== "declined") expect(allowed).toBe(change === "posted");
      if (change === "new retry") {
        expect(latest?.priorAttempt).not.toBeNull();
        expect(runtime().dispatchAttemptsByKey[key]).toBe(latest);
      } else if (change === "posted") {
        expect(runtime().dispatchAttemptsByKey[key]?.observingActiveSend).toBe(
          false,
        );
        expect(runtime().pendingCompletionCausalGuard).toBeNull();
      } else {
        expect(runtime().dispatchAttemptsByKey[key]).toBeUndefined();
        expect(runtime().pendingCompletionCausalGuard).toEqual(
          change === "new guard" ? newer : guard,
        );
      }
      expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed");
      expect(screen.getByText("Tail")).toBeVisible();
      expect(screen.queryByTestId("local-queue-error")).toBeNull();
    },
  );

  it("adopts external edits paused and follows a clear without disturbing another room", () => {
    const onSendMessage = makeCommittingSendSpy();
    const key = localQueueStorageKey(SCOPE);
    enqueueLocalQueueItem(SCOPE, { body: "Original" });
    const side = { ...SCOPE, sideChatId: "side" };
    enqueueLocalQueueItem(side, { body: "Unchanged" });
    const originalSide = getLocalQueueSnapshot(side);
    render(
      <LocalQueueBar
        agentWorking
        canCompose
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    const record = JSON.parse(window.localStorage.getItem(key)!);
    record.items[0].body = "Revised";
    record.items[0].idempotencyKey = "revised";
    window.localStorage.setItem(key, JSON.stringify(record));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    expect(screen.getByText("Revised")).toBeVisible();
    expect(screen.getByTestId("local-queue-resume")).toBeVisible();
    window.localStorage.removeItem(key);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key, newValue: JSON.stringify(record) }),
      );
    });
    expect(screen.queryByTestId("local-queue-bar")).toBeNull();
    expect(getLocalQueueSnapshot(side)).toBe(originalSide);
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it.each([
    "clear",
    "edit",
    "wrong room",
    "wrong side chat",
    "missing owner",
    "unreadable",
  ])("blocks automatic dispatch without a storage event after %s", (change) => {
    const onSendMessage = makeCommittingSendSpy();
    enqueueLocalQueueItem(SCOPE, { body: "Original" });
    const view = (working: boolean) => (
      <LocalQueueBar
        agentWorking={working}
        canCompose
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />
    );
    const { rerender } = render(view(true));
    const key = localQueueStorageKey(SCOPE);
    const record = JSON.parse(window.localStorage.getItem(key)!);
    if (change === "clear") window.localStorage.removeItem(key);
    else if (change === "missing owner")
      window.localStorage.removeItem(LOCAL_QUEUE_OWNER_KEY);
    else if (change === "unreadable") {
      const get = Storage.prototype.getItem;
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
        this: Storage,
        k,
      ) {
        if (k === key) throw new Error("Read denied");
        return get.call(this, k);
      });
    } else {
      if (change === "edit") record.items[0].body = "Replacement";
      if (change === "wrong room") record.roomId = "another-room";
      if (change === "wrong side chat") record.sideChatId = "another-side-chat";
      window.localStorage.setItem(key, JSON.stringify(record));
    }
    rerender(view(false));
    expect(onSendMessage).not.toHaveBeenCalled();
    if (change === "edit" || change === "unreadable") {
      expect(screen.getByTestId("local-queue-resume")).toBeVisible();
    }
  });

  it("checks the clicked Send now version without a storage event", () => {
    const send = makeCommittingSendSpy();
    const added = enqueueLocalQueueItem(SCOPE, { body: "Original" });
    if (!added.ok) throw new Error("expected ok");
    render(
      <LocalQueueBar
        agentWorking
        canCompose
        onSendMessage={send}
        runStatuses={[makeRunStatus()]}
        scope={SCOPE}
      />,
    );
    window.localStorage.removeItem(localQueueStorageKey(SCOPE));
    fireEvent.click(screen.getByTestId(`local-queue-steer-${added.item.id}`));
    expect(send).not.toHaveBeenCalled();
  });

  it("does not authorize a replacement through stale Resume or high-risk confirmation", async () => {
    const key = localQueueStorageKey(SCOPE);
    enqueueLocalQueueItem(SCOPE, { body: "Original" });
    resetLocalQueueMemoryForReloadTest();
    const send = vi.fn(
      (_value: MessageComposition, _options?: LocalQueueSendOptions) =>
        "blocked_high_risk" as const,
    );
    render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        onSendMessage={send}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    const record = JSON.parse(window.localStorage.getItem(key)!);
    record.items[0].body = "Revised";
    record.items[0].idempotencyKey = "revised";
    window.localStorage.setItem(key, JSON.stringify(record));
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    expect(send).not.toHaveBeenCalled();
    expect(await screen.findByText("Revised")).toBeVisible();
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    const confirm = send.mock.calls[0]?.[1]?.confirmStillValid;
    expect(confirm?.()).toBe(true);
    const latest = JSON.parse(window.localStorage.getItem(key)!);
    latest.items[0].idempotencyKey = "edited-back-in-same-millisecond";
    window.localStorage.setItem(key, JSON.stringify(latest));
    act(() => {
      expect(confirm?.()).toBe(false);
    });
  });

  it("auto-pauses queued messages on reply failure and never chain-sends follow-ups", async () => {
    const onSendMessage = makeCommittingSendSpy();
    const enqueueRef: { current: LocalQueueEnqueueFn | null } = {
      current: null,
    };

    const { rerender } = render(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        enqueueRef={enqueueRef}
        onSendMessage={onSendMessage}
        runStatuses={[makeRunStatus({ status: "active" })]}
        scope={SCOPE}
      />,
    );

    act(() => {
      enqueueRef.current?.({
        body: "Run post-deploy smoke test",
        files: [],
        mentions: [],
      });
      enqueueRef.current?.({
        body: "Update release notes",
        files: [],
        mentions: [],
      });
    });

    expect(await screen.findByTestId("local-queue-bar")).toBeVisible();
    expect(screen.getByText("Run post-deploy smoke test")).toBeVisible();
    expect(screen.getByText("Update release notes")).toBeVisible();

    // Assistant reply fails while 2 messages are queued -> must immediately pause with 0 auto-sends.
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        enqueueRef={enqueueRef}
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            failure: { code: "rate_limited" },
            finished_at: "2026-12-23T12:00:12Z",
            status: "aborted",
            updated_at: "2026-12-23T12:00:12Z",
          }),
        ]}
        scope={SCOPE}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      ),
    );
    expect(screen.getByTestId("local-queue-pause-notice")).toHaveTextContent(
      /Last reply failed/i,
    );
    expect(screen.getByTestId("local-queue-resume")).toBeVisible();
    expect(screen.getByTestId("local-queue-edit-first")).toBeVisible();
    expect(screen.getByTestId("local-queue-clear")).toBeVisible();
    expect(onSendMessage).not.toHaveBeenCalled();

    // Clicking Resume sends ONLY the first queued item (never burst-firing both).
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Run post-deploy smoke test" }),
      expect.anything(),
    );
    // Second item remains safely queued waiting for the new run to complete.
    expect(screen.getByText("Update release notes")).toBeVisible();
  });

  it("holds auto-dispatch while editing an item even if the active run finishes cleanly", async () => {
    const onSendMessage = makeCommittingSendSpy();
    const added = enqueueLocalQueueItem(SCOPE, {
      body: "Original queued prompt",
    });
    if (!added.ok) throw new Error("expected enqueue ok");

    const { rerender } = render(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[makeRunStatus({ status: "active" })]}
        scope={SCOPE}
      />,
    );

    // Enter inline edit mode while agent is working.
    fireEvent.click(screen.getByTestId(`local-queue-edit-${added.item.id}`));
    const textarea = screen.getByTestId("local-queue-edit-textarea");
    expect(textarea).toHaveValue("Original queued prompt");
    expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
      "data-queue-editing",
      "true",
    );

    // Active run finishes cleanly while user is still editing -> MUST NOT auto-dispatch!
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            replied: true,
            status: "completed",
          }),
        ]}
        scope={SCOPE}
      />,
    );

    expect(onSendMessage).not.toHaveBeenCalled();

    // User updates text and clicks Save -> now dispatches the UPDATED text.
    fireEvent.change(textarea, {
      target: { value: "Edited queued prompt with details" },
    });
    fireEvent.click(screen.getByTestId("local-queue-edit-save"));

    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Edited queued prompt with details" }),
      expect.anything(),
    );
  });

  it("disables Resume while editing a paused queue item and keeps paused after saving", async () => {
    const onSendMessage = makeCommittingSendSpy();
    enqueueLocalQueueItem(SCOPE, { body: "Check metrics" });

    // Simulate reload -> hydrated paused.
    resetLocalQueueMemoryForReloadTest();

    render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );

    // Must never blind-send on reload even though agentWorking is false!
    expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
      "data-queue-pause-reason",
      "restored_after_reload",
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    // Enter edit via "Edit items".
    fireEvent.click(screen.getByTestId("local-queue-edit-first"));
    expect(screen.getByTestId("local-queue-resume")).toBeDisabled();

    const textarea = screen.getByTestId("local-queue-edit-textarea");
    fireEvent.change(textarea, { target: { value: "Check P95 metrics" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    // Still paused after saving a paused queue item, waiting for explicit Resume.
    expect(screen.getByText("Check P95 metrics")).toBeVisible();
    expect(screen.getByTestId("local-queue-resume")).toBeEnabled();
    expect(onSendMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Check P95 metrics" }),
      expect.anything(),
    );
  });

  it("clears queued prompts on Clear click and on logout", async () => {
    const onSendMessage = makeCommittingSendSpy();
    enqueueLocalQueueItem(SCOPE, { body: "Temporary item" });
    resetLocalQueueMemoryForReloadTest();

    const { rerender } = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );

    expect(screen.getByText("Temporary item")).toBeVisible();
    fireEvent.click(screen.getByTestId("local-queue-clear"));
    expect(screen.queryByTestId("local-queue-bar")).toBeNull();

    // Switch to active working run, re-add a queued prompt, and verify logout clears it immediately.
    rerender(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[makeRunStatus({ status: "active" })]}
        scope={SCOPE}
      />,
    );
    act(() => {
      enqueueLocalQueueItem(SCOPE, { body: "Account secret prompt" });
    });
    expect(await screen.findByText("Account secret prompt")).toBeVisible();

    act(() => {
      clearLocalAuthenticatedStorage();
    });
    expect(screen.queryByTestId("local-queue-bar")).toBeNull();
  });

  it("isolates draft context, interlocks with model-switch PATCH, and retains item A + pauses on server reject or high-risk block (P1-3, P1-4, P1-5, P1-6)", async () => {
    const scopeKey = localQueueStorageKey(SCOPE);
    enqueueLocalQueueItem(SCOPE, { body: "Item A sensitive" });
    enqueueLocalQueueItem(SCOPE, { body: "Item B follow-up" });
    resetLocalQueueMemoryForReloadTest();

    // Lock model switch in flight -> Resume must be disabled and blocked.
    const switchLockToken = tryAcquireModelSwitchLock(scopeKey);
    expect(switchLockToken).not.toBeNull();
    const onSendMessage = vi
      .fn()
      .mockResolvedValueOnce("blocked_high_risk")
      .mockRejectedValueOnce(new Error("Server rejected"));

    render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );

    expect(screen.getByTestId("local-queue-resume")).toBeDisabled();
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    expect(onSendMessage).not.toHaveBeenCalled();

    // Release model switch lock -> Resume attempts Item A with explicit empty contextMessages + idempotency key.
    act(() => {
      releaseModelSwitchLock(scopeKey, switchLockToken!);
    });
    expect(screen.getByTestId("local-queue-resume")).toBeEnabled();
    fireEvent.click(screen.getByTestId("local-queue-resume"));

    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        body: "Item A sensitive",
        contextMessages: [],
        documentContexts: [],
        messageIdempotencyKey: expect.any(String),
      }),
      expect.objectContaining({
        bypassLocalQueueRouting: true,
        confirmStillValid: expect.any(Function),
      }),
    );

    // High-risk block keeps Item A at head of queue, pauses with high_risk_blocked, never advances to B.
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-pause-reason",
        "high_risk_blocked",
      ),
    );
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "Item A sensitive",
      "Item B follow-up",
    ]);

    // Server reject keeps Item A at head of queue, pauses with send_failed, never drops A or sends B.
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-pause-reason",
        "send_failed",
      ),
    );
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "Item A sensitive",
      "Item B follow-up",
    ]);
  });

  it("advances without deadlocking when SSE delivers only a terminal completed run, and pauses on interrupted or detail-less stopped runs (P1-6, P1-7)", async () => {
    const onSendMessage = makeCommittingSendSpy();
    enqueueLocalQueueItem(SCOPE, { body: "First task" });
    enqueueLocalQueueItem(SCOPE, { body: "Second task" });
    resetLocalQueueMemoryForReloadTest();

    const { rerender } = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );

    // Resume dispatches First task (no intermediate working event occurs).
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

    // Terminal-only SSE arrival (skipped active -> directly completed + replied: true) must advance to Second task!
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            created_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            id: "rs-terminal-only",
            replied: true,
            revision: 5,
            run_id: "run-terminal-only",
            status: "completed",
            updated_at: new Date().toISOString(),
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));
    expect(onSendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: "Second task" }),
      expect.anything(),
    );

    // Enqueue a third item while an interrupted/resumable run is present -> MUST pause (P1-7).
    act(() => {
      enqueueLocalQueueItem(SCOPE, { body: "Third task" });
    });
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            failure: { code: "interrupted" },
            id: "rs-interrupted",
            replied: false,
            resume_available: true,
            revision: 6,
            run_id: "run-interrupted",
            status: "aborted",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      ),
    );
    expect(onSendMessage).toHaveBeenCalledTimes(2);
  });

  it("holds auto-dispatch until runStatusesSynchronized is true and preserves unsaved inline edit across unmount/remount (P1-8)", () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const added = enqueueLocalQueueItem(SCOPE, { body: "Original unsaved" });
    if (!added.ok) throw new Error("expected ok");

    // Mount with runStatusesSynchronized=false -> MUST NOT blind-send even when agentWorking=false.
    const first = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        runStatusesSynchronized={false}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    // Start inline editing and type unsaved draft, then simulate route switch (unmount + remount).
    fireEvent.click(screen.getByTestId(`local-queue-edit-${added.item.id}`));
    const textarea = screen.getByTestId("local-queue-edit-textarea");
    fireEvent.change(textarea, {
      target: { value: "Half-finished edit before route switch" },
    });
    first.unmount();

    // Remount with synchronized=true and agentWorking=false -> MUST stay in editing state with unsaved draft and 0 sends!
    render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        runStatusesSynchronized
        scope={SCOPE}
      />,
    );
    expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
      "data-queue-editing",
      "true",
    );
    expect(screen.getByTestId("local-queue-edit-textarea")).toHaveValue(
      "Half-finished edit before route switch",
    );
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it("blocks armed auto-dispatch and Resume under remote Air-Gap mode (P1-2)", async () => {
    const server = new TeamHubTestServer();
    const remoteClient = createHttpTeamHubClient({
      baseUrl: "https://hub.example.test",
      fetchRequest: server.fetch,
      onAuthenticationRequired: () => undefined,
    });
    const onSendMessage = makeCommittingSendSpy();
    enqueueLocalQueueItem(SCOPE, {
      body: "Should not transmit over remote Air-Gap",
    });

    render(
      <AirgapProvider initialState={{ available: true, enabled: true }}>
        <LocalQueueBar
          agentWorking={false}
          canCompose
          client={remoteClient}
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
          targetIsLocal={false}
        />
      </AirgapProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      ),
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("local-queue-resume"));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(screen.getByTestId("local-queue-error")).toBeVisible();
  });

  it("invalidates stale non-modal high-risk confirmation when item A is edited and never deletes edited A (P1-3)", async () => {
    const added = enqueueLocalQueueItem(SCOPE, {
      body: "Contact alice@example.com",
    });
    if (!added.ok) throw new Error("expected ok");
    resetLocalQueueMemoryForReloadTest();

    let capturedConfirmValid: (() => boolean) | undefined;
    let capturedOnCommitted: ((id: string) => void) | undefined;
    const onSendMessage = vi.fn(
      async (
        composition: MessageComposition,
        options?: LocalQueueSendOptions,
      ) => {
        capturedConfirmValid = options?.confirmStillValid;
        capturedOnCommitted = composition.onCommitted;
        return "blocked_high_risk" as const;
      },
    );

    render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
        targetModelIdentity="actor-sol:7:codex:gpt-5.4"
      />,
    );

    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(capturedConfirmValid?.()).toBe(true);

    // While non-modal high-risk banner stays open, user edits item A.
    fireEvent.click(screen.getByTestId(`local-queue-edit-${added.item.id}`));
    expect(capturedConfirmValid?.()).toBe(false);
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Safe scrubbed prompt" },
    });
    fireEvent.click(screen.getByTestId("local-queue-edit-save"));

    // Stale high-risk confirmation is permanently invalid.
    expect(capturedConfirmValid?.()).toBe(false);

    // Even if a stale onCommitted callback fires, edited item A is NOT deleted.
    act(() => {
      capturedOnCommitted?.("msg-stale");
    });
    expect(getLocalQueueSnapshot(SCOPE).items).toHaveLength(1);
    expect(getLocalQueueSnapshot(SCOPE).items[0]?.body).toBe(
      "Safe scrubbed prompt",
    );
  });

  it("reuses one persistent idempotency key per item, rejects unconfirmed aborts, reconciles outbox retries, and isolates pre-A runs/failures (P1-6)", async () => {
    const firstItem = enqueueLocalQueueItem(SCOPE, { body: "Item A" });
    enqueueLocalQueueItem(SCOPE, { body: "Item B" });
    if (!firstItem.ok) throw new Error("expected ok");
    const originalItemKey = firstItem.item.idempotencyKey;
    resetLocalQueueMemoryForReloadTest();

    const preFailureRun = makeRunStatus({
      failure: { code: "rate_limited" },
      finished_at: "2026-12-23T12:00:10Z",
      id: "rs-pre-fail",
      replied: false,
      revision: 2,
      run_id: "run-pre-fail",
      status: "aborted",
      updated_at: "2026-12-23T12:00:10Z",
    });

    const seenKeys: string[] = [];
    // Attempt 1 resolves WITHOUT calling onCommitted (simulates aborted send) -> MUST retain A and pause!
    const onSendMessage = vi.fn(async (composition: MessageComposition) => {
      seenKeys.push(composition.messageIdempotencyKey ?? "");
      return undefined;
    });

    const { rerender } = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[preFailureRun]}
        scope={SCOPE}
      />,
    );

    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(seenKeys[0]).toBe(originalItemKey);
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-pause-reason",
        "send_failed",
      ),
    );
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "Item A",
      "Item B",
    ]);

    // Attempt 2: Resume commits A while pre-A failure run is STILL in runStatuses.
    onSendMessage.mockImplementationOnce(
      async (composition: MessageComposition) => {
        seenKeys.push(composition.messageIdempotencyKey ?? "");
        composition.onCommitted?.("msg-A-committed");
      },
    );
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));
    expect(seenKeys[1]).toBe(originalItemKey);
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "Item B",
    ]);
    expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
      "data-queue-paused",
      "false",
    );

    // Pre-A run still in baseline does NOT unlock B or re-pause A.
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[preFailureRun]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).toHaveBeenCalledTimes(2);

    // Once A's brand-new run completes (`run-post-A`), B dispatches cleanly!
    onSendMessage.mockImplementationOnce(
      async (composition: MessageComposition) => {
        seenKeys.push(composition.messageIdempotencyKey ?? "");
        return undefined;
      },
    );
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          preFailureRun,
          makeRunStatus({
            created_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            id: "rs-post-A",
            replied: true,
            revision: 4,
            run_id: "run-post-A",
            status: "completed",
            updated_at: new Date().toISOString(),
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(3));
    const itemBKey = seenKeys[2]!;
    expect(itemBKey).toBeTruthy();

    // Outbox retry commits Item B's persistent idempotency key -> reconciles & removes Item B!
    act(() => {
      notifyCommittedIdempotencyKey({
        idempotencyKey: itemBKey,
        messageId: "msg-B-outbox-retry",
        roomId: SCOPE.roomId,
      });
    });
    await waitFor(() => expect(getLocalQueueSnapshot(SCOPE).items).toEqual([]));
  });

  it("holds through active/replied, aborted/replied, and active -> empty -> late aborted without premature dispatch (P1-7)", async () => {
    const onSendMessage = makeCommittingSendSpy();
    enqueueLocalQueueItem(SCOPE, { body: "Wait for real completion" });
    enqueueLocalQueueItem(SCOPE, { body: "Second item" });

    const { rerender } = render(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({ id: "rs-1", run_id: "run-1", status: "active" }),
        ]}
        scope={SCOPE}
      />,
    );

    // active + replied: true MUST hold (NOT treat as succeeded).
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            id: "rs-1",
            replied: true,
            run_id: "run-1",
            status: "active",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    // aborted + replied: true MUST pause (NOT treat as succeeded).
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            id: "rs-1",
            replied: true,
            run_id: "run-1",
            status: "aborted",
            stop_reason: "error",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      ),
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    // Resume dispatches item 1 -> active run-2 -> transient empty runStatuses -> late aborted!
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

    rerender(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            id: "rs-2",
            replied: false,
            run_id: "run-2",
            status: "active",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).toHaveBeenCalledTimes(1);

    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            id: "rs-2",
            replied: true,
            run_id: "run-2",
            status: "aborted",
            stop_reason: "error",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      ),
    );
    expect(onSendMessage).toHaveBeenCalledTimes(1);
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "Second item",
    ]);
  });

  it("never wipes Bob's queue when Alice's pre-logout in-flight dispatch settles later (P1-3)", async () => {
    const bobScope: LocalQueueScope = {
      accountId: "acct-bob",
      roomId: "room-bob",
      sideChatId: null,
      tenantId: "tenant-bob",
    };

    // Case 1: Alice settles unconfirmed after logout + Bob login.
    enqueueLocalQueueItem(SCOPE, { body: "Alice item 1" });
    resetLocalQueueMemoryForReloadTest();
    let resolveAliceSend!: () => void;
    const aliceSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAliceSend = resolve;
        }),
    );

    const view1 = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={aliceSend}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(aliceSend).toHaveBeenCalledTimes(1));

    // Unmount Alice, log out, and log in as Bob saving his own queue.
    view1.unmount();
    clearLocalAuthenticatedStorage();
    expect(enqueueLocalQueueItem(bobScope, { body: "Bob item 1" }).ok).toBe(
      true,
    );
    expect(enqueueLocalQueueItem(bobScope, { body: "Bob item 2" }).ok).toBe(
      true,
    );
    const bobKey = localQueueStorageKey(bobScope);

    // Alice's stale in-flight dispatch settles unconfirmed -> MUST NOT wipe Bob!
    await act(async () => {
      resolveAliceSend();
    });
    expect(getLocalQueueSnapshot(bobScope).items.map((i) => i.body)).toEqual([
      "Bob item 1",
      "Bob item 2",
    ]);
    expect(window.localStorage.getItem(bobKey)).not.toBeNull();

    // Case 2: Alice settles via delayed onCommitted after logout + Bob login.
    clearLocalAuthenticatedStorage();
    enqueueLocalQueueItem(SCOPE, { body: "Alice item 2" });
    resetLocalQueueMemoryForReloadTest();
    let triggerAliceCommit!: (id: string) => void;
    let resolveAliceCommitSend!: () => void;
    const aliceCommitSend = vi.fn(
      (composition: MessageComposition) =>
        new Promise<void>((resolve) => {
          triggerAliceCommit = (id) => composition.onCommitted?.(id);
          resolveAliceCommitSend = resolve;
        }),
    );
    const view2 = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={aliceCommitSend}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(aliceCommitSend).toHaveBeenCalledTimes(1));
    view2.unmount();
    clearLocalAuthenticatedStorage();
    expect(enqueueLocalQueueItem(bobScope, { body: "Bob safe item" }).ok).toBe(
      true,
    );

    await act(async () => {
      triggerAliceCommit("msg-stale-alice");
      resolveAliceCommitSend();
    });
    expect(getLocalQueueSnapshot(bobScope).items.map((i) => i.body)).toEqual([
      "Bob safe item",
    ]);
    expect(window.localStorage.getItem(bobKey)).not.toBeNull();
  });

  it("preserves unsaved inline edit 'A revised' when delayed onCommitted or outbox receipt arrives for item A (P1-3)", async () => {
    const added = enqueueLocalQueueItem(SCOPE, { body: "A original" });
    if (!added.ok) throw new Error("expected ok");
    const itemAKey = added.item.idempotencyKey;
    resetLocalQueueMemoryForReloadTest();

    let fireDelayedCommit!: (id: string) => void;
    const onSendMessage = vi.fn(async (composition: MessageComposition) => {
      fireDelayedCommit = (id) => composition.onCommitted?.(id);
      return "blocked_high_risk" as const;
    });

    const firstView = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );

    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

    // User edits A to "A revised" without clicking Save yet.
    fireEvent.click(screen.getByTestId("local-queue-edit-first"));
    const textarea = screen.getByTestId("local-queue-edit-textarea");
    fireEvent.change(textarea, { target: { value: "A revised" } });
    expect(textarea).toHaveValue("A revised");

    // Delayed onCommitted for original A arrives -> MUST preserve "A revised" in editor & queue!
    act(() => {
      fireDelayedCommit("msg-A-delayed");
    });
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-edit-textarea")).toHaveValue(
        "A revised",
      ),
    );
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "A revised",
    ]);

    // Also verify key-only outbox listener preserves unsaved edits!
    firstView.unmount();
    clearAllLocalQueuedPrompts();
    const added2 = enqueueLocalQueueItem(SCOPE, { body: "A outbox original" });
    if (!added2.ok) throw new Error("expected ok");
    const itemA2Key = added2.item.idempotencyKey;
    setLocalQueuePauseReason(SCOPE, "send_failed");
    render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    fireEvent.click(await screen.findByTestId("local-queue-edit-first"));
    const textarea2 = screen.getByTestId("local-queue-edit-textarea");
    fireEvent.change(textarea2, { target: { value: "A revised" } });

    act(() => {
      notifyCommittedIdempotencyKey({
        idempotencyKey: itemA2Key,
        messageId: "msg-A-outbox",
        roomId: SCOPE.roomId,
      });
    });
    expect(itemAKey).not.toBe(itemA2Key);
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-edit-textarea")).toHaveValue(
        "A revised",
      ),
    );
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "A revised",
    ]);
  });

  it("rejects stale 2020 historical runs after empty-baseline dispatch and keeps A's tracker when Resume is clicked after outbox commit (P1-6)", async () => {
    const first = enqueueLocalQueueItem(SCOPE, { body: "Item A" });
    enqueueLocalQueueItem(SCOPE, { body: "Item B" });
    if (!first.ok) throw new Error("expected ok");
    resetLocalQueueMemoryForReloadTest();

    const onSendMessage = makeCommittingSendSpy();
    const firstRender = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );

    // Resume dispatches Item A with empty baseline.
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

    // Late-merged 2020 historical completed/replied run MUST NOT unlock Item B!
    firstRender.rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            created_at: "2020-01-01T00:00:00Z",
            finished_at: "2020-01-01T00:00:10Z",
            id: "rs-2020-old",
            replied: true,
            revision: 9,
            run_id: "run-2020-old",
            status: "completed",
            updated_at: "2020-01-01T00:00:10Z",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).toHaveBeenCalledTimes(1);

    // Real post-A run created now unlocks Item B cleanly.
    firstRender.rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            created_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            id: "rs-a-fresh",
            replied: true,
            revision: 10,
            run_id: "run-a-fresh",
            status: "completed",
            updated_at: new Date().toISOString(),
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));

    // Part 2: Outbox retry commits A while queue is paused -> clicking Resume MUST NOT clear A's tracker or send B early!
    firstRender.unmount();
    clearAllLocalQueuedPrompts();
    onSendMessage.mockClear();
    const outboxA = enqueueLocalQueueItem(SCOPE, { body: "Outbox A" });
    enqueueLocalQueueItem(SCOPE, { body: "Queued B" });
    if (!outboxA.ok) throw new Error("expected ok");
    setLocalQueuePauseReason(SCOPE, "send_failed");

    const secondRender = render(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );

    // Outbox commits Outbox A -> removes A and sets trackedDispatchedTurn while queue remains paused.
    act(() => {
      notifyCommittedIdempotencyKey({
        idempotencyKey: outboxA.item.idempotencyKey,
        messageId: "msg-outbox-a",
        roomId: SCOPE.roomId,
      });
    });
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "Queued B",
    ]);
    expect(
      getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn,
    ).not.toBeNull();

    // Clicking Resume unpauses queue into armed state WITHOUT dropping A's tracker or immediately sending B!
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(
      getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn,
    ).not.toBeNull();

    // Once Outbox A's brand-new run completes, Queued B dispatches cleanly.
    secondRender.rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            created_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            id: "rs-outbox-a-done",
            replied: true,
            revision: 3,
            run_id: "run-outbox-a-done",
            status: "completed",
            updated_at: new Date().toISOString(),
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Queued B" }),
      expect.anything(),
    );
  });

  it("tracks active run X on cold-path lazy enqueue and requires exact targetRunId match on completion (P1-7)", async () => {
    const activeRunX = makeRunStatus({
      id: "rs-x",
      replied: false,
      run_id: "run-X",
      status: "active",
    });
    const olderCompletedRun = makeRunStatus({
      created_at: "2026-12-23T11:00:00Z",
      finished_at: "2026-12-23T11:00:05Z",
      id: "rs-older",
      replied: true,
      revision: 1,
      run_id: "run-older",
      status: "completed",
      updated_at: "2026-12-23T11:00:05Z",
    });

    // Cold-path first Ctrl+Enter before LocalQueueBar is mounted records targetRunId = "run-X".
    const scopeKey = localQueueStorageKey(SCOPE);
    const ok = enqueueDeferredLocalQueue({
      agentWorking: true,
      capturedAuthEpoch: getLocalQueueAuthEpoch(),
      capturedScopeKey: scopeKey,
      composition: {
        body: "Cold queued item",
        files: [],
        mentions: [],
      },
      directAgentId: "actor-sol",
      getLatestScopeKey: () => scopeKey,
      roomId: SCOPE.roomId,
      runStatuses: [olderCompletedRun, activeRunX],
      scope: SCOPE,
    });
    expect(ok).toBe(true);
    expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
      kind: "existing_active_run",
      targetRunId: "run-X",
    });

    const onSendMessage = makeCommittingSendSpy();
    const { rerender } = render(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[olderCompletedRun, activeRunX]}
        scope={SCOPE}
      />,
    );

    // Run X transiently disappears leaving ONLY olderCompletedRun -> MUST NOT unlock!
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[olderCompletedRun]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    // Run list goes completely empty -> STILL MUST NOT unlock!
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    // Late aborted run-X arrives -> pauses queue with 0 sends!
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            id: "rs-x",
            replied: false,
            run_id: "run-X",
            status: "aborted",
            stop_reason: "error",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      ),
    );
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it("advances B after a delayed 7s direct commit receipt when A's active SSE arrived first (P1-6)", async () => {
    const baseNow = Date.parse("2026-12-24T02:30:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, { body: "Item A delayed receipt" });
      enqueueLocalQueueItem(SCOPE, { body: "Item B waits cleanly" });
      resetLocalQueueMemoryForReloadTest();

      let fireCommitA!: (id: string) => void;
      let resolveSendA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        if (composition.body === "Item A delayed receipt") {
          return new Promise<void>((resolve) => {
            fireCommitA = (id) => composition.onCommitted?.(id);
            resolveSendA = resolve;
          });
        }
        composition.onCommitted?.("msg-B-committed");
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // Resume starts dispatching A at t = 0.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

      // A's active SSE arrives at t + 200ms BEFORE HTTP commit receipt returns.
      const runACreatedIso = new Date(baseNow + 200).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-a-delayed",
              replied: false,
              run_id: "run-a-delayed",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // HTTP commit receipt arrives 7,000ms later (> 5s clock-skew window!).
      currentNow = baseNow + 7_000;
      await act(async () => {
        fireCommitA("msg-A-late-commit");
        resolveSendA();
      });
      expect(onSendMessage).toHaveBeenCalledTimes(1);

      // A completes -> MUST match dispatch-start baseline & advance B (no deadlock)!
      currentNow = baseNow + 8_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(currentNow).toISOString(),
              id: "rs-a-delayed",
              replied: true,
              revision: 2,
              run_id: "run-a-delayed",
              status: "completed",
              updated_at: new Date(currentNow).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );

      await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));
      expect(onSendMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ body: "Item B waits cleanly" }),
        expect.anything(),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("advances B cleanly when A's active SSE arrives before key-only outbox receipt and user clicks Resume (P1-6)", async () => {
    const first = enqueueLocalQueueItem(SCOPE, { body: "Outbox A SSE-first" });
    enqueueLocalQueueItem(SCOPE, { body: "Queued B after SSE-first" });
    if (!first.ok) throw new Error("expected ok");
    resetLocalQueueMemoryForReloadTest();

    const onSendMessage = makeCommittingSendSpy();
    const runACreatedIso = new Date().toISOString();
    const { rerender } = render(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            created_at: runACreatedIso,
            id: "rs-a-sse-first",
            replied: false,
            run_id: "run-a-sse-first",
            status: "active",
            updated_at: runACreatedIso,
          }),
        ]}
        scope={SCOPE}
      />,
    );

    // Key-only outbox receipt arrives while A's active SSE is ALREADY in runStatuses.
    act(() => {
      notifyCommittedIdempotencyKey({
        idempotencyKey: first.item.idempotencyKey,
        messageId: "msg-a-sse-first",
        roomId: SCOPE.roomId,
      });
    });
    expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
      "Queued B after SSE-first",
    ]);

    // User clicks Resume -> MUST hold B while run-a-sse-first is active!
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    expect(onSendMessage).not.toHaveBeenCalled();

    // Once run-a-sse-first finishes, B MUST advance cleanly (never excluded in baselineRunIds)!
    rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            created_at: runACreatedIso,
            finished_at: new Date().toISOString(),
            id: "rs-a-sse-first",
            replied: true,
            revision: 2,
            run_id: "run-a-sse-first",
            status: "completed",
            updated_at: new Date().toISOString(),
          }),
        ]}
        scope={SCOPE}
      />,
    );

    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Queued B after SSE-first" }),
      expect.anything(),
    );
  });

  it("stays locked on observed active run A across empty gaps and ignores an earlier completed reply created 3s before A (P1-6)", async () => {
    const baseNow = Date.parse("2026-12-24T02:35:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      enqueueLocalQueueItem(SCOPE, { body: "Item A locked" });
      enqueueLocalQueueItem(SCOPE, { body: "Item B must wait for A" });
      resetLocalQueueMemoryForReloadTest();

      const onSendMessage = makeCommittingSendSpy();
      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // Dispatch A at baseNow.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

      // Observe A's real active run -> locks observedNewRunId = "run-A-real".
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: new Date(baseNow + 100).toISOString(),
              id: "rs-a-real",
              replied: false,
              run_id: "run-A-real",
              status: "active",
              updated_at: new Date(baseNow + 100).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // Transient empty gap.
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );
      expect(onSendMessage).toHaveBeenCalledTimes(1);

      // Earlier completed reply (created 3s before A, finished 2s before A) appears while run-A-real is absent -> 0 premature B!
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: new Date(baseNow - 3_000).toISOString(),
              finished_at: new Date(baseNow - 2_000).toISOString(),
              id: "rs-earlier-reply",
              replied: true,
              revision: 4,
              run_id: "run-earlier-reply",
              status: "completed",
              updated_at: new Date(baseNow - 2_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(onSendMessage).toHaveBeenCalledTimes(1);

      // Only when run-A-real itself completes does B dispatch.
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: new Date(baseNow + 100).toISOString(),
              finished_at: new Date(baseNow + 4_000).toISOString(),
              id: "rs-a-real",
              replied: true,
              revision: 5,
              run_id: "run-A-real",
              status: "completed",
              updated_at: new Date(baseNow + 4_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("atomically preserves active run X tracker on cross-tenant / foreign-owner cold enqueue and never lets a residual older aborted run clear warm tracker X (P1-7)", async () => {
    // Part 1A: Previous tenant owns memory (no mounted slot) -> cold enqueue under new tenant during active run-X.
    const prevTenantScope: LocalQueueScope = {
      accountId: "acct-alice",
      roomId: "room-prev",
      sideChatId: null,
      tenantId: "tenant-old",
    };
    expect(
      enqueueLocalQueueItem(prevTenantScope, { body: "Old tenant" }).ok,
    ).toBe(true);

    const newScopeKey = localQueueStorageKey(SCOPE);
    const activeRunX = makeRunStatus({
      id: "rs-x-cold",
      replied: false,
      run_id: "run-X-cold",
      status: "active",
    });
    const coldOk = enqueueDeferredLocalQueue({
      agentWorking: true,
      capturedAuthEpoch: getLocalQueueAuthEpoch(),
      capturedScopeKey: newScopeKey,
      composition: { body: "New tenant queued", files: [], mentions: [] },
      directAgentId: "actor-sol",
      getLatestScopeKey: () => newScopeKey,
      roomId: SCOPE.roomId,
      runStatuses: [activeRunX],
      scope: SCOPE,
    });
    expect(coldOk).toBe(true);
    expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
      kind: "existing_active_run",
      targetRunId: "run-X-cold",
    });

    const onSendMessage = makeCommittingSendSpy();
    const firstView = render(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[activeRunX]}
        scope={SCOPE}
      />,
    );
    // active -> empty -> late abort -> 0 premature sends!
    firstView.rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).not.toHaveBeenCalled();
    firstView.rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        onSendMessage={onSendMessage}
        runStatuses={[
          makeRunStatus({
            id: "rs-x-cold",
            replied: false,
            run_id: "run-X-cold",
            status: "aborted",
            stop_reason: "error",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    expect(onSendMessage).not.toHaveBeenCalled();

    // Part 1B: Foreign disk owner + cold memory -> cold enqueue during active run-X-disk keeps tracker atomically.
    firstView.unmount();
    clearAllLocalQueuedPrompts();
    window.localStorage.setItem(
      LOCAL_QUEUE_OWNER_KEY,
      JSON.stringify({
        accountId: "acct-foreign",
        schemaVersion: 1,
        tenantId: "tenant-foreign",
      }),
    );
    const activeRunXDisk = makeRunStatus({
      id: "rs-x-disk",
      replied: false,
      run_id: "run-X-disk",
      status: "active",
    });
    expect(
      enqueueDeferredLocalQueue({
        agentWorking: true,
        capturedAuthEpoch: getLocalQueueAuthEpoch(),
        capturedScopeKey: newScopeKey,
        composition: {
          body: "After foreign disk owner",
          files: [],
          mentions: [],
        },
        directAgentId: "actor-sol",
        getLatestScopeKey: () => newScopeKey,
        roomId: SCOPE.roomId,
        runStatuses: [activeRunXDisk],
        scope: SCOPE,
      }),
    ).toBe(true);
    expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
      kind: "existing_active_run",
      targetRunId: "run-X-disk",
    });

    // Part 2: Warm-path tracking run-X-warm with a residual older aborted run -> Resume MUST NOT clear tracker or fire early!
    clearAllLocalQueuedPrompts();
    onSendMessage.mockClear();
    const enqueueRef: { current: LocalQueueEnqueueFn | null } = {
      current: null,
    };
    const activeRunXWarm = makeRunStatus({
      id: "rs-x-warm",
      replied: false,
      run_id: "run-X-warm",
      status: "active",
    });
    const olderAbortedRun = makeRunStatus({
      created_at: "2026-12-23T11:00:00Z",
      finished_at: "2026-12-23T11:00:05Z",
      id: "rs-older-aborted",
      replied: false,
      revision: 2,
      run_id: "run-older-aborted",
      status: "aborted",
      stop_reason: "error",
      updated_at: "2026-12-23T11:00:05Z",
    });

    const warmView = render(
      <LocalQueueBar
        agentWorking
        canCompose
        directAgentId="actor-sol"
        enqueueRef={enqueueRef}
        onSendMessage={onSendMessage}
        runStatuses={[olderAbortedRun, activeRunXWarm]}
        scope={SCOPE}
      />,
    );
    act(() => {
      enqueueRef.current?.({
        body: "Wait for warm run-X",
        files: [],
        mentions: [],
      });
    });
    expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
      kind: "existing_active_run",
      targetRunId: "run-X-warm",
    });

    // Transiently only olderAbortedRun is present -> pauses, but MUST keep tracker for run-X-warm!
    warmView.rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        enqueueRef={enqueueRef}
        onSendMessage={onSendMessage}
        runStatuses={[olderAbortedRun]}
        scope={SCOPE}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      ),
    );
    expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
      kind: "existing_active_run",
      targetRunId: "run-X-warm",
    });

    // Clicking Resume MUST NOT fire early while run-X-warm is still unresolved!
    fireEvent.click(screen.getByTestId("local-queue-resume"));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
      kind: "existing_active_run",
      targetRunId: "run-X-warm",
    });

    // Once run-X-warm itself completes, queued item dispatches cleanly!
    warmView.rerender(
      <LocalQueueBar
        agentWorking={false}
        canCompose
        directAgentId="actor-sol"
        enqueueRef={enqueueRef}
        onSendMessage={onSendMessage}
        runStatuses={[
          olderAbortedRun,
          makeRunStatus({
            id: "rs-x-warm",
            replied: true,
            revision: 3,
            run_id: "run-X-warm",
            status: "completed",
          }),
        ]}
        scope={SCOPE}
      />,
    );
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));
  });

  it("locks active run A before commit receipt so an empty gap at commit time still rejects an earlier 3s-older completed reply (P1-6a)", async () => {
    const baseNow = Date.parse("2026-12-24T02:45:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, { body: "Item A pre-receipt lock" });
      enqueueLocalQueueItem(SCOPE, { body: "Item B waits through gap" });
      resetLocalQueueMemoryForReloadTest();

      let fireCommitA!: (id: string) => void;
      let resolveSendA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        if (composition.body === "Item A pre-receipt lock") {
          return new Promise<void>((resolve) => {
            fireCommitA = (id) => composition.onCommitted?.(id);
            resolveSendA = resolve;
          });
        }
        composition.onCommitted?.("msg-B-after-A");
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(1));

      // t = +200ms: A's active SSE arrives BEFORE commit receipt.
      const runACreatedIso = new Date(baseNow + 200).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-a-prelock",
              replied: false,
              run_id: "run-A-prelock",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // t = +6s: transient empty runStatuses gap.
      currentNow = baseNow + 6_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = +7s: commit receipt for A arrives WHILE runStatuses is empty.
      currentNow = baseNow + 7_000;
      await act(async () => {
        fireCommitA("msg-A-commit-during-gap");
        resolveSendA();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-prelock",
        }),
      );

      // t = +7.5s: older completed reply created 3s BEFORE A appears -> MUST NOT unlock B!
      currentNow = baseNow + 7_500;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: new Date(baseNow - 3_000).toISOString(),
              finished_at: new Date(baseNow - 2_000).toISOString(),
              id: "rs-older-3s",
              replied: true,
              revision: 2,
              run_id: "run-older-3s",
              status: "completed",
              updated_at: new Date(baseNow - 2_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(onSendMessage).toHaveBeenCalledTimes(1);

      // Only when run-A-prelock itself finishes does B dispatch.
      currentNow = baseNow + 9_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(currentNow).toISOString(),
              id: "rs-a-prelock",
              replied: true,
              revision: 3,
              run_id: "run-A-prelock",
              status: "completed",
              updated_at: new Date(currentNow).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("refreshes attempt baseline and start time on Resume retry so a reply completed during pause never unlocks B prematurely (P1-6b)", async () => {
    const baseNow = Date.parse("2026-12-24T02:50:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, { body: "Item A retry" });
      enqueueLocalQueueItem(SCOPE, { body: "Item B after retry" });
      if (!addedA.ok) throw new Error("expected ok");
      const persistentKeyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      const seenKeys: string[] = [];
      let attemptCount = 0;
      const onSendMessage = vi.fn(async (composition: MessageComposition) => {
        sentBodies.push(composition.body);
        seenKeys.push(composition.messageIdempotencyKey ?? "");
        attemptCount += 1;
        // Attempt 1 is rejected locally before reaching the server -> queue pauses.
        if (attemptCount === 1) {
          return false;
        }
        composition.onCommitted?.(`msg-committed-${attemptCount}`);
        return undefined;
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: Attempt 1 rejected -> queue pauses with [A, B].
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() => expect(sentBodies).toEqual(["Item A retry"]));
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // While paused (t = +30s), an unrelated reply finishes in the room.
      currentNow = baseNow + 30_000;
      const pausePeriodRun = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-during-pause",
        replied: true,
        revision: 2,
        run_id: "run-during-pause",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[pausePeriodRun]}
          scope={SCOPE}
        />,
      );

      // t = +60s: user clicks Resume to retry A with the same persistent idempotencyKey.
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A retry", "Item A retry"]),
      );
      expect(seenKeys[0]).toBe(persistentKeyA);
      expect(seenKeys[1]).toBe(persistentKeyA);

      // Next frame with pausePeriodRun still present MUST NOT unlock B!
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[pausePeriodRun]}
          scope={SCOPE}
        />,
      );
      expect(sentBodies).toEqual(["Item A retry", "Item A retry"]);

      // Only once retried A's own new run completes does B dispatch.
      currentNow = baseNow + 62_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            pausePeriodRun,
            makeRunStatus({
              created_at: new Date(baseNow + 60_500).toISOString(),
              finished_at: new Date(baseNow + 62_000).toISOString(),
              id: "rs-retry-a-done",
              replied: true,
              revision: 3,
              run_id: "run-retry-a-done",
              status: "completed",
              updated_at: new Date(baseNow + 62_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A retry",
          "Item A retry",
          "Item B after retry",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never latches an unrelated other-device run U during pause and locks active run A when a delayed key-only outbox receipt arrives (R6 P1-1)", async () => {
    const baseNow = Date.parse("2026-12-24T03:00:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, { body: "Item A net fail" });
      enqueueLocalQueueItem(SCOPE, { body: "Item B waits for retry A" });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectAttempt1!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A net fail") {
          return new Promise<void>((_resolve, reject) => {
            rejectAttempt1 = reject;
          });
        }
        composition.onCommitted?.("msg-B-after-retry-A");
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; t = +1s: network error pauses the queue.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() => expect(sentBodies).toEqual(["Item A net fail"]));

      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectAttempt1(new Error("network connection lost"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA],
      ).toEqual(
        expect.objectContaining({
          observedNewRunId: null,
          observingActiveSend: false,
        }),
      );

      // t = +25s..+30s: another device runs unrelated run U while A is paused -> MUST NOT latch U!
      currentNow = baseNow + 25_000;
      const runUActive = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        id: "rs-other-device-u",
        replied: false,
        run_id: "run-U-other-device",
        status: "active",
        updated_at: new Date(baseNow + 25_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUActive]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.observedNewRunId,
      ).toBeNull();

      currentNow = baseNow + 30_000;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-other-device-u",
        replied: true,
        revision: 2,
        run_id: "run-U-other-device",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // t = +60.2s: outbox visibility retry triggers active run A alongside completed U.
      currentNow = baseNow + 60_200;
      const runAActive = makeRunStatus({
        created_at: new Date(baseNow + 60_200).toISOString(),
        id: "rs-retry-a-live",
        replied: false,
        run_id: "run-A-outbox-retry",
        status: "active",
        updated_at: new Date(baseNow + 60_200).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted, runAActive]}
          scope={SCOPE}
        />,
      );

      // t = +61s: key-only outbox receipt arrives while U is completed and A is active.
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          messageId: "msg-A-outbox-61s",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B waits for retry A",
      ]);
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-outbox-retry",
        }),
      );

      // t = +62s: transient empty runStatuses gap + user clicks Resume -> 0 premature B!
      currentNow = baseNow + 62_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(sentBodies).toEqual(["Item A net fail"]);

      // Even if U reappears before A finishes, B stays held!
      currentNow = baseNow + 65_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );
      expect(sentBodies).toEqual(["Item A net fail"]);

      // t = +70s: A completes -> B dispatches cleanly!
      currentNow = baseNow + 70_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: new Date(baseNow + 60_200).toISOString(),
              finished_at: new Date(baseNow + 70_000).toISOString(),
              id: "rs-retry-a-live",
              replied: true,
              revision: 2,
              run_id: "run-A-outbox-retry",
              status: "completed",
              updated_at: new Date(baseNow + 70_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A net fail",
          "Item B waits for retry A",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves latched observedNewRunId on Resume idempotent replay when A already ran and completed after an uncertain response drop (R6 P1-2)", async () => {
    const baseNow = Date.parse("2026-12-24T03:05:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A idempotent replay",
      });
      enqueueLocalQueueItem(SCOPE, { body: "Item B after idempotent A" });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      const seenKeys: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        seenKeys.push(composition.messageIdempotencyKey ?? "");
        if (composition.body === "Item A idempotent replay") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          // TeamHub idempotent replay returns original message (created at t=0+50ms) without spawning a new run!
          composition.onCommitted?.(
            "msg-A-original-idempotent",
            new Date(baseNow + 50).toISOString(),
          );
          return Promise.resolve();
        }
        composition.onCommitted?.(
          "msg-B-after-idempotent",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A idempotent replay"]),
      );

      // t = +200ms: A's run becomes active while HTTP response is still pending -> latched!
      currentNow = baseNow + 200;
      const runACreatedIso = new Date(currentNow).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-a-idempotent",
              replied: false,
              run_id: "run-A-idempotent",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA],
      ).toEqual(
        expect.objectContaining({
          observedNewRunId: "run-A-idempotent",
          observingActiveSend: true,
        }),
      );

      // t = +1s: HTTP response drops -> queue pauses, observingActiveSend becomes false, observedNewRunId preserved!
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response socket closed"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA],
      ).toEqual(
        expect.objectContaining({
          observedNewRunId: "run-A-idempotent",
          observingActiveSend: false,
        }),
      );

      // t = +9s: run-A-idempotent finishes and replies cleanly while queue is paused.
      currentNow = baseNow + 9_000;
      const runACompleted = makeRunStatus({
        created_at: runACreatedIso,
        finished_at: new Date(currentNow).toISOString(),
        id: "rs-a-idempotent",
        replied: true,
        revision: 2,
        run_id: "run-A-idempotent",
        status: "completed",
        updated_at: new Date(currentNow).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runACompleted]}
          scope={SCOPE}
        />,
      );

      // t = +60s: user clicks Resume -> idempotently replays A with same key -> immediately recognizes run-A-idempotent completed and advances to B (no deadlock)!
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A idempotent replay",
          "Item A idempotent replay",
          "Item B after idempotent A",
        ]),
      );
      expect(seenKeys[0]).toBe(keyA);
      expect(seenKeys[1]).toBe(keyA);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("re-opens observation on outbox visibility retry so A completing before the +61s receipt unlocks B on Resume (R7 P1-1)", async () => {
    const baseNow = Date.parse("2026-12-24T03:25:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A visibility retry fast complete",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B after fast visibility retry",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectAttempt1!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A visibility retry fast complete") {
          return new Promise<void>((_resolve, reject) => {
            rejectAttempt1 = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-after-fast-vis",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; t = +1s: network failure pauses queue with observingActiveSend = false.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A visibility retry fast complete"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectAttempt1(new Error("offline socket drop"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // t = +25s..+30s: unrelated other-device run U runs & completes while paused -> NOT latched.
      currentNow = baseNow + 25_000;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-vis-other-u",
        replied: true,
        revision: 2,
        run_id: "run-U-during-pause",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA],
      ).toEqual(
        expect.objectContaining({
          observedNewRunId: null,
          observingActiveSend: false,
        }),
      );

      // t = +60s: outbox visibility retry starts -> opens observation window and absorbs U into baseline!
      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA],
      ).toEqual(
        expect.objectContaining({
          baselineRunIds: ["run-U-during-pause"],
          observedNewRunId: null,
          observingActiveSend: true,
        }),
      );

      // t = +60.2s: A's run becomes active -> latched immediately!
      currentNow = baseNow + 60_200;
      const runACreatedIso = new Date(currentNow).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-vis-a",
              replied: false,
              run_id: "run-A-vis-fast",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.observedNewRunId,
      ).toBe("run-A-vis-fast");

      // t = +60.8s: A COMPLETES and replies BEFORE the +61s HTTP receipt arrives!
      currentNow = baseNow + 60_800;
      const runACompleted = makeRunStatus({
        created_at: runACreatedIso,
        finished_at: new Date(currentNow).toISOString(),
        id: "rs-vis-a",
        replied: true,
        revision: 2,
        run_id: "run-A-vis-fast",
        status: "completed",
        updated_at: new Date(currentNow).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted, runACompleted]}
          scope={SCOPE}
        />,
      );

      // t = +61s: key-only outbox commit receipt arrives -> inherits run-A-vis-fast, sees completed, clears tracker!
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 60_050).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-vis-61s",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B after fast visibility retry",
      ]);
      await waitFor(() => {
        const runtime = getLocalQueueRuntimeState(SCOPE);
        expect(runtime.trackedDispatchedTurn).toBeNull();
        expect(runtime.pendingCompletionCausalGuard).toEqual(
          expect.objectContaining({
            observedNewRunId: "run-A-vis-fast",
            serverCausalFloorMs: baseNow + 60_050,
          }),
        );
      });

      // t = +62s: user clicks Resume -> B dispatches cleanly (0 deadlock)!
      currentNow = baseNow + 62_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A visibility retry fast complete",
          "Item B after fast visibility retry",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("discards a prior concurrent other-device run U when Resume retry creates message A for the first time at +60.05s (R7 P1-2)", async () => {
    const baseNow = Date.parse("2026-12-24T03:30:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A concurrent U",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B waits for real post-60s A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectAttempt1!: (error: Error) => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A concurrent U") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectAttempt1 = reject;
            });
          }
          // Server FIRST creates message A during the +60s retry (created_at = +60.05s)!
          composition.onCommitted?.(
            "msg-A-created-at-60s",
            new Date(baseNow + 60_050).toISOString(),
          );
          return Promise.resolve();
        }
        composition.onCommitted?.(
          "msg-B-after-real-A",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; t = +200ms: concurrent other-device run U starts and gets latched.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() => expect(sentBodies).toEqual(["Item A concurrent U"]));

      currentNow = baseNow + 200;
      const runUCreatedIso = new Date(currentNow).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runUCreatedIso,
              id: "rs-concurrent-u",
              replied: false,
              run_id: "run-U-concurrent",
              status: "active",
              updated_at: runUCreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.observedNewRunId,
      ).toBe("run-U-concurrent");

      // t = +1s: A's attempt 1 fails BEFORE reaching server -> queue pauses.
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectAttempt1(new Error("request failed before reaching server"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // t = +9s: other-device run U completes.
      currentNow = baseNow + 9_000;
      const runUCompleted = makeRunStatus({
        created_at: runUCreatedIso,
        finished_at: new Date(currentNow).toISOString(),
        id: "rs-concurrent-u",
        replied: true,
        revision: 2,
        run_id: "run-U-concurrent",
        status: "completed",
        updated_at: new Date(currentNow).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // t = +60s: Resume retries A; server creates A for the FIRST time at +60.05s.
      // Only completed U is visible -> MUST NOT use U to release B early!
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A concurrent U",
          "Item A concurrent U",
        ]),
      );

      // Next frame with only U visible -> STILL strictly [A, A], 0 premature B!
      currentNow = baseNow + 61_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );
      expect(sentBodies).toEqual([
        "Item A concurrent U",
        "Item A concurrent U",
      ]);

      // Only once A's own post-+60s run finishes does B dispatch!
      currentNow = baseNow + 64_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: new Date(baseNow + 60_200).toISOString(),
              finished_at: new Date(currentNow).toISOString(),
              id: "rs-real-a-60s",
              replied: true,
              revision: 2,
              run_id: "run-A-real-60s",
              status: "completed",
              updated_at: new Date(currentNow).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A concurrent U",
          "Item A concurrent U",
          "Item B waits for real post-60s A",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves Attempt 1 baseline across visibility retry even when observedNewRunId was null so A appearing at +1.5s during pause is not excluded (R8 P1-3)", async () => {
    const baseNow = Date.parse("2026-12-24T04:00:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A saved before drop",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B waits for paused-arrival A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A saved before drop") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-after-p1-3",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; A is persisted by TeamHub at +50ms, but HTTP response drops at +1s before any SSE arrives.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A saved before drop"]),
      );

      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("HTTP response dropped after server write"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA],
      ).toEqual(
        expect.objectContaining({
          observedNewRunId: null,
          observingActiveSend: false,
        }),
      );

      // t = +1.5s: A's active run FIRST arrives while observingActiveSend === false (not latched!).
      currentNow = baseNow + 1_500;
      const runACreatedIso = new Date(currentNow).toISOString();
      const runAActive = makeRunStatus({
        created_at: runACreatedIso,
        id: "rs-p1-3-a",
        replied: false,
        run_id: "run-A-arrived-paused",
        status: "active",
        updated_at: runACreatedIso,
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAActive]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.observedNewRunId,
      ).toBeNull();

      // t = +60s: real visibility retry starts while run-A-arrived-paused is visible -> MUST retain Attempt 1 baseline!
      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      // t = +61s: server deduplicates idempotencyKey and returns original message A (created_at = +50ms).
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-original-50ms",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B waits for paused-arrival A",
      ]);
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          kind: "dispatched_item",
          observedNewRunId: "run-A-arrived-paused",
        }),
      );

      // t = +62s: Resume while run-A-arrived-paused is still active -> holds B (0 premature sends)!
      currentNow = baseNow + 62_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(sentBodies).toEqual(["Item A saved before drop"]);

      // t = +70s: run-A-arrived-paused finishes -> B dispatches ONCE!
      currentNow = baseNow + 70_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(currentNow).toISOString(),
              id: "rs-p1-3-a",
              replied: true,
              revision: 2,
              run_id: "run-A-arrived-paused",
              status: "completed",
              updated_at: new Date(currentNow).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A saved before drop",
          "Item B waits for paused-arrival A",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("advances [A, A, B] cleanly on a fast 900ms Resume idempotent replay using pure server-vs-server causality (R8 P1-4a)", async () => {
    const baseNow = Date.parse("2026-12-24T04:05:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, { body: "Item A fast 900ms replay" });
      enqueueLocalQueueItem(SCOPE, { body: "Item B after 900ms replay" });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A fast 900ms replay") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          // Server deduplicates and returns original message A (created_at = +50ms) at t = +900ms!
          composition.onCommitted?.(
            "msg-A-50ms",
            new Date(baseNow + 50).toISOString(),
          );
          return Promise.resolve();
        }
        composition.onCommitted?.(
          "msg-B-900ms",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; +200ms: A active; +300ms: drop; +600ms: A completes; +900ms: Resume replay!
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A fast 900ms replay"]),
      );

      currentNow = baseNow + 200;
      const runACreatedIso = new Date(currentNow).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-fast-900-a",
              replied: false,
              run_id: "run-A-fast-900",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 300;
      await act(async () => {
        rejectDrop(new Error("brief drop"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      currentNow = baseNow + 600;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(currentNow).toISOString(),
              id: "rs-fast-900-a",
              replied: true,
              revision: 2,
              run_id: "run-A-fast-900",
              status: "completed",
              updated_at: new Date(currentNow).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // t = +900ms (< 1s after t=0!): pure server causality recognizes +200ms >= +50ms - 100ms -> advances B!
      currentNow = baseNow + 900;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A fast 900ms replay",
          "Item A fast 900ms replay",
          "Item B after 900ms replay",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("discards concurrent other-device run U even when TeamHub server clock trails browser clock by 2 seconds (R8 P1-4b)", async () => {
    const baseBrowserNow = Date.parse("2026-12-24T04:10:00.000Z");
    const serverClockOffsetMs = -2_000; // TeamHub server clock is 2s SLOWER than browser!
    let currentBrowserNow = baseBrowserNow;
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => currentBrowserNow);
    try {
      enqueueLocalQueueItem(SCOPE, { body: "Item A 2s clock skew" });
      enqueueLocalQueueItem(SCOPE, { body: "Item B waits under 2s skew" });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A 2s clock skew") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          // At browser +60.05s, TeamHub (2s slower) FIRST creates message A at server +58.05s!
          composition.onCommitted?.(
            "msg-A-server-58s",
            new Date(
              baseBrowserNow + 60_050 + serverClockOffsetMs,
            ).toISOString(),
          );
          return Promise.resolve();
        }
        composition.onCommitted?.(
          "msg-B-skew",
          new Date(currentBrowserNow + serverClockOffsetMs).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // Browser t = 0: dispatch A; server +200ms: concurrent other-device U starts and gets latched.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() => expect(sentBodies).toEqual(["Item A 2s clock skew"]));

      currentBrowserNow = baseBrowserNow + 200;
      const runUCreatedIso = new Date(baseBrowserNow + 200).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runUCreatedIso,
              id: "rs-skew-u",
              replied: false,
              run_id: "run-U-skew",
              status: "active",
              updated_at: runUCreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // Browser +1s: Attempt 1 fails before reaching server; server +9s: U completes.
      currentBrowserNow = baseBrowserNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("failed before server"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      currentBrowserNow = baseBrowserNow + 9_000;
      const runUCompleted = makeRunStatus({
        created_at: runUCreatedIso,
        finished_at: new Date(baseBrowserNow + 9_000).toISOString(),
        id: "rs-skew-u",
        replied: true,
        revision: 2,
        run_id: "run-U-skew",
        status: "completed",
        updated_at: new Date(baseBrowserNow + 9_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // Browser +60s: Resume creates A for the FIRST time at server +58.05s!
      // Pure server causality sees U (+0.2s) < +57.95s -> MUST discard U and hold B!
      currentBrowserNow = baseBrowserNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A 2s clock skew",
          "Item A 2s clock skew",
        ]),
      );

      currentBrowserNow = baseBrowserNow + 61_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );
      expect(sentBodies).toEqual([
        "Item A 2s clock skew",
        "Item A 2s clock skew",
      ]);

      // Only once A's own server-stamped post-+58.05s run finishes does B dispatch!
      currentBrowserNow = baseBrowserNow + 64_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: new Date(baseBrowserNow + 58_200).toISOString(),
              finished_at: new Date(baseBrowserNow + 62_000).toISOString(),
              id: "rs-skew-a-real",
              replied: true,
              revision: 2,
              run_id: "run-A-skew-real",
              status: "completed",
              updated_at: new Date(baseBrowserNow + 62_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A 2s clock skew",
          "Item A 2s clock skew",
          "Item B waits under 2s skew",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects an 80ms-earlier unrelated run U in visibility retry baseline under strict 0ms server causal floor (R9 P1-1)", async () => {
    const baseNow = Date.parse("2026-12-24T04:15:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A dropped before server (R9 P1-1)",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B waits for strict 0ms floor",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A dropped before server (R9 P1-1)") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-r9-p1-1",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; t = +1s: dropped before reaching TeamHub -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A dropped before server (R9 P1-1)"]),
      );

      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("packet dropped before TeamHub"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // t = +59.970s: other-device U starts (80ms BEFORE A's +60.050s server creation).
      currentNow = baseNow + 59_970;
      const runUCreatedIso = new Date(baseNow + 59_970).toISOString();
      const runUActive = makeRunStatus({
        created_at: runUCreatedIso,
        id: "rs-r9-p1-1-u",
        replied: false,
        run_id: "run-U-80ms-earlier",
        status: "active",
        updated_at: runUCreatedIso,
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUActive]}
          scope={SCOPE}
        />,
      );

      // t = +60.000s: visibility retry starts with run-U-80ms-earlier in baseline.
      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      // t = +60.800s: U completes while TeamHub FIRST created A at +60.050s.
      currentNow = baseNow + 60_800;
      const runUCompleted = makeRunStatus({
        created_at: runUCreatedIso,
        finished_at: new Date(baseNow + 60_800).toISOString(),
        id: "rs-r9-p1-1-u",
        replied: true,
        revision: 2,
        run_id: "run-U-80ms-earlier",
        status: "completed",
        updated_at: new Date(baseNow + 60_800).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // t = +61.000s: receipt arrives with message.created_at = +60.050s -> strict 0ms floor
      // MUST reject U (+59.970s < +60.050s) as NOT a replay and NOT A's run!
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 60_050).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-fresh-60050",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B waits for strict 0ms floor",
      ]);
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          baselineRunIds: ["run-U-80ms-earlier"],
          kind: "dispatched_item",
          observedNewRunId: null,
          serverCausalFloorMs: baseNow + 60_050,
        }),
      );

      // t = +62.000s: user clicks Resume while only completed U is visible -> 0 premature B!
      currentNow = baseNow + 62_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(sentBodies).toEqual(["Item A dropped before server (R9 P1-1)"]);

      // t = +65.000s: A's real post-+60.050s run completes -> B dispatches ONCE!
      currentNow = baseNow + 65_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: new Date(baseNow + 60_200).toISOString(),
              finished_at: new Date(baseNow + 65_000).toISOString(),
              id: "rs-r9-p1-1-a",
              replied: true,
              revision: 2,
              run_id: "run-A-fresh-real",
              status: "completed",
              updated_at: new Date(baseNow + 65_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A dropped before server (R9 P1-1)",
          "Item B waits for strict 0ms floor",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("captures failed A and pauses instead of binding later active U when TeamHub server clock trails browser by 6s (R9 P1-2a)", async () => {
    const baseBrowserNow = Date.parse("2026-12-24T04:20:00.000Z");
    const baseServerNow = baseBrowserNow - 6_000; // TeamHub server clock is 6s slower than browser!
    let currentBrowserNow = baseBrowserNow;
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => currentBrowserNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A 6s skew failed",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must pause on failed A (6s skew)",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let commitA!: (messageId: string, createdAt: string) => void;
      let resolveA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A 6s skew failed") {
          return new Promise<void>((resolve) => {
            commitA = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveA = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentBrowserNow - 6_000).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // Browser t = 0 (Server t = -6s): dispatch A.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A 6s skew failed"]),
      );

      // Browser t = +6s: first snapshot contains BOTH failed A (server +200ms..+3s, i.e. -5.8s browser)
      // and later active U (server +4s, i.e. -2s browser).
      currentBrowserNow = baseBrowserNow + 6_000;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseServerNow + 200).toISOString(),
        failure: { code: "rate_limited" },
        finished_at: new Date(baseServerNow + 3_000).toISOString(),
        id: "rs-r9-p1-2a-a",
        replied: false,
        revision: 2,
        run_id: "run-A-6s-failed",
        status: "aborted",
        updated_at: new Date(baseServerNow + 3_000).toISOString(),
      });
      const runUActive = makeRunStatus({
        created_at: new Date(baseServerNow + 4_000).toISOString(),
        id: "rs-r9-p1-2a-u",
        replied: false,
        run_id: "run-U-6s-active",
        status: "active",
        updated_at: new Date(baseServerNow + 4_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUActive]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.observedRuns,
      ).toEqual([
        {
          createdAtMs: baseServerNow + 200,
          outcome: "failed_or_unconfirmed",
          runId: "run-A-6s-failed",
        },
        {
          createdAtMs: baseServerNow + 4_000,
          outcome: "working",
          runId: "run-U-6s-active",
        },
      ]);

      // Browser t = +7s: commit receipt arrives with server created_at = baseServerNow + 50ms.
      currentBrowserNow = baseBrowserNow + 7_000;
      await act(async () => {
        commitA("msg-A-6s-skew", new Date(baseServerNow + 50).toISOString());
        resolveA();
      });
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );

      // Browser t = +7.5s: later U completes and replies -> queue MUST stay paused with 0 sends of B!
      currentBrowserNow = baseBrowserNow + 7_500;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runAFailed,
            makeRunStatus({
              created_at: new Date(baseServerNow + 4_000).toISOString(),
              finished_at: new Date(baseServerNow + 7_500).toISOString(),
              id: "rs-r9-p1-2a-u",
              replied: true,
              revision: 2,
              run_id: "run-U-6s-active",
              status: "completed",
              updated_at: new Date(baseServerNow + 7_500).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed");
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B must pause on failed A (6s skew)",
      ]);
      expect(sentBodies).toEqual(["Item A 6s skew failed"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("retains pre-receipt observed run A across an empty commit snapshot under 6s server clock skew so later completed U never unlocks B (R9 P1-2b)", async () => {
    const baseBrowserNow = Date.parse("2026-12-24T04:25:00.000Z");
    const baseServerNow = baseBrowserNow - 6_000; // TeamHub server clock is 6s slower than browser!
    let currentBrowserNow = baseBrowserNow;
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => currentBrowserNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A 6s skew empty receipt",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B waits for locked skewed A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let commitA!: (messageId: string, createdAt: string) => void;
      let resolveA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A 6s skew empty receipt") {
          return new Promise<void>((resolve) => {
            commitA = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveA = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-after-skew-lock",
          new Date(currentBrowserNow - 6_000).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // Browser t = 0: dispatch A.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A 6s skew empty receipt"]),
      );

      // Browser t = +500ms: A appears with server created_at = baseServerNow + 200ms (-5.8s relative to browser!).
      currentBrowserNow = baseBrowserNow + 500;
      const runACreatedIso = new Date(baseServerNow + 200).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-r9-p1-2b-a",
              replied: false,
              run_id: "run-A-6s-skew-gap",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.observedNewRunId,
      ).toBe("run-A-6s-skew-gap");

      // Browser t = +1s: runStatuses transiently becomes empty BEFORE commit receipt arrives.
      currentBrowserNow = baseBrowserNow + 1_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // Browser t = +1.5s: commit receipt arrives while snapshot is empty -> MUST stay locked onto run-A-6s-skew-gap!
      currentBrowserNow = baseBrowserNow + 1_500;
      await act(async () => {
        commitA(
          "msg-A-6s-empty-snap",
          new Date(baseServerNow + 50).toISOString(),
        );
        resolveA();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-6s-skew-gap",
          serverCausalFloorMs: baseServerNow + 50,
        }),
      );

      // Browser t = +2.5s: only a later unrelated completed run U arrives -> MUST NOT unlock B!
      currentBrowserNow = baseBrowserNow + 2_500;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseServerNow + 1_000).toISOString(),
        finished_at: new Date(baseServerNow + 2_000).toISOString(),
        id: "rs-r9-p1-2b-u",
        replied: true,
        revision: 2,
        run_id: "run-U-later-unrelated",
        status: "completed",
        updated_at: new Date(baseServerNow + 2_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );
      expect(sentBodies).toEqual(["Item A 6s skew empty receipt"]);

      // Browser t = +5s: run-A-6s-skew-gap returns completed+replied -> B dispatches ONCE!
      currentBrowserNow = baseBrowserNow + 5_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(baseServerNow + 4_500).toISOString(),
              id: "rs-r9-p1-2b-a",
              replied: true,
              revision: 2,
              run_id: "run-A-6s-skew-gap",
              status: "completed",
              updated_at: new Date(baseServerNow + 4_500).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A 6s skew empty receipt",
          "Item B waits for locked skewed A",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("detects terminal failed A in a same-clock first snapshot alongside later active U and pauses without sending B when U succeeds (R9 P1-3)", async () => {
    const baseNow = Date.parse("2026-12-24T04:30:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A same-clock failed",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must pause on same-clock failed A",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let commitA!: (messageId: string, createdAt: string) => void;
      let resolveA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A same-clock failed") {
          return new Promise<void>((resolve) => {
            commitA = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveA = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A. Server persists A at +50ms; A runs +200ms..+3s (fails); U starts +4s (active).
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A same-clock failed"]),
      );

      // t = +6s: first snapshot delivers terminal failed A alongside later active U.
      currentNow = baseNow + 6_000;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r9-p1-3-a",
        replied: false,
        revision: 2,
        run_id: "run-A-same-clock-failed",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      const runUActive = makeRunStatus({
        created_at: new Date(baseNow + 4_000).toISOString(),
        id: "rs-r9-p1-3-u",
        replied: false,
        run_id: "run-U-same-clock-active",
        status: "active",
        updated_at: new Date(baseNow + 4_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUActive]}
          scope={SCOPE}
        />,
      );

      // t = +7s: commit receipt arrives -> earliest causal candidate is failed A -> pauses immediately!
      currentNow = baseNow + 7_000;
      await act(async () => {
        commitA("msg-A-same-clock", new Date(baseNow + 50).toISOString());
        resolveA();
      });
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );

      // t = +7.5s: later U completes and replies -> MUST remain paused with 0 sends of B!
      currentNow = baseNow + 7_500;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runAFailed,
            makeRunStatus({
              created_at: new Date(baseNow + 4_000).toISOString(),
              finished_at: new Date(baseNow + 7_500).toISOString(),
              id: "rs-r9-p1-3-u",
              replied: true,
              revision: 2,
              run_id: "run-U-same-clock-active",
              status: "completed",
              updated_at: new Date(baseNow + 7_500).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed");
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B must pause on same-clock failed A",
      ]);
      expect(sentBodies).toEqual(["Item A same-clock failed"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps saved replay candidate A locked over a later live completed U during a visibility replay gap until A actually finishes (R9 P1-4)", async () => {
    const baseNow = Date.parse("2026-12-24T04:35:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A replay gap saved candidate",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B waits for saved replay A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A replay gap saved candidate") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-r9-p1-4",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; server persists A at +50ms; t = +1s: HTTP response drops -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A replay gap saved candidate"]),
      );

      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after TeamHub write"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // t = +1.5s: A's active run appears during pause.
      currentNow = baseNow + 1_500;
      const runACreatedIso = new Date(baseNow + 1_500).toISOString();
      const runAActive = makeRunStatus({
        created_at: runACreatedIso,
        id: "rs-r9-p1-4-a",
        replied: false,
        run_id: "run-A-replay-gap",
        status: "active",
        updated_at: runACreatedIso,
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAActive]}
          scope={SCOPE}
        />,
      );

      // t = +60s: visibility retry starts -> captures run-A-replay-gap (+1.5s) in retry baselineRuns.
      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      // t = +60.8s: A transiently disappears from live snapshot; only a LATER completed U (+60.2s) is visible!
      currentNow = baseNow + 60_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 60_200).toISOString(),
        finished_at: new Date(baseNow + 60_700).toISOString(),
        id: "rs-r9-p1-4-u",
        replied: true,
        revision: 2,
        run_id: "run-U-live-60s",
        status: "completed",
        updated_at: new Date(baseNow + 60_700).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // t = +61s: original message A receipt (+50ms) arrives -> saved replay candidate A (+1.5s)
      // MUST beat later live U (+60.2s) and stay locked onto run-A-replay-gap!
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-original-replay-gap",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B waits for saved replay A",
      ]);
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          kind: "dispatched_item",
          observedNewRunId: "run-A-replay-gap",
          serverCausalFloorMs: baseNow + 50,
        }),
      );

      // t = +62s: user clicks Resume while only completed U is visible -> MUST hold B (0 premature sends)!
      currentNow = baseNow + 62_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(sentBodies).toEqual(["Item A replay gap saved candidate"]);

      // t = +70s: run-A-replay-gap returns and completes with reply -> B dispatches ONCE!
      currentNow = baseNow + 70_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(baseNow + 70_000).toISOString(),
              id: "rs-r9-p1-4-a",
              replied: true,
              revision: 2,
              run_id: "run-A-replay-gap",
              status: "completed",
              updated_at: new Date(baseNow + 70_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A replay gap saved candidate",
          "Item B waits for saved replay A",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("retains pause-period run A across an early +59.9s gap before +60s visibility retry so later live completed U never unlocks B (R10 P1-1)", async () => {
    const baseNow = Date.parse("2026-12-24T04:40:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A early gap before visibility retry",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B waits for pause-observed A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A early gap before visibility retry") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-r10-p1-1",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; server persists A at +50ms; t = +1s: HTTP response drops -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A early gap before visibility retry",
        ]),
      );

      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after TeamHub persist"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // t = +1.5s: A appears while paused (`observingActiveSend === false`).
      // Must passively record in `pauseObservedRuns` WITHOUT touching `observedNewRunId` (preserving R6 Control 1).
      currentNow = baseNow + 1_500;
      const runACreatedIso = new Date(baseNow + 1_500).toISOString();
      const runAActive = makeRunStatus({
        created_at: runACreatedIso,
        id: "rs-r10-p1-1-a",
        replied: false,
        run_id: "run-A-pause-observed",
        status: "active",
        updated_at: runACreatedIso,
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAActive]}
          scope={SCOPE}
        />,
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.observedNewRunId,
      ).toBeNull();
      expect(
        getLocalQueueRuntimeState(SCOPE).dispatchAttemptsByKey[keyA]
          ?.pauseObservedRuns,
      ).toEqual([
        {
          createdAtMs: baseNow + 1_500,
          outcome: "working",
          runId: "run-A-pause-observed",
        },
      ]);

      // t = +59.9s: empty gap begins 100ms BEFORE the +60s visibility retry starts!
      currentNow = baseNow + 59_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = +60.0s: visibility retry starts while snapshot is empty -> inherits pauseObservedRuns into priorAttempt!
      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      // t = +60.8s: only later completed U (+60.2s) is visible in live snapshot.
      currentNow = baseNow + 60_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 60_200).toISOString(),
        finished_at: new Date(baseNow + 60_700).toISOString(),
        id: "rs-r10-p1-1-u",
        replied: true,
        revision: 2,
        run_id: "run-U-later-60s",
        status: "completed",
        updated_at: new Date(baseNow + 60_700).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // t = +61.0s: original message A receipt (+50ms) arrives -> pause-observed A (+1.5s) proves replay
      // and strictly beats later live U (+60.2s), locking run-A-pause-observed!
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-original-r10",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B waits for pause-observed A",
      ]);
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          kind: "dispatched_item",
          observedNewRunCreatedAtMs: baseNow + 1_500,
          observedNewRunId: "run-A-pause-observed",
          serverCausalFloorMs: baseNow + 50,
        }),
      );

      // t = +62.0s: user clicks Resume while only completed U is visible -> holds B (0 premature sends)!
      currentNow = baseNow + 62_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(sentBodies).toEqual(["Item A early gap before visibility retry"]);

      // t = +70.0s: run-A-pause-observed returns and completes -> B dispatches ONCE!
      currentNow = baseNow + 70_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runUCompleted,
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(baseNow + 70_000).toISOString(),
              id: "rs-r10-p1-1-a",
              replied: true,
              revision: 2,
              run_id: "run-A-pause-observed",
              status: "completed",
              updated_at: new Date(baseNow + 70_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A early gap before visibility retry",
          "Item B waits for pause-observed A",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preempts provisionally locked later active U when post-receipt history backfill delivers earlier failed A and pauses with 0 sends of B (R10 P1-2)", async () => {
    const baseNow = Date.parse("2026-12-24T04:45:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A backfilled failed run",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must pause on backfilled failed A",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let commitA!: (messageId: string, createdAt: string) => void;
      let resolveA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A backfilled failed run") {
          return new Promise<void>((resolve) => {
            commitA = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveA = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; server persists A at +50ms; A runs +200ms..+3s (fails),
      // but live SSE only delivers later active U (+4s) at +6s and +7s!
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A backfilled failed run"]),
      );

      currentNow = baseNow + 6_000;
      const runUActive = makeRunStatus({
        created_at: new Date(baseNow + 4_000).toISOString(),
        id: "rs-r10-p1-2-u",
        replied: false,
        run_id: "run-U-provisional-4s",
        status: "active",
        updated_at: new Date(baseNow + 4_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUActive]}
          scope={SCOPE}
        />,
      );

      // t = +7.0s: commit receipt arrives while only U (+4s) is visible -> provisionally locks U (+4s).
      currentNow = baseNow + 7_000;
      await act(async () => {
        commitA("msg-A-backfill", new Date(baseNow + 50).toISOString());
        resolveA();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunCreatedAtMs: baseNow + 4_000,
          observedNewRunId: "run-U-provisional-4s",
          serverCausalFloorMs: baseNow + 50,
        }),
      );

      // t = +7.25s: history backfill delivers earlier failed A (+200ms..+3s) alongside active U (+4s) ->
      // MUST immediately preempt provisional U and pause queue with `reply_failed`!
      currentNow = baseNow + 7_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r10-p1-2-a",
        replied: false,
        revision: 2,
        run_id: "run-A-backfilled-failed",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUActive]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toBeNull();
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );

      // t = +7.5s: U completes and replies -> queue MUST stay paused with 0 sends of B!
      currentNow = baseNow + 7_500;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runAFailed,
            makeRunStatus({
              created_at: new Date(baseNow + 4_000).toISOString(),
              finished_at: new Date(baseNow + 7_500).toISOString(),
              id: "rs-r10-p1-2-u",
              replied: true,
              revision: 2,
              run_id: "run-U-provisional-4s",
              status: "completed",
              updated_at: new Date(baseNow + 7_500).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed");
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B must pause on backfilled failed A",
      ]);
      expect(sentBodies).toEqual(["Item A backfilled failed run"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves positive completed+replied evidence when live refresh prunes A at +60.9s before receipt, while still holding when A was never observed succeeded (R10 P2)", async () => {
    const baseNow = Date.parse("2026-12-24T04:50:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      // Part 1: exact run A reaches `completed + replied` at +60.8s, gets pruned at +60.9s (empty list),
      // receipt arrives at +61s -> tracker clears cleanly so +62s Resume dispatches B without deadlocking!
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A pruned after verified reply",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B advances after pruned verified A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A pruned after verified reply") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-r10-p2",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const firstView = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; t = +1s: drop before server -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A pruned after verified reply"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("initial send dropped"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // t = +60.0s: visibility retry starts; A persisted at +60.050s; A active at +60.2s.
      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 60_200;
      const runACreatedIso = new Date(baseNow + 60_200).toISOString();
      firstView.rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-r10-p2-a",
              replied: false,
              run_id: "run-A-pruned-succeeded",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // t = +60.8s: A is positively observed as `completed + replied`!
      currentNow = baseNow + 60_800;
      firstView.rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(baseNow + 60_800).toISOString(),
              id: "rs-r10-p2-a",
              replied: true,
              revision: 2,
              run_id: "run-A-pruned-succeeded",
              status: "completed",
              updated_at: new Date(baseNow + 60_800).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // t = +60.9s: TeamHub live refresh prunes completed A -> empty runStatuses!
      currentNow = baseNow + 60_900;
      firstView.rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = +61.0s: receipt arrives (+60.050s) -> verified positive `succeeded` evidence clears tracker!
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 60_050).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-pruned-60050",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B advances after pruned verified A",
      ]);
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toBeNull();
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toEqual(
        expect.objectContaining({
          observedNewRunId: "run-A-pruned-succeeded",
          serverCausalFloorMs: baseNow + 60_050,
        }),
      );

      // t = +62.0s: user clicks Resume -> B dispatches cleanly (0 deadlock)!
      currentNow = baseNow + 62_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A pruned after verified reply",
          "Item B advances after pruned verified A",
        ]),
      );

      firstView.unmount();

      // Part 2 (negative control): if A was ONLY observed `active` (NEVER `completed + replied`)
      // before live refresh went empty at +60.9s, Resume MUST strictly hold B (0 premature sends)!
      clearAllLocalQueuedPrompts();
      const addedA2 = enqueueLocalQueueItem(SCOPE, {
        body: "Item A unconfirmed active before empty refresh",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must hold when A never completed",
      });
      if (!addedA2.ok) throw new Error("expected ok");
      const keyA2 = addedA2.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies2: string[] = [];
      let rejectDrop2!: (error: Error) => void;
      const onSendMessage2 = vi.fn((composition: MessageComposition) => {
        sentBodies2.push(composition.body);
        if (
          composition.body === "Item A unconfirmed active before empty refresh"
        ) {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop2 = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B2-should-hold",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const secondView = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage2}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 100_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies2).toEqual([
          "Item A unconfirmed active before empty refresh",
        ]),
      );
      currentNow = baseNow + 101_000;
      await act(async () => {
        rejectDrop2(new Error("drop 2"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      currentNow = baseNow + 160_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA2,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 160_200;
      const runA2CreatedIso = new Date(baseNow + 160_200).toISOString();
      secondView.rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage2}
          runStatuses={[
            makeRunStatus({
              created_at: runA2CreatedIso,
              id: "rs-r10-p2-a2",
              replied: false,
              run_id: "run-A2-never-completed",
              status: "active",
              updated_at: runA2CreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // Snapshot becomes empty WITHOUT ever observing `completed + replied`!
      currentNow = baseNow + 160_900;
      secondView.rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage2}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 161_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 160_050).toISOString(),
          idempotencyKey: keyA2,
          messageId: "msg-A2-unconfirmed",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A2-never-completed",
        }),
      );

      // Resume MUST hold B (0 premature sends)!
      currentNow = baseNow + 162_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(sentBodies2).toEqual([
        "Item A unconfirmed active before empty refresh",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never lets a pause-only pruned completed U trigger alreadySucceeded auto-release on empty-feed replay receipt, pausing immediately on +61.25s failed A backfill (R11 P1-a)", async () => {
    const baseNow = Date.parse("2026-12-24T05:00:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A pause-pruned U no-edit",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must not release on pause-only U",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let commitAttempt2!: (messageId: string, createdAt: string) => void;
      let resolveAttempt2!: () => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A pause-pruned U no-edit") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          return new Promise<void>((resolve) => {
            commitAttempt2 = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveAttempt2 = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; server persists A at +50ms (A runs +200ms..+3s and FAILS, absent from feed);
      // t = +1s: HTTP response drops -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A pause-pruned U no-edit"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after TeamHub persist"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // t = +25s..+30s: unrelated U runs and completes while paused (passively recorded in pauseObservedRuns).
      currentNow = baseNow + 25_000;
      const runUCreatedIso = new Date(baseNow + 25_000).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runUCreatedIso,
              id: "rs-r11-p1a-u",
              replied: false,
              run_id: "run-U-paused-pruned",
              status: "active",
              updated_at: runUCreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 30_000;
      const runUCompleted = makeRunStatus({
        created_at: runUCreatedIso,
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-r11-p1a-u",
        replied: true,
        revision: 2,
        run_id: "run-U-paused-pruned",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // t = +59.9s: U is pruned from live feed -> empty runStatuses!
      currentNow = baseNow + 59_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = +60.0s: user clicks Resume -> same-key retry of A starts while feed is empty.
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A pause-pruned U no-edit",
          "Item A pause-pruned U no-edit",
        ]),
      );

      // t = +61.0s: original A receipt (+50ms) arrives on empty feed -> MUST NOT treat pause-only U as alreadySucceeded!
      currentNow = baseNow + 61_000;
      await act(async () => {
        commitAttempt2("msg-A-orig-50ms", new Date(baseNow + 50).toISOString());
        resolveAttempt2();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-U-paused-pruned",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      // Strict 0 premature sends of B!
      expect(sentBodies).toEqual([
        "Item A pause-pruned U no-edit",
        "Item A pause-pruned U no-edit",
      ]);

      // t = +61.25s: history backfill delivers [failed A (+200ms), completed U (+25s)] -> immediately pauses reply_failed!
      currentNow = baseNow + 61_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r11-p1a-a",
        replied: false,
        revision: 2,
        run_id: "run-A-hidden-failed",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual([
        "Item A pause-pruned U no-edit",
        "Item A pause-pruned U no-edit",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("pauses with reply_failed and sends 0 B when failed A backfills during edit of B after pause-only pruned U replay receipt (R11 P1-b)", async () => {
    const baseNow = Date.parse("2026-12-24T05:05:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A pause-pruned U edit-B",
      });
      const addedB = enqueueLocalQueueItem(SCOPE, {
        body: "Item B edited during backfill",
      });
      if (!addedB.ok) throw new Error("expected ok");
      const itemBId = addedB.item.id;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let commitAttempt2!: (messageId: string, createdAt: string) => void;
      let resolveAttempt2!: () => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A pause-pruned U edit-B") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          return new Promise<void>((resolve) => {
            commitAttempt2 = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveAttempt2 = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A pause-pruned U edit-B"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // Pause-period U runs +25s..+30s and gets pruned at +59.9s.
      currentNow = baseNow + 30_000;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-r11-p1b-u",
        replied: true,
        revision: 2,
        run_id: "run-U-paused-pruned-edit",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 59_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // +60s Resume starts retry of A; user starts editing B before +61s receipt arrives.
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A pause-pruned U edit-B",
          "Item A pause-pruned U edit-B",
        ]),
      );
      fireEvent.click(screen.getByTestId(`local-queue-edit-${itemBId}`));
      expect(screen.getByTestId("local-queue-edit-cancel")).toBeVisible();

      // +61.0s: original A receipt arrives on empty feed while B is being edited.
      currentNow = baseNow + 61_000;
      await act(async () => {
        commitAttempt2("msg-A-orig-edit", new Date(baseNow + 50).toISOString());
        resolveAttempt2();
      });

      // +61.25s: history backfill delivers [failed A (+200ms), completed U (+25s)] during edit of B!
      currentNow = baseNow + 61_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r11-p1b-a",
        replied: false,
        revision: 2,
        run_id: "run-A-backfill-edit",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted]}
          scope={SCOPE}
        />,
      );

      // +61.5s: user cancels editing B -> MUST remain paused with `reply_failed` and 0 sends of B!
      currentNow = baseNow + 61_500;
      fireEvent.click(screen.getByTestId("local-queue-edit-cancel"));
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual([
        "Item A pause-pruned U edit-B",
        "Item A pause-pruned U edit-B",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps completed_pending_next_dispatch causal guard alive while editing B so backfilled failed A after active-window pruned U pauses with 0 B (R11 P1-c)", async () => {
    const baseNow = Date.parse("2026-12-24T05:10:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A active-pruned U edit-B",
      });
      const addedB = enqueueLocalQueueItem(SCOPE, {
        body: "Item B edited during active-pruned backfill",
      });
      if (!addedB.ok) throw new Error("expected ok");
      const itemBId = addedB.item.id;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let commitA!: (messageId: string, createdAt: string) => void;
      let resolveA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A active-pruned U edit-B") {
          return new Promise<void>((resolve) => {
            commitA = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveA = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; A persisted at +50ms (A runs +200ms..+3s and FAILS, absent from feed).
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A active-pruned U edit-B"]),
      );

      // +6.8s: later unrelated U (+4s) completes during active send window, then pruned at +6.9s!
      currentNow = baseNow + 6_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 4_000).toISOString(),
        finished_at: new Date(baseNow + 6_800).toISOString(),
        id: "rs-r11-p1c-u",
        replied: true,
        revision: 2,
        run_id: "run-U-active-pruned-4s",
        status: "completed",
        updated_at: new Date(baseNow + 6_800).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 6_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // User starts editing B before +7.0s receipt arrives.
      fireEvent.click(screen.getByTestId(`local-queue-edit-${itemBId}`));
      expect(screen.getByTestId("local-queue-edit-cancel")).toBeVisible();

      // +7.0s: commit receipt arrives (+50ms) -> installs orthogonal `pendingCompletionCausalGuard` (keeps causal floor + U timestamp!).
      currentNow = baseNow + 7_000;
      await act(async () => {
        commitA("msg-A-active-pruned", new Date(baseNow + 50).toISOString());
        resolveA();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toBeNull();
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          observedNewRunCreatedAtMs: baseNow + 4_000,
          observedNewRunId: "run-U-active-pruned-4s",
          serverCausalFloorMs: baseNow + 50,
        }),
      );

      // +7.25s: history backfill delivers [failed A (+200ms), completed U (+4s)] while B is being edited!
      currentNow = baseNow + 7_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r11-p1c-a",
        replied: false,
        revision: 2,
        run_id: "run-A-backfill-200ms",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toBeNull();

      // +7.5s: user cancels editing B -> MUST remain paused (`reply_failed`) with 0 sends of B!
      currentNow = baseNow + 7_500;
      fireEvent.click(screen.getByTestId("local-queue-edit-cancel"));
      expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed");
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual(["Item A active-pruned U edit-B"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("tracks retry-baseline replay candidate A reaching completed+replied during active visibility retry before +60.9s pruning so +62s Resume advances B without deadlocking (R11 P2)", async () => {
    const baseNow = Date.parse("2026-12-24T05:15:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      // Part 1: A active from +1.5s into +60s visibility retry baseline -> completes at +60.8s -> pruned at +60.9s ->
      // +61s original receipt (+50ms) -> +62s Resume dispatches B cleanly!
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A replay candidate pruned after active completion",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B advances after pruned replay candidate A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (
          composition.body ===
          "Item A replay candidate pruned after active completion"
        ) {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-r11-p2",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const firstView = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; +50ms persisted; +1s response drops -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A replay candidate pruned after active completion",
        ]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after persist"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // +1.5s: A appears active and stays visible until +60s visibility retry starts (so A enters retryBaselineRunIds!).
      currentNow = baseNow + 1_500;
      const runACreatedIso = new Date(baseNow + 1_500).toISOString();
      const runAActive = makeRunStatus({
        created_at: runACreatedIso,
        id: "rs-r11-p2-a",
        replied: false,
        run_id: "run-A-replay-baseline",
        status: "active",
        updated_at: runACreatedIso,
      });
      firstView.rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAActive]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      // +60.8s: while visibility retry is actively in flight, A reaches `completed + replied`!
      currentNow = baseNow + 60_800;
      firstView.rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              finished_at: new Date(baseNow + 60_800).toISOString(),
              id: "rs-r11-p2-a",
              replied: true,
              revision: 2,
              run_id: "run-A-replay-baseline",
              status: "completed",
              updated_at: new Date(baseNow + 60_800).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // +60.9s: TeamHub live refresh prunes completed A -> empty runStatuses!
      currentNow = baseNow + 60_900;
      firstView.rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // +61.0s: original A receipt (+50ms) arrives -> hits active-window verified completion!
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-r11-p2-orig",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B advances after pruned replay candidate A",
      ]);
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toBeNull();
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          observedNewRunId: "run-A-replay-baseline",
          serverCausalFloorMs: baseNow + 50,
        }),
      );

      // +62.0s: user clicks Resume -> B dispatches cleanly (0 deadlock)!
      currentNow = baseNow + 62_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A replay candidate pruned after active completion",
          "Item B advances after pruned replay candidate A",
        ]),
      );

      firstView.unmount();

      // Part 2 (negative control): if retry-baseline A stays ONLY `active` before +60.9s pruning,
      // +62s Resume MUST strictly hold B (0 premature sends)!
      clearAllLocalQueuedPrompts();
      const addedA2 = enqueueLocalQueueItem(SCOPE, {
        body: "Item A replay baseline still active before prune",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must hold on active-only pruned replay A",
      });
      if (!addedA2.ok) throw new Error("expected ok");
      const keyA2 = addedA2.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies2: string[] = [];
      let rejectDrop2!: (error: Error) => void;
      const onSendMessage2 = vi.fn((composition: MessageComposition) => {
        sentBodies2.push(composition.body);
        if (
          composition.body ===
          "Item A replay baseline still active before prune"
        ) {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop2 = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B2-should-hold",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const secondView = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage2}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 100_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies2).toEqual([
          "Item A replay baseline still active before prune",
        ]),
      );
      currentNow = baseNow + 101_000;
      await act(async () => {
        rejectDrop2(new Error("drop 2"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      currentNow = baseNow + 101_500;
      const runA2CreatedIso = new Date(baseNow + 101_500).toISOString();
      secondView.rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage2}
          runStatuses={[
            makeRunStatus({
              created_at: runA2CreatedIso,
              id: "rs-r11-p2-a2",
              replied: false,
              run_id: "run-A2-replay-still-active",
              status: "active",
              updated_at: runA2CreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 160_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA2,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      // Pruned at +160.9s WITHOUT ever reaching `completed + replied`!
      currentNow = baseNow + 160_900;
      secondView.rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage2}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 161_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 100_050).toISOString(),
          idempotencyKey: keyA2,
          messageId: "msg-A2-r11-p2-orig",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          kind: "dispatched_item",
          observedNewRunId: "run-A2-replay-still-active",
          serverCausalFloorMs: baseNow + 100_050,
        }),
      );

      currentNow = baseNow + 162_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(sentBodies2).toEqual([
        "Item A replay baseline still active before prune",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never promotes an already-completed retry-baseline U pruned at +60.1s to observedDuringActiveSend so empty-feed replay receipt holds B and pauses on +61.25s failed A backfill (R12 P1-1)", async () => {
    const baseNow = Date.parse("2026-12-24T05:20:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A pre-retry completed U pruned at +60.1s",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must hold on +60.1s pruned baseline U",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let commitAttempt2!: (messageId: string, createdAt: string) => void;
      let resolveAttempt2!: () => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (
          composition.body === "Item A pre-retry completed U pruned at +60.1s"
        ) {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          return new Promise<void>((resolve) => {
            commitAttempt2 = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveAttempt2 = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; server persists A at +50ms (A runs +200ms..+3s and FAILS, absent from feed);
      // t = +1s: HTTP response drops -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A pre-retry completed U pruned at +60.1s",
        ]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after persist"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // +25s..+30s: unrelated U completes during pause and REMAINS in feed past +60s!
      currentNow = baseNow + 30_000;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-r12-p1-1-u",
        replied: true,
        revision: 2,
        run_id: "run-U-already-done-at-30s",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // +60.0s: Resume starts same-key retry while already-completed U is in retry baseline!
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A pre-retry completed U pruned at +60.1s",
          "Item A pre-retry completed U pruned at +60.1s",
        ]),
      );

      // +60.05s: active retry window renders with unchanged already-completed U -> MUST NOT promote to observedDuringActiveSend!
      currentNow = baseNow + 60_050;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // +60.1s: U is pruned from live feed -> empty runStatuses!
      currentNow = baseNow + 60_100;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // +61.0s: original A receipt (+50ms) arrives on empty feed -> MUST NOT treat pre-retry U as alreadySucceeded!
      currentNow = baseNow + 61_000;
      await act(async () => {
        commitAttempt2("msg-A-orig-r12", new Date(baseNow + 50).toISOString());
        resolveAttempt2();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-U-already-done-at-30s",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toBeNull();
      // Strict 0 premature sends of B!
      expect(sentBodies).toEqual([
        "Item A pre-retry completed U pruned at +60.1s",
        "Item A pre-retry completed U pruned at +60.1s",
      ]);

      // +61.25s: history backfill delivers [failed A (+200ms), completed U (+25s)] -> immediately pauses reply_failed!
      currentNow = baseNow + 61_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r12-p1-1-a",
        replied: false,
        revision: 2,
        run_id: "run-A-failed-200ms",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual([
        "Item A pre-retry completed U pruned at +60.1s",
        "Item A pre-retry completed U pruned at +60.1s",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("re-reads live pauseReason synchronously in auto-dispatch when [failed A, completed U, completed V] arrive in the same React commit (R12 P1-2)", async () => {
    const baseNow = Date.parse("2026-12-24T05:25:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A same-commit race",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B blocked by same-commit pause re-read",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let commitA!: (messageId: string, createdAt: string) => void;
      let resolveA!: () => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A same-commit race") {
          return new Promise<void>((resolve) => {
            commitA = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveA = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; A persisted at +50ms (A runs +200ms..+3s and FAILS, absent from feed).
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A same-commit race"]),
      );

      // +6.8s: unrelated U (+4s) completes during active send; +6.9s: U is pruned while later run V (+6.85s) is active!
      currentNow = baseNow + 6_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 4_000).toISOString(),
        finished_at: new Date(baseNow + 6_800).toISOString(),
        id: "rs-r12-p1-2-u",
        replied: true,
        revision: 2,
        run_id: "run-U-pruned-4s",
        status: "completed",
        updated_at: new Date(baseNow + 6_800).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 6_900;
      const runVActive = makeRunStatus({
        created_at: new Date(baseNow + 6_850).toISOString(),
        id: "rs-r12-p1-2-v",
        replied: false,
        run_id: "run-V-blocking-B",
        status: "active",
        updated_at: new Date(baseNow + 6_850).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runVActive]}
          scope={SCOPE}
        />,
      );

      // +7.0s: commit receipt arrives (+50ms) -> installs orthogonal `pendingCompletionCausalGuard` while V holds B!
      currentNow = baseNow + 7_000;
      await act(async () => {
        commitA("msg-A-same-commit", new Date(baseNow + 50).toISOString());
        resolveA();
      });
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          observedNewRunCreatedAtMs: baseNow + 4_000,
          observedNewRunId: "run-U-pruned-4s",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      expect(sentBodies).toEqual(["Item A same-commit race"]);

      // +7.25s: SINGLE React commit delivers [failed A (+200ms), completed U (+4s), completed V (+6.85s)] with agentWorking=false!
      // Effect 1 pauses `reply_failed`; Effect 2 (auto-dispatch) MUST synchronously re-read live pauseReason and send 0 B!
      currentNow = baseNow + 7_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r12-p1-2-a",
        replied: false,
        revision: 2,
        run_id: "run-A-backfilled-same-frame",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      const runVCompleted = makeRunStatus({
        created_at: new Date(baseNow + 6_850).toISOString(),
        finished_at: new Date(baseNow + 7_250).toISOString(),
        id: "rs-r12-p1-2-v",
        replied: true,
        revision: 2,
        run_id: "run-V-blocking-B",
        status: "completed",
        updated_at: new Date(baseNow + 7_250).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted, runVCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual(["Item A same-commit race"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves orthogonal pendingCompletionCausalGuard across Resume during active run V so +62.25s failed A backfill pauses before +64s V finishes (R12 P1-3)", async () => {
    const baseNow = Date.parse("2026-12-24T05:30:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A orthogonal guard across Resume during V",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B protected across active V Resume",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (
          composition.body === "Item A orthogonal guard across Resume during V"
        ) {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; A persisted at +50ms (fails +200ms..+3s, absent); +1s drop -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A orthogonal guard across Resume during V",
        ]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // +60.0s: visibility retry starts; +60.2s..+60.8s: unrelated U runs & completes during active retry window; +60.9s: U pruned!
      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 60_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 60_200).toISOString(),
        finished_at: new Date(baseNow + 60_800).toISOString(),
        id: "rs-r12-p1-3-u",
        replied: true,
        revision: 2,
        run_id: "run-U-retry-pruned",
        status: "completed",
        updated_at: new Date(baseNow + 60_800).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 60_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // +61.0s: original A receipt (+50ms) arrives -> installs orthogonal `pendingCompletionCausalGuard`!
      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-orig-r12-p1-3",
          roomId: SCOPE.roomId,
        });
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toBeNull();
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toEqual(
        expect.objectContaining({
          baselineRunIds: [],
          observedNewRunCreatedAtMs: baseNow + 60_200,
          observedNewRunId: "run-U-retry-pruned",
          serverCausalFloorMs: baseNow + 50,
        }),
      );

      // +62.0s: another concurrent run V (+61.5s) is active -> user clicks Resume!
      // Resume installs `existing_active_run(V)` WITHOUT overwriting `pendingCompletionCausalGuard`!
      currentNow = baseNow + 62_000;
      const runVActive = makeRunStatus({
        created_at: new Date(baseNow + 61_500).toISOString(),
        id: "rs-r12-p1-3-v",
        replied: false,
        run_id: "run-V-concurrent-active",
        status: "active",
        updated_at: new Date(baseNow + 61_500).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runVActive]}
          scope={SCOPE}
        />,
      );
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
        kind: "existing_active_run",
        targetRunId: "run-V-concurrent-active",
      });
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toEqual(
        expect.objectContaining({
          observedNewRunId: "run-U-retry-pruned",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      expect(sentBodies).toEqual([
        "Item A orthogonal guard across Resume during V",
      ]);

      // +62.25s: history backfill delivers [failed A (+200ms), completed U (+60.2s), active V (+61.5s)] ->
      // orthogonal `pendingCompletionCausalGuard` immediately pauses queue (`reply_failed`)!
      currentNow = baseNow + 62_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r12-p1-3-a",
        replied: false,
        revision: 2,
        run_id: "run-A-backfill-during-V",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted, runVActive]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toBeNull();
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );

      // +64.0s: V completes and replies -> queue MUST stay paused (`reply_failed`) with 0 sends of B!
      currentNow = baseNow + 64_000;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            runAFailed,
            runUCompleted,
            makeRunStatus({
              created_at: new Date(baseNow + 61_500).toISOString(),
              finished_at: new Date(baseNow + 64_000).toISOString(),
              id: "rs-r12-p1-3-v",
              replied: true,
              revision: 2,
              run_id: "run-V-concurrent-active",
              status: "completed",
              updated_at: new Date(baseNow + 64_000).toISOString(),
            }),
          ]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed");
      expect(getLocalQueueSnapshot(SCOPE).items.map((i) => i.body)).toEqual([
        "Item B protected across active V Resume",
      ]);
      expect(sentBodies).toEqual([
        "Item A orthogonal guard across Resume during V",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never promotes pause-only completed U across a +59.9s/+60.1s double-gap even when unchanged U reappears in attempt.observedRuns at +60.05s (R13 P1-1a double-gap)", async () => {
    const baseNow = Date.parse("2026-12-24T06:00:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A R13 double-gap U",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must hold across double-gap U",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let commitAttempt2!: (messageId: string, createdAt: string) => void;
      let resolveAttempt2!: () => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A R13 double-gap U") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          return new Promise<void>((resolve) => {
            commitAttempt2 = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveAttempt2 = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A (server persists at +50ms; A runs +200ms..+3s and FAILS, absent from feed).
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A R13 double-gap U"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after persist"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // +30s: unrelated U completes during pause (`!observingActiveSend`).
      currentNow = baseNow + 30_000;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-r13-p1-1a-u",
        replied: true,
        revision: 2,
        run_id: "run-U-double-gap-30s",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // +59.9s: empty gap before retry starts so U is NOT in retry baseline!
      currentNow = baseNow + 59_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // +60.0s: Resume starts same-key retry on empty feed.
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A R13 double-gap U",
          "Item A R13 double-gap U",
        ]),
      );

      // +60.05s: unchanged completed U reappears into `attempt.observedRuns` -> MUST NOT gain observedDuringActiveSend!
      currentNow = baseNow + 60_050;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // +60.1s: U pruned again -> empty feed!
      currentNow = baseNow + 60_100;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // +61.0s: original receipt (+50ms) arrives on empty feed -> MUST NOT treat U as alreadySucceeded; 0 sends of B!
      currentNow = baseNow + 61_000;
      await act(async () => {
        commitAttempt2(
          "msg-A-orig-r13-1a",
          new Date(baseNow + 50).toISOString(),
        );
        resolveAttempt2();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-U-double-gap-30s",
          serverCausalFloorMs: baseNow + 50,
          unverifiedPauseCompletion: true,
        }),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toBeNull();
      expect(sentBodies).toEqual([
        "Item A R13 double-gap U",
        "Item A R13 double-gap U",
      ]);

      // +61.25s: failed A (+200ms) backfills alongside U -> immediately pauses reply_failed with 0 sends of B!
      currentNow = baseNow + 61_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r13-p1-1a-a",
        replied: false,
        revision: 2,
        run_id: "run-A-failed-r13-1a",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual([
        "Item A R13 double-gap U",
        "Item A R13 double-gap U",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never promotes pause-only completed U when U remains visible in live runStatuses through +61s original receipt (R13 P1-1b still-visible)", async () => {
    const baseNow = Date.parse("2026-12-24T06:05:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A R13 still-visible U",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must hold on still-visible pause U",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let commitAttempt2!: (messageId: string, createdAt: string) => void;
      let resolveAttempt2!: () => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A R13 still-visible U") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          return new Promise<void>((resolve) => {
            commitAttempt2 = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveAttempt2 = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A R13 still-visible U"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after persist"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // +30s: unrelated U completes during pause (`!observingActiveSend`).
      currentNow = baseNow + 30_000;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 25_000).toISOString(),
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-r13-p1-1b-u",
        replied: true,
        revision: 2,
        run_id: "run-U-still-visible-30s",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // +59.9s: brief empty gap -> +60.0s same-key retry -> +60.05s U reappears and STAYS VISIBLE through +61s receipt!
      currentNow = baseNow + 59_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A R13 still-visible U",
          "Item A R13 still-visible U",
        ]),
      );

      currentNow = baseNow + 60_050;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      // +61.0s: original receipt (+50ms) arrives while U is STILL visible in live runStatuses!
      // MUST NOT stamp live U as observedDuringActiveSend nor release trackedTurn on still-visible U -> 0 sends of B!
      currentNow = baseNow + 61_000;
      await act(async () => {
        commitAttempt2(
          "msg-A-orig-r13-1b",
          new Date(baseNow + 50).toISOString(),
        );
        resolveAttempt2();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-U-still-visible-30s",
          serverCausalFloorMs: baseNow + 50,
          unverifiedPauseCompletion: true,
        }),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toBeNull();
      expect(sentBodies).toEqual([
        "Item A R13 still-visible U",
        "Item A R13 still-visible U",
      ]);

      // Extra render with U still visible before backfill MUST keep holding B.
      currentNow = baseNow + 61_100;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );
      expect(sentBodies).toEqual([
        "Item A R13 still-visible U",
        "Item A R13 still-visible U",
      ]);

      // +61.25s: failed A (+200ms) backfills alongside U -> immediately pauses reply_failed with 0 sends of B!
      currentNow = baseNow + 61_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r13-p1-1b-a",
        replied: false,
        revision: 2,
        run_id: "run-A-failed-r13-1b",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual([
        "Item A R13 still-visible U",
        "Item A R13 still-visible U",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("uses CAS when existing_active_run(V) completes so same-commit handoff to dispatched_item(A) is never wiped (R13 P1-2a active-no-gap)", async () => {
    const baseNow = Date.parse("2026-12-24T06:10:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A R13 CAS active-no-gap",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B blocked by CAS handoff active-no-gap",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A R13 CAS active-no-gap") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // Reach R12 P1-3 state through +62s Resume during active V.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A R13 CAS active-no-gap"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 60_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 60_200).toISOString(),
        finished_at: new Date(baseNow + 60_800).toISOString(),
        id: "rs-r13-p1-2a-u",
        replied: true,
        revision: 2,
        run_id: "run-U-r13-2a",
        status: "completed",
        updated_at: new Date(baseNow + 60_800).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 60_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-orig-r13-2a",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 62_000;
      const runVActive = makeRunStatus({
        created_at: new Date(baseNow + 61_500).toISOString(),
        id: "rs-r13-p1-2a-v",
        replied: false,
        run_id: "run-V-r13-2a",
        status: "active",
        updated_at: new Date(baseNow + 61_500).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runVActive]}
          scope={SCOPE}
        />,
      );
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual({
        kind: "existing_active_run",
        targetRunId: "run-V-r13-2a",
      });

      // +64.0s: SINGLE React commit delivers [active A, completed U, completed V]!
      // `pendingCompletionCausalGuard` hands ownership to `dispatched_item(A)`;
      // stale `existing_active_run(V)` effect MUST NOT wipe `dispatched_item(A)`!
      currentNow = baseNow + 64_000;
      const runAActive = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        id: "rs-r13-p1-2a-a",
        replied: false,
        run_id: "run-A-r13-2a",
        status: "active",
        updated_at: new Date(baseNow + 64_000).toISOString(),
      });
      const runVCompleted = makeRunStatus({
        created_at: new Date(baseNow + 61_500).toISOString(),
        finished_at: new Date(baseNow + 64_000).toISOString(),
        id: "rs-r13-p1-2a-v",
        replied: true,
        revision: 2,
        run_id: "run-V-r13-2a",
        status: "completed",
        updated_at: new Date(baseNow + 64_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAActive, runUCompleted, runVCompleted]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-r13-2a",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      expect(
        getLocalQueueRuntimeState(SCOPE).pendingCompletionCausalGuard,
      ).toBeNull();
      expect(sentBodies).toEqual(["Item A R13 CAS active-no-gap"]);

      // +64.25s: A fails -> immediately pauses reply_failed with 0 sends of B!
      currentNow = baseNow + 64_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 64_250).toISOString(),
        id: "rs-r13-p1-2a-a",
        replied: false,
        revision: 2,
        run_id: "run-A-r13-2a",
        status: "aborted",
        updated_at: new Date(baseNow + 64_250).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted, runVCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual(["Item A R13 CAS active-no-gap"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps dispatched_item(A) across a +64.1s empty gap after same-commit [active A, completed U, completed V] handoff (R13 P1-2b same-frame-active + empty gap)", async () => {
    const baseNow = Date.parse("2026-12-24T06:15:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A R13 CAS same-frame-active gap",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B blocked across +64.1s empty gap",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A R13 CAS same-frame-active gap") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A R13 CAS same-frame-active gap"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 60_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 60_200).toISOString(),
        finished_at: new Date(baseNow + 60_800).toISOString(),
        id: "rs-r13-p1-2b-u",
        replied: true,
        revision: 2,
        run_id: "run-U-r13-2b",
        status: "completed",
        updated_at: new Date(baseNow + 60_800).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 60_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-orig-r13-2b",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 62_000;
      const runVActive = makeRunStatus({
        created_at: new Date(baseNow + 61_500).toISOString(),
        id: "rs-r13-p1-2b-v",
        replied: false,
        run_id: "run-V-r13-2b",
        status: "active",
        updated_at: new Date(baseNow + 61_500).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runVActive]}
          scope={SCOPE}
        />,
      );
      fireEvent.click(screen.getByTestId("local-queue-resume"));

      // +64.0s: [active A, completed U, completed V] -> hands off cleanly to `dispatched_item(A)`.
      currentNow = baseNow + 64_000;
      const runAActive = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        id: "rs-r13-p1-2b-a",
        replied: false,
        run_id: "run-A-r13-2b",
        status: "active",
        updated_at: new Date(baseNow + 64_000).toISOString(),
      });
      const runVCompleted = makeRunStatus({
        created_at: new Date(baseNow + 61_500).toISOString(),
        finished_at: new Date(baseNow + 64_000).toISOString(),
        id: "rs-r13-p1-2b-v",
        replied: true,
        revision: 2,
        run_id: "run-V-r13-2b",
        status: "completed",
        updated_at: new Date(baseNow + 64_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAActive, runUCompleted, runVCompleted]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-r13-2b",
          serverCausalFloorMs: baseNow + 50,
        }),
      );

      // +64.1s: empty snapshot -> MUST remain held on `dispatched_item(A)` with 0 sends of B!
      currentNow = baseNow + 64_100;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-r13-2b",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      expect(sentBodies).toEqual(["Item A R13 CAS same-frame-active gap"]);

      // +64.25s: failed A arrives -> pauses reply_failed with 0 sends of B!
      currentNow = baseNow + 64_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 64_250).toISOString(),
        id: "rs-r13-p1-2b-a",
        replied: false,
        revision: 2,
        run_id: "run-A-r13-2b",
        status: "aborted",
        updated_at: new Date(baseNow + 64_250).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted, runVCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual(["Item A R13 CAS same-frame-active gap"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("holds dispatched_item(A) when same-commit handoff delivers active(replied=true) A alongside completed U and completed V (R13 P1-2c active-replied)", async () => {
    const baseNow = Date.parse("2026-12-24T06:20:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      const addedA = enqueueLocalQueueItem(SCOPE, {
        body: "Item A R13 CAS active-replied",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B blocked on active-replied A",
      });
      if (!addedA.ok) throw new Error("expected ok");
      const keyA = addedA.item.idempotencyKey;
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A R13 CAS active-replied") {
          return new Promise<void>((_resolve, reject) => {
            rejectDrop = reject;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A R13 CAS active-replied"]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      currentNow = baseNow + 60_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          idempotencyKey: keyA,
          kind: "retry_started",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 60_800;
      const runUCompleted = makeRunStatus({
        created_at: new Date(baseNow + 60_200).toISOString(),
        finished_at: new Date(baseNow + 60_800).toISOString(),
        id: "rs-r13-p1-2c-u",
        replied: true,
        revision: 2,
        run_id: "run-U-r13-2c",
        status: "completed",
        updated_at: new Date(baseNow + 60_800).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompleted]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 60_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 61_000;
      act(() => {
        notifyCommittedIdempotencyKey({
          createdAt: new Date(baseNow + 50).toISOString(),
          idempotencyKey: keyA,
          messageId: "msg-A-orig-r13-2c",
          roomId: SCOPE.roomId,
        });
      });

      currentNow = baseNow + 62_000;
      const runVActive = makeRunStatus({
        created_at: new Date(baseNow + 61_500).toISOString(),
        id: "rs-r13-p1-2c-v",
        replied: false,
        run_id: "run-V-r13-2c",
        status: "active",
        updated_at: new Date(baseNow + 61_500).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runVActive]}
          scope={SCOPE}
        />,
      );
      fireEvent.click(screen.getByTestId("local-queue-resume"));

      // +64.0s: [active(replied=true) A, completed U, completed V] ->
      // CAS preserves `dispatched_item(A)` AND strict `status === "completed" && replied === true`
      // allowlist NEVER treats `active` + `replied=true` as completed!
      currentNow = baseNow + 64_000;
      const runAActiveReplied = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        id: "rs-r13-p1-2c-a",
        replied: true,
        run_id: "run-A-r13-2c",
        status: "active",
        updated_at: new Date(baseNow + 64_000).toISOString(),
      });
      const runVCompleted = makeRunStatus({
        created_at: new Date(baseNow + 61_500).toISOString(),
        finished_at: new Date(baseNow + 64_000).toISOString(),
        id: "rs-r13-p1-2c-v",
        replied: true,
        revision: 2,
        run_id: "run-V-r13-2c",
        status: "completed",
        updated_at: new Date(baseNow + 64_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAActiveReplied, runUCompleted, runVCompleted]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-r13-2c",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      expect(sentBodies).toEqual(["Item A R13 CAS active-replied"]);

      // +64.25s: A aborts with failure -> pauses reply_failed with 0 sends of B!
      currentNow = baseNow + 64_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 64_250).toISOString(),
        id: "rs-r13-p1-2c-a",
        replied: true,
        revision: 2,
        run_id: "run-A-r13-2c",
        status: "aborted",
        updated_at: new Date(baseNow + 64_250).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompleted, runVCompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual(["Item A R13 CAS active-replied"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("keeps unverifiedPauseCompletion monotonically sticky on the same observedNewRunId across a stale rev 1 active flash and rev 2 completed replay until failed A arrives (R14 P1)", async () => {
    const baseNow = Date.parse("2026-12-24T07:00:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A R14 sticky unverifiedPauseCompletion",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B must hold across stale rev 1 U flash",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let commitAttempt2!: (messageId: string, createdAt: string) => void;
      let resolveAttempt2!: () => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (
          composition.body === "Item A R14 sticky unverifiedPauseCompletion"
        ) {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          return new Promise<void>((resolve) => {
            commitAttempt2 = (id, createdAt) =>
              composition.onCommitted?.(id, createdAt);
            resolveAttempt2 = resolve;
          });
        }
        composition.onCommitted?.(
          "msg-B-should-not-send",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; server persists A at +50ms (A runs +200ms..+3s and FAILS, absent from feed); +1s drop -> paused.
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A R14 sticky unverifiedPauseCompletion",
        ]),
      );
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response dropped after persist"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // +25s: unrelated U active rev 1 during pause; +30s: shadowed by completed rev 2 through +61s receipt!
      currentNow = baseNow + 25_000;
      const runUCreatedIso = new Date(baseNow + 25_000).toISOString();
      const runUActiveRev1 = makeRunStatus({
        created_at: runUCreatedIso,
        id: "rs-r14-p1-u",
        replied: false,
        revision: 1,
        run_id: "run-U-r14-sticky",
        status: "active",
        updated_at: runUCreatedIso,
      });
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUActiveRev1]}
          scope={SCOPE}
        />,
      );

      currentNow = baseNow + 30_000;
      const runUCompletedRev2 = makeRunStatus({
        created_at: runUCreatedIso,
        finished_at: new Date(baseNow + 30_000).toISOString(),
        id: "rs-r14-p1-u",
        replied: true,
        revision: 2,
        run_id: "run-U-r14-sticky",
        status: "completed",
        updated_at: new Date(baseNow + 30_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompletedRev2]}
          scope={SCOPE}
        />,
      );

      // +60.0s: Resume starts same-key retry while U rev 2 remains visible; +61.0s: original receipt (+50ms) arrives!
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A R14 sticky unverifiedPauseCompletion",
          "Item A R14 sticky unverifiedPauseCompletion",
        ]),
      );

      currentNow = baseNow + 61_000;
      await act(async () => {
        commitAttempt2(
          "msg-A-orig-r14-p1",
          new Date(baseNow + 50).toISOString(),
        );
        resolveAttempt2();
      });
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-U-r14-sticky",
          serverCausalFloorMs: baseNow + 50,
          unverifiedPauseCompletion: true,
        }),
      );
      expect(sentBodies).toEqual([
        "Item A R14 sticky unverifiedPauseCompletion",
        "Item A R14 sticky unverifiedPauseCompletion",
      ]);

      // +61.05s: query-key flip briefly exposes stale live U active rev 1 -> MUST keep `unverifiedPauseCompletion: true`!
      currentNow = baseNow + 61_050;
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUActiveRev1]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-U-r14-sticky",
          serverCausalFloorMs: baseNow + 50,
          unverifiedPauseCompletion: true,
        }),
      );
      expect(sentBodies).toEqual([
        "Item A R14 sticky unverifiedPauseCompletion",
        "Item A R14 sticky unverifiedPauseCompletion",
      ]);

      // +61.1s: SSE delivers same U completed rev 2 again -> MUST remain held with `unverifiedPauseCompletion: true` and 0 B!
      currentNow = baseNow + 61_100;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runUCompletedRev2]}
          scope={SCOPE}
        />,
      );
      expect(getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-U-r14-sticky",
          serverCausalFloorMs: baseNow + 50,
          unverifiedPauseCompletion: true,
        }),
      );
      expect(sentBodies).toEqual([
        "Item A R14 sticky unverifiedPauseCompletion",
        "Item A R14 sticky unverifiedPauseCompletion",
      ]);

      // +61.25s: failed A (+200ms) backfills alongside U -> immediately pauses `reply_failed` with 0 sends of B!
      currentNow = baseNow + 61_250;
      const runAFailed = makeRunStatus({
        created_at: new Date(baseNow + 200).toISOString(),
        failure: { code: "model_unavailable" },
        finished_at: new Date(baseNow + 3_000).toISOString(),
        id: "rs-r14-p1-a",
        replied: false,
        revision: 2,
        run_id: "run-A-failed-r14-p1",
        status: "aborted",
        updated_at: new Date(baseNow + 3_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runAFailed, runUCompletedRev2]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(getLocalQueueSnapshot(SCOPE).pauseReason).toBe("reply_failed"),
      );
      expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
        "data-queue-paused",
        "true",
      );
      expect(sentBodies).toEqual([
        "Item A R14 sticky unverifiedPauseCompletion",
        "Item A R14 sticky unverifiedPauseCompletion",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never flags Attempt 1 active-window run A as unverifiedPauseCompletion across a +59.9s empty gap so +61.25s completed A advances [A, A, B] cleanly (R14 P2)", async () => {
    const baseNow = Date.parse("2026-12-24T07:05:00.000Z");
    let currentNow = baseNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => currentNow);
    try {
      enqueueLocalQueueItem(SCOPE, {
        body: "Item A R14 R6-gap active-latched",
      });
      enqueueLocalQueueItem(SCOPE, {
        body: "Item B advances after R6-gap A recovers",
      });
      resetLocalQueueMemoryForReloadTest();

      const sentBodies: string[] = [];
      let rejectDrop!: (error: Error) => void;
      let aCalls = 0;
      const onSendMessage = vi.fn((composition: MessageComposition) => {
        sentBodies.push(composition.body);
        if (composition.body === "Item A R14 R6-gap active-latched") {
          aCalls += 1;
          if (aCalls === 1) {
            return new Promise<void>((_resolve, reject) => {
              rejectDrop = reject;
            });
          }
          composition.onCommitted?.(
            "msg-A-orig-r14-p2",
            new Date(baseNow + 50).toISOString(),
          );
          return Promise.resolve();
        }
        composition.onCommitted?.(
          "msg-B-r14-p2",
          new Date(currentNow).toISOString(),
        );
        return Promise.resolve();
      });

      const { rerender } = render(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // t = 0: dispatch A; +200ms: A observed active in Attempt 1 active send window (`priorAttempt.observedRuns`)!
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual(["Item A R14 R6-gap active-latched"]),
      );

      currentNow = baseNow + 200;
      const runACreatedIso = new Date(baseNow + 200).toISOString();
      rerender(
        <LocalQueueBar
          agentWorking
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[
            makeRunStatus({
              created_at: runACreatedIso,
              id: "rs-r14-p2-a",
              replied: false,
              run_id: "run-A-r14-p2-latched",
              status: "active",
              updated_at: runACreatedIso,
            }),
          ]}
          scope={SCOPE}
        />,
      );

      // +1s: HTTP response drops -> paused.
      currentNow = baseNow + 1_000;
      await act(async () => {
        rejectDrop(new Error("response socket dropped"));
      });
      await waitFor(() =>
        expect(screen.getByTestId("local-queue-bar")).toHaveAttribute(
          "data-queue-paused",
          "true",
        ),
      );

      // +9s: A completes during pause -> recorded in `pauseObservedRuns`.
      currentNow = baseNow + 9_000;
      const runACompleted = makeRunStatus({
        created_at: runACreatedIso,
        finished_at: new Date(baseNow + 9_000).toISOString(),
        id: "rs-r14-p2-a",
        replied: true,
        revision: 2,
        run_id: "run-A-r14-p2-latched",
        status: "completed",
        updated_at: new Date(baseNow + 9_000).toISOString(),
      });
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runACompleted]}
          scope={SCOPE}
        />,
      );

      // +59.9s: transient empty feed before +60s Resume retry!
      currentNow = baseNow + 59_900;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[]}
          scope={SCOPE}
        />,
      );

      // +60.0s: same-key Resume retry receives original +50ms receipt on empty feed ->
      // A was in `priorAttempt.observedRuns`, so `unverifiedPauseCompletion` MUST be false/omitted!
      currentNow = baseNow + 60_000;
      fireEvent.click(screen.getByTestId("local-queue-resume"));
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A R14 R6-gap active-latched",
          "Item A R14 R6-gap active-latched",
        ]),
      );
      const trackedAfterCommit =
        getLocalQueueRuntimeState(SCOPE).trackedDispatchedTurn;
      expect(trackedAfterCommit).toEqual(
        expect.objectContaining({
          kind: "dispatched_item",
          observedNewRunId: "run-A-r14-p2-latched",
          serverCausalFloorMs: baseNow + 50,
        }),
      );
      expect(
        trackedAfterCommit?.kind === "dispatched_item" &&
          Boolean(trackedAfterCommit.unverifiedPauseCompletion),
      ).toBe(false);

      // +61.25s: feed restores completed A -> advances cleanly to [A, A, B] without deadlocking!
      currentNow = baseNow + 61_250;
      rerender(
        <LocalQueueBar
          agentWorking={false}
          canCompose
          directAgentId="actor-sol"
          onSendMessage={onSendMessage}
          runStatuses={[runACompleted]}
          scope={SCOPE}
        />,
      );
      await waitFor(() =>
        expect(sentBodies).toEqual([
          "Item A R14 R6-gap active-latched",
          "Item A R14 R6-gap active-latched",
          "Item B advances after R6-gap A recovers",
        ]),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("clears editingSessionId alongside editingItemId on every LocalQueueBar exit path under React.StrictMode (follow-up #2385)", () => {
    const first = enqueueLocalQueueItem(SCOPE, { body: "First queued task" });
    const second = enqueueLocalQueueItem(SCOPE, { body: "Second queued task" });
    if (!first.ok || !second.ok) throw new Error("expected ok");
    setLocalQueuePauseReason(SCOPE, "restored_after_reload");

    const send = makeCommittingSendSpy();
    const { rerender } = render(
      <StrictMode>
        <LocalQueueBar
          agentWorking={false}
          canCompose
          onSendMessage={send}
          runStatuses={[]}
          scope={SCOPE}
        />
      </StrictMode>,
    );

    // 1. Confirm edit via Save button (after retry replacement re-keyed editingItemId !== editingSessionId).
    fireEvent.click(screen.getByTestId(`local-queue-edit-${first.item.id}`));
    expect(getLocalQueueRuntimeState(SCOPE)).toMatchObject({
      editingItemId: first.item.id,
      editingSessionId: first.item.id,
    });
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "First task revised" },
    });
    act(() => {
      reconcileCommittedLocalQueueItem(SCOPE, first.item.id);
    });
    const rekeyedItemId = getLocalQueueRuntimeState(SCOPE).editingItemId!;
    expect(rekeyedItemId).not.toBe(first.item.id);
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBe(
      first.item.id,
    );

    fireEvent.click(screen.getByTestId("local-queue-edit-save"));
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingDraft).toBe("");
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();

    // 2. Confirm edit via Enter key.
    fireEvent.click(screen.getByTestId(`local-queue-edit-${rekeyedItemId}`));
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "First task enter-saved" },
    });
    fireEvent.keyDown(screen.getByTestId("local-queue-edit-textarea"), {
      key: "Enter",
    });
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();

    // 3. Cancel edit via Cancel button.
    fireEvent.click(screen.getByTestId(`local-queue-edit-${rekeyedItemId}`));
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBe(
      rekeyedItemId,
    );
    fireEvent.click(screen.getByTestId("local-queue-edit-cancel"));
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingDraft).toBe("");
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();

    // 4. Cancel edit via Escape key.
    fireEvent.click(screen.getByTestId(`local-queue-edit-${rekeyedItemId}`));
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBe(
      rekeyedItemId,
    );
    fireEvent.keyDown(screen.getByTestId("local-queue-edit-textarea"), {
      key: "Escape",
    });
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();

    // 5. Force exit via read-only permission downgrade (`canCompose={false}` -> exitEditingRuntime).
    fireEvent.click(screen.getByTestId(`local-queue-edit-${rekeyedItemId}`));
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Unsaved before read-only" },
    });
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBe(
      rekeyedItemId,
    );
    rerender(
      <StrictMode>
        <LocalQueueBar
          agentWorking={false}
          canCompose={false}
          onSendMessage={send}
          runStatuses={[]}
          scope={SCOPE}
        />
      </StrictMode>,
    );
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingDraft).toBe("");
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();

    // Restore compose permission.
    rerender(
      <StrictMode>
        <LocalQueueBar
          agentWorking={false}
          canCompose
          onSendMessage={send}
          runStatuses={[]}
          scope={SCOPE}
        />
      </StrictMode>,
    );

    // 6. Force exit on origin scope when switching to another room (`exitOriginScopeEditingRuntime`).
    fireEvent.click(screen.getByTestId(`local-queue-edit-${rekeyedItemId}`));
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Unsaved before switching rooms" },
    });
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBe(
      rekeyedItemId,
    );
    const otherScope: LocalQueueScope = {
      ...SCOPE,
      roomId: "room-other",
    };
    rerender(
      <StrictMode>
        <LocalQueueBar
          agentWorking={false}
          canCompose
          onSendMessage={send}
          runStatuses={[]}
          scope={otherScope}
        />
      </StrictMode>,
    );
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingDraft).toBe("");
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();

    // Return to original scope.
    rerender(
      <StrictMode>
        <LocalQueueBar
          agentWorking={false}
          canCompose
          onSendMessage={send}
          runStatuses={[]}
          scope={SCOPE}
        />
      </StrictMode>,
    );

    // 7. Delete the item currently being edited -> clears both editingItemId and editingSessionId.
    fireEvent.click(screen.getByTestId(`local-queue-edit-${rekeyedItemId}`));
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBe(
      rekeyedItemId,
    );
    act(() => {
      tryRemoveLocalQueueItem(SCOPE, rekeyedItemId);
    });
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingDraft).toBe("");
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();

    // 8. Clear the queue while editing the remaining item -> clears both editingItemId and editingSessionId.
    fireEvent.click(screen.getByTestId(`local-queue-edit-${second.item.id}`));
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBe(
      second.item.id,
    );
    fireEvent.click(screen.getByTestId("local-queue-clear"));
    expect(getLocalQueueSnapshot(SCOPE).items).toEqual([]);
    expect(getLocalQueueRuntimeState(SCOPE).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE).editingDraft).toBe("");
    expect(getLocalQueueRuntimeState(SCOPE).editingSessionId).toBeUndefined();
  });
});
