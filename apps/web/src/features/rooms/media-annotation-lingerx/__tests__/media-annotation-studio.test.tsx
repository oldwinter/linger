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
import { useRef } from "react";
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
import { MediaAnnotationHost } from "../media-annotation-context";
import { mediaAnnotationEntryMessages } from "../media-annotation-entry.messages";
import { mediaAnnotationMessages } from "../media-annotation.messages";
import { MediaAnnotationStudio } from "../media-annotation-studio";
import * as videoCaptureModule from "../media-annotation-video-capture";

function stubStageBounds() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.dataset?.annotationStage === "true") {
        return {
          bottom: 400,
          height: 400,
          left: 0,
          right: 600,
          toJSON: () => ({}),
          top: 0,
          width: 600,
          x: 0,
          y: 0,
        };
      }
      return {
        bottom: 600,
        height: 600,
        left: 0,
        right: 800,
        toJSON: () => ({}),
        top: 0,
        width: 800,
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
      />,
    );

    const stage = screen.getByTestId("media-annotation-stage");
    // Drop pin #1 at (120, 80) -> normalized (0.2, 0.2)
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
    expect(onSubmit).toHaveBeenCalledWith({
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
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "This external video cannot be captured due to security restrictions",
    );
    expect(screen.getByTestId("media-annotation-submit")).toBeDisabled();
    fireEvent.click(screen.getByTestId("media-annotation-close"));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("composer pending image replacement and chat media integration", () => {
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

    // Replaced image has the annotated filename, sibling file stays, and draft text appends cleanly.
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

  it("pauses a chat video, captures multi-frame annotations sorted by timestamp, and fills composer draft", async () => {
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
              dataUrl: "data:image/png;base64,FRAME14",
              naturalHeight: 720,
              naturalWidth: 1280,
              timestampSec: 14,
            },
            ok: true,
          };
        }
        return {
          frame: {
            dataUrl: "data:image/png;base64,FRAME28",
            naturalHeight: 720,
            naturalWidth: 1280,
            timestampSec: 28,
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
      currentTime: { configurable: true, value: 14 },
      duration: { configurable: true, value: 40 },
    });

    const annotateFrameBtn = await screen.findByTestId(
      "message-video-annotate-frame",
    );
    fireEvent.click(annotateFrameBtn);
    expect(pauseSpy).toHaveBeenCalledOnce();

    // Studio opens at 00:14 with filmstrip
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
    const note1 = await screen.findByTestId("media-annotation-note-input");
    fireEvent.change(note1, { target: { value: "Top nav flickers" } });
    fireEvent.keyDown(note1, { key: "Enter" });

    // Add second moment at 00:28 via filmstrip -> picker
    fireEvent.click(screen.getByTestId("media-annotation-add-moment"));
    const picker = await screen.findByTestId("media-annotation-video-picker");
    const pickerVideo = picker.querySelector("video")!;
    vi.spyOn(pickerVideo, "pause").mockImplementation(() => {});
    act(() => {
      fireEvent.loadedData(pickerVideo);
    });
    const captureBtn = screen.getByTestId("media-annotation-capture-moment");
    fireEvent.click(captureBtn);

    expect(
      await screen.findByTestId("media-annotation-header-timestamp"),
    ).toHaveTextContent("00:28");
    expect(screen.getByTestId("filmstrip-frame-00:14")).toBeVisible();
    expect(screen.getByTestId("filmstrip-frame-00:28")).toBeVisible();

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
    fireEvent.keyDown(note2, { key: "Enter" });

    fireEvent.click(screen.getByTestId("media-annotation-submit"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("media-annotation-stage"),
      ).not.toBeInTheDocument();
    });

    expect(
      screen.getByRole("button", { name: "Preview repro-00-14-annotated.png" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Preview repro-00-28-annotated.png" }),
    ).toBeVisible();
    expect(screen.getByRole("textbox")).toHaveValue(
      "[00:14] #1 Top nav flickers\n[00:28] #1 Button click gives no feedback",
    );
    expect(onSend).not.toHaveBeenCalled();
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
});
