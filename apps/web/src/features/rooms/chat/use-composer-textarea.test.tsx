import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";

import { computeFloatingArrivalLayout } from "../another-me-arrived-layout";
import {
  clearChatUxPreferences,
  writeComposerCustomHeight,
} from "./chat-ux-lingerx/chat-ux-preferences";
import { useComposerResizeViewport } from "./chat-ux-lingerx/use-composer-resize";
import {
  getComposerSafeSlotCompression,
  getRoomComposerAvailableHeightSnapshot,
  getRoomComposerEditorHeightSnapshot,
} from "./composer-viewport-budget";
import { useComposerTextarea } from "./use-composer-textarea";

function TestComposerHost({
  body,
  customHeight = null,
  previewSlot = null,
  voiceModeEntered = false,
}: {
  readonly body: string;
  readonly customHeight?: number | null;
  readonly previewSlot?: ReactNode;
  readonly voiceModeEntered?: boolean;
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
    voiceModeEntered,
  });

  return (
    <div className="message-composer-box" data-testid="composer-box">
      {previewSlot}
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
    cleanup();
    clearChatUxPreferences();
    localStorage.clear();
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
              if (prop === "boxSizing") return "border-box";
              if (prop === "lineHeight") return "20px";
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

  it("R8 P1-A & R9 Item 2: preserves raw desired custom height (500px) when safe slot clamps prop (275px) and isolates main Room from Thread panel mount/unmount", () => {
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 560,
    });
    writeComposerCustomHeight(500);
    function ThreadSidebarComposer() {
      const resize = useComposerResizeViewport(false);
      return (
        <aside className="panel-sidebar" data-open="true">
          <div className="room-composer-dock" data-testid="thread-dock">
            <TestComposerHost
              body="Thread draft"
              customHeight={resize.customHeight}
            />
          </div>
        </aside>
      );
    }

    const renderScene = (showThread: boolean) => (
      <div className="app-work-surface" data-testid="work-surface">
        <div className="app-page-card">
          <main className="app-room-surface" data-testid="room-surface">
            <header className="room-header" data-testid="room-header" />
            <div className="room-chat-column">
              <div className="room-composer-dock" data-testid="composer-dock">
                <TestComposerHost
                  body={"Line ".repeat(80)}
                  customHeight={275}
                />
              </div>
            </div>
          </main>
        </div>
        {showThread ? <ThreadSidebarComposer /> : null}
        <aside
          className="another-me-arrived-safe-slot"
          data-safe-slot="bottom"
          data-testid="another-me-arrived-banner"
        />
      </div>
    );

    const { getAllByTestId, getByTestId, rerender } = render(
      renderScene(false),
    );

    const workSurface = getByTestId("work-surface");
    const safeSlot = getByTestId("another-me-arrived-banner");
    const roomSurface = getByTestId("room-surface");
    const header = getByTestId("room-header");
    const dock = getByTestId("composer-dock");
    const textarea = getAllByTestId("composer-ta")[0] as HTMLTextAreaElement;

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 340,
    });
    vi.spyOn(workSurface, "getBoundingClientRect").mockReturnValue(
      rect(0, 560, 800),
    );
    vi.spyOn(safeSlot, "getBoundingClientRect").mockReturnValue(
      rect(515, 45, 800),
    );
    vi.spyOn(roomSurface, "getBoundingClientRect").mockReturnValue(
      rect(0, 515, 800),
    );
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(rect(0, 44, 800));
    // 560 - 44 (header) - 196 (dock chrome + preview + footer) = 320 without slot -> capped by 560*0.55 = 308!
    // With 45px bottom safe slot -> 320 - 45 = 275 -> compression = 308 - 275 = 33px!
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 275;
      return rect(515 - (taH + 196), taH + 196, 800);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 275;
      return rect(0, taH, 720);
    });

    fireEvent(window, new Event("resize"));
    expect(textarea.style.height).toBe("275px");
    expect(textarea.style.maxHeight).toBe("275px");
    expect(getComposerSafeSlotCompression(workSurface)).toBe(33);
    expect(getRoomComposerAvailableHeightSnapshot(textarea)).toBe(275);
    expect(getRoomComposerEditorHeightSnapshot(textarea)).toBe(275);

    // Mount and unmount a disabled Thread composer inside .panel-sidebar:
    // main Room's desired custom height, compression deficit, and live metrics MUST stay intact!
    rerender(renderScene(true));
    expect(getRoomComposerAvailableHeightSnapshot(textarea)).toBe(275);
    expect(getRoomComposerEditorHeightSnapshot(textarea)).toBe(275);
    rerender(renderScene(false));
    fireEvent(window, new Event("resize"));
    expect(textarea.style.height).toBe("275px");
    expect(getComposerSafeSlotCompression(workSurface)).toBe(33);
    expect(getRoomComposerAvailableHeightSnapshot(textarea)).toBe(275);
    expect(getRoomComposerEditorHeightSnapshot(textarea)).toBe(275);

    // Raw gap between header (44 + 12 = 56) and dock top (515 - 471 = 44, - 10 = 34):
    // raw = -22; effective = -22 + 45 - 33 = -10 < 52 -> stays locked in bottom safe slot!
    document.documentElement.setAttribute("data-desktop-shell", "");
    try {
      const layout = computeFloatingArrivalLayout(workSurface, {
        wasInFlowSafeSlot: true,
      });
      expect(layout?.flowSafeSlot).toBe("bottom");
    } finally {
      document.documentElement.removeAttribute("data-desktop-shell");
    }
  });

  it("R9 Item 3: synchronizes preview child item height and thumbnail minWidth when compacting below 40px and restores on expand", () => {
    let surfaceHeight = 294;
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
              <div className="room-timeline" data-testid="room-timeline" />
              <div className="room-composer-dock" data-testid="composer-dock">
                <TestComposerHost
                  body={"Line ".repeat(30)}
                  previewSlot={
                    <div
                      aria-label="Pending attachments"
                      data-testid="preview-region"
                      role="region"
                      style={{ marginBottom: "8px" }}
                    >
                      <div data-testid="preview-item">
                        <button type="button">
                          <img
                            alt=""
                            data-testid="preview-img"
                            src="blob:test"
                          />
                        </button>
                      </div>
                    </div>
                  }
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
    const previewRegion = getByTestId("preview-region");
    const previewItem = getByTestId("preview-item");
    const previewImg = getByTestId("preview-img");
    const textarea = getByTestId("composer-ta") as HTMLTextAreaElement;

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 140,
    });
    vi.spyOn(workSurface, "getBoundingClientRect").mockImplementation(() =>
      rect(0, surfaceHeight, 420),
    );
    vi.spyOn(safeSlot, "getBoundingClientRect").mockReturnValue(
      rect(0, 45, 420),
    );
    vi.spyOn(roomSurface, "getBoundingClientRect").mockImplementation(() =>
      rect(45, surfaceHeight - 45, 420),
    );
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      rect(45, 56, 420),
    );
    vi.spyOn(previewRegion, "getBoundingClientRect").mockImplementation(() => {
      const h = Number.parseFloat(previewRegion.style.maxHeight) || 40;
      return rect(0, h, 360);
    });
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 20;
      const pH = Number.parseFloat(previewRegion.style.maxHeight) || 40;
      const pMb = previewRegion.style.marginBottom
        ? Number.parseFloat(previewRegion.style.marginBottom)
        : 8;
      // 86px non-preview dock chrome (actions + Simple footer + padding)
      const total = 86 + pH + pMb + taH;
      return rect(surfaceHeight - total, total, 420);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 20;
      return rect(0, taH, 360);
    });

    // At 294px: 294 - 45 (slot) - 56 (header) - 50 (timeline) - 86 (chrome) = 57px.
    // With 2px compact margin + 20px single-line floor -> preview shrinks to 35px and syncs child item!
    fireEvent(window, new Event("resize"));
    expect(previewRegion.style.maxHeight).toBe("35px");
    expect(previewItem.style.height).toBe("35px");
    expect(previewImg.style.minWidth).toBe("33px");

    // Re-measuring at the same 294px stays stably at 35px (cached natural height prevents oscillation).
    fireEvent(window, new Event("resize"));
    expect(previewRegion.style.maxHeight).toBe("35px");
    expect(previewItem.style.height).toBe("35px");

    // Expanding by +6px restores natural 40px height cleanly with no inline child overrides.
    surfaceHeight = 300;
    fireEvent(window, new Event("resize"));
    expect(previewRegion.style.maxHeight).toBe("");
    expect(previewItem.style.height).toBe("");
    expect(previewImg.style.minWidth).toBe("");
  });

  it("R8 P1-C: deducts .app-work-surface 40px top padding and intermediate vertical borders without double-counting safe slot", () => {
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 380,
    });
    const { getByTestId } = render(
      <div
        className="app-work-surface"
        data-testid="work-surface"
        style={{ paddingTop: "40px" }}
      >
        <div className="contents" data-arrival-top-slot="">
          <aside
            className="another-me-arrived-safe-slot"
            data-safe-slot="top"
            data-testid="another-me-arrived-banner"
          />
        </div>
        <div
          className="app-page-card"
          style={{ borderTop: "2px solid transparent" }}
        >
          <main className="app-room-surface" data-testid="room-surface">
            <header className="room-header" data-testid="room-header" />
            <div className="room-chat-column">
              <div className="room-timeline" data-testid="room-timeline" />
              <div className="room-composer-dock" data-testid="composer-dock">
                <TestComposerHost body={"Line ".repeat(60)} />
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
      value: 260,
    });
    vi.spyOn(workSurface, "getBoundingClientRect").mockReturnValue(
      rect(0, 380, 1280),
    );
    vi.spyOn(safeSlot, "getBoundingClientRect").mockReturnValue(
      rect(40, 45, 1280),
    );
    vi.spyOn(roomSurface, "getBoundingClientRect").mockReturnValue(
      rect(85, 295, 1280),
    );
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      rect(85, 56, 1280),
    );
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 120;
      return rect(380 - (taH + 68), taH + 68, 1280);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 120;
      return rect(0, taH, 720);
    });

    fireEvent(window, new Event("resize"));
    // 380 - 40 (work-surface paddingTop) - 45 (safe slot, counted once!) - 2 (page-card border)
    // - 56 (header) - 68 (dock chrome) - 50 (timeline reserve) = 119px!
    expect(textarea.style.maxHeight).toBe("119px");
    expect(textarea.style.height).toBe("119px");
  });

  it("R8 P2-B: clears stale normal-mode maxHeight (124px) on Normal -> Voice -> Normal handoff and overrides CSS min-height (40px) at 24px budget", () => {
    let surfaceHeight = 300;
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
              if (prop === "minHeight") return el.style.minHeight || "40px";
              if (prop === "maxHeight") return el.style.maxHeight || "400px";
              if (prop === "boxSizing") return "border-box";
              if (prop === "lineHeight") return "20px";
              if (prop === "paddingTop") return el.style.paddingTop || "6px";
              if (prop === "paddingBottom")
                return el.style.paddingBottom || "6px";
              if (prop === "getPropertyValue") {
                return (name: string) => {
                  if (name === "min-height")
                    return el.style.minHeight || "40px";
                  if (name === "max-height")
                    return el.style.maxHeight || "400px";
                  if (name === "line-height") return "20px";
                  if (name === "padding-top")
                    return el.style.paddingTop || "6px";
                  if (name === "padding-bottom")
                    return el.style.paddingBottom || "6px";
                  return target.getPropertyValue(name);
                };
              }
              const value = Reflect.get(target, prop);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        }
        return base;
      });
    // Override scrollHeight ONLY for the voice-mode mirror textarea (avoiding
    // any global document.createElement mock that conflicts with Electron's
    // WebviewTag overload) and restore the prototype descriptor in finally.
    const ownTextareaScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "scrollHeight",
    );
    const inheritedScrollHeight =
      ownTextareaScrollHeight ??
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        if (this.dataset.voiceModeMeasure === "true") {
          return 144;
        }
        return inheritedScrollHeight?.get
          ? (inheritedScrollHeight.get.call(this) as number)
          : 0;
      },
    });

    try {
      defineGlobalProperty(window, "innerHeight", {
        configurable: true,
        value: 600,
      });
      const renderTree = (voiceModeEntered: boolean) => (
        <div className="app-work-surface" data-testid="work-surface">
          <div className="app-page-card">
            <main className="app-room-surface" data-testid="room-surface">
              <header className="room-header" data-testid="room-header" />
              <div className="room-chat-column">
                <div className="room-composer-dock" data-testid="composer-dock">
                  <TestComposerHost
                    body={"Line ".repeat(50)}
                    voiceModeEntered={voiceModeEntered}
                  />
                </div>
              </div>
            </main>
          </div>
        </div>
      );
      const { getByTestId, rerender } = render(renderTree(false));
      const workSurface = getByTestId("work-surface");
      const roomSurface = getByTestId("room-surface");
      const header = getByTestId("room-header");
      const dock = getByTestId("composer-dock");
      const textarea = getByTestId("composer-ta") as HTMLTextAreaElement;

      Object.defineProperty(textarea, "scrollHeight", {
        configurable: true,
        value: 200,
      });
      Object.defineProperty(textarea, "clientWidth", {
        configurable: true,
        value: 300,
      });
      vi.spyOn(workSurface, "getBoundingClientRect").mockImplementation(() =>
        rect(0, surfaceHeight, 420),
      );
      vi.spyOn(roomSurface, "getBoundingClientRect").mockImplementation(() =>
        rect(0, surfaceHeight, 420),
      );
      vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
        rect(0, 56, 420),
      );
      vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
        const taH = Number.parseFloat(textarea.style.height) || 124;
        return rect(surfaceHeight - (taH + 120), taH + 120, 420);
      });
      vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
        const taH = Number.parseFloat(textarea.style.height) || 124;
        return rect(0, taH, 300);
      });

      // Normal mode at surfaceHeight=300: available = 300 - 56 - 120 = 124px -> sets maxHeight=124px.
      fireEvent(window, new Event("resize"));
      expect(textarea.style.maxHeight).toBe("124px");
      expect(textarea.style.height).toBe("124px");

      // Expand surface to 340 (available = 164px) and enter Voice Mode:
      // stale 124px maxHeight MUST be cleared so 144px voice content fits unclipped!
      surfaceHeight = 340;
      rerender(renderTree(true));
      expect(textarea.style.maxHeight).toBe("160px");
      expect(textarea.style.height).toBe("144px");
      expect(textarea.style.overflowY).toBe("hidden");

      // Shrink surface to 200 (available = 24px < CSS min-height 40px):
      // voice mode overrides minHeight so CSS min-height 40px does not push it open!
      surfaceHeight = 200;
      fireEvent(window, new Event("resize"));
      expect(textarea.style.height).toBe("24px");
      expect(textarea.style.minHeight).toBe("24px");
      expect(textarea.style.maxHeight).toBe("24px");
      expect(textarea.style.overflowY).toBe("auto");

      // Exit Voice Mode back to Normal Mode at surfaceHeight=340:
      // symmetrically restores normal mode layout without stale voice clamps!
      surfaceHeight = 340;
      rerender(renderTree(false));
      expect(textarea.style.minHeight).toBe("");
      expect(textarea.style.maxHeight).toBe("164px");
      expect(textarea.style.height).toBe("164px");
      expect(textarea.style.overflowY).toBe("auto");
    } finally {
      if (ownTextareaScrollHeight) {
        Object.defineProperty(
          HTMLTextAreaElement.prototype,
          "scrollHeight",
          ownTextareaScrollHeight,
        );
      } else {
        Reflect.deleteProperty(HTMLTextAreaElement.prototype, "scrollHeight");
      }
      getComputedStyleSpy.mockRestore();
    }
  });

  it("R8 P3 & R9 Item 1: restores dock minHeight and textarea height/overflow/maxHeight/multiline before rethrowing on measurement failure", () => {
    const { getByTestId } = render(
      <div className="app-work-surface">
        <div className="app-page-card">
          <main className="app-room-surface">
            <header className="room-header" />
            <div className="room-chat-column">
              <div
                className="room-composer-dock"
                data-testid="composer-dock"
                style={{ minHeight: "12px" }}
              >
                <TestComposerHost body="Initial multiline draft" />
              </div>
            </div>
          </main>
        </div>
      </div>,
    );
    const dock = getByTestId("composer-dock");
    const box = getByTestId("composer-box");
    const textarea = getByTestId("composer-ta") as HTMLTextAreaElement;
    textarea.style.height = "400px";
    textarea.style.overflowY = "auto";
    textarea.style.maxHeight = "400px";
    box.dataset.multiline = "true";
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(rect(0, 480, 720));
    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      get() {
        throw new Error("simulated layout probe failure");
      },
    });
    let caughtError: unknown = null;
    const onError = (event: ErrorEvent) => {
      event.preventDefault();
      caughtError = event.error;
    };
    window.addEventListener("error", onError);
    try {
      fireEvent(window, new Event("resize"));
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toBe(
      "simulated layout probe failure",
    );
    expect(dock.style.minHeight).toBe("12px");
    expect(textarea.style.height).toBe("400px");
    expect(textarea.style.overflowY).toBe("auto");
    expect(textarea.style.maxHeight).toBe("400px");
    expect(box.dataset.multiline).toBe("true");
  });
});
