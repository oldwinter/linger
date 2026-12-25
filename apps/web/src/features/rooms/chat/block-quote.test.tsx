import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { TeamHubTestServer } from "@/test/teamhub-test-server";
import {
  clearRoomDrafts,
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "../room-drafts";
import { AdaptiveMessageBody } from "./adaptive-message-body";
import { ConciseReplyCard } from "./concise-reply-card";
import {
  MessageComposer,
  type MessageComposerHandle,
  type MessageComposition,
} from "./message-composer";
import { BlockQuoteSource, MessageMarkdown } from "./message-markdown";
import { sourceBlock } from "./quote-reply";
import { roomMessageSender } from "./room-message-sender";
import { useRoomMessageInteractions } from "./use-room-message-interactions";

const scope = {
  accountId: "account-a",
  tenantId: "tenant-a",
  roomId: "room-a",
};
const header = "| Region | Checks |\n| --- | ---: |";
const first = header + "\n| North | 3 |";
const second = header + "\n| South | 42 |";
const code = "  ~~~~ts\n" + "    run();\n".repeat(32) + "  ~~~~";
const diagram = "```mermaid\nflowchart LR\n  A --> B\n```";
const body = [
  "Introduction",
  first,
  "Between",
  second,
  code,
  diagram,
  "Conclusion",
].join("\n\n");
function agentMessage(raw_message = body): TeamHubMessage {
  return {
    attachments: [],
    author: {
      kind: "agent",
      id: "nova",
      display_name: "Nova",
      tenant_id: scope.tenantId,
    },
    id: "parent-id",
    created_at: "2026-12-25T00:00:00Z",
    room_id: scope.roomId,
    tenant_id: scope.tenantId,
    raw_message,
    message_kind: "conversation",
    segments: [{ type: "text", content: raw_message }],
  };
}

describe("Block quotes", () => {
  it.each([
    ["Quote this table", 0, first],
    ["Quote this table", 1, second],
    ["Quote this code block", 0, code],
    ["Quote this diagram", 0, diagram],
  ] as const)(
    "sends only %s at index %s with the untouched draft",
    async (name, index, expected) => {
      const ref = createRef<MessageComposerHandle>();
      const source = agentMessage();
      const server = new TeamHubTestServer();
      const received = vi.fn(() => agentMessage("Sent"));
      server.on("POST", "/v0/rooms/{roomId}/messages", received);
      const sender = roomMessageSender(
        createHttpTeamHubClient({ fetchRequest: server.fetch }),
      );
      const send = async (value: MessageComposition) => {
        expect(value.contextMessages).toEqual([]);
        await sender.createMessage({
          ...value,
          roomId: scope.roomId,
          attachments: [],
          idempotencyKey: "explicit-send",
          contextMessageIds: value.contextMessages?.map((item) => item.id),
        });
      };
      const change = vi.fn();
      render(
        <>
          <BlockQuoteSource.Provider
            value={{
              message: source,
              body,
              stage: (quote) => ref.current!.stageBlockQuote!(quote),
            }}
          >
            <MessageMarkdown body={body} authorKind="agent" />
          </BlockQuoteSource.Provider>
          <MessageComposer
            blockQuotes={{
              messages: [source],
              onChange: change,
              onJump: () => true,
            }}
            ref={ref}
            initialValue="My draft"
            onSend={send}
          />
        </>,
      );
      const input = screen.getByRole<HTMLTextAreaElement>("textbox");
      input.setSelectionRange(2, 6);
      fireEvent.click((await screen.findAllByRole("button", { name }))[index]!);
      expect(input).toHaveValue("My draft");
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 6]);
      expect(change).toHaveBeenCalledWith(
        expect.objectContaining({
          markdown: expected,
          start: body.indexOf(expected),
        }),
      );
      expect(server.requests).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await waitFor(() => expect(input).toHaveValue(""));
      expect(change).toHaveBeenLastCalledWith(undefined);
      const text =
        expected
          .split("\n")
          .map((line) => "> " + line)
          .join("\n") + "\n\nMy draft";
      expect(await server.requests[0]!.clone().json()).toEqual({
        raw_message: text,
        segments: [{ type: "text", content: text }],
      });
    },
  );

  it("distinguishes identical concise cards across CRLF boundaries", () => {
    const raw = ["Lead", second, second, "After"]
      .join("\n\n")
      .replaceAll("\n", "\r\n");
    const stage = vi.fn();
    render(
      <BlockQuoteSource.Provider
        value={{ body: raw, message: agentMessage(raw), stage }}
      >
        <ConciseReplyCard body={raw} />
      </BlockQuoteSource.Provider>,
    );
    const cards = screen
      .getByTestId("concise-visual-cards")
      .querySelectorAll("button");
    fireEvent.click(cards[1]!);
    fireEvent.click(screen.getByRole("button", { name: "Quote this table" }));
    const markdown = second.replaceAll("\n", "\r\n");
    expect(stage).toHaveBeenCalledWith(
      expect.objectContaining({ start: raw.lastIndexOf(markdown), markdown }),
    );
  });

  it("refuses partial fences, embedded images, adjacent prose and non-agent messages", () => {
    for (const raw of [
      "~~~js\nunfinished",
      header + "\n| ![alt](https://example.test) | 1 |",
      first + "\nExtra text",
    ]) {
      expect(sourceBlock(agentMessage(raw), 0)).toBeUndefined();
    }
    const source = agentMessage(first);
    expect(
      sourceBlock(
        { ...source, author: { ...source.author, kind: "human" } },
        0,
      ),
    ).toBeUndefined();
    expect(
      sourceBlock({ ...source, message_kind: "agent_runtime" }, 0),
    ).toBeUndefined();
  });

  it("does not offer actions on a streaming reply", () => {
    render(
      <AdaptiveMessageBody
        authorKind="agent"
        body={body}
        documentTitles={{}}
        hasCard={false}
        onOpenMessageFile={vi.fn()}
        streaming
      />,
    );
    expect(screen.queryByRole("button", { name: /Quote this/ })).toBeNull();
  });

  it("keeps the original draft through conflicts, source loss, overflow and removal", () => {
    const ref = createRef<MessageComposerHandle>();
    const source = agentMessage();
    const quote = sourceBlock(source, body.indexOf(second))!;
    const onSend = vi.fn();
    const onChange = vi.fn();
    const view = (
      messages: TeamHubMessage[],
      context: TeamHubMessage[] = [],
    ) => (
      <MessageComposer
        initialValue="Original"
        ref={ref}
        blockQuotes={{ messages, onChange, onJump: () => false }}
        onSend={onSend}
        selectedContextMessages={context}
      />
    );
    const { rerender } = render(view([source], [source]));
    const stage = () => act(() => ref.current!.stageBlockQuote!(quote));
    stage();
    expect(onChange).not.toHaveBeenCalled();
    rerender(view([source]));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "x".repeat(49_999) } });
    stage();
    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveValue("x".repeat(49_999));
    fireEvent.change(input, { target: { value: "Original" } });
    stage();
    stage();
    expect(onChange).toHaveBeenCalledTimes(1);
    act(() =>
      ref.current!.stageQuoteReply({
        sourceMessageId: source.id,
        authorName: "Nova",
        preview: body,
        quote: "> " + body,
      }),
    );
    expect(input).toHaveValue("Original");
    expect(ref.current!.confirmBlockQuote!()).toBe(true);
    rerender(view([]));
    act(() => expect(ref.current!.confirmBlockQuote!()).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Remove quoted block" }),
    );
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(input).toHaveValue("Original");
  });

  it("preserves an existing reply and refuses active references from the excerpt", () => {
    const ref = createRef<MessageComposerHandle>();
    const source = agentMessage(first + "\n\n~~~txt\n@everyone\n~~~");
    const onChange = vi.fn();
    render(
      <MessageComposer
        ref={ref}
        initialValue="Original"
        onSend={vi.fn()}
        blockQuotes={{ messages: [source], onChange, onJump: () => true }}
      />,
    );
    act(() =>
      ref.current!.stageBlockQuote!(sourceBlock(source, first.length + 2)!),
    );
    expect(onChange).not.toHaveBeenCalled();
    act(() =>
      ref.current!.stageQuoteReply({
        sourceMessageId: source.id,
        authorName: "Nova",
        preview: "A reply",
        quote: "> A reply",
      }),
    );
    act(() => ref.current!.stageBlockQuote!(sourceBlock(source, 0)!));
    expect(screen.getByRole("textbox")).toHaveValue("> A reply\n\nOriginal");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("scopes quote-only storage, clears it and discards late composer callbacks", () => {
    const blockQuote = sourceBlock(agentMessage(first), 0)!;
    writeRoomComposerDraft(scope, {
      ...readRoomComposerDraft(scope),
      blockQuote,
    });
    expect(readRoomComposerDraft(scope).blockQuote).toEqual(blockQuote);
    expect(
      readRoomComposerDraft({ ...scope, roomId: "side" }).blockQuote,
    ).toBeUndefined();
    expect(
      readRoomComposerDraft({ ...scope, accountId: "other" }).blockQuote,
    ).toBeUndefined();
    clearRoomDrafts();
    expect(readRoomComposerDraft(scope).blockQuote).toBeUndefined();
    const { result, rerender } = renderHook(
      (props) => useRoomMessageInteractions({ ...props, mentionOptions: [] }),
      { initialProps: { ...scope, canCompose: true } },
    );
    const late = result.current.stageBlockQuote!;
    late(blockQuote);
    rerender({ ...scope, accountId: "other", canCompose: true });
    const stageBlockQuote = vi.fn();
    result.current.attachComposer({
      stageBlockQuote,
    } as unknown as MessageComposerHandle);
    late(blockQuote);
    expect(stageBlockQuote).not.toHaveBeenCalled();
    rerender({ ...scope, canCompose: false });
    expect(result.current.stageBlockQuote).toBeUndefined();
  });
});
