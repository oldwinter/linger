import { renderHook } from "@testing-library/react";
import type { KeyboardEvent } from "react";
import { describe, expect, it, vi } from "vitest";

import { useComposerKeyDown } from "./use-composer-keydown";

function setupKeyDown(options: { agentWorking?: boolean } = {}) {
  const send = vi.fn();
  const { result } = renderHook(() =>
    useComposerKeyDown({
      agentWorking: options.agentWorking,
      draft: {
        isComposing: { current: false },
      } as Parameters<typeof useComposerKeyDown>[0]["draft"],
      history: {
        step: vi.fn().mockReturnValue(false),
      } as unknown as Parameters<typeof useComposerKeyDown>[0]["history"],
      insertion: {
        insertAtPickerItem: vi.fn(),
        insertSkill: vi.fn(),
      } as unknown as Parameters<typeof useComposerKeyDown>[0]["insertion"],
      picker: {
        activeMentionIndex: 0,
        activePickerLength: 0,
        atPickerItems: [],
        availableMentionTabs: [],
        closePicker: vi.fn(),
        mentionQuery: null,
        mentionTab: "all",
        selectablePickerIndices: [],
        setMentionSelection: vi.fn(),
        setMentionTab: vi.fn(),
        slashPickerItems: [],
        slashPickerOpen: false,
      } as unknown as Parameters<typeof useComposerKeyDown>[0]["picker"],
      quoteReply: {
        dismissQuoteReply: vi.fn(),
        stagedQuoteReply: null,
      } as unknown as Parameters<typeof useComposerKeyDown>[0]["quoteReply"],
      sending: {
        send,
      } as unknown as Parameters<typeof useComposerKeyDown>[0]["sending"],
    }),
  );
  return { handleKeyDown: result.current.handleKeyDown, send };
}

function makeEnterEvent(overrides: Record<string, unknown> = {}) {
  const preventDefault = vi.fn();
  const event = {
    altKey: false,
    ctrlKey: false,
    currentTarget: { readOnly: false },
    key: "Enter",
    keyCode: 13,
    metaKey: false,
    nativeEvent: { isComposing: false, keyCode: 13 },
    preventDefault,
    shiftKey: false,
    stopPropagation: vi.fn(),
    ...overrides,
  } as unknown as KeyboardEvent<HTMLTextAreaElement>;
  return { event, preventDefault };
}

describe("useComposerKeyDown", () => {
  it("never sends on Enter when keyCode === 229 even if isComposing is false", () => {
    const { handleKeyDown, send } = setupKeyDown({ agentWorking: true });
    const { event, preventDefault } = makeEnterEvent({
      keyCode: 229,
      nativeEvent: { isComposing: false, keyCode: 229 },
    });

    handleKeyDown(event);

    expect(send).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("lets Shift+Enter insert a newline without sending", () => {
    const { handleKeyDown, send } = setupKeyDown({ agentWorking: true });
    const { event, preventDefault } = makeEnterEvent({ shiftKey: true });

    handleKeyDown(event);

    expect(send).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("sends default delivery on plain Enter and queues on Cmd+Enter or Ctrl+Enter while working", () => {
    const { handleKeyDown, send } = setupKeyDown({ agentWorking: true });

    const plain = makeEnterEvent();
    handleKeyDown(plain.event);
    expect(plain.preventDefault).toHaveBeenCalledOnce();
    expect(send).toHaveBeenLastCalledWith();

    const cmdEnter = makeEnterEvent({ metaKey: true });
    handleKeyDown(cmdEnter.event);
    expect(cmdEnter.preventDefault).toHaveBeenCalledOnce();
    expect(send).toHaveBeenLastCalledWith("queue");

    const ctrlEnter = makeEnterEvent({ ctrlKey: true });
    handleKeyDown(ctrlEnter.event);
    expect(ctrlEnter.preventDefault).toHaveBeenCalledOnce();
    expect(send).toHaveBeenLastCalledWith("queue");

    // Cmd+Shift+Enter keeps Shift newline protection instead of queueing.
    const cmdShiftEnter = makeEnterEvent({ metaKey: true, shiftKey: true });
    handleKeyDown(cmdShiftEnter.event);
    expect(cmdShiftEnter.preventDefault).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("does not pass queue override on Cmd/Ctrl+Enter when idle", () => {
    const { handleKeyDown, send } = setupKeyDown({ agentWorking: false });

    const cmdEnter = makeEnterEvent({ metaKey: true });
    handleKeyDown(cmdEnter.event);
    expect(cmdEnter.preventDefault).toHaveBeenCalledOnce();
    expect(send).toHaveBeenLastCalledWith();

    const ctrlEnter = makeEnterEvent({ ctrlKey: true });
    handleKeyDown(ctrlEnter.event);
    expect(ctrlEnter.preventDefault).toHaveBeenCalledOnce();
    expect(send).toHaveBeenLastCalledWith();
  });
});
