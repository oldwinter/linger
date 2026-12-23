// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import {
  hasStoredLocalQueue,
  resolveQueuedSubmissionRoute,
} from "@/features/rooms/room-drafts";

import {
  clearAllLocalQueuedPrompts,
  clearLocalQueueScope,
  enqueueLocalQueueItem,
  getLocalQueueSnapshot,
  LOCAL_QUEUE_MAX_ITEM_CHARS,
  LOCAL_QUEUE_MAX_ITEMS,
  LOCAL_QUEUE_MAX_TOTAL_BYTES,
  LOCAL_QUEUE_OWNER_KEY,
  LOCAL_QUEUE_STORAGE_PREFIX,
  type LocalQueueScope,
  localQueueStorageKey,
  reconcileLocalQueueOwner,
  removeLocalQueueItem,
  resetLocalQueueMemoryForReloadTest,
  setLocalQueuePauseReason,
  updateLocalQueueItem,
} from "./local-queue-storage";

const SCOPE_MAIN: LocalQueueScope = {
  accountId: "acct-alice",
  roomId: "room-main",
  sideChatId: null,
  tenantId: "tenant-alpha",
};

const SCOPE_SIDE_CHAT: LocalQueueScope = {
  accountId: "acct-alice",
  roomId: "room-main",
  sideChatId: "side-chat-7",
  tenantId: "tenant-alpha",
};

describe("local-queue-storage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAllLocalQueuedPrompts();
  });

  it("isolates persisted queues by (accountId, tenantId, roomId, sideChatId)", () => {
    const main = enqueueLocalQueueItem(SCOPE_MAIN, {
      body: "Main room follow-up",
    });
    const side = enqueueLocalQueueItem(SCOPE_SIDE_CHAT, {
      body: "Side chat follow-up",
    });
    expect(main.ok).toBe(true);
    expect(side.ok).toBe(true);

    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toHaveLength(1);
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items[0]?.body).toBe(
      "Main room follow-up",
    );
    expect(getLocalQueueSnapshot(SCOPE_SIDE_CHAT).items).toHaveLength(1);
    expect(getLocalQueueSnapshot(SCOPE_SIDE_CHAT).items[0]?.body).toBe(
      "Side chat follow-up",
    );
  });

  it("restores persisted non-empty queues in paused restored_after_reload state after a reload", () => {
    const added = enqueueLocalQueueItem(SCOPE_MAIN, {
      body: "Check changelog before tagging",
    });
    expect(added.ok).toBe(true);
    // In-session queue starts armed (not paused).
    expect(getLocalQueueSnapshot(SCOPE_MAIN).pauseReason).toBeNull();

    // Simulate full browser reload by wiping in-memory hydration cache while preserving localStorage.
    resetLocalQueueMemoryForReloadTest();

    const restored = getLocalQueueSnapshot(SCOPE_MAIN);
    expect(restored.items).toHaveLength(1);
    expect(restored.items[0]?.body).toBe("Check changelog before tagging");
    expect(restored.pauseReason).toBe("restored_after_reload");
  });

  it("preserves reply_failed pause reason across reload", () => {
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Second step" });
    setLocalQueuePauseReason(SCOPE_MAIN, "reply_failed");

    resetLocalQueueMemoryForReloadTest();

    const restored = getLocalQueueSnapshot(SCOPE_MAIN);
    expect(restored.pauseReason).toBe("reply_failed");
    expect(restored.items).toHaveLength(1);
  });

  it("updates, removes, and cleans up storage key once empty", () => {
    const first = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Draft one" });
    if (!first.ok) throw new Error("expected ok");
    const key = localQueueStorageKey(SCOPE_MAIN);
    expect(window.localStorage.getItem(key)).not.toBeNull();

    expect(
      updateLocalQueueItem(SCOPE_MAIN, first.item.id, "Draft one edited"),
    ).toEqual({ ok: true });
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items[0]?.body).toBe(
      "Draft one edited",
    );
    expect(updateLocalQueueItem(SCOPE_MAIN, first.item.id, "   ")).toEqual({
      ok: false,
      reason: "empty",
    });

    removeLocalQueueItem(SCOPE_MAIN, first.item.id);
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it("enforces item count and character caps cleanly", () => {
    expect(enqueueLocalQueueItem(SCOPE_MAIN, { body: "   " })).toEqual({
      ok: false,
      reason: "empty",
    });
    expect(
      enqueueLocalQueueItem(SCOPE_MAIN, {
        body: "a".repeat(LOCAL_QUEUE_MAX_ITEM_CHARS + 1),
      }),
    ).toEqual({
      ok: false,
      reason: "limit_exceeded",
    });

    for (let i = 0; i < LOCAL_QUEUE_MAX_ITEMS; i += 1) {
      const res = enqueueLocalQueueItem(SCOPE_MAIN, { body: `Task ${i + 1}` });
      expect(res.ok).toBe(true);
    }
    expect(
      enqueueLocalQueueItem(SCOPE_MAIN, { body: "Overflow item" }),
    ).toEqual({
      ok: false,
      reason: "limit_exceeded",
    });

    clearLocalQueueScope(SCOPE_MAIN);
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
  });

  it("safely downgrades and self-heals on corrupt JSON or invalid schema", () => {
    const key = localQueueStorageKey(SCOPE_MAIN);
    window.localStorage.setItem(key, "{not-valid-json");
    resetLocalQueueMemoryForReloadTest();

    expect(getLocalQueueSnapshot(SCOPE_MAIN)).toEqual({
      items: [],
      pauseReason: null,
    });
    expect(window.localStorage.getItem(key)).toBeNull();

    window.localStorage.setItem(
      key,
      JSON.stringify({
        accountId: SCOPE_MAIN.accountId,
        items: [{ body: "stale", id: "x" }],
        roomId: SCOPE_MAIN.roomId,
        schemaVersion: 999,
        sideChatId: null,
        tenantId: SCOPE_MAIN.tenantId,
      }),
    );
    resetLocalQueueMemoryForReloadTest();
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it("wipes persisted local queues on logout via clearLocalAuthenticatedStorage", () => {
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Sensitive prompt" });
    enqueueLocalQueueItem(SCOPE_SIDE_CHAT, { body: "Side sensitive prompt" });

    clearLocalAuthenticatedStorage();

    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      expect(k?.startsWith(LOCAL_QUEUE_STORAGE_PREFIX)).toBe(false);
      expect(k).not.toBe(LOCAL_QUEUE_OWNER_KEY);
    }
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
    expect(getLocalQueueSnapshot(SCOPE_SIDE_CHAT).items).toEqual([]);
  });

  it("purges previous owner's local queues on account or tenant switch", () => {
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Alice tenant-alpha task" });
    const mainKey = localQueueStorageKey(SCOPE_MAIN);
    expect(window.localStorage.getItem(mainKey)).not.toBeNull();

    // Switching tenant wipes tenant-alpha's persisted queue.
    const purgedOnTenantSwitch = reconcileLocalQueueOwner(
      "acct-alice",
      "tenant-beta",
    );
    expect(purgedOnTenantSwitch).toBe(true);
    expect(window.localStorage.getItem(mainKey)).toBeNull();

    // Enqueue for tenant-beta, then switch account.
    const betaScope: LocalQueueScope = {
      accountId: "acct-alice",
      roomId: "room-beta",
      sideChatId: null,
      tenantId: "tenant-beta",
    };
    enqueueLocalQueueItem(betaScope, { body: "Beta task" });
    const betaKey = localQueueStorageKey(betaScope);
    expect(window.localStorage.getItem(betaKey)).not.toBeNull();

    const purgedOnAccountSwitch = reconcileLocalQueueOwner(
      "acct-bob",
      "tenant-beta",
    );
    expect(purgedOnAccountSwitch).toBe(true);
    expect(window.localStorage.getItem(betaKey)).toBeNull();
  });

  it("rejects incomplete scopes, keeps writes atomic on storage failure, self-heals corrupt owner, and scrubs memory independently on identity switch (P2-1)", () => {
    // Incomplete scopes are explicitly rejected.
    expect(
      enqueueLocalQueueItem(
        { accountId: "", roomId: "room-1", tenantId: "tenant-1" },
        { body: "Missing account" },
      ),
    ).toEqual({ ok: false, reason: "invalid_scope" });
    expect(
      hasStoredLocalQueue({
        accountId: "  ",
        roomId: "room-1",
        tenantId: "tenant-1",
      }),
    ).toBe(false);

    // Atomic storage failure: memory snapshot must NOT diverge when setItem throws.
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    try {
      expect(
        enqueueLocalQueueItem(SCOPE_MAIN, { body: "Should fail atomically" }),
      ).toEqual({ ok: false, reason: "storage_error" });
      expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
    } finally {
      setItemSpy.mockRestore();
    }

    // Corrupt owner record triggers probe and gets self-healed by scrubbing stale keys.
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Stale item" });
    const mainKey = localQueueStorageKey(SCOPE_MAIN);
    window.localStorage.setItem(LOCAL_QUEUE_OWNER_KEY, "{corrupt-owner-json");
    expect(hasStoredLocalQueue(SCOPE_MAIN)).toBe(true);
    expect(
      reconcileLocalQueueOwner(SCOPE_MAIN.accountId, SCOPE_MAIN.tenantId),
    ).toBe(true);
    expect(window.localStorage.getItem(mainKey)).toBeNull();
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);

    // Identity switch scrubs in-memory snapshots even when localStorage is cleared/unavailable.
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Memory-only check" });
    window.localStorage.removeItem(LOCAL_QUEUE_OWNER_KEY);
    expect(reconcileLocalQueueOwner("acct-charlie", SCOPE_MAIN.tenantId)).toBe(
      true,
    );
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
  });

  it("normalizes whitespace consistently before caps and enforces 64,000 UTF-8 bytes on both read and write (P2-2)", () => {
    // 16,001 spaces + "hello" normalizes to "hello" on save and reload.
    const padded = `${" ".repeat(LOCAL_QUEUE_MAX_ITEM_CHARS + 1)}hello`;
    const added = enqueueLocalQueueItem(SCOPE_MAIN, { body: padded });
    expect(added.ok).toBe(true);
    if (!added.ok) throw new Error("expected ok");
    expect(added.item.body).toBe("hello");

    resetLocalQueueMemoryForReloadTest();
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items[0]?.body).toBe("hello");

    // Multi-byte CJK payload exceeding 64,000 UTF-8 bytes even though UTF-16 length < 64,000.
    clearLocalQueueScope(SCOPE_MAIN);
    const key = localQueueStorageKey(SCOPE_MAIN);
    const hugeCjkPayload = JSON.stringify({
      accountId: SCOPE_MAIN.accountId,
      items: Array.from({ length: 5 }, (_, idx) => ({
        body: "\u6d4b".repeat(4_500),
        createdAt: 1000 + idx,
        documentReferences: [],
        id: `cjk-${idx}`,
        mentions: [],
        skillReferences: [],
        updatedAt: 1000 + idx,
      })),
      pausedReason: "reply_failed",
      roomId: SCOPE_MAIN.roomId,
      schemaVersion: 1,
      sideChatId: null,
      tenantId: SCOPE_MAIN.tenantId,
    });
    expect(new TextEncoder().encode(hugeCjkPayload).byteLength).toBeGreaterThan(
      LOCAL_QUEUE_MAX_TOTAL_BYTES,
    );
    expect(hugeCjkPayload.length).toBeLessThan(LOCAL_QUEUE_MAX_TOTAL_BYTES);

    // On read, raw payload exceeding 64,000 UTF-8 bytes is rejected and purged.
    window.localStorage.setItem(key, hugeCjkPayload);
    resetLocalQueueMemoryForReloadTest();
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
    expect(window.localStorage.getItem(key)).toBeNull();
  });

  it("blocks attachments, document contexts, and voice live turns from bypassing a non-empty local queue (P1-9)", () => {
    // Plain text queued submission always routes to local queue (including after high-risk confirmation).
    expect(
      resolveQueuedSubmissionRoute({ deliveryMode: "queue", files: [] }, true),
    ).toBe("local_queue");

    // Non-text queued submissions are strictly blocked when a local queue has pending/paused items.
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "queue", files: [{}] },
        true,
      ),
    ).toBe("block_mixed");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "queue", documentContexts: [{}], files: [] },
        true,
      ),
    ).toBe("block_mixed");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "queue", files: [], voiceLiveTurn: true },
        true,
      ),
    ).toBe("block_mixed");

    // When local queue is empty, non-text queued submissions proceed normally; non-queue sends proceed directly.
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "queue", files: [{}] },
        false,
      ),
    ).toBe("direct_send");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "steer", files: [{}] },
        true,
      ),
    ).toBe("direct_send");
  });
});
