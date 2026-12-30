import { act, fireEvent, render } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import { computeFloatingArrivalLayout } from "../another-me-arrived-layout";
import {
  getComposerSafeSlotCompression,
  publishRoomComposerAvailableHeight,
} from "./composer-viewport-budget";
import { useComposerTextarea } from "./use-composer-textarea";

function TestComposerHost({
  body,
  customHeight = null,
}: {
  readonly body: string;
  readonly customHeight?: number | null;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sheetTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const bodyRef = useRef(body);
  useLayoutEffect(() => {
    bodyRef.current = body;
  }, [body]);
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
    customHeight,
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
      <div className="message-composer-editor">
        <div
          className="message-composer-highlight-content"
          ref={highlightContentRef}
        />
        <textarea
          data-testid="composer-ta"
          defaultValue={body}
          ref={textareaRef}
        />
      </div>
    </div>
  );
}

function rect(top: number, height: number, width = 420): DOMRect {
  return {
    bottom: top + height,
    height,
    left: 0,
    right: width,
    toJSON: () => ({}),
    top,
    width,
    x: 0,
    y: top,
  };
}

describe("useComposerTextarea vertical viewport resize sync (R5 P1-1)", () => {
  afterEach(() => {
    publishRoomComposerAvailableHeight(null);
    vi.restoreAllMocks();
  });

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

  it("R6 F2: clears stale inline maxHeight and recomputes on same-viewport Simple <-> Expert toggle (narrow auto & wide custom)", async () => {
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 600,
    });
    let interfaceMode: "expert" | "simple" = "simple";
    let surfaceHeight = 300;

    const { container, getByTestId, rerender } = render(
      <div className="app-shell" data-interface={interfaceMode}>
        <div className="app-work-surface" data-testid="work-surface">
          <div className="app-page-card">
            <main className="app-room-surface" data-testid="room-surface">
              <header className="room-header" data-testid="room-header" />
              <div className="room-chat-column">
                <div
                  className="simple-strip"
                  data-testid="simple-strip"
                  style={{ display: "block" }}
                />
                <div className="room-composer-dock" data-testid="composer-dock">
                  <TestComposerHost
                    body={"Line 1\nLine 2\nLine 3\nLine 4\nLine 5"}
                  />
                </div>
              </div>
            </main>
          </div>
        </div>
      </div>,
    );

    const shell = container.querySelector<HTMLElement>(".app-shell")!;
    const workSurface = getByTestId("work-surface");
    const roomSurface = getByTestId("room-surface");
    const header = getByTestId("room-header");
    const simpleStrip = getByTestId("simple-strip");
    const dock = getByTestId("composer-dock");
    const textarea = getByTestId("composer-ta") as HTMLTextAreaElement;

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 260,
    });
    const mockGeometries = () => {
      vi.spyOn(workSurface, "getBoundingClientRect").mockImplementation(() =>
        rect(0, surfaceHeight),
      );
      vi.spyOn(roomSurface, "getBoundingClientRect").mockImplementation(() =>
        rect(0, surfaceHeight),
      );
      vi.spyOn(header, "getBoundingClientRect").mockImplementation(() =>
        rect(0, 56),
      );
      vi.spyOn(simpleStrip, "getBoundingClientRect").mockImplementation(() =>
        interfaceMode === "simple" ? rect(56, 32) : rect(56, 0),
      );
      vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
        const taH = Number.parseFloat(textarea.style.height) || 120;
        const dockChrome = interfaceMode === "simple" ? 72 : 68;
        return rect(surfaceHeight - (taH + dockChrome), taH + dockChrome);
      });
      vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
        const taH = Number.parseFloat(textarea.style.height) || 120;
        return rect(0, taH);
      });
    };
    mockGeometries();

    // Narrow 300px Simple mode: 300 - 56 (header) - 32 (simple strip) - 72 (dock chrome) = 140px
    fireEvent(window, new Event("resize"));
    expect(textarea.style.maxHeight).toBe("140px");
    expect(textarea.style.height).toBe("140px");
    expect(textarea.style.overflowY).toBe("auto");

    // Toggle Simple -> Expert at the EXACT SAME 300px viewport (no window resize event!):
    // MutationObserver on .app-shell[data-interface] must clear stale 140px inline maxHeight -> 176px!
    interfaceMode = "expert";
    await act(async () => {
      shell.setAttribute("data-interface", "expert");
      await Promise.resolve();
    });
    expect(textarea.style.maxHeight).toBe("176px");
    expect(textarea.style.height).toBe("176px");

    // Wide custom height mode (surfaceHeight = 360, customHeight = 250):
    // Expert available = 360 - 56 - 68 = 236, viewportMax = min(600, round(600*0.55)) = 330 -> capped at 236px.
    surfaceHeight = 360;
    rerender(
      <div className="app-shell" data-interface="expert">
        <div className="app-work-surface" data-testid="work-surface">
          <div className="app-page-card">
            <main className="app-room-surface" data-testid="room-surface">
              <header className="room-header" data-testid="room-header" />
              <div className="room-chat-column">
                <div className="simple-strip" data-testid="simple-strip" />
                <div className="room-composer-dock" data-testid="composer-dock">
                  <TestComposerHost
                    body={"Line 1\nLine 2\nLine 3\nLine 4\nLine 5"}
                    customHeight={250}
                  />
                </div>
              </div>
            </main>
          </div>
        </div>
      </div>,
    );
    expect(textarea.style.maxHeight).toBe("236px");
    expect(textarea.style.height).toBe("236px");

    // Toggle Expert -> Simple at SAME 360px height: clears stale 236px -> 360 - 56 - 32 - 72 = 200px!
    interfaceMode = "simple";
    await act(async () => {
      shell.setAttribute("data-interface", "simple");
      await Promise.resolve();
    });
    expect(textarea.style.maxHeight).toBe("200px");
    expect(textarea.style.height).toBe("200px");

    // Toggle back Simple -> Expert at SAME 360px height: restores 236px!
    interfaceMode = "expert";
    await act(async () => {
      shell.setAttribute("data-interface", "expert");
      await Promise.resolve();
    });
    expect(textarea.style.maxHeight).toBe("236px");
    expect(textarea.style.height).toBe("236px");
  });

  it("R6 F3: separates automatic 400px cap from custom height cap so 1000px viewport keeps 500px custom height up to 550px max", () => {
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 1000,
    });
    const originalGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const base = originalGetComputedStyle(el, pseudo);
      if (
        el instanceof HTMLTextAreaElement &&
        el.dataset.testid === "composer-ta"
      ) {
        return new Proxy(base, {
          get(target, prop) {
            if (prop === "maxHeight") return "400px";
            if (prop === "minHeight") return "40px";
            if (prop === "lineHeight") return "22px";
            const value = Reflect.get(target, prop);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
      return base;
    });

    const { getByTestId, rerender } = render(
      <div className="app-work-surface" data-testid="work-surface">
        <div className="app-page-card">
          <main className="app-room-surface" data-testid="room-surface">
            <header className="room-header" data-testid="room-header" />
            <div className="room-chat-column">
              <div className="room-composer-dock" data-testid="composer-dock">
                <TestComposerHost
                  body={"Line ".repeat(120)}
                  customHeight={null}
                />
              </div>
            </div>
          </main>
        </div>
      </div>,
    );

    const workSurface = getByTestId("work-surface");
    const roomSurface = getByTestId("room-surface");
    const header = getByTestId("room-header");
    const dock = getByTestId("composer-dock");
    const textarea = getByTestId("composer-ta") as HTMLTextAreaElement;

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 520,
    });
    vi.spyOn(workSurface, "getBoundingClientRect").mockReturnValue(
      rect(0, 1000, 1280),
    );
    vi.spyOn(roomSurface, "getBoundingClientRect").mockReturnValue(
      rect(0, 1000, 1280),
    );
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      rect(0, 56, 1280),
    );
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 400;
      return rect(1000 - (taH + 68), taH + 68, 1280);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 400;
      return rect(0, taH, 720);
    });

    // Automatic mode stays capped at 400px (CSS automatic cap).
    fireEvent(window, new Event("resize"));
    expect(textarea.style.height).toBe("400px");
    expect(textarea.style.overflowY).toBe("auto");

    // User custom height 500px on 1000px viewport must stay 500px (cap = 550px, NOT 400px!).
    rerender(
      <div className="app-work-surface" data-testid="work-surface">
        <div className="app-page-card">
          <main className="app-room-surface" data-testid="room-surface">
            <header className="room-header" data-testid="room-header" />
            <div className="room-chat-column">
              <div className="room-composer-dock" data-testid="composer-dock">
                <TestComposerHost
                  body={"Line ".repeat(120)}
                  customHeight={500}
                />
              </div>
            </div>
          </main>
        </div>
      </div>,
    );
    expect(textarea.style.maxHeight).toBe("550px");
    expect(textarea.style.height).toBe("500px");
    expect(textarea.style.overflowY).toBe("auto");
  });

  it("R6 F1: accounts for safe-slot compression deficit so floating exit check never oscillates", () => {
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 300,
    });
    const { getByTestId } = render(
      <div className="app-work-surface" data-testid="work-surface">
        <div className="contents" data-arrival-top-slot="">
          <aside
            className="another-me-arrived-safe-slot"
            data-safe-slot="top"
            data-testid="another-me-arrived-banner"
          />
        </div>
        <div className="app-page-card">
          <main className="app-room-surface" data-testid="room-surface">
            <header className="room-header" data-testid="room-header" />
            <div className="room-chat-column">
              <div className="room-composer-dock" data-testid="composer-dock">
                <TestComposerHost
                  body={"Line 1\nLine 2\nLine 3\nLine 4\nLine 5"}
                />
              </div>
            </div>
          </main>
        </div>
      </div>,
    );

    const workSurface = getByTestId("work-surface");
    const safeSlot = getByTestId("another-me-arrived-banner");
    const roomSurface = getByTestId("room-surface");
    const header = getByTestId("room-header");
    const dock = getByTestId("composer-dock");
    const textarea = getByTestId("composer-ta") as HTMLTextAreaElement;

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 180,
    });
    vi.spyOn(workSurface, "getBoundingClientRect").mockReturnValue(
      rect(0, 300, 420),
    );
    vi.spyOn(safeSlot, "getBoundingClientRect").mockReturnValue(
      rect(0, 45, 420),
    );
    vi.spyOn(roomSurface, "getBoundingClientRect").mockReturnValue(
      rect(45, 255, 420),
    );
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      rect(45, 56, 420),
    );
    // Simulate dock chrome including 48px pending image preview = 116px non-textarea height.
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 128;
      return rect(300 - (taH + 116), taH + 116, 420);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 128;
      return rect(0, taH, 377);
    });

    fireEvent(window, new Event("resize"));
    // With 45px safe slot + 56px header + 116px dock chrome -> textarea caps at 83px!
    // Without safe slot it would be 128px -> recorded compression deficit is 45px!
    expect(textarea.style.height).toBe("83px");
    expect(textarea.style.overflowY).toBe("auto");
    expect(getComposerSafeSlotCompression(workSurface)).toBe(45);

    // Floating layout exit check subtracts the 45px compression deficit so it stays stably in safe-slot!
    const layout = computeFloatingArrivalLayout(workSurface, {
      wasInFlowSafeSlot: true,
    });
    expect(layout?.flowSafeSlot).toBe("top");
  });
});
