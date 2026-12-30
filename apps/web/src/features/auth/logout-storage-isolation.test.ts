// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clearLocalAuthenticatedState,
  clearLocalAuthenticatedStorage,
} from "@/features/auth/local-authenticated-state";
import {
  draft,
  ledgerKey,
  readLedger,
  saveLedger,
} from "@/features/commitments/ledger";
import { createInitialDecisionDraft } from "@/features/helpers/decision-drafts/decision-draft-model";
import {
  DECISION_DRAFTS_STORAGE_KEY,
  clearLocalDecisionDrafts,
  hasLocalDecisionDrafts,
  readLocalDecisionDrafts,
  saveLocalDecisionDraft,
} from "@/features/helpers/decision-drafts/decision-draft-storage";
import {
  readSyncDeliveryReceipts,
  recordSyncDeliveryReceipt,
  syncDeliveryReceiptStorageKey,
} from "@/features/rooms/chat/room-message-delivery-receipts";
import {
  pocketNoteDraftKey,
  readPocketNoteDraft,
  writePocketNoteDraft,
} from "@/features/rooms/pocket-notes/pocket-note-draft";
import {
  clearWorkflowTemplates,
  hasWorkflowTemplates,
  readWorkflowTemplateStorage,
  workflowTemplateStorageKey,
  writeWorkflowTemplateStorage,
} from "@/features/rooms/task-sidebar/workflow-template-storage";
import {
  readSpeakerNames,
  writeSpeakerNames,
} from "@/features/rooms/voice-control/speaker-names";
import { defineGlobalProperty } from "@/test/global-properties";

function installMemoryLocalStorage() {
  const values = new Map<string, string>();
  defineGlobalProperty(window, "localStorage", {
    configurable: true,
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
      removeItem: (key: string) => values.delete(key),
      setItem: (key: string, value: string) => values.set(key, value),
    } satisfies Storage,
  });
  return values;
}

describe("Wave 1B post-logout localStorage isolation and safe storage access", () => {
  let backingMap: Map<string, string>;

  beforeEach(() => {
    backingMap = installMemoryLocalStorage();
  });

  afterEach(() => {
    installMemoryLocalStorage();
  });

  it("purges decision drafts, workflow templates, sunday zine moments, pocket note drafts, speaker names, and commitments on logout", () => {
    const decisionDraft = createInitialDecisionDraft({
      content: "Confidential Account A decision",
      sourceLabel: "Account A room",
    });
    expect(
      saveLocalDecisionDraft(decisionDraft, {
        accountId: "acc-a",
        tenantId: "tenant-a",
      }),
    ).toBe(true);
    expect(
      readLocalDecisionDrafts({ accountId: "acc-a", tenantId: "tenant-a" }),
    ).toHaveLength(1);
    expect(
      readLocalDecisionDrafts({ accountId: "acc-b", tenantId: "tenant-b" }),
    ).toHaveLength(0);

    const wfKey = workflowTemplateStorageKey("tenant-a", "room-1");
    writeWorkflowTemplateStorage(wfKey, { template: "secret-runbook" });
    expect(hasWorkflowTemplates()).toBe(true);

    const zineKey = "lingerx:sunday-zine:moments:tenant-a";
    window.localStorage.setItem(
      zineKey,
      JSON.stringify([{ id: "m1", text: "Private Sunday note" }]),
    );

    const pocketScope = {
      accountId: "acc-a",
      date: "2026-12-25",
      tenantId: "tenant-a",
    };
    expect(
      writePocketNoteDraft(pocketScope, {
        baseText: "",
        baseUpdatedAt: "",
        text: "Private pocket note draft",
        updatedAt: "2026-12-25T10:00:00Z",
      }),
    ).toBe(true);
    expect(readPocketNoteDraft(pocketScope)?.text).toBe(
      "Private pocket note draft",
    );

    writeSpeakerNames("cap-account-a", { spk_1: "Alice Secret" });
    expect(readSpeakerNames("cap-account-a")).toEqual({
      spk_1: "Alice Secret",
    });

    const commitKey = ledgerKey("acc-a", "tenant-a", "actor-a");
    saveLedger(
      commitKey,
      [],
      [
        draft(
          {
            at: "2026-12-25T10:00:00Z",
            label: "Room",
            location: {
              actorId: "actor-a",
              kind: "chat",
              messageId: "msg-1",
              roomId: "room-1",
            },
            speaker: "Alice",
            text: "Ship report by Friday",
          },
          "actor-a",
        ),
      ],
    );
    expect(readLedger(commitKey)).toHaveLength(1);

    // Non-account device preference should remain untouched.
    window.localStorage.setItem("linger.theme", "dark");

    const receiptScope = {
      accountId: "acc-a",
      roomId: "room-1",
      tenantId: "tenant-a",
    };
    recordSyncDeliveryReceipt(receiptScope, {
      clientId: "client-logout",
      idempotencyKey: "idem-logout",
      serverMessageId: "msg-logout",
    });
    expect(readSyncDeliveryReceipts(receiptScope)).toHaveLength(1);

    const queryClient = new QueryClient();
    clearLocalAuthenticatedState(queryClient);

    expect(
      window.sessionStorage.getItem(
        syncDeliveryReceiptStorageKey(receiptScope),
      ),
    ).toBeNull();
    expect(readSyncDeliveryReceipts(receiptScope)).toEqual([]);

    expect(window.localStorage.getItem(DECISION_DRAFTS_STORAGE_KEY)).toBeNull();
    expect(hasLocalDecisionDrafts()).toBe(false);
    expect(window.localStorage.getItem(wfKey)).toBeNull();
    expect(hasWorkflowTemplates()).toBe(false);
    expect(window.localStorage.getItem(zineKey)).toBeNull();
    expect(
      window.localStorage.getItem(pocketNoteDraftKey(pocketScope)),
    ).toBeNull();
    expect(readPocketNoteDraft(pocketScope)).toBeUndefined();
    expect(
      window.localStorage.getItem("linger.voice-speaker-names.cap-account-a"),
    ).toBeNull();
    expect(readSpeakerNames("cap-account-a")).toEqual({});
    expect(window.localStorage.getItem(commitKey)).toBeNull();
    expect(readLedger(commitKey)).toEqual([]);
    expect(backingMap.get("linger.theme")).toBe("dark");
  });

  it("degrades safely on malformed JSON and blocked storage exceptions", () => {
    window.localStorage.setItem(DECISION_DRAFTS_STORAGE_KEY, "{broken-json");
    expect(readLocalDecisionDrafts()).toEqual([]);

    const wfKey = workflowTemplateStorageKey("tenant-a", "room-bad");
    window.localStorage.setItem(wfKey, "{broken-json");
    expect(readWorkflowTemplateStorage(wfKey)).toBeUndefined();

    const commitKey = ledgerKey("acc-a", "tenant-a", "actor-a");
    window.localStorage.setItem(commitKey, "{broken-json");
    expect(() => readLedger(commitKey)).toThrow("Invalid commitment records");

    // Simulate restricted storage throwing SecurityError/QuotaExceededError on every operation.
    const blockedStorage: Storage = {
      clear: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
      getItem: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
      key: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
      get length(): number {
        throw new DOMException("Blocked", "SecurityError");
      },
      removeItem: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
    };
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: blockedStorage,
    });

    expect(() => clearLocalDecisionDrafts()).not.toThrow();
    expect(() => clearWorkflowTemplates()).not.toThrow();
    expect(hasWorkflowTemplates()).toBe(false);
    expect(() =>
      writeWorkflowTemplateStorage(wfKey, { ok: true }),
    ).not.toThrow();
    expect(() => clearLocalAuthenticatedStorage()).not.toThrow();
    expect(() => readLedger(commitKey)).toThrow(
      "Commitment storage unavailable",
    );
    expect(() => saveLedger(commitKey, [], [])).toThrow(
      "Commitment storage unavailable",
    );
  });
});
