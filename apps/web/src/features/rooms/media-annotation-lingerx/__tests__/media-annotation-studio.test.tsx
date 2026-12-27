import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import {
  MessageComposer,
  type MessageComposerHandle,
} from "../../chat/message-composer";
import { MessageFileAttachment } from "../../files/message-file-attachment";
import * as canvasModule from "../media-annotation-canvas";
import {
  MediaAnnotationHost,
  useOptionalMediaAnnotationHost,
} from "../media-annotation-context";
import { mediaAnnotationEntryMessages } from "../media-annotation-entry.messages";
import { resolveCanonicalTimestampPlacement } from "../media-annotation-geometry";
import { mediaAnnotationMessages } from "../media-annotation.messages";
import { MediaAnnotationStudio } from "../media-annotation-studio";
import * as videoCaptureModule from "../media-annotation-video-capture";

function stubStageBounds(
  stageRect: { width: number; height: number } = { width: 600, height: 400 },
  viewportRect: { width: number; height: number } = {
    width: 800,
    height: 600,
  },
) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.dataset?.annotationStage === "true") {
        return {
          bottom: stageRect.height,
          height: stageRect.height,
          left: 0,
          right: stageRect.width,
          toJSON: () => ({}),
          top: 0,
          width: stageRect.width,
          x: 0,
          y: 0,
        };
      }
      return {
        bottom: viewportRect.height,
        height: viewportRect.height,
        left: 0,
        right: viewportRect.width,
        toJSON: () => ({}),
        top: 0,
        width: viewportRect.width,
        x: 0,
        y: 0,
      };
    },
  );
}

function stubCanvasExportSuccess() {
  vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
    naturalHeight: 800,
    naturalWidth: 1200,
  } as HTMLImageElement);
  return vi
    .spyOn(canvasModule, "renderAnnotatedImageFile")
    .mockImplementation(async ({ filename }) => ({
      file: new File(["annotated-png"], filename, { type: "image/png" }),
      height: 800,
      ok: true,
      width: 1200,
    }));
}

function stubObjectUrls() {
  let seq = 0;
  const createUrl = vi.fn(() => `blob:annotated-test-${++seq}`);
  const revokeUrl = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = createUrl;
      static override revokeObjectURL = revokeUrl;
    },
  );
  return { createUrl, revokeUrl };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MediaAnnotationStudio interactions", () => {
  it("supports pin/box placement, undo, Esc discard confirmation, and Cmd+Enter submit", async () => {
    stubStageBounds();
    const renderSpy = stubCanvasExportSuccess();
    const onClose = vi.fn();
    const onSubmit = vi.fn(() => ({ ok: true as const }));

    render(
      <MediaAnnotationStudio
        onClose={onClose}
        onSubmit={onSubmit}
        request={{
          filename: "dashboard.png",
          kind: "image",
          src: "blob:dashboard",
        }}
        sessionId={1}
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 120,
      clientY: 80,
      pointerId: 1,
    });

    const noteInput = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(noteInput, {
      target: { value: "Increase title font size" },
    });
    fireEvent.keyDown(noteInput, { key: "Enter" });
    expect(
      screen.queryByTestId("media-annotation-note-popover"),
    ).not.toBeInTheDocument();

    // Switch to Box tool and test tiny accidental drag (ignored)
    fireEvent.click(screen.getByTestId("media-annotation-tool-box"));
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 200,
      clientY: 200,
      pointerId: 2,
    });
    fireEvent.pointerMove(stage, {
      button: 0,
      clientX: 204,
      clientY: 204,
      pointerId: 2,
    });
    fireEvent.pointerUp(stage, {
      button: 0,
      clientX: 204,
      clientY: 204,
      pointerId: 2,
    });
    expect(screen.queryByTestId("annotation-box-2")).not.toBeInTheDocument();

    // Drag a real box #2
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 300,
      clientY: 200,
      pointerId: 3,
    });
    fireEvent.pointerMove(stage, {
      button: 0,
      clientX: 480,
      clientY: 320,
      pointerId: 3,
    });
    fireEvent.pointerUp(stage, {
      button: 0,
      clientX: 480,
      clientY: 320,
      pointerId: 3,
    });
    expect(screen.getByTestId("annotation-box-2")).toBeVisible();

    const boxInput = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(boxInput, { target: { value: "Lighten CTA border" } });
    fireEvent.keyDown(boxInput, { key: "Enter" });

    // Undo removes note edit, then second Undo removes box #2
    fireEvent.keyDown(window, { ctrlKey: true, key: "z" });
    fireEvent.keyDown(window, { ctrlKey: true, key: "z" });
    expect(screen.queryByTestId("annotation-box-2")).not.toBeInTheDocument();

    // Re-add box #2
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 300,
      clientY: 200,
      pointerId: 4,
    });
    fireEvent.pointerMove(stage, {
      button: 0,
      clientX: 480,
      clientY: 320,
      pointerId: 4,
    });
    fireEvent.pointerUp(stage, {
      button: 0,
      clientX: 480,
      clientY: 320,
      pointerId: 4,
    });
    const boxInput2 = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(boxInput2, { target: { value: "Lighten CTA border" } });
    fireEvent.keyDown(boxInput2, { key: "Enter" });

    // Close button shows discard guard first when annotations exist
    fireEvent.click(screen.getByTestId("media-annotation-close"));
    expect(screen.getByTestId("media-annotation-discard-guard")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();

    // Submit with Ctrl+Enter exports annotated PNG and structured numbered text
    fireEvent.keyDown(window, { ctrlKey: true, key: "Enter" });
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledOnce();
    });
    expect(renderSpy).toHaveBeenCalledOnce();
    expect(onSubmit).toHaveBeenCalledWith(1, {
      files: [
        expect.objectContaining({
          name: "dashboard-annotated.png",
          type: "image/png",
        }),
      ],
      replaceAttachmentClientId: undefined,
      text: "Annotations for this image:\n1. Increase title font size\n2. Lighten CTA border",
    });
  });

  it("ignores IME composition Enter, Cmd+Enter, and Escape when isComposing=false and keyCode=229", async () => {
    stubStageBounds();
    stubCanvasExportSuccess();
    const onClose = vi.fn();
    const onSubmit = vi.fn(() => ({ ok: true as const }));

    render(
      <MediaAnnotationStudio
        onClose={onClose}
        onSubmit={onSubmit}
        request={{
          filename: "ime.png",
          kind: "image",
          src: "blob:ime",
        }}
        sessionId={1}
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 150,
      clientY: 120,
      pointerId: 1,
    });

    const input = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(input, { target: { value: "ni" } });

    // WebKit/CJK IME edge case: isComposing is false while keyCode is 229.
    fireEvent.keyDown(input, {
      isComposing: false,
      key: "Enter",
      keyCode: 229,
    });
    expect(
      screen.getByTestId("media-annotation-note-popover"),
    ).toBeInTheDocument();

    fireEvent.keyDown(input, {
      isComposing: false,
      key: "Enter",
      keyCode: 229,
      metaKey: true,
    });
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.keyDown(input, {
      isComposing: false,
      key: "Escape",
      keyCode: 229,
    });
    expect(
      screen.getByTestId("media-annotation-note-popover"),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("flushes unconfirmed inline note text on direct submit click without requiring Enter first", async () => {
    stubStageBounds();
    stubCanvasExportSuccess();
    const onSubmit = vi.fn(() => ({ ok: true as const }));

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={onSubmit}
        request={{
          filename: "unconfirmed.png",
          kind: "image",
          src: "blob:unconfirmed",
        }}
        sessionId={1}
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 180,
      clientY: 140,
      pointerId: 1,
    });

    const input = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(input, {
      target: { value: "Keep this unconfirmed note" },
    });

    // Click "Put in composer" directly without pressing Enter first.
    fireEvent.click(screen.getByTestId("media-annotation-submit"));
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledOnce();
    });
    expect(onSubmit).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        text: "Annotations for this image:\n1. Keep this unconfirmed note",
      }),
    );
  });

  it("keeps first picked video frame intact instead of entering a dead loading screen on immediate Undo", async () => {
    stubStageBounds();
    vi.spyOn(videoCaptureModule, "captureVideoElementFrame").mockReturnValue({
      frame: {
        dataUrl: "data:image/png;base64,FIRST_FRAME",
        naturalHeight: 720,
        naturalWidth: 1280,
        timestampSec: 8.4,
      },
      ok: true,
    });

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: 30,
          filename: "picker-start.mp4",
          initialTimestampSec: 8.4,
          kind: "video",
          videoUrl: "blob:picker-start",
        }}
        sessionId={1}
      />,
    );

    const picker = await screen.findByTestId("media-annotation-video-picker");
    const pickerVideo = picker.querySelector("video")!;
    vi.spyOn(pickerVideo, "pause").mockImplementation(() => {});
    act(() => {
      fireEvent.loadedData(pickerVideo);
    });
    fireEvent.click(screen.getByTestId("media-annotation-capture-moment"));

    expect(await screen.findByTestId("media-annotation-stage")).toBeVisible();
    // Immediate Undo is disabled because capturing frame 1 is the session baseline.
    expect(screen.getByTestId("media-annotation-undo")).toBeDisabled();
    fireEvent.keyDown(window, { ctrlKey: true, key: "z" });
    expect(screen.getByTestId("media-annotation-stage")).toBeVisible();
  });

  it("docks the inline note popover inside the outer viewport for tall 800x8000 screenshots", async () => {
    stubStageBounds({ height: 600, width: 60 }, { height: 640, width: 1000 });

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          filename: "long-page.png",
          kind: "image",
          src: "blob:long-page",
        }}
        sessionId={1}
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    const img = stage.querySelector("img")!;
    Object.defineProperties(img, {
      naturalHeight: { configurable: true, value: 8000 },
      naturalWidth: { configurable: true, value: 800 },
    });
    fireEvent.load(img);

    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 30,
      clientY: 200,
      pointerId: 1,
    });

    const popover = await screen.findByTestId("media-annotation-note-popover");
    const viewport = screen.getByTestId("media-annotation-viewport");
    expect(popover).toHaveAttribute("data-popover-mode", "docked");
    expect(stage.contains(popover)).toBe(false);
    expect(viewport.contains(popover)).toBe(true);
  });

  it("allows Cmd/Ctrl+Enter submit when an existing pin marker button has keyboard focus", async () => {
    stubStageBounds();
    stubCanvasExportSuccess();
    const onSubmit = vi.fn(() => ({ ok: true as const }));

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={onSubmit}
        request={{
          filename: "focus-shortcut.png",
          kind: "image",
          src: "blob:focus",
        }}
        sessionId={1}
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 150,
      clientY: 150,
      pointerId: 1,
    });
    const input = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(input, { target: { value: "Check spacing" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const pinButton = screen.getByTestId("annotation-pin-1");
    pinButton.focus();
    fireEvent.keyDown(pinButton, { ctrlKey: true, key: "Enter" });

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledOnce();
    });
  });

  it("preserves exact horizontal anchor x when dragging an edge-offset pin purely vertically", async () => {
    stubStageBounds({ height: 563, width: 1000 }, { height: 700, width: 1100 });
    const renderSpy = stubCanvasExportSuccess();
    const onSubmit = vi.fn(() => ({ ok: true as const }));

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={onSubmit}
        request={{
          filename: "edge-drag.png",
          kind: "image",
          src: "blob:edge-drag",
        }}
        sessionId={1}
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    // Drop pin at x = 998 / 1000 = 0.998, y = 281.5 / 563 = 0.5
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 998,
      clientY: 281.5,
      pointerId: 1,
    });
    const noteInput = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(noteInput, { target: { value: "Edge detail" } });
    fireEvent.keyDown(noteInput, { key: "Enter" });

    // Grab the inward-offset badge center (well left of 998) and drag straight down by 5px.
    const pinButton = screen.getByTestId("annotation-pin-1");
    const badgeLeftPct = Number.parseFloat(pinButton.style.left);
    const badgeCenterX = (badgeLeftPct / 100) * 1000;
    expect(badgeCenterX).toBeLessThan(980);

    fireEvent.pointerDown(pinButton, {
      button: 0,
      clientX: badgeCenterX,
      clientY: 281.5,
      pointerId: 2,
    });
    fireEvent.pointerMove(stage, {
      button: 0,
      clientX: badgeCenterX,
      clientY: 286.5,
      pointerId: 2,
    });
    fireEvent.pointerUp(stage, {
      button: 0,
      clientX: badgeCenterX,
      clientY: 286.5,
      pointerId: 2,
    });

    fireEvent.click(screen.getByTestId("media-annotation-submit"));
    await waitFor(() => {
      expect(renderSpy).toHaveBeenCalledOnce();
    });
    const exportedPin = renderSpy.mock.calls[0]![0].annotations[0]!;
    expect(exportedPin.kind).toBe("pin");
    if (exportedPin.kind === "pin") {
      expect(exportedPin.x).toBeCloseTo(0.998, 4);
      expect(exportedPin.y).toBeCloseTo(286.5 / 563, 4);
    }
  });

  it("blocks Ctrl/Cmd+Alt+Arrow and Ctrl/Cmd+Shift+T sidebar shortcuts (including extra modifiers) while open", async () => {
    stubStageBounds();
    const outerSidebarShortcut = vi.fn();
    window.addEventListener("keydown", outerSidebarShortcut);

    try {
      render(
        <MediaAnnotationStudio
          onClose={vi.fn()}
          onSubmit={vi.fn(() => ({ ok: true as const }))}
          request={{
            filename: "sidebar-guard.png",
            kind: "image",
            src: "blob:sidebar-guard",
          }}
          sessionId={1}
        />,
      );

      const pinTool = screen.getByTestId("media-annotation-tool-pin");
      pinTool.focus();
      fireEvent.keyDown(pinTool, {
        altKey: true,
        ctrlKey: true,
        key: "ArrowRight",
      });
      fireEvent.keyDown(pinTool, {
        altKey: true,
        key: "ArrowLeft",
        metaKey: true,
      });
      fireEvent.keyDown(pinTool, {
        altKey: true,
        ctrlKey: true,
        key: "ArrowRight",
        shiftKey: true,
      });
      fireEvent.keyDown(pinTool, {
        altKey: true,
        ctrlKey: true,
        key: "t",
        shiftKey: true,
      });
      fireEvent.keyDown(pinTool, {
        key: "T",
        metaKey: true,
        shiftKey: true,
      });
      expect(outerSidebarShortcut).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", outerSidebarShortcut);
    }
  });

  it("shows readable alert without crashing when a CORS-restricted video fails frame capture", () => {
    const onClose = vi.fn();
    render(
      <MediaAnnotationStudio
        onClose={onClose}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: 45,
          filename: "external-clip.mp4",
          initialError: "cors_restricted",
          initialTimestampSec: 14,
          kind: "video",
          videoUrl: "https://external.example/video.mp4",
        }}
        sessionId={1}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "This external video cannot be captured due to security restrictions",
    );
    expect(screen.getByTestId("media-annotation-submit")).toBeDisabled();
    fireEvent.click(screen.getByTestId("media-annotation-close"));
    expect(onClose).toHaveBeenCalledWith(1);
  });

  it("matches live preview video timestamp placement 1:1 with real Canvas export across critical boundary points", async () => {
    // Realistic Canvas 2D measureText (0.60em monospace advance, different from
    // the 0.66em fallback) shared by both preview and real PNG export.
    const fakeCtx = {
      arc: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      drawImage: vi.fn(),
      fill: vi.fn(),
      fillStyle: "",
      fillText: vi.fn(),
      font: "",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high" as ImageSmoothingQuality,
      lineCap: "butt" as CanvasLineCap,
      lineTo: vi.fn(),
      lineWidth: 1,
      measureText: vi.fn(function (
        this: CanvasRenderingContext2D,
        text: string,
      ) {
        const match = /(\d+(?:\.\d+)?)px/u.exec(this.font);
        const px = match ? Number(match[1]) : 16;
        return { width: text.length * px * 0.6 } as TextMetrics;
      }),
      moveTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      restore: vi.fn(),
      rotate: vi.fn(),
      save: vi.fn(),
      shadowBlur: 0,
      shadowColor: "",
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      stroke: vi.fn(),
      strokeStyle: "",
      textAlign: "left" as CanvasTextAlign,
      textBaseline: "alphabetic" as CanvasTextBaseline,
      translate: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((
      id: string,
    ) => (id === "2d" ? fakeCtx : null)) as HTMLCanvasElement["getContext"]);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob(["png-data"], { type: "image/png" }));
    });
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 1080,
      naturalWidth: 1920,
    } as HTMLImageElement);

    // Viewport 1080x623 yields exact 1044x587 stage for 1920x1080 video.
    stubStageBounds({ height: 587, width: 1044 }, { height: 623, width: 1080 });

    const fourCorners = [
      { x: 0.075, y: 0.064 },
      { x: 0.94, y: 0.064 },
      { x: 0.075, y: 0.936 },
      { x: 0.94, y: 0.936 },
    ];

    const boundaryScenarios: readonly {
      readonly name: string;
      readonly points: readonly { readonly x: number; readonly y: number }[];
      readonly secondFrameSec?: number;
      readonly timestampLabel: string;
      readonly timestampSec: number;
    }[] = [
      {
        name: "single pin at (153/1044, 38/587) with 00:14",
        points: [{ x: 153 / 1044, y: 38 / 587 }],
        timestampLabel: "00:14",
        timestampSec: 14,
      },
      {
        name: "4 corners + 5th pin at (442/1044, 38/587) with 00:14",
        points: [...fourCorners, { x: 442 / 1044, y: 38 / 587 }],
        timestampLabel: "00:14",
        timestampSec: 14,
      },
      {
        name: "4 corners + 5th pin at (430/1044, 38/587) with 00:14.9",
        points: [...fourCorners, { x: 430 / 1044, y: 38 / 587 }],
        secondFrameSec: 14.1,
        timestampLabel: "00:14.9",
        timestampSec: 14.9,
      },
    ];

    for (const scenario of boundaryScenarios) {
      vi.mocked(fakeCtx.fillText).mockClear();
      const onSubmit = vi.fn(() => ({ ok: true as const }));
      if (scenario.secondFrameSec !== undefined) {
        vi.spyOn(
          videoCaptureModule,
          "captureVideoElementFrame",
        ).mockReturnValue({
          frame: {
            dataUrl: "data:image/png;base64,FRAME_ALT",
            naturalHeight: 1080,
            naturalWidth: 1920,
            timestampSec: scenario.secondFrameSec,
          },
          ok: true,
        });
      }

      const { unmount } = render(
        <MediaAnnotationStudio
          onClose={vi.fn()}
          onSubmit={onSubmit}
          request={{
            durationSec: 45,
            filename: "boundary-parity.mp4",
            initialFrame: {
              dataUrl: "data:image/png;base64,FRAME_MAIN",
              naturalHeight: 1080,
              naturalWidth: 1920,
              timestampSec: scenario.timestampSec,
            },
            initialTimestampSec: scenario.timestampSec,
            kind: "video",
            videoUrl: "blob:boundary-parity",
          }}
          sessionId={1}
        />,
      );

      if (scenario.secondFrameSec !== undefined) {
        // Add same-second sibling frame (14.1s) with an annotation so both
        // 00:14.1 and 00:14.9 are exported with tenths precision.
        fireEvent.click(screen.getByTestId("media-annotation-add-moment"));
        const picker = await screen.findByTestId(
          "media-annotation-video-picker",
        );
        const pickerVideo = picker.querySelector("video")!;
        vi.spyOn(pickerVideo, "pause").mockImplementation(() => {});
        act(() => {
          fireEvent.loadedData(pickerVideo);
        });
        fireEvent.click(screen.getByTestId("media-annotation-capture-moment"));
        const siblingStage = screen.getByTestId("media-annotation-stage");
        fireEvent.pointerDown(siblingStage, {
          button: 0,
          clientX: 522,
          clientY: 293,
          pointerId: 99,
        });
        const siblingInput = await screen.findByTestId(
          "media-annotation-note-input",
        );
        fireEvent.keyDown(siblingInput, { key: "Enter" });
        fireEvent.click(await screen.findByTestId("filmstrip-frame-00:14.9"));
      }

      const stage = screen.getByTestId("media-annotation-stage");
      for (let i = 0; i < scenario.points.length; i += 1) {
        const pt = scenario.points[i]!;
        fireEvent.pointerDown(stage, {
          button: 0,
          clientX: pt.x * 1044,
          clientY: pt.y * 587,
          pointerId: i + 1,
        });
        const input = await screen.findByTestId("media-annotation-note-input");
        fireEvent.keyDown(input, { key: "Enter" });
      }

      const pillEl = screen.getByTestId("media-annotation-stage-timestamp");
      expect(pillEl, scenario.name).toHaveTextContent(scenario.timestampLabel);
      const previewLeftPct = Number.parseFloat(pillEl.style.left);
      const previewTopPct = Number.parseFloat(pillEl.style.top);
      const previewWidthPct = Number.parseFloat(pillEl.style.width);
      const previewHeightPct = Number.parseFloat(pillEl.style.height);
      const previewOrientation = pillEl.getAttribute("data-orientation");

      // Submit through the real Canvas PNG export path and assert exact parity.
      fireEvent.click(screen.getByTestId("media-annotation-submit"));
      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledOnce();
      });

      const exportedCanonical = resolveCanonicalTimestampPlacement({
        annotations: scenario.points.map((pt, idx) => ({
          id: `p-${idx + 1}`,
          kind: "pin" as const,
          note: "",
          number: idx + 1,
          x: pt.x,
          y: pt.y,
        })),
        label: scenario.timestampLabel,
        measureContext: fakeCtx,
        naturalHeight: 1080,
        naturalWidth: 1920,
      });

      expect(previewOrientation, scenario.name).toBe(
        exportedCanonical.pill.orientation,
      );
      expect(previewLeftPct, scenario.name).toBeCloseTo(
        (exportedCanonical.pill.x / 1920) * 100,
        2,
      );
      expect(previewTopPct, scenario.name).toBeCloseTo(
        (exportedCanonical.pill.y / 1080) * 100,
        2,
      );
      expect(previewWidthPct, scenario.name).toBeCloseTo(
        (exportedCanonical.pill.width / 1920) * 100,
        2,
      );
      expect(previewHeightPct, scenario.name).toBeCloseTo(
        (exportedCanonical.pill.height / 1080) * 100,
        2,
      );

      // Verify the actual Canvas fillText call drew on the exact same edge & text origin.
      const tsExportCall = vi
        .mocked(fakeCtx.fillText)
        .mock.calls.find(([text]) => text === scenario.timestampLabel);
      expect(tsExportCall, scenario.name).toBeDefined();
      const exportTextX = Number(tsExportCall![1]);
      const exportTextY = Number(tsExportCall![2]);
      expect(exportTextX / 1920, scenario.name).toBeGreaterThanOrEqual(
        previewLeftPct / 100,
      );
      expect(exportTextX / 1920, scenario.name).toBeLessThanOrEqual(
        (previewLeftPct + previewWidthPct) / 100,
      );
      expect(exportTextY / 1080, scenario.name).toBeGreaterThanOrEqual(
        previewTopPct / 100,
      );
      expect(exportTextY / 1080, scenario.name).toBeLessThanOrEqual(
        (previewTopPct + previewHeightPct) / 100,
      );

      unmount();
    }
  });

  it("hides the duplicate stage timestamp when extreme aspect ratios shrink its preview short edge below 12px while keeping the header timestamp", () => {
    // 364px narrow viewport displaying a 2048x32 ultra-flat strip -> stage 348x5px
    stubStageBounds({ height: 5, width: 348 }, { height: 480, width: 364 });

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: 30,
          filename: "ultra-flat-strip.mp4",
          initialFrame: {
            dataUrl: "data:image/png;base64,FLAT_STRIP",
            naturalHeight: 32,
            naturalWidth: 2048,
            timestampSec: 14,
          },
          initialTimestampSec: 14,
          kind: "video",
          videoUrl: "blob:ultra-flat-strip",
        }}
        sessionId={1}
      />,
    );

    expect(
      screen.getByTestId("media-annotation-header-timestamp"),
    ).toHaveTextContent("00:14");
    expect(
      screen.queryByTestId("media-annotation-stage-timestamp"),
    ).not.toBeInTheDocument();
  });

  it("preserves identical 00:14.9 precision and edge placement across preview, PNG export, filename, and summary text when a same-second sibling frame is unannotated or cleared", async () => {
    const fakeCtx = {
      arc: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      drawImage: vi.fn(),
      fill: vi.fn(),
      fillStyle: "",
      fillText: vi.fn(),
      font: "",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high" as ImageSmoothingQuality,
      lineCap: "butt" as CanvasLineCap,
      lineTo: vi.fn(),
      lineWidth: 1,
      measureText: vi.fn(function (
        this: CanvasRenderingContext2D,
        text: string,
      ) {
        const match = /(\d+(?:\.\d+)?)px/u.exec(this.font);
        const px = match ? Number(match[1]) : 16;
        return { width: text.length * px * 0.6 } as TextMetrics;
      }),
      moveTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      restore: vi.fn(),
      rotate: vi.fn(),
      save: vi.fn(),
      shadowBlur: 0,
      shadowColor: "",
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      stroke: vi.fn(),
      strokeStyle: "",
      textAlign: "left" as CanvasTextAlign,
      textBaseline: "alphabetic" as CanvasTextBaseline,
      translate: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((
      id: string,
    ) => (id === "2d" ? fakeCtx : null)) as HTMLCanvasElement["getContext"]);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob(["png-data"], { type: "image/png" }));
    });
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 1080,
      naturalWidth: 1920,
    } as HTMLImageElement);

    stubStageBounds({ height: 587, width: 1044 }, { height: 623, width: 1080 });

    const fourCorners = [
      { x: 0.075, y: 0.064 },
      { x: 0.94, y: 0.064 },
      { x: 0.075, y: 0.936 },
      { x: 0.94, y: 0.936 },
    ];

    const scenarios: readonly {
      readonly annotateThenClearFirstFrame: boolean;
      readonly name: string;
      readonly points: readonly { readonly x: number; readonly y: number }[];
    }[] = [
      {
        annotateThenClearFirstFrame: false,
        name: "unannotated 14.1s + single pin on 14.9s at (164/1044, 38/587)",
        points: [{ x: 164 / 1044, y: 38 / 587 }],
      },
      {
        annotateThenClearFirstFrame: false,
        name: "unannotated 14.1s + 4 corners & 5th pin on 14.9s at (436/1044, 38/587)",
        points: [...fourCorners, { x: 436 / 1044, y: 38 / 587 }],
      },
      {
        annotateThenClearFirstFrame: true,
        name: "14.1s annotated then cleared while kept in filmstrip + 14.9s pinned at (164/1044, 38/587)",
        points: [{ x: 164 / 1044, y: 38 / 587 }],
      },
    ];

    for (const scenario of scenarios) {
      vi.mocked(fakeCtx.fillText).mockClear();
      const onSubmit = vi.fn(() => ({ ok: true as const }));
      vi.spyOn(videoCaptureModule, "captureVideoElementFrame").mockReturnValue({
        frame: {
          dataUrl: "data:image/png;base64,FRAME_14_9",
          naturalHeight: 1080,
          naturalWidth: 1920,
          timestampSec: 14.9,
        },
        ok: true,
      });

      const { unmount } = render(
        <MediaAnnotationStudio
          onClose={vi.fn()}
          onSubmit={onSubmit}
          request={{
            durationSec: 45,
            filename: "same-sec.mp4",
            initialFrame: {
              dataUrl: "data:image/png;base64,FRAME_14_1",
              naturalHeight: 1080,
              naturalWidth: 1920,
              timestampSec: 14.1,
            },
            initialTimestampSec: 14.1,
            kind: "video",
            videoUrl: "blob:same-sec",
          }}
          sessionId={1}
        />,
      );

      if (scenario.annotateThenClearFirstFrame) {
        const firstStage = screen.getByTestId("media-annotation-stage");
        fireEvent.pointerDown(firstStage, {
          button: 0,
          clientX: 522,
          clientY: 293,
          pointerId: 10,
        });
        const firstInput = await screen.findByTestId(
          "media-annotation-note-input",
        );
        fireEvent.change(firstInput, { target: { value: "Temporary note" } });
        fireEvent.keyDown(firstInput, { key: "Enter" });
      }

      // Add 14.9s frame into the filmstrip
      fireEvent.click(screen.getByTestId("media-annotation-add-moment"));
      const picker = await screen.findByTestId("media-annotation-video-picker");
      const pickerVideo = picker.querySelector("video")!;
      vi.spyOn(pickerVideo, "pause").mockImplementation(() => {});
      act(() => {
        fireEvent.loadedData(pickerVideo);
      });
      fireEvent.click(screen.getByTestId("media-annotation-capture-moment"));

      const stage = screen.getByTestId("media-annotation-stage");
      for (let i = 0; i < scenario.points.length; i += 1) {
        const pt = scenario.points[i]!;
        fireEvent.pointerDown(stage, {
          button: 0,
          clientX: pt.x * 1044,
          clientY: pt.y * 587,
          pointerId: i + 1,
        });
        const input = await screen.findByTestId("media-annotation-note-input");
        fireEvent.change(input, { target: { value: `Pin ${i + 1}` } });
        fireEvent.keyDown(input, { key: "Enter" });
      }

      if (scenario.annotateThenClearFirstFrame) {
        // Switch back to 14.1s, clear its annotations (keeping it in filmstrip), then return to 14.9s
        fireEvent.click(screen.getByTestId("filmstrip-frame-00:14.1"));
        fireEvent.click(screen.getByTestId("media-annotation-clear"));
        fireEvent.click(screen.getByTestId("filmstrip-frame-00:14.9"));
      }

      const pillEl = screen.getByTestId("media-annotation-stage-timestamp");
      expect(pillEl, scenario.name).toHaveTextContent("00:14.9");
      const previewLeftPct = Number.parseFloat(pillEl.style.left);
      const previewTopPct = Number.parseFloat(pillEl.style.top);
      const previewWidthPct = Number.parseFloat(pillEl.style.width);
      const previewHeightPct = Number.parseFloat(pillEl.style.height);

      fireEvent.click(screen.getByTestId("media-annotation-submit"));
      await waitFor(() => {
        expect(onSubmit).toHaveBeenCalledOnce();
      });

      // Only the annotated 14.9s frame is exported, retaining 00:14.9 across filename, text, and PNG!
      expect(onSubmit, scenario.name).toHaveBeenCalledWith(1, {
        files: [
          expect.objectContaining({
            name: "same-sec-00-14.9-annotated.png",
            type: "image/png",
          }),
        ],
        text: expect.stringContaining("[00:14.9] #1 Pin 1"),
      });

      const tsExportCall = vi
        .mocked(fakeCtx.fillText)
        .mock.calls.find(([text]) => text === "00:14.9");
      expect(tsExportCall, scenario.name).toBeDefined();
      const exportTextX = Number(tsExportCall![1]);
      const exportTextY = Number(tsExportCall![2]);
      expect(exportTextX / 1920, scenario.name).toBeGreaterThanOrEqual(
        previewLeftPct / 100,
      );
      expect(exportTextX / 1920, scenario.name).toBeLessThanOrEqual(
        (previewLeftPct + previewWidthPct) / 100,
      );
      expect(exportTextY / 1080, scenario.name).toBeGreaterThanOrEqual(
        previewTopPct / 100,
      );
      expect(exportTextY / 1080, scenario.name).toBeLessThanOrEqual(
        (previewTopPct + previewHeightPct) / 100,
      );

      unmount();
    }
  });

  it("hides the duplicate stage timestamp on a 390x219 narrow stage when interactive pins overlap the scaled pill while keeping the header timestamp", async () => {
    stubStageBounds({ height: 219, width: 390 }, { height: 500, width: 406 });

    render(
      <MediaAnnotationStudio
        onClose={vi.fn()}
        onSubmit={vi.fn(() => ({ ok: true as const }))}
        request={{
          durationSec: 30,
          filename: "narrow-overlap.mp4",
          initialFrame: {
            dataUrl: "data:image/png;base64,NARROW_STAGE",
            naturalHeight: 1080,
            naturalWidth: 1920,
            timestampSec: 14,
          },
          initialTimestampSec: 14,
          kind: "video",
          videoUrl: "blob:narrow-overlap",
        }}
        sessionId={1}
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    // Drop two tight pins near top-left at (39, 35) and (21, 35) on 390x219 stage
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 39,
      clientY: 35,
      pointerId: 1,
    });
    fireEvent.keyDown(
      await screen.findByTestId("media-annotation-note-input"),
      {
        key: "Enter",
      },
    );
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 21,
      clientY: 35,
      pointerId: 2,
    });
    fireEvent.keyDown(
      await screen.findByTestId("media-annotation-note-input"),
      {
        key: "Enter",
      },
    );

    // Header timestamp stays visible; duplicate overlapping stage pill hides cleanly
    expect(
      screen.getByTestId("media-annotation-header-timestamp"),
    ).toHaveTextContent("00:14");
    expect(
      screen.queryByTestId("media-annotation-stage-timestamp"),
    ).not.toBeInTheDocument();
  });
});

describe("async export cancellation, session isolation, and chat media integration", () => {
  it("drops stale async PNG exports after discard/reopen and deduplicates rapid Cmd+Enter re-entry", async () => {
    stubStageBounds();
    stubObjectUrls();
    vi.spyOn(canvasModule, "loadImageElement").mockResolvedValue({
      naturalHeight: 800,
      naturalWidth: 1200,
    } as HTMLImageElement);

    let resolveFirstExport:
      | ((value: canvasModule.CanvasExportResult) => void)
      | undefined;
    const renderSpy = vi
      .spyOn(canvasModule, "renderAnnotatedImageFile")
      .mockImplementation(
        () =>
          new Promise<canvasModule.CanvasExportResult>((resolve) => {
            resolveFirstExport = resolve;
          }),
      );

    function PendingExportHarness() {
      const composerRef = useRef<MessageComposerHandle>(null);
      return (
        <MediaAnnotationHost composerRef={composerRef} enabled>
          <MessageComposer
            attachmentEnabled
            initialValue="Original draft"
            onSend={vi.fn()}
            ref={composerRef}
          />
        </MediaAnnotationHost>
      );
    }

    render(<PendingExportHarness />);
    const fileInput = screen.getByLabelText("Choose message attachments");
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["img"], "draft-ui.png", { type: "image/png" })],
      },
    });

    fireEvent.click(
      await screen.findByTestId("composer-pending-image-annotate"),
    );
    const stage = await screen.findByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 150,
      clientY: 120,
      pointerId: 1,
    });
    const input = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(input, { target: { value: "Stale export note" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Rapid repeated Ctrl+Enter triggers export only once due to synchronous re-entry lock.
    fireEvent.keyDown(window, { ctrlKey: true, key: "Enter" });
    fireEvent.keyDown(window, { ctrlKey: true, key: "Enter" });
    fireEvent.keyDown(window, { ctrlKey: true, key: "Enter" });
    await waitFor(() => {
      expect(renderSpy).toHaveBeenCalledTimes(1);
    });

    // Discard while PNG encoding is still in flight.
    fireEvent.click(screen.getByTestId("media-annotation-close"));
    fireEvent.click(
      await screen.findByTestId("media-annotation-discard-confirm"),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("media-annotation-stage"),
      ).not.toBeInTheDocument();
    });

    // Reopen a fresh session BEFORE the stale Promise settles.
    fireEvent.click(screen.getByTestId("composer-pending-image-annotate"));
    expect(await screen.findByTestId("media-annotation-stage")).toBeVisible();

    // Now settle the stale PNG export from session 1.
    await act(async () => {
      resolveFirstExport?.({
        file: new File(["stale"], "draft-ui-annotated.png", {
          type: "image/png",
        }),
        height: 800,
        ok: true,
        width: 1200,
      });
      await Promise.resolve();
    });

    // Stale export must NOT replace the pending image, mutate draft text, or close session 2.
    expect(screen.getByTestId("media-annotation-stage")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Preview draft-ui.png" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Preview draft-ui-annotated.png" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("Original draft");
  });

  it("isolates main and thread annotation hosts and auto-dismisses when a keep-alive thread tab becomes hidden", async () => {
    stubStageBounds();
    stubCanvasExportSuccess();
    stubObjectUrls();

    function Trigger({ testId }: { readonly testId: string }) {
      const host = useOptionalMediaAnnotationHost();
      return (
        <button
          data-testid={testId}
          onClick={() =>
            host?.openImageAnnotation({
              filename: `${testId}.png`,
              src: `blob:${testId}`,
            })
          }
          type="button"
        >
          Open
        </button>
      );
    }

    function DualComposerHarness() {
      const mainRef = useRef<MessageComposerHandle>(null);
      const threadRef = useRef<MessageComposerHandle>(null);
      const [threadHidden, setThreadHidden] = useState(false);
      return (
        <div>
          <button
            data-testid="toggle-thread-hidden"
            onClick={() => setThreadHidden((value) => !value)}
            type="button"
          >
            Toggle thread
          </button>
          <div data-testid="main-pane">
            <MediaAnnotationHost composerRef={mainRef} enabled>
              <Trigger testId="open-main" />
              <MessageComposer
                attachmentEnabled
                initialValue="Main draft"
                onSend={vi.fn()}
                ref={mainRef}
              />
            </MediaAnnotationHost>
          </div>
          <div
            data-testid="thread-pane"
            hidden={threadHidden || undefined}
            inert={threadHidden || undefined}
          >
            <MediaAnnotationHost composerRef={threadRef} enabled>
              <Trigger testId="open-thread" />
              <MessageComposer
                attachmentEnabled
                initialValue="Thread draft"
                onSend={vi.fn()}
                ref={threadRef}
              />
            </MediaAnnotationHost>
          </div>
        </div>
      );
    }

    render(<DualComposerHarness />);

    // Open thread studio, annotate, and submit -> ONLY thread composer updates.
    fireEvent.click(screen.getByTestId("open-thread"));
    const stage = await screen.findByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 140,
      clientY: 140,
      pointerId: 1,
    });
    const input = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(input, { target: { value: "Thread note only" } });
    fireEvent.click(screen.getByTestId("media-annotation-submit"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("media-annotation-stage"),
      ).not.toBeInTheDocument();
    });

    const textboxes = screen.getAllByRole("textbox");
    expect(textboxes[0]).toHaveValue("Main draft");
    expect(textboxes[1]).toHaveValue(
      "Thread draft\n\nAnnotations for this image:\n1. Thread note only",
    );

    // Reopen thread studio, then hide the keep-alive thread pane -> studio auto-closes.
    fireEvent.click(screen.getByTestId("open-thread"));
    expect(await screen.findByTestId("media-annotation-stage")).toBeVisible();
    fireEvent.click(screen.getByTestId("toggle-thread-hidden"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("media-annotation-stage"),
      ).not.toBeInTheDocument();
    });
  });

  it("replaces a pending composer image in place, keeps other attachments and draft text, and never auto-sends", async () => {
    stubStageBounds();
    stubCanvasExportSuccess();
    stubObjectUrls();
    const onSend = vi.fn();

    function ComposerHarness() {
      const composerRef = useRef<MessageComposerHandle>(null);
      return (
        <MediaAnnotationHost composerRef={composerRef} enabled>
          <MessageComposer
            attachmentEnabled
            initialValue="Existing user draft"
            onSend={onSend}
            ref={composerRef}
          />
        </MediaAnnotationHost>
      );
    }

    render(<ComposerHarness />);
    const fileInput = screen.getByLabelText("Choose message attachments");
    const pendingImage = new File(["img"], "draft-ui.png", {
      type: "image/png",
    });
    const siblingNote = new File(["txt"], "notes.txt", { type: "text/plain" });
    fireEvent.change(fileInput, {
      target: { files: [pendingImage, siblingNote] },
    });

    const annotatePending = await screen.findByTestId(
      "composer-pending-image-annotate",
    );
    fireEvent.click(annotatePending);

    const stage = await screen.findByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 150,
      clientY: 120,
      pointerId: 1,
    });
    const input = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(input, { target: { value: "Swap card icon" } });
    fireEvent.keyDown(input, { key: "Enter" });

    fireEvent.click(screen.getByTestId("media-annotation-submit"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("media-annotation-stage"),
      ).not.toBeInTheDocument();
    });

    expect(
      screen.getByRole("button", { name: "Preview draft-ui-annotated.png" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Preview draft-ui.png" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeVisible();

    const textbox = screen.getByRole("textbox");
    expect(textbox).toHaveValue(
      "Existing user draft\n\nAnnotations for this image:\n1. Swap card icon",
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it("pauses a chat video, preserves unconfirmed note across frame switch, keeps same-second frames distinct, and fills composer draft", async () => {
    stubStageBounds();
    stubCanvasExportSuccess();
    stubObjectUrls();
    const runtime = createDocumentTestRuntime();
    const videoDoc = await seedRoomUpload(runtime, "chat-video-1", {
      file: new File(["mp4-bytes"], "repro.mp4", { type: "video/mp4" }),
      representationFormat: "mp4",
    });
    const onSend = vi.fn();

    let captureCall = 0;
    vi.spyOn(videoCaptureModule, "captureVideoElementFrame").mockImplementation(
      () => {
        captureCall += 1;
        if (captureCall === 1) {
          return {
            frame: {
              dataUrl: "data:image/png;base64,FRAME14_1",
              naturalHeight: 720,
              naturalWidth: 1280,
              timestampSec: 14.1,
            },
            ok: true,
          };
        }
        return {
          frame: {
            dataUrl: "data:image/png;base64,FRAME14_9",
            naturalHeight: 720,
            naturalWidth: 1280,
            timestampSec: 14.9,
          },
          ok: true,
        };
      },
    );

    function VideoRoomHarness() {
      const composerRef = useRef<MessageComposerHandle>(null);
      return (
        <TeamHubRuntimeProvider runtime={runtime}>
          <MediaAnnotationHost composerRef={composerRef} enabled>
            <MessageFileAttachment
              documentId={videoDoc.id}
              filename="repro.mp4"
              mediaType="video/mp4"
              onOpen={vi.fn()}
              versionId={videoDoc.current_version!.id}
            />
            <MessageComposer
              attachmentEnabled
              onSend={onSend}
              ref={composerRef}
            />
          </MediaAnnotationHost>
        </TeamHubRuntimeProvider>
      );
    }

    render(<VideoRoomHarness />);
    const videoEl = await screen.findByLabelText<HTMLVideoElement>("repro.mp4");
    const pauseSpy = vi.spyOn(videoEl, "pause").mockImplementation(() => {});
    Object.defineProperties(videoEl, {
      currentTime: { configurable: true, value: 14.1 },
      duration: { configurable: true, value: 40 },
    });

    const annotateFrameBtn = await screen.findByTestId(
      "message-video-annotate-frame",
    );
    fireEvent.click(annotateFrameBtn);
    expect(pauseSpy).toHaveBeenCalledOnce();

    expect(
      await screen.findByTestId("media-annotation-header-timestamp"),
    ).toHaveTextContent("00:14");
    const stage1 = screen.getByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage1, {
      button: 0,
      clientX: 200,
      clientY: 60,
      pointerId: 1,
    });
    // Leave note unconfirmed (do NOT press Enter) before clicking Add moment!
    const note1 = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(note1, { target: { value: "Top nav flickers" } });

    fireEvent.click(screen.getByTestId("media-annotation-add-moment"));
    const picker = await screen.findByTestId("media-annotation-video-picker");
    const pickerVideo = picker.querySelector("video")!;
    vi.spyOn(pickerVideo, "pause").mockImplementation(() => {});
    act(() => {
      fireEvent.loadedData(pickerVideo);
    });
    fireEvent.click(screen.getByTestId("media-annotation-capture-moment"));

    // Both same-second frames automatically show tenths: 00:14.1 and 00:14.9.
    expect(
      await screen.findByTestId("media-annotation-header-timestamp"),
    ).toHaveTextContent("00:14.9");
    expect(screen.getByTestId("filmstrip-frame-00:14.1")).toBeVisible();
    expect(screen.getByTestId("filmstrip-frame-00:14.9")).toBeVisible();

    const stage2 = screen.getByTestId("media-annotation-stage");
    fireEvent.pointerDown(stage2, {
      button: 0,
      clientX: 420,
      clientY: 310,
      pointerId: 2,
    });
    const note2 = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(note2, {
      target: { value: "Button click gives no feedback" },
    });
    // Switch frame without pressing Enter -> must still preserve note2!
    fireEvent.click(screen.getByTestId("filmstrip-frame-00:14.1"));

    fireEvent.click(screen.getByTestId("media-annotation-submit"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("media-annotation-stage"),
      ).not.toBeInTheDocument();
    });

    expect(
      screen.getByRole("button", {
        name: "Preview repro-00-14.1-annotated.png",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Preview repro-00-14.9-annotated.png",
      }),
    ).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue(
      "[00:14.1] #1 Top nav flickers\n[00:14.9] #1 Button click gives no feedback",
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it("renders an independent inline alert on video frame annotation failure without opening the lazy studio", async () => {
    stubObjectUrls();
    const runtime = createDocumentTestRuntime();
    const videoDoc = await seedRoomUpload(runtime, "chat-video-error", {
      file: new File(["mp4-bytes"], "offline-clip.mp4", { type: "video/mp4" }),
      representationFormat: "mp4",
    });
    vi.spyOn(videoCaptureModule, "captureVideoElementFrame").mockImplementation(
      () => {
        throw new Error("Chunk load failed");
      },
    );

    function VideoErrorHarness() {
      const composerRef = useRef<MessageComposerHandle>(null);
      return (
        <TeamHubRuntimeProvider runtime={runtime}>
          <MediaAnnotationHost composerRef={composerRef} enabled>
            <MessageFileAttachment
              documentId={videoDoc.id}
              filename="offline-clip.mp4"
              mediaType="video/mp4"
              onOpen={vi.fn()}
              versionId={videoDoc.current_version!.id}
            />
          </MediaAnnotationHost>
        </TeamHubRuntimeProvider>
      );
    }

    render(<VideoErrorHarness />);
    const videoEl =
      await screen.findByLabelText<HTMLVideoElement>("offline-clip.mp4");
    vi.spyOn(videoEl, "pause").mockImplementation(() => {});

    fireEvent.click(await screen.findByTestId("message-video-annotate-frame"));

    const alert = await screen.findByTestId("message-video-annotate-error");
    expect(alert).toHaveRole("alert");
    expect(alert).toHaveTextContent(
      "Could not open video frame annotation. Please try again.",
    );
    expect(
      screen.queryByTestId("media-annotation-stage"),
    ).not.toBeInTheDocument();
  });

  it("keeps all user-facing EN and zh-CN annotation copy free of developer jargon", () => {
    const bannedJargon = /\b(?:canvas|cors|blob|dom|worktree|token)\b/iu;

    const englishValues = [
      ...Object.values(mediaAnnotationEntryMessages),
      ...Object.values(mediaAnnotationMessages),
    ].flatMap((entry) =>
      typeof entry.source === "string"
        ? [entry.source]
        : Object.values(entry.source),
    );
    for (const copy of englishValues) {
      expect(copy).not.toMatch(bannedJargon);
    }

    const shardPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../i18n/locales/lingerx/media-annotation.zh-CN.json",
    );
    const zhCatalog = JSON.parse(readFileSync(shardPath, "utf8")) as {
      mediaAnnotation: Record<string, string | Record<string, string>>;
    };
    const zhValues = Object.values(zhCatalog.mediaAnnotation).flatMap((val) =>
      typeof val === "string" ? [val] : Object.values(val),
    );
    for (const copy of zhValues) {
      expect(copy).not.toMatch(bannedJargon);
    }
  });

  it("pins close to top-right header row and moves Undo, Clear, and Put in composer into a bottom bar on mobile viewports (<640px)", () => {
    stubStageBounds();
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        addEventListener: () => undefined,
        addListener: () => undefined,
        dispatchEvent: () => false,
        matches: query.includes("639.98px"),
        media: query,
        onchange: null,
        removeEventListener: () => undefined,
        removeListener: () => undefined,
      })),
      writable: true,
    });
    try {
      render(
        <MediaAnnotationStudio
          onClose={vi.fn()}
          onSubmit={vi.fn(() => ({ ok: true as const }))}
          request={{
            filename: "mobile-shot.png",
            kind: "image",
            src: "blob:mobile-shot",
          }}
          sessionId={1}
        />,
      );

      const header = screen.getByTestId("media-annotation-header");
      const footer = screen.getByTestId("media-annotation-mobile-footer");
      const closeBtn = screen.getByTestId("media-annotation-close");
      const undoBtn = screen.getByTestId("media-annotation-undo");
      const clearBtn = screen.getByTestId("media-annotation-clear");
      const submitBtn = screen.getByTestId("media-annotation-submit");

      expect(header.contains(closeBtn)).toBe(true);
      expect(header.contains(submitBtn)).toBe(false);
      expect(footer.contains(undoBtn)).toBe(true);
      expect(footer.contains(clearBtn)).toBe(true);
      expect(footer.contains(submitBtn)).toBe(true);
      expect(footer.contains(closeBtn)).toBe(false);
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
        writable: true,
      });
    }
  });
});
