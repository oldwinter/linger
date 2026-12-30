import { fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { useComposerTextarea } from "./use-composer-textarea";

function TestComposerHost({ body }: { readonly body: string }) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sheetTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const bodyRef = useRef(body);
  bodyRef.current = body;
  const pendingCaretRef = useRef<number | null>(null);
  const highlightContentRef = useRef<HTMLDivElement | null>(null);
  const attachmentIntentKeyRef = useRef<string | undefined>(undefined);
  const selectedDocumentsRef = useRef<never[]>([]);
  const selectedMentionsRef = useRef<never[]>([]);
  const selectedMentionTokensRef = useRef<Record<string, never>>({});
  const selectedSkillsRef = useRef<never[]>([]);

  useComposerTextarea({
    attachments: {
      addFiles: vi.fn(),
      attachmentIntentKeyRef,
      canAcceptFiles: true,
      replaceAttachment: vi.fn(),
      selectedFiles: [],
      setAttachmentError: vi.fn(),
      updateSelectedFiles: vi.fn(),
    } as never,
    blockQuote: {
      quote: null,
      remove: vi.fn(),
      stage: vi.fn(),
      validate: vi.fn(() => true),
    } as never,
    customHeight: null,
    draft: {
      body,
      bodyRef,
      documentContexts: [],
      highlightContentRef,
      pendingCaretRef,
      selectedDocumentsRef,
      selectedMentionsRef,
      selectedMentionTokensRef,
      selectedSkillsRef,
      setDocumentContexts: vi.fn(),
      setMessageError: vi.fn(),
      sheetTextareaRef,
      submitting: false,
      textareaRef,
      updateBody: vi.fn(),
      visibleBody: body,
    } as never,
    insertion: {
      insertEveryoneMentionAtCursor: vi.fn(),
      insertMentionAtCursor: vi.fn(),
    } as never,
    picker: {
      closePicker: vi.fn(),
      mentionQuery: null,
      rearviewComposer: { attachedEntries: [], clearAttachedEntries: vi.fn() },
      slashPickerOpen: false,
    } as never,
    quoteReply: {
      stageQuoteReply: vi.fn(),
      stagedQuoteReply: null,
    } as never,
    ref: null,
    voiceModeEntered: false,
  });

  return (
    <div className="message-composer-box">
      <textarea
        data-testid="composer-ta"
        defaultValue={body}
        ref={textareaRef}
      />
    </div>
  );
}

describe("useComposerTextarea vertical viewport resize sync (R5 P1-1)", () => {
  it("recomputes inline height and overflowY on vertical window resize when CSS max-height changes, leaving no stale clamped height", () => {
    let simulatedMaxHeight = "124px";
    const originalGetComputedStyle = window.getComputedStyle;
    const getComputedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((el, pseudo) => {
        const base = originalGetComputedStyle(el, pseudo);
        if (
          el instanceof HTMLTextAreaElement &&
          el.dataset.testid === "composer-ta"
        ) {
          return new Proxy(base, {
            get(target, prop) {
              if (prop === "maxHeight") return simulatedMaxHeight;
              if (prop === "minHeight") return "40px";
              if (prop === "lineHeight") return "22px";
              if (prop === "paddingTop") return "8px";
              if (prop === "paddingBottom") return "8px";
              const value = Reflect.get(target, prop);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return base;
      });

    try {
      const { getByTestId } = render(
        <TestComposerHost body={"Line 1\nLine 2\nLine 3\nLine 4\nLine 5"} />,
      );
      const textarea = getByTestId("composer-ta") as HTMLTextAreaElement;
      Object.defineProperty(textarea, "scrollHeight", {
        configurable: true,
        value: 188,
      });

      // Short viewport (420x300): CSS max-height 124px clamps height and enables overflow-y: auto.
      fireEvent(window, new Event("resize"));
      expect(textarea.style.height).toBe("124px");
      expect(textarea.style.overflowY).toBe("auto");

      // Grow viewport vertically (420x420): CSS max-height 244px must immediately expand inline height back to 188px!
      simulatedMaxHeight = "244px";
      fireEvent(window, new Event("resize"));
      expect(textarea.style.height).toBe("188px");
      expect(textarea.style.overflowY).toBe("hidden");

      // Shrink back to 420x300: immediately re-clamps to 124px and restores overflow-y: auto!
      simulatedMaxHeight = "124px";
      fireEvent(window, new Event("resize"));
      expect(textarea.style.height).toBe("124px");
      expect(textarea.style.overflowY).toBe("auto");
    } finally {
      getComputedStyleSpy.mockRestore();
    }
  });
});
