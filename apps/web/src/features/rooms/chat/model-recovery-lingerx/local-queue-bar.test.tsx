import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

import { LocalQueueBar, type LocalQueueEnqueueFn } from "./local-queue-bar";
import {
  clearAllLocalQueuedPrompts,
  enqueueLocalQueueItem,
  getLocalQueueSnapshot,
  localQueueStorageKey,
  type LocalQueueScope,
  resetLocalQueueMemoryForReloadTest,
} from "./local-queue-storage";
import { setModelSwitchInFlight } from "./model-recovery-turn-store";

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
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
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
    );
    // Second item remains safely queued waiting for the new run to complete.
    expect(screen.getByText("Update release notes")).toBeVisible();
  });

  it("holds auto-dispatch while editing an item even if the active run finishes cleanly", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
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
    );
  });

  it("disables Resume while editing a paused queue item and keeps paused after saving", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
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
    );
  });

  it("clears queued prompts on Clear click and on logout", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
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
    setModelSwitchInFlight(scopeKey, true);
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
      setModelSwitchInFlight(scopeKey, false);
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
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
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
});
