// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import {
  clearAllSyncDeliveryReceipts,
  clearSyncDeliveryReceiptsForAccount,
  findMatchingSyncDeliveryReceipt,
  MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE,
  readSyncDeliveryReceipts,
  recordSyncDeliveryReceipt,
  removeSyncDeliveryReceipt,
  SYNC_DELIVERY_RECEIPT_PREFIX,
  SYNC_DELIVERY_RECEIPT_TTL_MS,
  syncDeliveryReceiptStorageKey,
} from "./room-message-delivery-receipts";

const scopeA1 = {
  accountId: "account-a",
  roomId: "room-1",
  tenantId: "tenant-1",
};
const scopeA2 = {
  accountId: "account-a",
  roomId: "room-2",
  tenantId: "tenant-1",
};
const scopeB1 = {
  accountId: "account-b",
  roomId: "room-1",
  tenantId: "tenant-1",
};

describe("room-message-delivery-receipts", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
  });

  it("persists strictly PII-free receipts scoped by account, tenant, and room", () => {
    const now = 1_700_000_000_000;
    const inputWithExtraPii = {
      authorEmail: "alice@example.com",
      body: "Top secret salary details",
      clientId: "client-1",
      displayName: "Alice Rivera",
      idempotencyKey: "idem-1",
      serverMessageId: "msg-101",
    };
    recordSyncDeliveryReceipt(scopeA1, inputWithExtraPii, now);

    const key = syncDeliveryReceiptStorageKey(scopeA1);
    const raw = window.sessionStorage.getItem(key);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("Top secret salary details");
    expect(raw).not.toContain("alice@example.com");
    expect(raw).not.toContain("Alice Rivera");

    const parsed = JSON.parse(raw!) as {
      format: string;
      receipts: Array<Record<string, unknown>>;
    };
    expect(parsed.receipts).toHaveLength(1);
    expect(Object.keys(parsed.receipts[0]!).sort()).toEqual([
      "clientId",
      "idempotencyKey",
      "recordedAtMs",
      "serverMessageId",
    ]);

    expect(
      findMatchingSyncDeliveryReceipt(
        scopeA1,
        { clientId: "client-1", idempotencyKey: "idem-1" },
        now,
      ),
    ).toEqual({
      clientId: "client-1",
      idempotencyKey: "idem-1",
      recordedAtMs: now,
      serverMessageId: "msg-101",
    });

    // Cross-room and cross-account scopes must never see this receipt.
    expect(
      findMatchingSyncDeliveryReceipt(
        scopeA2,
        { clientId: "client-1", idempotencyKey: "idem-1" },
        now,
      ),
    ).toBeUndefined();
    expect(
      findMatchingSyncDeliveryReceipt(
        scopeB1,
        { clientId: "client-1", idempotencyKey: "idem-1" },
        now,
      ),
    ).toBeUndefined();

    // Both clientId and idempotencyKey must match exactly.
    expect(
      findMatchingSyncDeliveryReceipt(
        scopeA1,
        { clientId: "client-1", idempotencyKey: "idem-other" },
        now,
      ),
    ).toBeUndefined();
  });

  it("never persists receipts for memoryOnly scopes", () => {
    const privateScope = { ...scopeA1, memoryOnly: true };
    recordSyncDeliveryReceipt(privateScope, {
      clientId: "client-priv",
      idempotencyKey: "idem-priv",
      serverMessageId: "msg-priv",
    });
    expect(window.sessionStorage.length).toBe(0);
    expect(readSyncDeliveryReceipts(privateScope)).toEqual([]);
  });

  it("enforces bounded entry cap and TTL pruning and removes empty keys", () => {
    const base = 1_700_000_000_000;
    for (let i = 0; i < MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE + 12; i += 1) {
      recordSyncDeliveryReceipt(
        scopeA1,
        {
          clientId: `client-${i}`,
          idempotencyKey: `idem-${i}`,
          serverMessageId: `msg-${i}`,
        },
        base + i * 1000,
      );
    }

    const stored = readSyncDeliveryReceipts(
      scopeA1,
      base + (MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE + 12) * 1000,
    );
    expect(stored).toHaveLength(MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE);
    expect(stored[0]?.clientId).toBe("client-12");
    expect(stored.at(-1)?.clientId).toBe(
      `client-${MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE + 11}`,
    );

    // Expire everything past TTL.
    const afterTtl =
      base +
      (MAX_SYNC_DELIVERY_RECEIPTS_PER_SCOPE + 12) * 1000 +
      SYNC_DELIVERY_RECEIPT_TTL_MS +
      1;
    expect(readSyncDeliveryReceipts(scopeA1, afterTtl)).toEqual([]);
    expect(
      window.sessionStorage.getItem(syncDeliveryReceiptStorageKey(scopeA1)),
    ).toBeNull();
  });

  it("removes individual receipts and clears per-account or all receipts", () => {
    const now = 1_700_000_000_000;
    recordSyncDeliveryReceipt(
      scopeA1,
      { clientId: "c1", idempotencyKey: "k1", serverMessageId: "m1" },
      now,
    );
    recordSyncDeliveryReceipt(
      scopeA2,
      { clientId: "c2", idempotencyKey: "k2", serverMessageId: "m2" },
      now,
    );
    recordSyncDeliveryReceipt(
      scopeB1,
      { clientId: "c3", idempotencyKey: "k3", serverMessageId: "m3" },
      now,
    );
    window.sessionStorage.setItem("unrelated-key", "keep");

    removeSyncDeliveryReceipt(scopeA1, "c1", now);
    expect(
      window.sessionStorage.getItem(syncDeliveryReceiptStorageKey(scopeA1)),
    ).toBeNull();
    expect(readSyncDeliveryReceipts(scopeA2, now)).toHaveLength(1);

    clearSyncDeliveryReceiptsForAccount("account-a");
    expect(readSyncDeliveryReceipts(scopeA2, now)).toEqual([]);
    expect(readSyncDeliveryReceipts(scopeB1, now)).toHaveLength(1);

    clearAllSyncDeliveryReceipts();
    expect(readSyncDeliveryReceipts(scopeB1, now)).toEqual([]);
    expect(window.sessionStorage.getItem("unrelated-key")).toBe("keep");
  });

  it("ignores malformed or prototype-polluted JSON and stays fail-safe when sessionStorage throws", () => {
    const key = syncDeliveryReceiptStorageKey(scopeA1);
    window.sessionStorage.setItem(key, "{invalid-json");
    expect(readSyncDeliveryReceipts(scopeA1)).toEqual([]);
    expect(window.sessionStorage.getItem(key)).toBeNull();

    window.sessionStorage.setItem(
      key,
      '{"format":"linger-room-delivery-receipts-v1","receipts":[{"__proto__":{"polluted":true},"clientId":"c1","idempotencyKey":"k1","serverMessageId":"m1","recordedAtMs":1700000000000}]}',
    );
    const sanitized = readSyncDeliveryReceipts(scopeA1, 1_700_000_001_000);
    expect(sanitized).toEqual([
      {
        clientId: "c1",
        idempotencyKey: "k1",
        recordedAtMs: 1_700_000_000_000,
        serverMessageId: "m1",
      },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const originalDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "sessionStorage",
    );
    try {
      defineGlobalProperty(window, "sessionStorage", {
        configurable: true,
        get() {
          throw new DOMException("Blocked", "SecurityError");
        },
      });
      expect(() =>
        recordSyncDeliveryReceipt(scopeA1, {
          clientId: "c1",
          idempotencyKey: "k1",
          serverMessageId: "m1",
        }),
      ).not.toThrow();
      expect(readSyncDeliveryReceipts(scopeA1)).toEqual([]);
      expect(() => removeSyncDeliveryReceipt(scopeA1, "c1")).not.toThrow();
      expect(() =>
        clearSyncDeliveryReceiptsForAccount("account-a"),
      ).not.toThrow();
      expect(() => clearAllSyncDeliveryReceipts()).not.toThrow();

      let setItemCalls = 0;
      defineGlobalProperty(window, "sessionStorage", {
        configurable: true,
        value: {
          clear() {},
          getItem() {
            return null;
          },
          key() {
            return `${SYNC_DELIVERY_RECEIPT_PREFIX}x`;
          },
          length: 1,
          removeItem() {
            throw new DOMException("Blocked", "SecurityError");
          },
          setItem() {
            setItemCalls += 1;
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          },
        } satisfies Storage,
      });
      expect(() =>
        recordSyncDeliveryReceipt(scopeA1, {
          clientId: "c1",
          idempotencyKey: "k1",
          serverMessageId: "m1",
        }),
      ).not.toThrow();
      expect(setItemCalls).toBe(1);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "sessionStorage", originalDescriptor);
      }
    }
  });
});
