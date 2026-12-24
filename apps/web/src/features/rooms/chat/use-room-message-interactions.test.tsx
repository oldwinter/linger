import { Profiler, type PropsWithChildren } from "react";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";

import { readRoomComposerDraft, writeRoomComposerDraft } from "../room-drafts";
import { useRoomMessageInteractions } from "./use-room-message-interactions";
import type { MessageComposerHandle } from "./message-composer";

const ACCOUNT_ID = "account-1";

describe("Room Message interactions", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
  });

  it("does not commit a render when clearing absent context", () => {
    const onRender = vi.fn();

    const { result } = renderHook(
      () =>
        useRoomMessageInteractions({
          canCompose: true,
          accountId: ACCOUNT_ID,
          mentionOptions: [],
          roomId: "room",
          tenantId: "tenant",
        }),
      {
        wrapper: ({ children }: PropsWithChildren) => (
          <Profiler id="context" onRender={onRender}>
            {children}
          </Profiler>
        ),
      },
    );
    onRender.mockClear();
    act(() => result.current.clearContext([]));
    act(() => result.current.clearContext(["absent"]));
    act(() => result.current.clearContext());
    expect(onRender).not.toHaveBeenCalled();
    expect(result.current.selectedContextMessages).toEqual([]);
  });

  it("ignores an old Room's completion after selecting context in another Room while clearing only the old Room's draft", () => {
    const message = fixtureAgentMessage();

    const { result, rerender } = renderHook(
      ({ roomId }) =>
        useRoomMessageInteractions({
          canCompose: true,
          accountId: ACCOUNT_ID,
          mentionOptions: [],
          roomId,
          tenantId: message.tenant_id,
        }),
      { initialProps: { roomId: message.room_id } },
    );
    act(() => result.current.replyToMessage(message));
    const clearOldContext = result.current.clearContext;
    rerender({ roomId: "another-room" });
    const next = { ...message, id: "next", room_id: "another-room" };
    act(() => result.current.replyToMessage(next));
    act(() => clearOldContext([message.id]));

    expect(result.current.selectedContextMessages).toEqual([next]);
    expect(
      readRoomComposerDraft({
        accountId: ACCOUNT_ID,
        roomId: "another-room",
        tenantId: message.tenant_id,
      }).contextMessages?.map((item) => item.id),
    ).toEqual([next.id]);

    // Switching back to the first Room sees the completed send's quote cleared.
    rerender({ roomId: message.room_id });
    expect(result.current.selectedContextMessages).toEqual([]);
  });

  it("clears only the context committed by an earlier in-flight Message", () => {
    const first = fixtureAgentMessage();
    const next = { ...first, id: "message-next", raw_message: "Next context" };

    const { result } = renderHook(() =>
      useRoomMessageInteractions({
        canCompose: true,
        accountId: ACCOUNT_ID,
        mentionOptions: [],
        roomId: first.room_id,
        tenantId: first.tenant_id,
      }),
    );

    act(() => result.current.replyToMessage(first));
    act(() => result.current.clearContext([first.id]));
    act(() => result.current.replyToMessage(next));
    act(() => result.current.clearContext([first.id]));

    expect(result.current.selectedContextMessages).toEqual([next]);
  });

  it("delivers early author and reply mentions once and discards them on Room changes", () => {
    const message = fixtureAgentMessage();
    const { result, rerender } = renderHook(
      ({ roomId }) =>
        useRoomMessageInteractions({
          canCompose: true,
          accountId: ACCOUNT_ID,
          mentionOptions: [message.author],
          roomId,
          tenantId: message.tenant_id,
        }),
      { initialProps: { roomId: message.room_id } },
    );
    const insertMention = vi.fn();
    const handle = { insertMention } as unknown as MessageComposerHandle;
    act(() => result.current.mentionAuthor(message.author));
    act(() => result.current.attachComposer(handle));
    act(() => result.current.attachComposer(null));
    act(() => result.current.attachComposer(handle));
    expect(insertMention).toHaveBeenCalledExactlyOnceWith(message.author);

    act(() => result.current.attachComposer(null));
    act(() => result.current.replyToMessage(message));
    act(() => result.current.attachComposer(handle));
    expect(insertMention).toHaveBeenCalledTimes(2);

    act(() => result.current.attachComposer(null));
    act(() => result.current.mentionAuthor(message.author));
    const stale = result.current;
    rerender({ roomId: "another-room" });
    act(() => result.current.attachComposer(handle));
    act(() => stale.mentionAuthor(message.author));
    act(() => stale.replyToMessage(message));
    expect(insertMention).toHaveBeenCalledTimes(2);
  });

  it("drains every click on one attachment and drops pending clicks when access changes", () => {
    const { author, room_id, tenant_id } = fixtureAgentMessage();
    const other = { ...author, id: "other" };
    const { result, rerender } = renderHook(
      (canCompose) =>
        useRoomMessageInteractions({
          canCompose,
          mentionOptions: [author, other],
          roomId: room_id,
          tenantId: tenant_id,
        }),
      { initialProps: true, reactStrictMode: true },
    );
    const insertMention = vi.fn();
    const handle = { insertMention } as unknown as MessageComposerHandle;
    act(() => {
      result.current.mentionAuthor(author);
      result.current.mentionAuthor(other);
      result.current.mentionAuthor(other);
      result.current.attachComposer(handle);
    });
    expect(insertMention.mock.calls).toEqual([[author], [other], [other]]);
    act(() => {
      result.current.attachComposer(null);
      result.current.mentionAuthor(author);
    });
    rerender(false);
    act(() => result.current.mentionAuthor(other));
    rerender(true);
    act(() => result.current.attachComposer(handle));
    expect(insertMention).toHaveBeenCalledTimes(3);
  });

  it("stages a quoted reply without selecting reply context", () => {
    const { result } = renderHook(() =>
      useRoomMessageInteractions({
        canCompose: true,
        accountId: ACCOUNT_ID,
        mentionOptions: [],
        roomId: "room",
        tenantId: "tenant",
      }),
    );
    const stageQuoteReply = vi.fn();
    result.current.composerRef.current = {
      stageQuoteReply,
    } as unknown as MessageComposerHandle;
    const reply = {
      authorName: "Ada",
      preview: "Handled.",
      quote: "> Ada, 2026-11-14 09:12\n>\n> Handled.",
    };

    act(() => result.current.stageQuoteReply(reply));

    expect(stageQuoteReply).toHaveBeenCalledWith(reply);
    expect(result.current.selectedContextMessages).toEqual([]);
  });

  it("persists reply-to quoted context across a Room round trip even with empty body", () => {
    const message = fixtureAgentMessage();

    const { rerender, result } = renderHook(
      ({ roomId }) =>
        useRoomMessageInteractions({
          canCompose: true,
          accountId: ACCOUNT_ID,
          mentionOptions: [],
          roomId,
          tenantId: message.tenant_id,
        }),
      { initialProps: { roomId: message.room_id } },
    );

    act(() => result.current.replyToMessage(message));
    expect(
      result.current.selectedContextMessages.map((item) => item.id),
    ).toEqual([message.id]);

    rerender({ roomId: "room-another" });
    expect(result.current.selectedContextMessages).toEqual([]);

    rerender({ roomId: message.room_id });
    expect(result.current.selectedContextMessages).toHaveLength(1);
    expect(result.current.selectedContextMessages[0]?.id).toBe(message.id);
    expect(result.current.selectedContextMessages[0]?.raw_message).toBe(
      message.raw_message,
    );
  });

  it("preserves both typed draft text and reply-to context without clobbering across Room switches", () => {
    const message = fixtureAgentMessage();
    const roomAScope = {
      accountId: ACCOUNT_ID,
      roomId: message.room_id,
      tenantId: message.tenant_id,
    };

    // Start with typed draft text before selecting Reply.
    writeRoomComposerDraft(roomAScope, {
      body: "Initial reply draft",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });

    const { rerender, result } = renderHook(
      ({ roomId }) =>
        useRoomMessageInteractions({
          canCompose: true,
          accountId: ACCOUNT_ID,
          mentionOptions: [],
          roomId,
          tenantId: message.tenant_id,
        }),
      { initialProps: { roomId: message.room_id } },
    );

    act(() => result.current.replyToMessage(message));
    expect(readRoomComposerDraft(roomAScope).body).toBe("Initial reply draft");
    expect(
      readRoomComposerDraft(roomAScope).contextMessages?.map((item) => item.id),
    ).toEqual([message.id]);

    // Simulate composer editing text while preserving stored contextMessages.
    const stored = readRoomComposerDraft(roomAScope);
    writeRoomComposerDraft(roomAScope, {
      ...stored,
      body: "Initial reply draft + more",
    });

    rerender({ roomId: "room-b" });
    expect(result.current.selectedContextMessages).toEqual([]);

    rerender({ roomId: message.room_id });
    expect(readRoomComposerDraft(roomAScope).body).toBe(
      "Initial reply draft + more",
    );
    expect(
      result.current.selectedContextMessages.map((item) => item.id),
    ).toEqual([message.id]);

    // Removing the reply context keeps typed text intact across another round trip.
    act(() => result.current.removeContext(message.id));
    rerender({ roomId: "room-b" });
    rerender({ roomId: message.room_id });
    expect(result.current.selectedContextMessages).toEqual([]);
    expect(readRoomComposerDraft(roomAScope).body).toBe(
      "Initial reply draft + more",
    );
  });
});

function fixtureAgentMessage() {
  const fixture = createTeamHubTestSeed();
  const message = [...fixture.messagesByRoom.values()]
    .flat()
    .find((candidate) => candidate.author.kind === "agent" && !candidate.card);
  if (!message) throw new Error("Agent Message fixture is unavailable");
  return message;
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
