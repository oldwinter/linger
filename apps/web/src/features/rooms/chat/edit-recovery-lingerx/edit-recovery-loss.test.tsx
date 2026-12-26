// @vitest-environment jsdom
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import {
  clearEditTargetRecoveryState,
  dismissRecoveredEditDraft,
  getRecoveredEditDraft,
  recordRecoveredEditDraft,
  resetEditTargetRecoveryMemoryForTest,
  setRecoveredEditDraftStatus,
} from "./edit-target-recovery-store";
import { RecoveredEditDraftBanner } from "./recovered-edit-draft-banner";
import { useEditTargetLossGuard } from "./use-edit-target-loss-guard";

const scope = {
  accountId: "test",
  tenantId: "team",
  roomId: "room",
  threadId: "",
};
const edit = {
  scope,
  targetKind: "outbound_draft",
  originalText: "Original",
  reason: "read_only",
} as const;

afterEach(() => {
  clearEditTargetRecoveryState();
});

it("keeps both drafts when losses arrive before the composer processes the first", () => {
  const first = recordRecoveredEditDraft({
    ...edit,
    targetId: "a",
    editedText: "First  ",
  })!;
  recordRecoveredEditDraft({ ...edit, targetId: "b", editedText: "Second" });
  expect(
    setRecoveredEditDraftStatus(scope, first.id, "auto_backfilled"),
  ).toBeNull();
  resetEditTargetRecoveryMemoryForTest();
  expect(getRecoveredEditDraft(scope)).toMatchObject({
    editedText: "First  \n\nSecond",
    status: "needs_action",
  });
});

it("keeps whole drafts beyond the combined limit across reloads and logout", () => {
  const a = "a".repeat(16000);
  const b = "b".repeat(16000);
  const first = recordRecoveredEditDraft({
    ...edit,
    targetId: "a",
    editedText: a,
  })!;
  setRecoveredEditDraftStatus(scope, first.id, "needs_action");
  recordRecoveredEditDraft({ ...edit, targetId: "b", editedText: b });
  recordRecoveredEditDraft({ ...edit, targetId: "b", editedText: b });
  resetEditTargetRecoveryMemoryForTest();
  expect(getRecoveredEditDraft(scope)?.editedText).toBe(a);
  expect(getRecoveredEditDraft({ ...scope, threadId: "other" })).toBeNull();
  dismissRecoveredEditDraft(scope);
  resetEditTargetRecoveryMemoryForTest();
  expect(getRecoveredEditDraft(scope)?.editedText).toBe(b);
  expect(getRecoveredEditDraft(scope)?.status).toBe("needs_action");
  dismissRecoveredEditDraft(scope);
  expect(getRecoveredEditDraft(scope)).toBeNull();
  recordRecoveredEditDraft({ ...edit, targetId: "c", editedText: a });
  recordRecoveredEditDraft({ ...edit, targetId: "d", editedText: b });
  clearEditTargetRecoveryState();
  resetEditTargetRecoveryMemoryForTest();
  expect(getRecoveredEditDraft(scope)).toBeNull();
});

it("keeps a different source separate and ignores a late backfill acknowledgement", () => {
  const first = recordRecoveredEditDraft({
    ...edit,
    targetId: "a",
    editedText: "First",
  })!;
  recordRecoveredEditDraft({
    ...edit,
    targetKind: "queued_message",
    targetId: "b",
    editedText: "Second",
  });
  expect(
    setRecoveredEditDraftStatus(scope, first.id, "auto_backfilled"),
  ).toBeNull();
  expect(getRecoveredEditDraft(scope)?.editedText).toBe("First");
  dismissRecoveredEditDraft(scope);
  expect(getRecoveredEditDraft(scope)).toMatchObject({
    targetKind: "queued_message",
    editedText: "Second",
    status: "needs_action",
  });
});

it("recovers the first queued edit when moving straight to another editable row", () => {
  const exit = vi.fn();
  const { rerender, result } = renderHook(
    ({ targetId, editedText }) =>
      useEditTargetLossGuard({
        scope,
        targetId,
        editedText,
        originalText: "Original",
        targetKind: "queued_message",
        canCompose: true,
        isEditing: true,
        targetAvailable: true,
        onForceExitEdit: exit,
      }),
    { initialProps: { targetId: "one", editedText: "Unsaved" } },
  );
  rerender({ targetId: "two", editedText: "Another" });
  expect(getRecoveredEditDraft(scope)).toMatchObject({
    targetId: "one",
    editedText: "Unsaved",
    reason: "navigated",
  });
  expect(exit).not.toHaveBeenCalled();
  result.current.markIntentionalExit();
});

it("confirms copy only after success and leaves the draft available on failure", async () => {
  const writeText = vi
    .fn()
    .mockRejectedValueOnce(new Error("denied"))
    .mockResolvedValueOnce(undefined);
  defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
  defineGlobalProperty(document, "execCommand", { value: () => false });
  const discard = vi.fn();
  render(
    <RecoveredEditDraftBanner
      entry={{
        ...edit,
        id: "entry",
        targetId: "a",
        editedText: "Draft",
        createdAt: 1,
        status: "needs_action",
      }}
      canCompose={false}
      onDiscard={discard}
      onDismissNotice={vi.fn()}
    />,
  );
  const button = screen.getByRole("button", { name: "Copy" });
  button.focus();
  fireEvent.click(button);
  expect(writeText).toHaveBeenCalledWith("Draft");
  expect(button).not.toHaveTextContent("Copied");
  expect(await screen.findByText("Copy failed")).toBeVisible();
  expect(button).toHaveFocus();
  expect(screen.getByText("Draft")).toBeVisible();
  expect(discard).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByText("Copied")).toBeVisible();
});
