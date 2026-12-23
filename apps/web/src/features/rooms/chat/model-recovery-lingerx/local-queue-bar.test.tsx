import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import { notifyCommittedIdempotencyKey } from "@/features/rooms/room-drafts";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import { TeamHubTestServer } from "@/test/teamhub-test-server";

import type { MessageComposition } from "../message-composer";
import {
  LocalQueueBar,
  type LocalQueueEnqueueFn,
  type LocalQueueSendOptions,
} from "./local-queue-bar";
import {
  clearAllLocalQueuedPrompts,
  enqueueLocalQueueItem,
  getLocalQueueSnapshot,
  localQueueStorageKey,
  type LocalQueueScope,
  resetLocalQueueMemoryForReloadTest,
} from "./local-queue-storage";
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
            finished_at: "2026-12-23T12:00:30Z",
            id: "rs-post-A",
            replied: true,
            revision: 4,
            run_id: "run-post-A",
            status: "completed",
            updated_at: "2026-12-23T12:00:30Z",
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
});
