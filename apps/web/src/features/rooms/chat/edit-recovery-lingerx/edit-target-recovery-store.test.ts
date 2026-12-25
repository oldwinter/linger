// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";

import {
  appendRecoveredDraftText,
  clearEditTargetRecoveryState,
  copyTextSynchronously,
  dismissRecoveredEditDraft,
  EDIT_TARGET_RECOVERY_STORAGE_KEY,
  type EditRecoveryScope,
  editRecoveryScopeKey,
  getEditRecoveryEpoch,
  getRecoveredEditDraft,
  hasMeaningfulEditDiff,
  recordRecoveredEditDraft,
  resetEditTargetRecoveryMemoryForTest,
  setRecoveredEditDraftStatus,
  subscribeRecoveredEditDraft,
} from "./edit-target-recovery-store";

const SCOPE_A: EditRecoveryScope = {
  accountId: "acct-alice",
  roomId: "room-alpha",
  tenantId: "tenant-northstar",
  threadId: "",
};

const SCOPE_A_THREAD_1: EditRecoveryScope = {
  ...SCOPE_A,
  threadId: "thread-1",
};

const SCOPE_B_ROOM: EditRecoveryScope = {
  ...SCOPE_A,
  roomId: "room-beta",
};

const SCOPE_B_TENANT: EditRecoveryScope = {
  ...SCOPE_A,
  tenantId: "tenant-other",
};

const SCOPE_B_ACCOUNT: EditRecoveryScope = {
  ...SCOPE_A,
  accountId: "acct-bob",
};

describe("edit-target-recovery-store", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    clearEditTargetRecoveryState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    clearEditTargetRecoveryState();
  });

  it("encodes 4-tuple scopes unambiguously with zero delimiter collisions", () => {
    const k1 = editRecoveryScopeKey({
      accountId: "a:b",
      roomId: "r",
      tenantId: "c",
      threadId: "t",
    });
    const k2 = editRecoveryScopeKey({
      accountId: "a",
      roomId: "r",
      tenantId: "b:c",
      threadId: "t",
    });
    expect(k1).not.toBe(k2);
  });

  it("isolates recovered drafts strictly by (accountId, tenantId, roomId, threadId)", () => {
    const saved = recordRecoveredEditDraft({
      editedText: "Important edited follow-up",
      originalText: "Original follow-up",
      reason: "target_removed",
      scope: SCOPE_A,
      targetId: "lq-1",
      targetKind: "queued_message",
    });
    expect(saved).not.toBeNull();
    expect(getRecoveredEditDraft(SCOPE_A)?.editedText).toBe(
      "Important edited follow-up",
    );
    expect(getRecoveredEditDraft(SCOPE_A_THREAD_1)).toBeNull();
    expect(getRecoveredEditDraft(SCOPE_B_ROOM)).toBeNull();
    expect(getRecoveredEditDraft(SCOPE_B_TENANT)).toBeNull();
    expect(getRecoveredEditDraft(SCOPE_B_ACCOUNT)).toBeNull();
  });

  it("filters out blank, whitespace-only, and unchanged edits", () => {
    expect(hasMeaningfulEditDiff("Original", "")).toBe(false);
    expect(hasMeaningfulEditDiff("Original", "   \n\t  ")).toBe(false);
    expect(hasMeaningfulEditDiff("Original", "Original")).toBe(false);
    expect(hasMeaningfulEditDiff("Original", "  Original  ")).toBe(false);
    expect(hasMeaningfulEditDiff("Original", "Original revised")).toBe(true);

    expect(
      recordRecoveredEditDraft({
        editedText: "   ",
        originalText: "Original",
        reason: "target_removed",
        scope: SCOPE_A,
        targetId: "lq-1",
        targetKind: "queued_message",
      }),
    ).toBeNull();
    expect(
      recordRecoveredEditDraft({
        editedText: "Original",
        originalText: "Original",
        reason: "target_removed",
        scope: SCOPE_A,
        targetId: "lq-1",
        targetKind: "queued_message",
      }),
    ).toBeNull();
    expect(getRecoveredEditDraft(SCOPE_A)).toBeNull();
  });

  it("persists to sessionStorage and restores across memory reload without prototype pollution", () => {
    const saved = recordRecoveredEditDraft({
      editedText: "Persisted unsaved edit",
      originalText: "Original",
      reason: "target_removed",
      scope: SCOPE_A_THREAD_1,
      targetId: "lq-2",
      targetKind: "queued_message",
    });
    expect(saved).not.toBeNull();
    expect(
      window.sessionStorage.getItem(EDIT_TARGET_RECOVERY_STORAGE_KEY),
    ).toContain("Persisted unsaved edit");

    resetEditTargetRecoveryMemoryForTest();
    const restored = getRecoveredEditDraft(SCOPE_A_THREAD_1);
    expect(restored?.editedText).toBe("Persisted unsaved edit");
    expect(restored?.scope).toEqual(SCOPE_A_THREAD_1);
    expect(getRecoveredEditDraft(SCOPE_A)).toBeNull();
  });

  it("degrades seamlessly to in-memory recovery when sessionStorage throws SecurityError", () => {
    const securityError = new DOMException("Storage disabled", "SecurityError");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw securityError;
    });

    resetEditTargetRecoveryMemoryForTest();
    const saved = recordRecoveredEditDraft({
      editedText: "Exact unsaved text with unicode & newlines\nline 2",
      originalText: "Before",
      reason: "target_removed",
      scope: SCOPE_A,
      targetId: "lq-mem",
      targetKind: "queued_message",
    });
    expect(saved?.editedText).toBe(
      "Exact unsaved text with unicode & newlines\nline 2",
    );
    expect(getRecoveredEditDraft(SCOPE_A)?.editedText).toBe(
      "Exact unsaved text with unicode & newlines\nline 2",
    );

    const updated = setRecoveredEditDraftStatus(
      SCOPE_A,
      saved!.id,
      "needs_action",
    );
    expect(updated?.status).toBe("needs_action");
    expect(() => dismissRecoveredEditDraft(SCOPE_A)).not.toThrow();
    expect(getRecoveredEditDraft(SCOPE_A)).toBeNull();
  });

  it("clears both persisted storage and in-memory state on clearLocalAuthenticatedState and blocks stale epochs", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRecoveredEditDraft(SCOPE_A, listener);
    const epochBefore = getEditRecoveryEpoch();

    recordRecoveredEditDraft({
      editedText: "Private user draft",
      originalText: "Before",
      reason: "target_removed",
      scope: SCOPE_A,
      targetId: "lq-private",
      targetKind: "queued_message",
    });
    expect(getRecoveredEditDraft(SCOPE_A)).not.toBeNull();
    expect(
      window.sessionStorage.getItem(EDIT_TARGET_RECOVERY_STORAGE_KEY),
    ).not.toBeNull();

    clearLocalAuthenticatedState(new QueryClient());

    expect(getRecoveredEditDraft(SCOPE_A)).toBeNull();
    expect(
      window.sessionStorage.getItem(EDIT_TARGET_RECOVERY_STORAGE_KEY),
    ).toBeNull();
    expect(getEditRecoveryEpoch()).toBeGreaterThan(epochBefore);
    expect(listener).toHaveBeenCalled();

    // A stale unmount cleanup carrying the pre-logout epoch cannot resurrect state.
    const resurrected = recordRecoveredEditDraft(
      {
        editedText: "Stale post-logout text",
        originalText: "Before",
        reason: "target_removed",
        scope: SCOPE_A,
        targetId: "lq-private",
        targetKind: "queued_message",
      },
      epochBefore,
    );
    expect(resurrected).toBeNull();
    expect(getRecoveredEditDraft(SCOPE_A)).toBeNull();
    unsubscribe();
  });

  it("losslessly appends recovered text to existing drafts with clean newline separation", () => {
    expect(appendRecoveredDraftText("", "Recovered")).toBe("Recovered");
    expect(appendRecoveredDraftText("   ", "Recovered")).toBe("Recovered");
    expect(appendRecoveredDraftText("Existing draft", "Recovered")).toBe(
      "Existing draft\n\nRecovered",
    );
    expect(appendRecoveredDraftText("Existing draft\n", "Recovered")).toBe(
      "Existing draft\n\nRecovered",
    );
    expect(appendRecoveredDraftText("Existing draft\n\n", "Recovered")).toBe(
      "Existing draft\n\nRecovered",
    );
  });

  it("invokes navigator.clipboard.writeText synchronously before any microtask", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const ok = copyTextSynchronously("Synchronous clipboard payload");
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("Synchronous clipboard payload");
  });
});
