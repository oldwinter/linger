// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  appendRoomComposerHistory,
  clearRoomDrafts,
  draftStorageEntries,
  flushPendingRoomDrafts,
  hasRoomDrafts,
  MAX_PERSISTED_DRAFT_BODY_CHARS,
  MAX_STORED_DRAFTS_TOTAL,
  readRoomComposerDraft,
  readRoomComposerDraftMeta,
  readRoomComposerHistory,
  registerDraftRecoveryResetter,
  roomDraftStorageFailure,
  draftKeysByRoom,
  subscribeRoomComposerDrafts,
  writeRoomComposerDraft,
} from "./room-drafts";

const firstRoom = {
  accountId: "account-1",
  roomId: "room-1",
  tenantId: "tenant-1",
};

describe("Room drafts", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearRoomDrafts();
  });

  it("isolates drafts by Account, Tenant, Room, and optional Thread", () => {
    writeRoomComposerDraft(firstRoom, textDraft("first Room"));
    writeRoomComposerDraft(
      { ...firstRoom, accountId: "account-2" },
      textDraft("other Account"),
    );
    writeRoomComposerDraft(
      { ...firstRoom, roomId: "room-2" },
      textDraft("other Room"),
    );
    writeRoomComposerDraft(
      { ...firstRoom, threadId: "message-1" },
      textDraft("Thread reply"),
    );

    expect(readRoomComposerDraft(firstRoom).body).toBe("first Room");
    expect(
      readRoomComposerDraft({ ...firstRoom, accountId: "account-2" }).body,
    ).toBe("other Account");
    expect(readRoomComposerDraft({ ...firstRoom, roomId: "room-2" }).body).toBe(
      "other Room",
    );
    expect(
      readRoomComposerDraft({ ...firstRoom, threadId: "message-1" }).body,
    ).toBe("Thread reply");
  });

  it("tells subscribers about every write and clear", () => {
    const listener = vi.fn();
    const stop = subscribeRoomComposerDrafts(listener);
    writeRoomComposerDraft(firstRoom, {
      ...readRoomComposerDraft(firstRoom),
      body: "hello",
    });
    clearRoomDrafts();
    stop();
    writeRoomComposerDraft(firstRoom, {
      ...readRoomComposerDraft(firstRoom),
      body: "after",
    });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("clears only Room drafts and sent history during local sign-out", () => {
    writeRoomComposerDraft(firstRoom, textDraft("private draft"));
    appendRoomComposerHistory(firstRoom, historyEntry("private message"));
    window.localStorage.setItem("unrelated", "keep");

    clearRoomDrafts();

    expect(readRoomComposerDraft(firstRoom).body).toBe("");
    expect(readRoomComposerHistory(firstRoom)).toEqual([]);
    expect(window.localStorage.getItem("unrelated")).toBe("keep");
  });

  it("reports whether any Room draft is stored", () => {
    expect(hasRoomDrafts()).toBe(false);

    writeRoomComposerDraft(firstRoom, textDraft("private draft"));

    expect(hasRoomDrafts()).toBe(true);

    clearRoomDrafts();

    expect(hasRoomDrafts()).toBe(false);
  });

  it("keeps the last 50 sent messages per Room and Thread without repeating the latest", () => {
    const thread = { ...firstRoom, threadId: "message-1" };
    for (let index = 1; index <= 51; index += 1) {
      appendRoomComposerHistory(firstRoom, historyEntry(`message ${index}`));
    }
    appendRoomComposerHistory(firstRoom, historyEntry("message 51"));
    appendRoomComposerHistory(firstRoom, historyEntry("  "));
    appendRoomComposerHistory(thread, historyEntry("Thread reply"));

    const bodies = readRoomComposerHistory(firstRoom).map(({ body }) => body);
    expect(bodies).toHaveLength(50);
    expect(bodies[0]).toBe("message 2");
    expect(bodies.at(-1)).toBe("message 51");
    expect(readRoomComposerHistory(thread)).toEqual([
      historyEntry("Thread reply"),
    ]);
    expect(readRoomComposerHistory({ ...firstRoom, roomId: "room-2" })).toEqual(
      [],
    );
  });

  it("leaves long messages out of history and drops older entries when storage is full", () => {
    appendRoomComposerHistory(firstRoom, historyEntry("x".repeat(2_001)));
    expect(readRoomComposerHistory(firstRoom)).toEqual([]);

    for (let index = 1; index <= 8; index += 1) {
      appendRoomComposerHistory(firstRoom, historyEntry(`message ${index}`));
    }
    const storage = window.localStorage;
    const setItem = storage.setItem.bind(storage);
    const full = vi
      .spyOn(storage, "setItem")
      .mockImplementation((key, value) => {
        // Room for only a handful of entries is left.
        if (value.length > 400) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        setItem(key, value);
      });

    appendRoomComposerHistory(firstRoom, historyEntry("newest"));
    full.mockRestore();

    const bodies = readRoomComposerHistory(firstRoom).map(({ body }) => body);
    expect(bodies.at(-1)).toBe("newest");
    expect(bodies.length).toBeLessThan(9);
  });

  it("round-trips structured Composer references", () => {
    const draft = {
      documentContexts: [],
      body: "@Codex /review-changes inspect @Launch_plan",
      documentReferences: [
        {
          documentId: "document-plan",
          token: "@Launch_plan",
        },
      ],
      mentions: [
        {
          display_name: "Codex",
          id: "actor-codex",
          kind: "agent" as const,
          tenant_id: "tenant-1",
        },
      ],
      skillReferences: [
        {
          manifestVersion: "1.0.0",
          skillId: "skill-review",
          target: "actor-codex",
          token: "/review-changes",
        },
      ],
    };

    writeRoomComposerDraft(firstRoom, draft);

    expect(readRoomComposerDraft(firstRoom)).toEqual(draft);
  });

  it("persists immutable Document Version context without requiring message text", () => {
    const draft = {
      documentContexts: [
        {
          documentId: "document-report",
          documentVersionId: "version-report-v1",
          filename: "report.md",
          sourceRoomId: "room-source",
          sourceRoomName: "Source Room",
          versionNumber: 1,
        },
      ],
      body: "",
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    };

    writeRoomComposerDraft(firstRoom, draft);

    expect(readRoomComposerDraft(firstRoom)).toEqual(draft);
  });

  it("keeps selected voice excerpts without text and discards malformed restored selections", () => {
    const voiceMaterials = [
      {
        id: "selection-1",
        documentId: "document-plan",
        title: "Plan",
        quote: "Selected source paragraph",
      },
    ];
    const draft = { ...readRoomComposerDraft(firstRoom), voiceMaterials };
    writeRoomComposerDraft(firstRoom, draft);
    expect(readRoomComposerDraft(firstRoom).voiceMaterials).toEqual(
      voiceMaterials,
    );
    expect(
      readRoomComposerDraft({ ...firstRoom, roomId: "other" }).voiceMaterials,
    ).toBeUndefined();
    writeRoomComposerDraft(firstRoom, {
      ...draft,
      voiceMaterials: [{ ...voiceMaterials[0]!, quote: "x".repeat(10_001) }],
    });
    expect(readRoomComposerDraft(firstRoom).voiceMaterials).toEqual([]);
  });

  it("keeps a Message excerpt and rejects a selection with two or no sources", () => {
    const message = {
      id: "selection-2",
      messageId: "message_abc",
      title: "AnotherMe",
      quote: "Selected chat sentence",
    };
    const draft = { ...readRoomComposerDraft(firstRoom) };
    writeRoomComposerDraft(firstRoom, { ...draft, voiceMaterials: [message] });
    expect(readRoomComposerDraft(firstRoom).voiceMaterials).toEqual([message]);
    for (const invalid of [
      { ...message, documentId: "document-plan" },
      { ...message, messageId: undefined },
      { ...message, versionId: "version-1" },
    ]) {
      writeRoomComposerDraft(firstRoom, {
        ...draft,
        voiceMaterials: [invalid],
      });
      expect(readRoomComposerDraft(firstRoom).voiceMaterials).toEqual([]);
    }
  });

  it("keeps draft text opaque, including JSON-shaped text with a format marker", () => {
    const protocolShapedText =
      '{"format":"linger-composer-draft-v1","body":"must stay JSON"}';
    writeRoomComposerDraft(firstRoom, textDraft(protocolShapedText));

    expect(readRoomComposerDraft(firstRoom)).toEqual(
      textDraft(protocolShapedText),
    );
  });

  it("filters malformed structured references and removes an empty structured draft", () => {
    window.localStorage.setItem(
      "linger.room-composer-draft:account-1:tenant-1:room-1",
      JSON.stringify({
        artifactContexts: [
          {
            artifactId: "legacy-artifact",
            artifactVersionId: "legacy-version",
            filename: "legacy.md",
            sourceRoomId: "room-source",
            sourceRoomName: "Source Room",
            versionNumber: 1,
          },
        ],
        body: "Keep valid data only",
        documentReferences: [
          { documentId: "document-plan", token: "@Launch_plan" },
          { documentId: 42, token: "@Broken" },
        ],
        format: "linger-composer-draft-v3",
        mentions: [{ display_name: "Broken" }],
        skillReferences: [{ skillId: "missing-fields" }],
      }),
    );

    expect(readRoomComposerDraft(firstRoom)).toEqual({
      documentContexts: [],
      body: "Keep valid data only",
      documentReferences: [
        { documentId: "document-plan", token: "@Launch_plan" },
      ],
      mentions: [],
      skillReferences: [],
    });

    writeRoomComposerDraft(firstRoom, {
      documentContexts: [],
      body: "",
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });
    expect(
      window.localStorage.getItem(
        "linger.room-composer-draft:account-1:tenant-1:room-1",
      ),
    ).toBeNull();
  });

  it("persists reply-to contextMessages without requiring body text, bounds huge excerpts, and isolates by scope", () => {
    const quoted = contextMessageFixture({
      id: "msg-reply-1",
      raw_message: "Ship the dock refactor first.",
    });

    writeRoomComposerDraft(firstRoom, {
      ...textDraft(""),
      contextMessages: [quoted],
    });

    expect(readRoomComposerDraft(firstRoom).contextMessages).toEqual([quoted]);
    expect(
      readRoomComposerDraft({ ...firstRoom, roomId: "room-2" }).contextMessages,
    ).toBeUndefined();
    expect(
      readRoomComposerDraft({ ...firstRoom, threadId: "thread-1" })
        .contextMessages,
    ).toBeUndefined();

    // Clearing contextMessages when body is empty removes the storage entry.
    writeRoomComposerDraft(firstRoom, {
      ...textDraft(""),
      contextMessages: [],
    });
    expect(
      window.localStorage.getItem(
        "linger.room-composer-draft:account-1:tenant-1:room-1",
      ),
    ).toBeNull();

    // Very large quoted messages are bounded to protect localStorage quota.
    const huge = contextMessageFixture({
      id: "msg-huge",
      raw_message: "x".repeat(10_000),
    });
    writeRoomComposerDraft(firstRoom, {
      ...textDraft("Follow up"),
      contextMessages: [huge],
    });
    const restored = readRoomComposerDraft(firstRoom);
    expect(restored.body).toBe("Follow up");
    expect(restored.contextMessages).toHaveLength(1);
    expect(restored.contextMessages?.[0]?.id).toBe("msg-huge");
    expect(restored.contextMessages?.[0]?.raw_message.length).toBe(4_000);
  });

  it("parses legacy v3 payloads without contextMessages and discards malformed contextMessages", () => {
    window.localStorage.setItem(
      "linger.room-composer-draft:account-1:tenant-1:room-1",
      JSON.stringify({
        body: "Legacy v3 draft",
        documentContexts: [],
        documentReferences: [],
        format: "linger-composer-draft-v3",
        mentions: [],
        skillReferences: [],
      }),
    );

    const legacy = readRoomComposerDraft(firstRoom);
    expect(legacy.body).toBe("Legacy v3 draft");
    expect(legacy.contextMessages).toBeUndefined();

    window.localStorage.setItem(
      "linger.room-composer-draft:account-1:tenant-1:room-1",
      JSON.stringify({
        body: "Malformed context",
        contextMessages: [
          { id: "broken-missing-author" },
          contextMessageFixture({
            id: "msg-valid",
            raw_message: "Valid quote",
          }),
        ],
        documentContexts: [],
        documentReferences: [],
        format: "linger-composer-draft-v3",
        mentions: [],
        skillReferences: [],
      }),
    );

    const cleaned = readRoomComposerDraft(firstRoom);
    expect(cleaned.contextMessages?.map((message) => message.id)).toEqual([
      "msg-valid",
    ]);
  });

  it("clears both storage and pendingDrafts when removeItem succeeds on all keys", () => {
    const secondRoom = { ...firstRoom, roomId: "room-2" };
    writeRoomComposerDraft(firstRoom, textDraft("persisted first"));
    writeRoomComposerDraft(secondRoom, textDraft("persisted second"));
    const firstKey = window.localStorage.key(0)!;
    const secondKey = window.localStorage.key(1)!;
    window.localStorage.setItem("unrelated-key", "stay");

    // Seed an in-tab pending draft override for room-2 via a failed setItem.
    const setItemSpy = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });
    writeRoomComposerDraft(secondRoom, textDraft("pending second"));
    setItemSpy.mockRestore();

    clearRoomDrafts();

    expect(window.localStorage.getItem(firstKey)).toBeNull();
    expect(window.localStorage.getItem(secondKey)).toBeNull();
    expect(window.localStorage.getItem("unrelated-key")).toBe("stay");
    expect(readRoomComposerDraft(firstRoom).body).toBe("");
    expect(readRoomComposerDraft(secondRoom).body).toBe("");
    expect(draftStorageEntries()).toEqual([]);
    expect(hasRoomDrafts()).toBe(false);

    // Proves pendingDrafts entries were deleted (not left as tombstones):
    // a direct external write to storage is visible without being shadowed.
    window.localStorage.setItem(
      secondKey,
      JSON.stringify({
        body: "fresh external draft",
        documentContexts: [],
        documentReferences: [],
        format: "linger-composer-draft-v3",
        mentions: [],
        skillReferences: [],
      }),
    );
    expect(readRoomComposerDraft(secondRoom).body).toBe("fresh external draft");
  });

  it("preserves null tombstones in clearRoomDrafts when removeItem throws on all or partial keys (follow-up #2449)", () => {
    const secondRoom = { ...firstRoom, roomId: "room-2" };
    const thirdRoom = { ...firstRoom, roomId: "room-3" };
    writeRoomComposerDraft(firstRoom, textDraft("stale room 1"));
    writeRoomComposerDraft(secondRoom, textDraft("stale room 2"));
    writeRoomComposerDraft(thirdRoom, textDraft("stale room 3"));
    const key1 = "linger.room-composer-draft:account-1:tenant-1:room-1";
    const key2 = "linger.room-composer-draft:account-1:tenant-1:room-2";
    const key3 = "linger.room-composer-draft:account-1:tenant-1:room-3";

    // Also put an unsaved in-tab update on room-2 and an existing null tombstone on room-3.
    const setItemSpy = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Full", "QuotaExceededError");
      });
    writeRoomComposerDraft(secondRoom, textDraft("pending room 2"));
    setItemSpy.mockRestore();

    const originalRemoveItem = window.localStorage.removeItem.bind(
      window.localStorage,
    );
    const removeSpy = vi
      .spyOn(window.localStorage, "removeItem")
      .mockImplementation((key: string) => {
        if (key === key3) {
          throw new DOMException("Storage restricted", "SecurityError");
        }
        originalRemoveItem(key);
      });
    // Establish an existing null tombstone on room-3 while stale value stays in storage.
    writeRoomComposerDraft(thirdRoom, textDraft(""));
    expect(readRoomComposerDraft(thirdRoom).body).toBe("");
    expect(window.localStorage.getItem(key3)).not.toBeNull();

    // Now fail removeItem on key1 (QuotaExceededError) and key3 (SecurityError), while key2 succeeds!
    removeSpy.mockImplementation((key: string) => {
      if (key === key1) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      if (key === key3) {
        throw new DOMException("Storage restricted", "SecurityError");
      }
      originalRemoveItem(key);
    });

    const listener = vi.fn();
    const unsubscribe = subscribeRoomComposerDrafts(listener);
    expect(() => clearRoomDrafts()).not.toThrow();
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);

    // Failed keys stay on disk, yet null tombstones prevent stale draft resurrection!
    expect(window.localStorage.getItem(key1)).not.toBeNull();
    expect(window.localStorage.getItem(key3)).not.toBeNull();
    expect(readRoomComposerDraft(firstRoom).body).toBe("");
    expect(readRoomComposerDraft(secondRoom).body).toBe("");
    expect(readRoomComposerDraft(thirdRoom).body).toBe("");
    expect(draftStorageEntries()).toEqual([]);
    expect(hasRoomDrafts()).toBe(false);
    expect(
      draftKeysByRoom(
        draftStorageEntries(),
        firstRoom.accountId,
        firstRoom.tenantId,
      ).size,
    ).toBe(0);

    // Succeeded key2 was removed from BOTH storage AND pendingDrafts (no lingering tombstone).
    expect(window.localStorage.getItem(key2)).toBeNull();
    window.localStorage.setItem(
      key2,
      JSON.stringify({
        body: "external write on cleared room 2",
        documentContexts: [],
        documentReferences: [],
        format: "linger-composer-draft-v3",
        mentions: [],
        skillReferences: [],
      }),
    );
    expect(readRoomComposerDraft(secondRoom).body).toBe(
      "external write on cleared room 2",
    );

    // Once removeItem recovers, a subsequent clearRoomDrafts removes disk keys and tombstones cleanly.
    removeSpy.mockRestore();
    clearRoomDrafts();
    expect(window.localStorage.getItem(key1)).toBeNull();
    expect(window.localStorage.getItem(key2)).toBeNull();
    expect(window.localStorage.getItem(key3)).toBeNull();
    expect(hasRoomDrafts()).toBe(false);
  });

  it("keeps null tombstones when localStorage getter throws SecurityError during clearRoomDrafts", () => {
    const storage = window.localStorage;
    writeRoomComposerDraft(firstRoom, textDraft("stale on disk"));
    const setItemSpy = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    writeRoomComposerDraft(firstRoom, textDraft("pending in tab"));
    setItemSpy.mockRestore();

    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
    expect(() => clearRoomDrafts()).not.toThrow();

    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: storage,
    });
    expect(readRoomComposerDraft(firstRoom).body).toBe("");
    expect(draftStorageEntries()).toEqual([]);
    expect(hasRoomDrafts()).toBe(false);
  });

  it("bounds persisted body size with UTF-16 surrogate safety without leaking meta fields into RoomComposerDraft", () => {
    const oversized = `a${"🚀".repeat(MAX_PERSISTED_DRAFT_BODY_CHARS)}`;
    writeRoomComposerDraft(firstRoom, textDraft(oversized));

    const restored = readRoomComposerDraft(firstRoom);
    expect(restored.body.length).toBeLessThanOrEqual(
      MAX_PERSISTED_DRAFT_BODY_CHARS,
    );
    const lastUnit = restored.body.charCodeAt(restored.body.length - 1);
    expect(lastUnit < 0xd800 || lastUnit > 0xdbff).toBe(true);
    expect("savedAt" in restored).toBe(false);
    expect("bodyTruncated" in restored).toBe(false);

    const meta = readRoomComposerDraftMeta(firstRoom);
    expect(meta.bodyTruncated).toBe(true);
    expect(meta.persistenceState).toBe("persisted");
    expect(typeof meta.savedAt).toBe("number");
  });

  it("allows 100+ distinct room drafts without eager pruning and enforces MAX_STORED_DRAFTS_TOTAL LRU cap above limit", () => {
    expect(MAX_STORED_DRAFTS_TOTAL).toBeGreaterThanOrEqual(200);
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 1_000;
      return now;
    });

    for (let i = 0; i < 100; i += 1) {
      writeRoomComposerDraft(
        { ...firstRoom, roomId: `lru-room-${i}` },
        textDraft(`Draft ${i}`),
      );
    }
    expect(draftStorageEntries()).toHaveLength(100);

    for (let i = 100; i < MAX_STORED_DRAFTS_TOTAL + 5; i += 1) {
      writeRoomComposerDraft(
        { ...firstRoom, roomId: `lru-room-${i}` },
        textDraft(`Draft ${i}`),
      );
    }

    expect(draftStorageEntries().length).toBeLessThanOrEqual(
      MAX_STORED_DRAFTS_TOTAL,
    );
    expect(
      readRoomComposerDraft({ ...firstRoom, roomId: "lru-room-0" }).body,
    ).toBe("");
    expect(
      readRoomComposerDraft({
        ...firstRoom,
        roomId: `lru-room-${MAX_STORED_DRAFTS_TOTAL + 4}`,
      }).body,
    ).toBe(`Draft ${MAX_STORED_DRAFTS_TOTAL + 4}`);
  });

  it("classifies quota errors vs SecurityError and never marks intentional memoryOnly scopes as storage failures (P1-2)", () => {
    const privateScope = { ...firstRoom, memoryOnly: true, roomId: "btw-room" };
    writeRoomComposerDraft(privateScope, textDraft("Private BTW draft"));
    expect(readRoomComposerDraft(privateScope).body).toBe("Private BTW draft");
    expect(readRoomComposerDraftMeta(privateScope).persistenceState).toBe(
      "memory_only",
    );
    expect(
      readRoomComposerDraftMeta(privateScope).storageFailure,
    ).toBeUndefined();
    expect(roomDraftStorageFailure(privateScope)).toBeNull();

    const siblingScope = { ...firstRoom, roomId: "sibling-kept" };
    writeRoomComposerDraft(siblingScope, textDraft("Sibling must stay"));

    const storage = window.localStorage;
    const setItemSpy = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("Storage denied", "SecurityError");
    });
    const blockedScope = { ...firstRoom, roomId: "blocked-room" };
    writeRoomComposerDraft(blockedScope, textDraft("Blocked storage draft"));
    expect(readRoomComposerDraft(blockedScope).body).toBe(
      "Blocked storage draft",
    );
    expect(roomDraftStorageFailure(blockedScope)).toBe("storage_unavailable");
    expect(readRoomComposerDraftMeta(blockedScope).storageFailure).toBe(
      "storage_unavailable",
    );
    // SecurityError must not evict sibling drafts.
    expect(readRoomComposerDraft(siblingScope).body).toBe("Sibling must stay");

    setItemSpy.mockImplementation(() => {
      throw new DOMException("Quota reached", "NS_ERROR_DOM_QUOTA_REACHED");
    });
    const firefoxQuotaScope = { ...firstRoom, roomId: "firefox-quota-room" };
    writeRoomComposerDraft(firefoxQuotaScope, textDraft("Firefox quota draft"));
    expect(roomDraftStorageFailure(firefoxQuotaScope)).toBe("quota_exceeded");

    setItemSpy.mockImplementation(() => {
      throw Object.assign(new Error("Legacy quota error"), { code: 22 });
    });
    const legacyQuotaScope = { ...firstRoom, roomId: "legacy-quota-room" };
    writeRoomComposerDraft(legacyQuotaScope, textDraft("Legacy quota draft"));
    expect(roomDraftStorageFailure(legacyQuotaScope)).toBe("quota_exceeded");
    setItemSpy.mockRestore();
  });

  it("self-heals QuotaExceededError via Tier 1 history eviction, Tier 2 stale/large draft eviction, and Tier 3 memory_only + flushPendingRoomDrafts", () => {
    const histRoom = { ...firstRoom, roomId: "hist-room" };
    for (let i = 0; i < 6; i += 1) {
      appendRoomComposerHistory(
        histRoom,
        historyEntry(`entry ${i} ${"h".repeat(800)}`),
      );
    }
    const storage = window.localStorage;
    const origSetItem = storage.setItem.bind(storage);
    let quotaBytes = 4_000;
    const currentUsed = () => {
      let total = 0;
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i)!;
        total += k.length + (storage.getItem(k)?.length ?? 0);
      }
      return total;
    };
    const spy = vi
      .spyOn(storage, "setItem")
      .mockImplementation((key, value) => {
        const existingLen = storage.getItem(key)?.length ?? 0;
        const projected =
          currentUsed() -
          existingLen +
          value.length +
          (existingLen ? 0 : key.length);
        if (projected > quotaBytes) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        origSetItem(key, value);
      });

    writeRoomComposerDraft(firstRoom, textDraft("Recovered via Tier 1"));
    expect(readRoomComposerDraft(firstRoom).body).toBe("Recovered via Tier 1");
    expect(readRoomComposerDraftMeta(firstRoom).persistenceState).toBe(
      "persisted",
    );
    expect(readRoomComposerHistory(histRoom)).toEqual([]);

    spy.mockRestore();
    const staleRoom = { ...firstRoom, roomId: "stale-room" };
    writeRoomComposerDraft(staleRoom, textDraft("S".repeat(18_000)));
    quotaBytes = 10_000;
    vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
      const existingLen = storage.getItem(key)?.length ?? 0;
      const projected =
        currentUsed() -
        existingLen +
        value.length +
        (existingLen ? 0 : key.length);
      if (projected > quotaBytes) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      origSetItem(key, value);
    });
    const targetRoom = { ...firstRoom, roomId: "tier2-target" };
    writeRoomComposerDraft(targetRoom, textDraft("Recovered via Tier 2"));
    expect(readRoomComposerDraft(targetRoom).body).toBe("Recovered via Tier 2");
    expect(readRoomComposerDraftMeta(targetRoom).persistenceState).toBe(
      "persisted",
    );
    expect(readRoomComposerDraft(staleRoom).body).toBe("");

    quotaBytes = 10;
    const listener = vi.fn();
    const unsub = subscribeRoomComposerDrafts(listener);
    const tier3Room = { ...firstRoom, roomId: "tier3-room" };
    writeRoomComposerDraft(tier3Room, textDraft("Memory only fallback"));
    unsub();
    expect(readRoomComposerDraft(tier3Room).body).toBe("Memory only fallback");
    expect(readRoomComposerDraftMeta(tier3Room).persistenceState).toBe(
      "memory_only",
    );
    expect(listener).toHaveBeenLastCalledWith(
      expect.objectContaining({ persistenceState: "memory_only" }),
    );

    quotaBytes = 100_000;
    expect(flushPendingRoomDrafts()).toEqual({ flushed: 1, remaining: 0 });
    expect(readRoomComposerDraftMeta(tier3Room).persistenceState).toBe(
      "persisted",
    );
  });

  it("invokes registered draft recovery resetters during clearRoomDrafts", () => {
    const resetter = vi.fn();
    const unregister = registerDraftRecoveryResetter(resetter);
    clearRoomDrafts();
    expect(resetter).toHaveBeenCalledTimes(1);
    unregister();
    clearRoomDrafts();
    expect(resetter).toHaveBeenCalledTimes(1);
  });
});

describe("roomsWithDrafts", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      value: createTestStorage(),
    });
  });

  function roomIdsFor(
    accountId = firstRoom.accountId,
    tenantId = firstRoom.tenantId,
  ) {
    return new Set(
      draftKeysByRoom(draftStorageEntries(), accountId, tenantId).keys(),
    );
  }

  it("names a Room whose composer holds text", () => {
    writeRoomComposerDraft(firstRoom, textDraft("Unsent"));

    expect([...roomIdsFor()]).toEqual(["room-1"]);
  });

  it("names the parent Room for a thread draft", () => {
    writeRoomComposerDraft(
      { ...firstRoom, threadId: "message-1" },
      textDraft("A reply"),
    );

    expect([...roomIdsFor()]).toEqual(["room-1"]);
  });

  it("treats a whitespace-only draft as empty", () => {
    writeRoomComposerDraft(firstRoom, textDraft("  \n\t "));

    expect(roomIdsFor().size).toBe(0);
  });

  it("ignores another Account's or Tenant's drafts", () => {
    writeRoomComposerDraft(
      { ...firstRoom, accountId: "account-2" },
      textDraft("Other account"),
    );
    writeRoomComposerDraft(
      { ...firstRoom, tenantId: "tenant-2" },
      textDraft("Other tenant"),
    );

    expect(roomIdsFor().size).toBe(0);
    expect([...roomIdsFor("account-2", firstRoom.tenantId)]).toEqual([
      "room-1",
    ]);
  });

  it("names no Room when a stored value cannot be read", () => {
    writeRoomComposerDraft(firstRoom, textDraft("Unsent"));
    const [entry] = draftStorageEntries();
    window.localStorage.setItem(entry![0], "{not json");

    expect(roomIdsFor().size).toBe(0);
  });

  it("names no Room without an Account", () => {
    writeRoomComposerDraft(firstRoom, textDraft("Unsent"));

    expect(
      draftKeysByRoom(draftStorageEntries(), undefined, firstRoom.tenantId)
        .size,
    ).toBe(0);
  });
});

function textDraft(body: string) {
  return {
    documentContexts: [],
    body,
    documentReferences: [],
    mentions: [],
    skillReferences: [],
  };
}

function historyEntry(body: string) {
  return { body, documentReferences: [], mentions: [], skillReferences: [] };
}

function contextMessageFixture(overrides: { id: string; raw_message: string }) {
  return {
    attachments: [],
    author: {
      display_name: "Codex",
      id: "actor-codex",
      kind: "agent" as const,
      tenant_id: "tenant-1",
    },
    created_at: "2026-12-06T10:00:00Z",
    id: overrides.id,
    message_kind: "conversation" as const,
    raw_message: overrides.raw_message,
    room_id: "room-1",
    segments: [{ content: overrides.raw_message, type: "text" as const }],
    tenant_id: "tenant-1",
  };
}

function createTestStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}
