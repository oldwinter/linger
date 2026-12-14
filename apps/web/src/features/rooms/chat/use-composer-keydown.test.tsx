import { renderHook } from "@testing-library/react";
import type { KeyboardEvent } from "react";
import { describe, expect, it, vi } from "vitest";

import { useComposerKeyDown } from "./use-composer-keydown";

describe("useComposerKeyDown Chinese IME dual-check", () => {
  it("never sends on Enter when keyCode === 229 even if isComposing is false", () => {
    const send = vi.fn();
    const { result } = renderHook(() =>
      useComposerKeyDown({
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

    const preventDefault = vi.fn();
    const event = {
      altKey: false,
      ctrlKey: false,
      currentTarget: { readOnly: false },
      key: "Enter",
      keyCode: 229,
      metaKey: false,
      nativeEvent: { isComposing: false, keyCode: 229 },
      preventDefault,
      shiftKey: false,
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent<HTMLTextAreaElement>;

    result.current.handleKeyDown(event);

    expect(send).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
