import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
  getTrackedConstrainedPreviewItemCount,
} from "./composer-viewport-budget";
import { MessageComposer } from "./message-composer";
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

  it("R10 Item 1: syncs 2 -> 1 -> 2 dynamic preview replacement & uploading -> ready transitions at identical budget and prunes removed nodes across 5 rounds", async () => {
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
                    />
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
    const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-ta");

    const makePreviewItem = (id: string, ready: boolean) => {
      const item = document.createElement("div");
      item.dataset.testid = id;
      if (ready) {
        const btn = document.createElement("button");
        const img = document.createElement("img");
        img.src = `blob:${id}`;
        btn.appendChild(img);
        item.appendChild(btn);
      } else {
        const span = document.createElement("span");
        span.textContent = "uploading";
        item.appendChild(span);
      }
      vi.spyOn(item, "getBoundingClientRect").mockImplementation(() => {
        const explicitH = Number.parseFloat(item.style.height);
        if (explicitH > 0) return rect(0, explicitH, 110);
        return rect(0, item.querySelector("img") ? 40 : 28, 110);
      });
      return item;
    };

    const firstItem = makePreviewItem("item-0", true);
    let secondItem = makePreviewItem("item-1", true);
    previewRegion.appendChild(firstItem);
    previewRegion.appendChild(secondItem);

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
      const total = 86 + pH + pMb + taH;
      return rect(surfaceHeight - total, total, 420);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 20;
      return rect(0, taH, 360);
    });

    fireEvent(window, new Event("resize"));
    expect(previewRegion.style.maxHeight).toBe("35px");
    expect(firstItem.style.height).toBe("35px");
    expect(secondItem.style.height).toBe("35px");
    expect(getTrackedConstrainedPreviewItemCount(previewRegion)).toBe(2);

    // Run 5 rounds of 2 -> 1 -> 2 replacement (including uploading -> ready in-place
    // DOM transition on the reused node) WITHOUT typing or resizing the viewport!
    const removedNodes: HTMLElement[] = [];
    for (let round = 1; round <= 5; round += 1) {
      const removed = secondItem;
      removedNodes.push(removed);
      await act(async () => {
        removed.remove();
      });
      await waitFor(() => {
        expect(getTrackedConstrainedPreviewItemCount(previewRegion)).toBe(1);
      });
      // Detached node must have its inline overrides cleared cleanly.
      expect(removed.style.height).toBe("");
      expect(removed.querySelector("img")?.style.minWidth).toBe("");

      // Mount replacement as uploading (28px, no img), then transition in-place to ready (40px, img).
      const replacement = makePreviewItem(`item-r${round}`, false);
      await act(async () => {
        previewRegion.appendChild(replacement);
      });
      await act(async () => {
        replacement.innerHTML = "";
        const btn = document.createElement("button");
        const img = document.createElement("img");
        img.src = `blob:ready-r${round}`;
        btn.appendChild(img);
        replacement.appendChild(btn);
      });
      await waitFor(() => {
        expect(replacement.style.height).toBe("35px");
        expect(replacement.querySelector("img")?.style.minWidth).toBe("33px");
      });
      expect(getTrackedConstrainedPreviewItemCount(previewRegion)).toBe(2);
      secondItem = replacement;
    }

    // After 5 rounds, ONLY the 2 currently live items are tracked and all 5 removed nodes remain clean.
    expect(getTrackedConstrainedPreviewItemCount(previewRegion)).toBe(2);
    for (const removed of removedNodes) {
      expect(removed.style.height).toBe("");
      expect(removed.querySelector("img")?.style.minWidth).toBe("");
    }

    // Expanding back to non-compact restores live nodes cleanly and empties the tracked set.
    surfaceHeight = 300;
    fireEvent(window, new Event("resize"));
    expect(previewRegion.style.maxHeight).toBe("");
    expect(firstItem.style.height).toBe("");
    expect(secondItem.style.height).toBe("");
    expect(secondItem.querySelector("img")?.style.minWidth).toBe("");
    expect(getTrackedConstrainedPreviewItemCount(previewRegion)).toBe(0);
  });

  it("R10 Item 2: binds production MessageComposer resize viewport per textareaRef so dual main instances (180/330) update independently and stay isolated from Thread", async () => {
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    defineGlobalProperty(window, "innerHeight", {
      configurable: true,
      value: 1000,
    });
    defineGlobalProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        addEventListener: vi.fn(),
        matches: false,
        removeEventListener: vi.fn(),
      })),
    });
    writeComposerCustomHeight(500);

    let budgetA = 180;
    let budgetB = 330;

    const renderDual = (threadState: "none" | "disabled" | "enabled") => (
      <div data-testid="dual-root">
        <div className="app-work-surface" data-testid="work-a">
          <div className="app-page-card">
            <div className="app-room-surface" data-testid="room-a">
              <header className="room-header" data-testid="header-a" />
              <div className="room-chat-column">
                <div className="room-composer-dock" data-testid="dock-a">
                  <MessageComposer initialValue="Draft A" onSend={vi.fn()} />
                </div>
              </div>
            </div>
          </div>
        </div>
        <div className="app-work-surface" data-testid="work-b">
          <div className="app-page-card">
            <div className="app-room-surface" data-testid="room-b">
              <header className="room-header" data-testid="header-b" />
              <div className="room-chat-column">
                <div className="room-composer-dock" data-testid="dock-b">
                  <MessageComposer initialValue="Draft B" onSend={vi.fn()} />
                </div>
              </div>
            </div>
          </div>
        </div>
        {threadState !== "none" ? (
          <aside className="panel-sidebar" data-open="true">
            <div className="room-composer-dock" data-testid="thread-dock">
              <MessageComposer
                ariaLabel="Reply in thread"
                disabled={threadState === "disabled"}
                initialValue="Thread reply"
                onSend={vi.fn()}
              />
            </div>
          </aside>
        ) : null}
      </div>
    );

    const { getByTestId, rerender } = render(renderDual("none"));
    const handles = await screen.findAllByTestId("composer-resize-handle");
    expect(handles).toHaveLength(2);

    const setupRoomGeometry = (suffix: "a" | "b", getBudget: () => number) => {
      const work = getByTestId(`work-${suffix}`);
      const room = getByTestId(`room-${suffix}`);
      const header = getByTestId(`header-${suffix}`);
      const dock = getByTestId(`dock-${suffix}`);
      const ta = dock.querySelector<HTMLTextAreaElement>("textarea")!;
      // surface = budget + 44 (header) + 100 (dock chrome)
      vi.spyOn(work, "getBoundingClientRect").mockImplementation(() =>
        rect(0, getBudget() + 144, 900),
      );
      vi.spyOn(room, "getBoundingClientRect").mockImplementation(() =>
        rect(0, getBudget() + 144, 900),
      );
      vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
        rect(0, 44, 900),
      );
      vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
        const taH = Number.parseFloat(ta.style.height) || getBudget();
        return rect(44, taH + 100, 900);
      });
      vi.spyOn(ta, "getBoundingClientRect").mockImplementation(() => {
        const taH = Number.parseFloat(ta.style.height) || getBudget();
        return rect(0, taH, 720);
      });
      return ta;
    };

    const taA = setupRoomGeometry("a", () => budgetA);
    const taB = setupRoomGeometry("b", () => budgetB);
    fireEvent(window, new Event("resize"));

    await waitFor(() => {
      expect(handles[0]).toHaveAttribute("aria-valuemax", "180");
      expect(handles[1]).toHaveAttribute("aria-valuemax", "330");
    });
    expect(taA.style.maxHeight).toBe("180px");
    expect(taB.style.maxHeight).toBe("330px");

    // Independently update instance A (180 -> 220): instance B MUST remain 330!
    budgetA = 220;
    fireEvent(window, new Event("resize"));
    await waitFor(() => {
      expect(handles[0]).toHaveAttribute("aria-valuemax", "220");
    });
    expect(handles[1]).toHaveAttribute("aria-valuemax", "330");
    expect(taA.style.maxHeight).toBe("220px");
    expect(taB.style.maxHeight).toBe("330px");

    // Independently update instance B (330 -> 260): instance A MUST remain 220!
    budgetB = 260;
    fireEvent(window, new Event("resize"));
    await waitFor(() => {
      expect(handles[1]).toHaveAttribute("aria-valuemax", "260");
    });
    expect(handles[0]).toHaveAttribute("aria-valuemax", "220");

    // Mount Thread composer (disabled -> enabled -> unmounted): Thread mounts 0 resize handles
    // and never disturbs either main Room instance's independent budget!
    rerender(renderDual("disabled"));
    expect(screen.getAllByTestId("composer-resize-handle")).toHaveLength(2);
    expect(handles[0]).toHaveAttribute("aria-valuemax", "220");
    expect(handles[1]).toHaveAttribute("aria-valuemax", "260");

    rerender(renderDual("enabled"));
    expect(screen.getAllByTestId("composer-resize-handle")).toHaveLength(2);
    expect(handles[0]).toHaveAttribute("aria-valuemax", "220");
    expect(handles[1]).toHaveAttribute("aria-valuemax", "260");

    rerender(renderDual("none"));
    fireEvent(window, new Event("resize"));
    expect(handles[0]).toHaveAttribute("aria-valuemax", "220");
    expect(handles[1]).toHaveAttribute("aria-valuemax", "260");
  });

  it("R11: folds failed upload alert into failed chip under tight space, uses compact-bar for standalone validation errors, restores cleanly on expand, and counts alert compression", () => {
    let surfaceHeight = 300;
    const renderAlertScene = (source: "failed-upload" | "validation") => (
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
                  body="x"
                  previewSlot={
                    <>
                      <p
                        data-attachment-error-source={source}
                        data-composer-attachment-error="true"
                        data-testid="attachment-alert"
                        id="err-r11"
                        role="alert"
                        style={{ marginBottom: "8px" }}
                      >
                        synth-503.png: Synthetic offline
                      </p>
                      <div
                        aria-label="Pending attachments"
                        data-testid="preview-region"
                        role="region"
                        style={{ marginBottom: "8px" }}
                      >
                        <div
                          data-attachment-failed="true"
                          data-testid="failed-chip"
                        >
                          <button aria-describedby="err-r11" type="button">
                            <span>synth-503.png</span>
                            <span
                              data-attachment-inline-error="true"
                              data-testid="inline-error-text"
                              style={{ display: "none" }}
                            >
                              {" · Synthetic offline"}
                            </span>
                          </button>
                        </div>
                      </div>
                    </>
                  }
                />
              </div>
            </div>
          </main>
        </div>
      </div>
    );

    const { getByTestId, rerender } = render(renderAlertScene("failed-upload"));
    const workSurface = getByTestId("work-surface");
    const safeSlot = getByTestId("another-me-arrived-banner");
    const roomSurface = getByTestId("room-surface");
    const header = getByTestId("room-header");
    const dock = getByTestId("composer-dock");
    const alertEl = getByTestId("attachment-alert");
    const previewRegion = getByTestId("preview-region");
    const failedChip = getByTestId("failed-chip");
    const inlineErrorText = getByTestId("inline-error-text");
    const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-ta");

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 26,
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
    vi.spyOn(alertEl, "getBoundingClientRect").mockImplementation(() => {
      if (alertEl.style.position === "absolute") return rect(0, 1, 1);
      const mh = Number.parseFloat(alertEl.style.maxHeight);
      return rect(0, mh > 0 ? mh : 36, 377);
    });
    vi.spyOn(previewRegion, "getBoundingClientRect").mockImplementation(() =>
      rect(0, 28, 377),
    );
    vi.spyOn(failedChip, "getBoundingClientRect").mockReturnValue(
      rect(0, 28, 176),
    );
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 26;
      const aH =
        alertEl.style.position === "absolute"
          ? 0
          : (Number.parseFloat(alertEl.style.maxHeight) || 36) +
            (Number.parseFloat(alertEl.style.marginBottom) || 8);
      const pMb = previewRegion.style.marginBottom
        ? Number.parseFloat(previewRegion.style.marginBottom)
        : 8;
      const total = 86 + aH + 28 + pMb + taH;
      return rect(surfaceHeight - total, total, 420);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 26;
      return rect(0, taH, 377);
    });

    // At 300px with 45px top safe slot: failed upload folds into failed chip (0px alert footprint),
    // keeps role="alert" full text accessible, shows inline error span, and records compression deficit!
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBe(
      "inline-in-chip",
    );
    expect(alertEl.style.position).toBe("absolute");
    expect(alertEl).toHaveTextContent("synth-503.png: Synthetic offline");
    expect(inlineErrorText.style.display).toBe("inline");
    expect(failedChip.style.maxWidth).toBe("100%");
    expect(getComposerSafeSlotCompression(workSurface)).toBeGreaterThanOrEqual(
      36,
    );

    // Re-measuring at 300px stays stably in inline-in-chip mode (zero oscillation).
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBe(
      "inline-in-chip",
    );

    // Standalone validation error must NEVER be hidden behind an older failed chip:
    // it compacts to a visible scrollable compact-bar instead.
    rerender(renderAlertScene("validation"));
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBe("compact-bar");
    expect(alertEl.style.position).toBe("");
    expect(alertEl.style.overflowY).toBe("auto");
    expect(inlineErrorText.style.display).toBe("none");

    // Expanding to 350px restores the full standard alert banner & failed chip cleanly.
    surfaceHeight = 350;
    rerender(renderAlertScene("failed-upload"));
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBeNull();
    expect(alertEl.style.position).toBe("");
    expect(alertEl.style.maxHeight).toBe("");
    expect(inlineErrorText.style.display).toBe("none");
    expect(failedChip.style.maxWidth).toBe("");
  });

  it("R12: allocates real strip width across failed chips, reveals focused overflow controls horizontally without outer scroll, and re-measures alert height on text or width change", () => {
    let surfaceHeight = 300;
    let boxWidth = 377;
    let alertNaturalHeight = 144;
    let alertMessage = `r1.png: ${"Transient server failure. ".repeat(9)}END`;
    let chipCount = 2;

    function MultiAlertHarness({
      errorText,
      failedCount,
    }: {
      errorText: string;
      failedCount: number;
    }) {
      return (
        <div className="app-shell" data-interface="simple">
          <div className="app-work-surface" data-testid="r12-work">
            <aside
              className="another-me-arrived-safe-slot"
              data-testid="r12-slot"
            />
            <div className="app-room-surface" data-testid="r12-room">
              <header className="room-header" data-testid="r12-header" />
              <div className="room-timeline" data-testid="r12-timeline" />
              <div className="room-composer-dock" data-testid="r12-dock">
                <TestComposerHost
                  body="x"
                  previewSlot={
                    <>
                      <p
                        data-attachment-error-source="failed-upload"
                        data-composer-attachment-error="true"
                        data-testid="r12-alert"
                        role="alert"
                        style={{ marginBottom: "8px" }}
                      >
                        {errorText}
                      </p>
                      <div
                        data-testid="r12-region"
                        role="region"
                        style={{
                          columnGap: "8px",
                          paddingLeft: "4px",
                          paddingRight: "4px",
                        }}
                      >
                        {Array.from({ length: failedCount }, (_, idx) => (
                          <div
                            data-attachment-failed="true"
                            data-testid={`r12-chip-${idx}`}
                            key={idx}
                          >
                            <button
                              data-testid={`r12-retry-${idx}`}
                              type="button"
                            >
                              <span>{`r${idx + 1}.png`}</span>
                              <span
                                data-attachment-inline-error="true"
                                style={{ display: "none" }}
                              >
                                {" · error"}
                              </span>
                            </button>
                            <button data-testid={`r12-rm-${idx}`} type="button">
                              x
                            </button>
                          </div>
                        ))}
                      </div>
                    </>
                  }
                />
              </div>
            </div>
          </div>
        </div>
      );
    }

    const { getByTestId, rerender } = render(
      <MultiAlertHarness errorText={alertMessage} failedCount={chipCount} />,
    );
    const work = getByTestId("r12-work");
    const slot = getByTestId("r12-slot");
    const room = getByTestId("r12-room");
    const header = getByTestId("r12-header");
    const timeline = getByTestId("r12-timeline");
    const dock = getByTestId("r12-dock");
    const alertEl = getByTestId("r12-alert");
    const box = alertEl.closest<HTMLElement>(".message-composer-box")!;
    const region = getByTestId("r12-region");
    const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-ta");

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 26,
    });
    Object.defineProperty(region, "clientWidth", {
      configurable: true,
      get: () => boxWidth,
    });
    Object.defineProperty(region, "scrollWidth", {
      configurable: true,
      get: () => (chipCount >= 3 ? 528 : boxWidth),
    });
    vi.spyOn(work, "getBoundingClientRect").mockImplementation(() =>
      rect(0, surfaceHeight, boxWidth + 43),
    );
    vi.spyOn(slot, "getBoundingClientRect").mockReturnValue(rect(0, 45, 420));
    vi.spyOn(room, "getBoundingClientRect").mockImplementation(() =>
      rect(45, surfaceHeight - 45, boxWidth + 43),
    );
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      rect(45, 56, 420),
    );
    vi.spyOn(box, "getBoundingClientRect").mockImplementation(() =>
      rect(0, 140, boxWidth),
    );
    vi.spyOn(region, "getBoundingClientRect").mockImplementation(() => ({
      bottom: 195,
      height: 35,
      left: 21,
      right: 21 + boxWidth,
      toJSON: () => ({}),
      top: 160,
      width: boxWidth,
      x: 21,
      y: 160,
    }));
    vi.spyOn(alertEl, "getBoundingClientRect").mockImplementation(() => {
      if (
        alertEl.style.position === "absolute" &&
        alertEl.style.height === "1px"
      ) {
        return rect(0, 1, 1);
      }
      // Natural in-flow OR out-of-flow probe (style.height === "auto")
      return rect(0, alertNaturalHeight, boxWidth);
    });
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 26;
      const aMb = Number.parseFloat(alertEl.style.marginBottom) || 0;
      const aH =
        alertEl.style.position === "absolute" ? 0 : alertNaturalHeight + aMb;
      const pMb = region.style.marginBottom
        ? Number.parseFloat(region.style.marginBottom)
        : 8;
      const total = 86 + aH + 35 + pMb + taH;
      return rect(surfaceHeight - total, total, boxWidth + 43);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 26;
      return rect(0, taH, boxWidth);
    });

    // 1) Two failed chips at 420x300 (377px strip) share width cleanly: floor((369 - 8)/2) = 180px each!
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBe(
      "inline-in-chip",
    );
    expect(getByTestId("r12-chip-0").style.maxWidth).toBe("180px");
    expect(getByTestId("r12-chip-1").style.maxWidth).toBe("180px");

    // 2) Three failed chips overflow horizontally (168px floor); focusing a clipped left chip scrolls ONLY region.scrollLeft!
    chipCount = 3;
    rerender(
      <MultiAlertHarness errorText={alertMessage} failedCount={chipCount} />,
    );
    fireEvent(window, new Event("resize"));
    expect(getByTestId("r12-chip-0").style.maxWidth).toBe("168px");
    region.scrollLeft = 150;
    timeline.scrollTop = 120;
    const chip0 = getByTestId("r12-chip-0");
    const retry0 = getByTestId("r12-retry-0");
    vi.spyOn(chip0, "getBoundingClientRect").mockImplementation(() => ({
      bottom: 195,
      height: 35,
      left: 25 - region.scrollLeft,
      right: 193 - region.scrollLeft,
      toJSON: () => ({}),
      top: 160,
      width: 168,
      x: 25 - region.scrollLeft,
      y: 160,
    }));
    vi.spyOn(retry0, "getBoundingClientRect").mockImplementation(() => ({
      bottom: 195,
      height: 35,
      left: 47 - region.scrollLeft,
      right: 161 - region.scrollLeft,
      toJSON: () => ({}),
      top: 160,
      width: 114,
      x: 47 - region.scrollLeft,
      y: 160,
    }));
    fireEvent.focusIn(retry0);
    expect(region.scrollLeft).toBe(0);
    expect(timeline.scrollTop).toBe(120);

    // 3) Deleting first chip shrinks alert text to short 36px error; resizing 420x340 MUST re-measure and restore standard banner!
    chipCount = 1;
    alertMessage = "r2.png: Synthetic offline";
    alertNaturalHeight = 36;
    surfaceHeight = 340;
    rerender(
      <MultiAlertHarness errorText={alertMessage} failedCount={chipCount} />,
    );
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBeNull();
    expect(alertEl.style.position).toBe("");

    // 4) Re-enter tight 420x300 with huge 2083-char error (640px narrow), then widen to 1280x800 (750px wide -> 324px tall):
    // MUST re-measure for width change and restore standard banner, then re-compact on shrink back!
    alertMessage = "long.png: 2083-char error";
    alertNaturalHeight = 640;
    surfaceHeight = 300;
    boxWidth = 377;
    rerender(
      <MultiAlertHarness errorText={alertMessage} failedCount={chipCount} />,
    );
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBe(
      "inline-in-chip",
    );

    boxWidth = 750;
    surfaceHeight = 800;
    alertNaturalHeight = 324;
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBeNull();

    boxWidth = 377;
    surfaceHeight = 300;
    alertNaturalHeight = 640;
    fireEvent(window, new Event("resize"));
    expect(alertEl.getAttribute("data-compact-error-mode")).toBe(
      "inline-in-chip",
    );
  });

  it("R13: reveals already-focused strip control after narrow resize without blur, preserves manual scroll at fixed width, handles opposite direction, and ignores focus outside strip", () => {
    let surfaceHeight = 800;
    let boxWidth = 750;
    const alertNaturalHeight = 72;

    const { getByTestId } = render(
      <div className="app-shell" data-interface="simple">
        <div className="app-work-surface" data-testid="r13-work">
          <aside
            className="another-me-arrived-safe-slot"
            data-testid="r13-slot"
          />
          <div className="app-room-surface" data-testid="r13-room">
            <header className="room-header" data-testid="r13-header" />
            <div className="room-timeline" data-testid="r13-timeline" />
            <div className="room-composer-dock" data-testid="r13-dock">
              <TestComposerHost
                body="x"
                previewSlot={
                  <>
                    <p
                      data-attachment-error-source="failed-upload"
                      data-composer-attachment-error="true"
                      data-testid="r13-alert"
                      role="alert"
                      style={{ marginBottom: "8px" }}
                    >
                      r1.png: Upload gateway 503
                    </p>
                    <div
                      data-testid="r13-region"
                      role="region"
                      style={{
                        columnGap: "8px",
                        marginBottom: "8px",
                        paddingLeft: "4px",
                        paddingRight: "4px",
                      }}
                    >
                      {[0, 1, 2].map((idx) => (
                        <div
                          data-attachment-failed="true"
                          data-testid={`r13-chip-${idx}`}
                          key={idx}
                        >
                          <button
                            data-testid={`r13-retry-${idx}`}
                            type="button"
                          >
                            <span>{`r${idx + 1}.png`}</span>
                            <span
                              data-attachment-inline-error="true"
                              style={{ display: "none" }}
                            >
                              {" · Upload 503"}
                            </span>
                          </button>
                          <button data-testid={`r13-rm-${idx}`} type="button">
                            x
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                }
              />
            </div>
          </div>
        </div>
      </div>,
    );

    const work = getByTestId("r13-work");
    const slot = getByTestId("r13-slot");
    const room = getByTestId("r13-room");
    const header = getByTestId("r13-header");
    const timeline = getByTestId("r13-timeline");
    const dock = getByTestId("r13-dock");
    const alertEl = getByTestId("r13-alert");
    const box = alertEl.closest<HTMLElement>(".message-composer-box")!;
    const region = getByTestId("r13-region");
    const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-ta");

    Object.defineProperty(textarea, "scrollHeight", {
      configurable: true,
      value: 26,
    });
    Object.defineProperty(region, "clientWidth", {
      configurable: true,
      get: () => boxWidth,
    });
    Object.defineProperty(region, "scrollWidth", {
      configurable: true,
      get: () => Math.max(boxWidth, 528),
    });
    vi.spyOn(work, "getBoundingClientRect").mockImplementation(() =>
      rect(0, surfaceHeight, boxWidth + 43),
    );
    vi.spyOn(slot, "getBoundingClientRect").mockReturnValue(rect(0, 45, 420));
    vi.spyOn(room, "getBoundingClientRect").mockImplementation(() =>
      rect(45, surfaceHeight - 45, boxWidth + 43),
    );
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      rect(45, 56, 420),
    );
    vi.spyOn(box, "getBoundingClientRect").mockImplementation(() =>
      rect(0, 140, boxWidth),
    );
    vi.spyOn(region, "getBoundingClientRect").mockImplementation(() => ({
      bottom: 195,
      height: 35,
      left: 21,
      right: 21 + boxWidth,
      toJSON: () => ({}),
      top: 160,
      width: boxWidth,
      x: 21,
      y: 160,
    }));
    vi.spyOn(alertEl, "getBoundingClientRect").mockImplementation(() => {
      if (
        alertEl.style.position === "absolute" &&
        alertEl.style.height === "1px"
      ) {
        return rect(0, 1, 1);
      }
      return rect(0, alertNaturalHeight, boxWidth);
    });
    vi.spyOn(dock, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 26;
      const aMb = Number.parseFloat(alertEl.style.marginBottom) || 0;
      const aH =
        alertEl.style.position === "absolute" ? 0 : alertNaturalHeight + aMb;
      const pMb = region.style.marginBottom
        ? Number.parseFloat(region.style.marginBottom)
        : 8;
      const total = 86 + aH + 35 + pMb + taH;
      return rect(surfaceHeight - total, total, boxWidth + 43);
    });
    vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
      const taH = Number.parseFloat(textarea.style.height) || 26;
      return rect(0, taH, boxWidth);
    });

    for (let idx = 0; idx < 3; idx += 1) {
      const chip = getByTestId(`r13-chip-${idx}`);
      const retry = getByTestId(`r13-retry-${idx}`);
      const rm = getByTestId(`r13-rm-${idx}`);
      const offset = 4 + idx * 176;
      vi.spyOn(chip, "getBoundingClientRect").mockImplementation(() => ({
        bottom: 195,
        height: 35,
        left: 21 + offset - region.scrollLeft,
        right: 21 + offset + 168 - region.scrollLeft,
        toJSON: () => ({}),
        top: 160,
        width: 168,
        x: 21 + offset - region.scrollLeft,
        y: 160,
      }));
      vi.spyOn(retry, "getBoundingClientRect").mockImplementation(() => ({
        bottom: 195,
        height: 35,
        left: 21 + offset + 22 - region.scrollLeft,
        right: 21 + offset + 134 - region.scrollLeft,
        toJSON: () => ({}),
        top: 160,
        width: 112,
        x: 21 + offset + 22 - region.scrollLeft,
        y: 160,
      }));
      vi.spyOn(rm, "getBoundingClientRect").mockImplementation(() => ({
        bottom: 195,
        height: 35,
        left: 21 + offset + 134 - region.scrollLeft,
        right: 21 + offset + 166 - region.scrollLeft,
        toJSON: () => ({}),
        top: 160,
        width: 32,
        x: 21 + offset + 134 - region.scrollLeft,
        y: 160,
      }));
    }

    // Baseline at 1280x800: focus r3 remove button while all 3 chips fit
    fireEvent(window, new Event("resize"));
    const rm3 = getByTestId("r13-rm-2");
    rm3.focus();
    expect(document.activeElement).toBe(rm3);
    expect(region.scrollLeft).toBe(0);
    timeline.scrollTop = 90;

    let blurCount = 0;
    let extraFocusCount = 0;
    rm3.addEventListener("blur", () => {
      blurCount += 1;
    });
    region.addEventListener("focusin", () => {
      extraFocusCount += 1;
    });

    // Shrink 1280x800 -> 420x300 without touching focus: r3 chip revealed cleanly
    surfaceHeight = 300;
    boxWidth = 377;
    fireEvent(window, new Event("resize"));
    expect(document.activeElement).toBe(rm3);
    expect(blurCount).toBe(0);
    expect(extraFocusCount).toBe(0);
    expect(region.scrollLeft).toBe(151);
    expect(timeline.scrollTop).toBe(90);

    // Manual horizontal scroll at fixed width must NOT snap back on re-measure
    region.scrollLeft = 0;
    fireEvent(window, new Event("resize"));
    expect(region.scrollLeft).toBe(0);

    // Wide -> narrow round-trip re-reveals focused r3 cleanly
    surfaceHeight = 800;
    boxWidth = 750;
    region.scrollLeft = 0;
    fireEvent(window, new Event("resize"));
    surfaceHeight = 300;
    boxWidth = 377;
    fireEvent(window, new Event("resize"));
    expect(document.activeElement).toBe(rm3);
    expect(region.scrollLeft).toBe(151);

    // Opposite direction: focus r1 (leftmost), pre-scroll right, then resize width -> scrolls left to 0
    const retry1 = getByTestId("r13-retry-0");
    retry1.focus();
    region.scrollLeft = 151;
    boxWidth = 390;
    fireEvent(window, new Event("resize"));
    expect(document.activeElement).toBe(retry1);
    expect(region.scrollLeft).toBe(0);

    // Focus outside strip (textarea): resizing at already-compacted state keeps manual scrollLeft untouched
    textarea.focus();
    region.scrollLeft = 60;
    boxWidth = 377;
    fireEvent(window, new Event("resize"));
    expect(document.activeElement).toBe(textarea);
    expect(region.scrollLeft).toBe(60);
  });
});
