// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  appendRoomComposerHistory,
  clearRoomDrafts,
  draftStorageEntries,
  hasRoomDrafts,
  readRoomComposerDraft,
  readRoomComposerHistory,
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
});

describe("roomsWithDrafts", () => {
  beforeEach(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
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
