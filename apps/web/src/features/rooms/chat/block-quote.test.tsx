import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { TeamHubTestServer } from "@/test/teamhub-test-server";
import * as normalize from "../markdown/normalize-agent-reply-markdown";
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
import { MessageRow } from "./message-row";
import { quotedBlockText, sourceBlock } from "./quote-reply";
import * as voice from "./use-composer-voice";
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
  it("maps inline replacements back to raw CRLF rows in detailed and concise views", () => {
    const source = agentMessage();
    source.segments = [
      {
        type: "reference",
        content: "@A",
        target: "actor",
        target_type: "user",
      },
      {
        type: "document",
        content: "#Plan",
        presentation: "inline",
        document_id: "plan",
      },
      {
        type: "skill",
        content: "/review",
        manifest_version: "1.0.0",
        target: "actor",
        skill_id: "review",
      },
      {
        type: "text",
        content:
          "\r\n\r\n##Heading\r\n\r\n[vault:lvlt_project|README.md|L1]\r\n\r\n" +
          first.replaceAll("\n", "\r\n") +
          "\r\n\r\n" +
          header.replaceAll("\n", "\r\n") +
          "\r\n| ",
      },
      {
        type: "reference",
        content: "@B",
        target: "other",
        target_type: "user",
      },
      { type: "text", content: " | 42 |\r\n\r\nAfter" },
    ];
    const raw = source.segments.map((s) => s.content).join("");
    source.raw_message = raw;
    const stage = vi.fn();
    const client = new QueryClient();
    const view = (concise: boolean) => (
      <QueryClientProvider client={client}>
        <BlockQuoteSource.Provider
          value={{ body: raw, message: source, stage }}
        >
          {concise ? (
            <ConciseReplyCard body={raw} segments={source.segments} />
          ) : (
            <MessageMarkdown
              authorKind="agent"
              body={raw}
              segments={source.segments}
            />
          )}
        </BlockQuoteSource.Provider>
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));
    fireEvent.click(screen.getAllByRole("button", { name: /Table card/i })[1]!);
    const verify = () => {
      stage.mockClear();
      fireEvent.click(
        screen.getAllByRole("button", { name: "Quote this table" }).at(-1)!,
      );
      const markdown = second.replace("South", "@B").replaceAll("\n", "\r\n");
      expect(stage).toHaveBeenCalledWith(
        expect.objectContaining({ start: raw.indexOf(markdown), markdown }),
      );
    };
    verify();
    fireEvent.click(screen.getByTestId("concise-expand-button"));
    verify();
    rerender(view(false));
    verify();
  });

  it("maps a short fenced lead after a visual card", () => {
    const lead = "  ~~~js\n    one();\n  ~~~";
    const raw = [first, lead, "More"].join("\n\n");
    const stage = vi.fn();
    render(
      <BlockQuoteSource.Provider
        value={{ body: raw, message: agentMessage(raw), stage }}
      >
        <ConciseReplyCard body={raw} />
      </BlockQuoteSource.Provider>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Quote this code block" }),
    );
    expect(stage).toHaveBeenCalledWith(
      expect.objectContaining({ start: raw.indexOf(lead), markdown: lead }),
    );
  });

  it("does not offer nested fences, nested tables or indented code", () => {
    const raw = [
      "- ~~~js\n  a\n  ~~~",
      "> " + first.replaceAll("\n", "\n> "),
      "    indented",
    ].join("\n\n");
    render(
      <BlockQuoteSource.Provider
        value={{ body: raw, message: agentMessage(raw), stage: vi.fn() }}
      >
        <MessageMarkdown body={raw} authorKind="agent" />
      </BlockQuoteSource.Provider>,
    );
    expect(
      screen.queryAllByRole("button", { name: /Quote this/ }),
    ).toHaveLength(0);
  });

  it.each([first, "~~~js\n  let a;\n~~~"])(
    "preserves trailing source spaces in %s",
    (markdown) => {
      const raw = markdown + "   \n";
      const stage = vi.fn();
      render(
        <BlockQuoteSource.Provider
          value={{ body: raw.trimEnd(), message: agentMessage(raw), stage }}
        >
          <MessageMarkdown body={raw.trimEnd()} authorKind="agent" />
        </BlockQuoteSource.Provider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /Quote this/ }));
      expect(stage).toHaveBeenCalledWith(
        expect.objectContaining({ markdown: markdown + "   " }),
      );
    },
  );

  it("resolves repeated text runs across file cards without reparsing on pin", () => {
    const raw = first + "\nreport.csv\n" + first;
    const message = agentMessage(raw);
    message.segments = [
      { type: "text", content: first + "\n" },
      {
        type: "file",
        content: "report.csv",
        document_id: "file",
        document_version_id: "v1",
      },
      { type: "text", content: "\n" + first },
    ];
    const stage = vi.fn();
    const client = new QueryClient();
    const props = {
      message,
      actorDisplayNames: {},
      currentActorId: "me",
      documentMetadata: {},
      documentTitles: {},
      onCardDecision: vi.fn(),
      onOpenArtifact: vi.fn(),
      onOpenMessageFile: vi.fn(),
      onOpenProfile: vi.fn(),
      tenantId: scope.tenantId,
      workspaceAgentIds: new Set<string>(),
      onQuoteBlock: stage,
    };
    const view = (isPinned: boolean) => (
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <MessageRow {...props} isPinned={isPinned} />
        </QueryClientProvider>
      </MemoryRouter>
    );
    const spy = vi.spyOn(normalize, "normalizeAgentReplyMarkdown");
    try {
      const { rerender } = render(view(false));
      const calls = spy.mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      rerender(view(true));
      expect(spy).toHaveBeenCalledTimes(calls);
      for (const button of screen.getAllByRole("button", {
        name: "Quote this table",
      }))
        fireEvent.click(button);
      expect(stage.mock.calls.map(([quote]) => quote.start)).toEqual([
        0,
        raw.lastIndexOf(first),
      ]);
    } finally {
      spy.mockRestore();
    }
  });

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

  it("refuses a stale segment projection even when the same text occurs elsewhere", () => {
    const message = agentMessage(first + "\n\n" + first);
    message.segments = [{ type: "text", content: first }];
    expect(sourceBlock(message, 0)).toBeUndefined();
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
      <BlockQuoteSource.Provider
        value={{ body, message: agentMessage(), stage: vi.fn() }}
      >
        <AdaptiveMessageBody
          authorKind="agent"
          body={body}
          documentTitles={{}}
          hasCard={false}
          onOpenMessageFile={vi.fn()}
          streaming
        />
      </BlockQuoteSource.Provider>,
    );
    expect(screen.queryByRole("button", { name: /Quote this/ })).toBeNull();
  });

  it("quotes every line of a CR-only fence, preserving the original separators", () => {
    const raw = "~~~js\r  tap();\r~~~";
    expect(quotedBlockText(sourceBlock(agentMessage(raw), 0)!)).toBe(
      "> ~~~js\r>   tap();\r> ~~~",
    );
  });

  it("has one source alert that clears after history loads or a jump succeeds", () => {
    const msg = agentMessage(first);
    const initial = sourceBlock(msg, 0)!;
    const onSend = vi.fn();
    const onJump = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const view = (messages: TeamHubMessage[]) => (
      <MessageComposer
        blockQuotes={{ initial, messages, onChange: vi.fn(), onJump }}
        onSend={onSend}
      />
    );
    const { rerender } = render(view([]));
    const jump = screen.getByRole("button", { name: "Go to source message" });
    fireEvent.click(jump);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    rerender(view([msg]));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(jump);
    expect(screen.getByRole("alert")).toBeVisible();
    rerender(view([]));
    rerender(view([msg]));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(jump);
    expect(screen.getByRole("alert")).toBeVisible();
    fireEvent.click(jump);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each(["disabled", "voice"])(
    "protects the staged block while %s",
    (mode) => {
      const original = voice.useComposerVoiceState;
      const spy = vi
        .spyOn(voice, "useComposerVoiceState")
        .mockImplementation(function useTestVoice(target) {
          const state = original(target);
          return {
            ...state,
            voiceMode: { ...state.voiceMode, entered: mode === "voice" },
          };
        });
      try {
        const source = agentMessage(first);
        const initial = sourceBlock(source, 0)!;
        const onChange = vi.fn();
        render(
          <MessageComposer
            disabled={mode === "disabled"}
            blockQuotes={{
              initial,
              messages: [source],
              onChange,
              onJump: () => false,
            }}
            onSend={vi.fn()}
          />,
        );
        const remove = screen.getByRole("button", {
          name: "Remove quoted block",
        });
        expect(remove).toBeDisabled();
        fireEvent.click(remove);
        expect(onChange).not.toHaveBeenCalled();
        expect(screen.getByLabelText("Quoted table")).toHaveValue(first);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("keeps the selection in the visible writing sheet when removing a quoted block", async () => {
    const source = agentMessage(first);
    const onSend = vi.fn();
    const onChange = vi.fn();
    render(
      <MessageComposer
        initialValue="Keep my draft"
        blockQuotes={{
          initial: sourceBlock(source, 0)!,
          messages: [source],
          onChange,
          onJump: () => true,
        }}
        onSend={onSend}
      />,
    );
    const inlineTextarea = screen.getByLabelText("Message Room");
    inlineTextarea.focus();
    fireEvent.keyDown(inlineTextarea, {
      key: "E",
      metaKey: true,
      shiftKey: true,
    });
    const sheet = await screen.findByTestId<HTMLTextAreaElement>(
      "composer-focus-sheet-textarea",
    );
    sheet.setSelectionRange(0, 4);
    const dialog = screen.getByTestId("composer-focus-sheet");
    const remove = within(dialog).getByRole("button", {
      name: "Remove quoted block",
    });
    remove.focus();
    fireEvent.click(remove);
    expect(onChange).toHaveBeenCalledWith(undefined);
    expect(sheet).toHaveFocus();
    expect([sheet.selectionStart, sheet.selectionEnd]).toEqual([0, 4]);
    expect(sheet).toHaveValue("Keep my draft");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does not steal focus after an asynchronous send", async () => {
    const source = agentMessage(first);
    const initial = sourceBlock(source, 0)!;
    let complete!: () => void;
    const sending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    render(
      <>
        <button type="button">Other field</button>
        <MessageComposer
          blockQuotes={{
            initial,
            messages: [source],
            onChange: vi.fn(),
            onJump: () => false,
          }}
          onSend={() => sending}
        />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const other = screen.getByRole("button", { name: "Other field" });
    other.focus();
    await act(async () => complete());
    expect(screen.queryByLabelText("Quoted table")).toBeNull();
    expect(other).toHaveFocus();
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
