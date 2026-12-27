// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import {
  getLocalQueueAuthEpoch,
  hasStoredLocalQueue,
  resolveQueuedSubmissionRoute,
} from "@/features/rooms/room-drafts";

import {
  clearAllLocalQueuedPrompts,
  clearLocalQueueScope,
  enqueueLocalQueueItem,
  getLocalQueueRuntimeState,
  getLocalQueueSnapshot,
  LOCAL_QUEUE_MAX_ITEM_CHARS,
  LOCAL_QUEUE_MAX_ITEMS,
  LOCAL_QUEUE_MAX_TOTAL_BYTES,
  LOCAL_QUEUE_OWNER_KEY,
  LOCAL_QUEUE_STORAGE_PREFIX,
  type LocalQueueScope,
  localQueueStorageKey,
  reconcileCommittedLocalQueueItem,
  reconcileLocalQueueOwner,
  removeLocalQueueItem,
  resetLocalQueueMemoryForReloadTest,
  setLocalQueuePauseReason,
  tryRemoveLocalQueueItem,
  updateLocalQueueItem,
  updateLocalQueueRuntimeState,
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

  it("rebases writes on disk even when no storage event arrived", () => {
    const key = localQueueStorageKey(SCOPE_MAIN);
    const first = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Withdrawn" });
    if (!first.ok) throw new Error("expected ok");
    window.localStorage.removeItem(key);
    expect(enqueueLocalQueueItem(SCOPE_MAIN, { body: "Next" }).ok).toBe(true);
    const record = JSON.parse(window.localStorage.getItem(key)!);
    expect(record.items).toEqual([expect.objectContaining({ body: "Next" })]);
    const item = record.items[0];
    window.localStorage.setItem(
      key,
      JSON.stringify({
        ...record,
        items: [{ ...item, body: "Edited", idempotencyKey: "new" }],
      }),
    );
    expect(
      reconcileCommittedLocalQueueItem(SCOPE_MAIN, item.id, {
        expectedIdempotencyKey: item.idempotencyKey,
      }),
    ).toEqual({ ok: false, reason: "version_mismatch" });
    setLocalQueuePauseReason(SCOPE_MAIN, "send_failed");
    resetLocalQueueMemoryForReloadTest();
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items.map((i) => i.body)).toEqual([
      "Edited",
    ]);
  });

  it.each([{ accountId: "acct-b" }, { tenantId: "tenant-b" }])(
    "an old tab cannot reclaim another tab's owner %j",
    (change) => {
      enqueueLocalQueueItem(SCOPE_MAIN, { body: "Old" });
      const other = { ...SCOPE_MAIN, ...change };
      const key = localQueueStorageKey(other);
      const owner = JSON.stringify({
        accountId: other.accountId,
        schemaVersion: 1,
        tenantId: other.tenantId,
      });
      const record = JSON.stringify({
        ...other,
        schemaVersion: 1,
        items: [{ id: "other", body: "New" }],
      });
      window.localStorage.setItem(LOCAL_QUEUE_OWNER_KEY, owner);
      window.localStorage.setItem(key, record);
      expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
      expect(
        reconcileLocalQueueOwner(SCOPE_MAIN.accountId, SCOPE_MAIN.tenantId),
      ).toBe(false);
      expect(enqueueLocalQueueItem(SCOPE_MAIN, { body: "Stale" }).ok).toBe(
        false,
      );
      expect(window.localStorage.getItem(key)).toBe(record);
      expect(window.localStorage.getItem(LOCAL_QUEUE_OWNER_KEY)).toBe(owner);

      // When this tab follows the switch, only its old memory is stale.
      const epoch = getLocalQueueAuthEpoch();
      expect(reconcileLocalQueueOwner(other.accountId, other.tenantId)).toBe(
        true,
      );
      expect(getLocalQueueAuthEpoch()).toBeGreaterThan(epoch);
      expect(getLocalQueueSnapshot(other)).toMatchObject({
        items: [{ body: "New" }],
        pauseReason: "restored_after_reload",
      });
      expect(window.localStorage.getItem(key)).toBe(record);
    },
  );

  it("never resurrects a cleared tail or drops a remote append on late settlement", () => {
    const key = localQueueStorageKey(SCOPE_MAIN);
    const first = enqueueLocalQueueItem(SCOPE_MAIN, { body: "First" });
    if (!first.ok) throw new Error("expected ok");
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Second" });
    const record = JSON.parse(window.localStorage.getItem(key)!);
    const commit = () =>
      reconcileCommittedLocalQueueItem(SCOPE_MAIN, first.item.id, {
        expectedIdempotencyKey: first.item.idempotencyKey,
        expectedUpdatedAt: first.item.updatedAt,
        expectedBody: first.item.body,
      });
    window.localStorage.removeItem(key);
    expect(commit()).toEqual({ ok: false, reason: "not_found" });
    setLocalQueuePauseReason(SCOPE_MAIN, "send_failed");
    expect(window.localStorage.getItem(key)).toBeNull();

    window.localStorage.setItem(key, JSON.stringify(record));
    getLocalQueueSnapshot(SCOPE_MAIN);
    record.items.push({
      ...first.item,
      id: "third",
      body: "Third",
      idempotencyKey: "third-key",
    });
    window.localStorage.setItem(key, JSON.stringify(record));
    expect(commit().ok).toBe(true);
    resetLocalQueueMemoryForReloadTest();
    expect(
      getLocalQueueSnapshot(SCOPE_MAIN).items.map((item) => item.body),
    ).toEqual(["Second", "Third"]);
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

  it("blocks default sends, attachments, document contexts, and voice live turns from bypassing a non-empty local queue while preserving explicit Steer (P1-9)", () => {
    // Plain text submissions (both queued and default Enter) stay FIFO inside local queue when non-empty.
    expect(
      resolveQueuedSubmissionRoute({ deliveryMode: "queue", files: [] }, true),
    ).toBe("local_queue");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: undefined, files: [] },
        true,
      ),
    ).toBe("local_queue");

    // Non-text submissions (queued OR default/voice) are strictly blocked when a local queue has items.
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "queue", files: [{}] },
        true,
      ),
    ).toBe("block_mixed");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: undefined, files: [{}] },
        true,
      ),
    ).toBe("block_mixed");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: undefined, documentContexts: [{}], files: [] },
        true,
      ),
    ).toBe("block_mixed");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: undefined, files: [], voiceLiveTurn: { turnId: "v1" } },
        true,
      ),
    ).toBe("block_mixed");

    // When local queue is empty, default & non-text submissions proceed normally; explicit Steer always allowed.
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: "queue", files: [{}] },
        false,
      ),
    ).toBe("direct_send");
    expect(
      resolveQueuedSubmissionRoute(
        { deliveryMode: undefined, files: [] },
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

  it("scrubs corrupt owner synchronously on first read, rolls back two-step write failures, and keeps remove atomic (P2-1)", () => {
    // 1. Corrupt owner record MUST be scrubbed synchronously BEFORE hydration reads A/B.
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Stale item A" });
    enqueueLocalQueueItem(SCOPE_MAIN, { body: "Stale item B" });
    const mainKey = localQueueStorageKey(SCOPE_MAIN);
    window.localStorage.setItem(LOCAL_QUEUE_OWNER_KEY, "{corrupt-owner");
    resetLocalQueueMemoryForReloadTest();

    // First render calls getLocalQueueSnapshot BEFORE any useEffect -> MUST return empty and purge disk!
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
    expect(window.localStorage.getItem(mainKey)).toBeNull();

    // 2. Two-step write failure (owner write succeeds, queue key write throws) rolls back cleanly with 0 dangling A.
    const originalSetItem = Storage.prototype.setItem;
    let callCount = 0;
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, k: string, v: string) {
        callCount += 1;
        if (k === mainKey) {
          throw new Error("QuotaExceededError on second write");
        }
        return originalSetItem.call(this, k, v);
      });
    try {
      expect(
        enqueueLocalQueueItem(SCOPE_MAIN, { body: "Should roll back" }),
      ).toEqual({ ok: false, reason: "storage_error" });
      expect(callCount).toBeGreaterThan(0);
      expect(window.localStorage.getItem(mainKey)).toBeNull();
      expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
    } finally {
      setItemSpy.mockRestore();
    }

    // 3. Remove persistence failure MUST keep memory and disk identical (no divergence).
    const a = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Keep A" });
    const b = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Keep B" });
    if (!a.ok || !b.ok) throw new Error("expected ok");
    const failOnRemovePersist = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("Disk read-only");
      });
    try {
      expect(tryRemoveLocalQueueItem(SCOPE_MAIN, a.item.id)).toEqual({
        ok: false,
        reason: "storage_error",
      });
      expect(removeLocalQueueItem(SCOPE_MAIN, a.item.id)).toBeUndefined();
      // Memory still holds BOTH A and B — zero divergence from disk!
      expect(
        getLocalQueueSnapshot(SCOPE_MAIN).items.map((i) => i.body),
      ).toEqual(["Keep A", "Keep B"]);
    } finally {
      failOnRemovePersist.mockRestore();
    }
  });

  it("rotates per-item idempotencyKey only on body edits and invalidates stale async enqueues across logout/account switch (P1-6, P1-8)", () => {
    const added = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Original text" });
    if (!added.ok) throw new Error("expected ok");
    const keyBeforeEdit = added.item.idempotencyKey;

    // Reload preserves exact idempotencyKey.
    resetLocalQueueMemoryForReloadTest();
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items[0]?.idempotencyKey).toBe(
      keyBeforeEdit,
    );

    // Editing to identical normalized text keeps key; editing to new text rotates key.
    expect(
      updateLocalQueueItem(SCOPE_MAIN, added.item.id, "  Original text  "),
    ).toEqual({ ok: true });
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items[0]?.idempotencyKey).toBe(
      keyBeforeEdit,
    );
    expect(
      updateLocalQueueItem(SCOPE_MAIN, added.item.id, "Edited text"),
    ).toEqual({ ok: true });
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items[0]?.idempotencyKey).not.toBe(
      keyBeforeEdit,
    );

    // P1-8 #2: Async lazy enqueue captured under Account A is invalidated by logout/switch to Account B.
    const capturedEpochForAlice = getLocalQueueAuthEpoch();
    clearLocalAuthenticatedStorage();
    expect(getLocalQueueAuthEpoch()).toBeGreaterThan(capturedEpochForAlice);

    const bobScope: LocalQueueScope = {
      accountId: "acct-bob",
      roomId: "room-main",
      sideChatId: null,
      tenantId: "tenant-alpha",
    };
    const bobItem = enqueueLocalQueueItem(bobScope, { body: "Bob item" });
    expect(bobItem.ok).toBe(true);
    // Guard discards Alice's late-resolving import without touching Bob's queue.
    if (getLocalQueueAuthEpoch() === capturedEpochForAlice) {
      enqueueLocalQueueItem(SCOPE_MAIN, { body: "Stale Alice item" });
    }
    expect(getLocalQueueSnapshot(bobScope).items.map((i) => i.body)).toEqual([
      "Bob item",
    ]);
  });

  it("rolls back owner key on empty-store two-step failure and fails atomically when localStorage getter throws (P2-1)", () => {
    // 1. Empty store: owner write succeeds, queue write throws -> rolls back owner key (0 residual keys).
    window.localStorage.clear();
    clearAllLocalQueuedPrompts();
    const mainKey = localQueueStorageKey(SCOPE_MAIN);
    const originalSetItem = Storage.prototype.setItem;
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === mainKey) {
          throw new Error("QuotaExceededError on queue key");
        }
        return originalSetItem.call(this, k, v);
      });
    try {
      expect(
        enqueueLocalQueueItem(SCOPE_MAIN, { body: "Empty-store rollback" }),
      ).toEqual({ ok: false, reason: "storage_error" });
      expect(window.localStorage.getItem(LOCAL_QUEUE_OWNER_KEY)).toBeNull();
      expect(window.localStorage.getItem(mainKey)).toBeNull();
    } finally {
      setItemSpy.mockRestore();
    }

    // 2. window.localStorage getter throws SecurityError -> clear/remove return failure without wiping memory.
    const added = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Protected item" });
    if (!added.ok) throw new Error("expected ok");
    const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(
      window,
      "localStorage",
    );
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: storage denied");
      },
    });
    try {
      expect(clearLocalQueueScope(SCOPE_MAIN)).toBe(false);
      expect(tryRemoveLocalQueueItem(SCOPE_MAIN, added.item.id)).toEqual({
        ok: false,
        reason: "storage_error",
      });
      expect(
        getLocalQueueSnapshot(SCOPE_MAIN).items.map((i) => i.body),
      ).toEqual(["Protected item"]);
    } finally {
      if (originalLocalStorageDesc) {
        Object.defineProperty(window, "localStorage", originalLocalStorageDesc);
      }
    }
    // Restored storage still has the persisted item intact.
    expect(window.localStorage.getItem(mainKey)).not.toBeNull();
  });

  it("never caches a cold denied read as hydrated-empty so persisted [A] is preserved as [A, B] after storage recovers (P2-1)", () => {
    // Seed persisted [A] on disk, then reset memory to cold (unhydrated).
    const seeded = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Seeded A" });
    expect(seeded.ok).toBe(true);
    resetLocalQueueMemoryForReloadTest();

    const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(
      window,
      "localStorage",
    );
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError: temporarily denied");
      },
    });
    try {
      // Both cold read and enqueue while denied MUST fail without marking hydrated-empty.
      expect(getLocalQueueSnapshot(SCOPE_MAIN).items).toEqual([]);
      expect(
        enqueueLocalQueueItem(SCOPE_MAIN, { body: "Denied attempt B" }),
      ).toEqual({
        ok: false,
        reason: "storage_error",
      });
    } finally {
      if (originalLocalStorageDesc) {
        Object.defineProperty(window, "localStorage", originalLocalStorageDesc);
      }
    }

    // Once storage access recovers, enqueueing B MUST hydrate [A] from disk first -> [A, B]!
    const addedB = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Added B" });
    expect(addedB.ok).toBe(true);
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items.map((i) => i.body)).toEqual([
      "Seeded A",
      "Added B",
    ]);

    // Verify disk itself holds BOTH [A, B] across another reload.
    resetLocalQueueMemoryForReloadTest();
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items.map((i) => i.body)).toEqual([
      "Seeded A",
      "Added B",
    ]);
  });

  it("clears editingSessionId across runtime normalization and every storage exit path (follow-up #2385)", () => {
    // 1. Runtime normalization strips stale editingSessionId whenever editingItemId becomes null.
    const seeded = enqueueLocalQueueItem(SCOPE_MAIN, { body: "First task" });
    const second = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Second task" });
    if (!seeded.ok || !second.ok) throw new Error("expected ok");

    updateLocalQueueRuntimeState(SCOPE_MAIN, (current) => ({
      ...current,
      editingDraft: "Edited first",
      editingItemId: seeded.item.id,
      editingSessionId: seeded.item.id,
    }));
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingSessionId).toBe(
      seeded.item.id,
    );

    // Clearing editingItemId without explicitly unsetting editingSessionId must still normalize it to undefined.
    updateLocalQueueRuntimeState(SCOPE_MAIN, (current) => ({
      ...current,
      editingDraft: "",
      editingItemId: null,
    }));
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingItemId).toBeNull();
    expect(
      getLocalQueueRuntimeState(SCOPE_MAIN).editingSessionId,
    ).toBeUndefined();

    // Even an explicit stale editingSessionId paired with editingItemId: null normalizes to undefined.
    updateLocalQueueRuntimeState(SCOPE_MAIN, (current) => ({
      ...current,
      editingItemId: null,
      editingSessionId: "stale-session-id",
    }));
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingItemId).toBeNull();
    expect(
      getLocalQueueRuntimeState(SCOPE_MAIN).editingSessionId,
    ).toBeUndefined();

    // 2. Removing the edited item (including after a committed retry re-keyed editingItemId !== editingSessionId) clears editingSessionId.
    updateLocalQueueRuntimeState(SCOPE_MAIN, (current) => ({
      ...current,
      editingDraft: "Modified before commit",
      editingItemId: seeded.item.id,
      editingSessionId: seeded.item.id,
    }));
    const preserved = reconcileCommittedLocalQueueItem(
      SCOPE_MAIN,
      seeded.item.id,
    );
    expect(preserved.ok && preserved.preservedEditedDraft).toBe(true);
    const rekeyedRuntime = getLocalQueueRuntimeState(SCOPE_MAIN);
    expect(rekeyedRuntime.editingItemId).not.toBeNull();
    expect(rekeyedRuntime.editingItemId).not.toBe(seeded.item.id);
    expect(rekeyedRuntime.editingSessionId).toBe(seeded.item.id);

    const removed = tryRemoveLocalQueueItem(
      SCOPE_MAIN,
      rekeyedRuntime.editingItemId!,
    );
    expect(removed.ok).toBe(true);
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingDraft).toBe("");
    expect(
      getLocalQueueRuntimeState(SCOPE_MAIN).editingSessionId,
    ).toBeUndefined();

    // 3. Committing the edited item without an unsaved modified draft clears editingSessionId.
    updateLocalQueueRuntimeState(SCOPE_MAIN, (current) => ({
      ...current,
      editingDraft: second.item.body,
      editingItemId: second.item.id,
      editingSessionId: "session-before-commit",
    }));
    const committed = reconcileCommittedLocalQueueItem(
      SCOPE_MAIN,
      second.item.id,
    );
    expect(committed.ok && !committed.preservedEditedDraft).toBe(true);
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingDraft).toBe("");
    expect(
      getLocalQueueRuntimeState(SCOPE_MAIN).editingSessionId,
    ).toBeUndefined();

    // 4. External storage replacement/removal of the edited item while another item remains clears editingSessionId.
    const third = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Third task" });
    const fourth = enqueueLocalQueueItem(SCOPE_MAIN, { body: "Fourth task" });
    if (!third.ok || !fourth.ok) throw new Error("expected ok");
    updateLocalQueueRuntimeState(SCOPE_MAIN, (current) => ({
      ...current,
      editingDraft: "Local edit on third",
      editingItemId: third.item.id,
      editingSessionId: "session-third",
    }));
    const key = localQueueStorageKey(SCOPE_MAIN);
    const storedRecord = JSON.parse(window.localStorage.getItem(key)!);
    window.localStorage.setItem(
      key,
      JSON.stringify({
        ...storedRecord,
        items: storedRecord.items.filter(
          (item: { id: string }) => item.id !== third.item.id,
        ),
      }),
    );
    expect(getLocalQueueSnapshot(SCOPE_MAIN).items.map((i) => i.id)).toEqual([
      fourth.item.id,
    ]);
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingDraft).toBe("");
    expect(
      getLocalQueueRuntimeState(SCOPE_MAIN).editingSessionId,
    ).toBeUndefined();

    // 5. Clearing the queue scope resets runtime editingSessionId to undefined.
    updateLocalQueueRuntimeState(SCOPE_MAIN, (current) => ({
      ...current,
      editingDraft: "Editing fourth",
      editingItemId: fourth.item.id,
      editingSessionId: "session-fourth",
    }));
    expect(clearLocalQueueScope(SCOPE_MAIN)).toBe(true);
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingItemId).toBeNull();
    expect(getLocalQueueRuntimeState(SCOPE_MAIN).editingDraft).toBe("");
    expect(
      getLocalQueueRuntimeState(SCOPE_MAIN).editingSessionId,
    ).toBeUndefined();
  });
});
