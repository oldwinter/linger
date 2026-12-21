import type {
  AnnotationTool,
  BoxAnnotation,
  CapturedFrameData,
  MediaAnnotationItem,
  PinAnnotation,
  VideoAnnotatedFrame,
} from "./media-annotation-types";

export const MAX_EXPORT_EDGE_PX = 2048;
export const MIN_BOX_SIZE_NORMALIZED = 0.015;
export const MIN_BOX_DRAG_PX = 12;
export const MAX_VIDEO_FRAMES = 5;
const MAX_HISTORY_ENTRIES = 50;

export interface ScaledDimensions {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

export interface PixelPoint {
  readonly x: number;
  readonly y: number;
}

export interface PixelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NormalizedBoxRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export function clampNormalized(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function clampBoxRect(rect: NormalizedBoxRect): NormalizedBoxRect {
  const width = Math.min(
    1,
    Math.max(
      MIN_BOX_SIZE_NORMALIZED,
      Number.isFinite(rect.width) ? rect.width : MIN_BOX_SIZE_NORMALIZED,
    ),
  );
  const height = Math.min(
    1,
    Math.max(
      MIN_BOX_SIZE_NORMALIZED,
      Number.isFinite(rect.height) ? rect.height : MIN_BOX_SIZE_NORMALIZED,
    ),
  );
  const x = Math.min(1 - width, Math.max(0, clampNormalized(rect.x)));
  const y = Math.min(1 - height, Math.max(0, clampNormalized(rect.y)));
  return { x, y, width, height };
}

export function computeScaledDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxEdge: number = MAX_EXPORT_EDGE_PX,
): ScaledDimensions {
  const safeWidth =
    Number.isFinite(naturalWidth) && naturalWidth > 0
      ? Math.round(naturalWidth)
      : 1;
  const safeHeight =
    Number.isFinite(naturalHeight) && naturalHeight > 0
      ? Math.round(naturalHeight)
      : 1;
  const safeMaxEdge =
    Number.isFinite(maxEdge) && maxEdge > 0 ? Math.round(maxEdge) : 1;
  const longest = Math.max(safeWidth, safeHeight);
  if (longest <= safeMaxEdge) {
    return { width: safeWidth, height: safeHeight, scale: 1 };
  }
  const scale = safeMaxEdge / longest;
  const width = Math.max(
    1,
    Math.min(safeMaxEdge, Math.round(safeWidth * scale)),
  );
  const height = Math.max(
    1,
    Math.min(safeMaxEdge, Math.round(safeHeight * scale)),
  );
  return { width, height, scale };
}

export function normalizedToPixelPoint(
  point: { readonly x: number; readonly y: number },
  width: number,
  height: number,
): PixelPoint {
  return {
    x: clampNormalized(point.x) * width,
    y: clampNormalized(point.y) * height,
  };
}

export function pixelToNormalizedPoint(
  px: number,
  py: number,
  width: number,
  height: number,
): PixelPoint {
  if (width <= 0 || height <= 0) return { x: 0, y: 0 };
  return {
    x: clampNormalized(px / width),
    y: clampNormalized(py / height),
  };
}

export function normalizedToPixelBox(
  box: NormalizedBoxRect,
  width: number,
  height: number,
): PixelBox {
  const clamped = clampBoxRect(box);
  return {
    x: clamped.x * width,
    y: clamped.y * height,
    width: clamped.width * width,
    height: clamped.height * height,
  };
}

/** Formats seconds into `MM:SS` under 1 hour or `H:MM:SS` at 1 hour and above. */
export function formatTimestamp(seconds: number): string {
  const totalSeconds =
    Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function renumberAnnotations(
  items: readonly MediaAnnotationItem[],
): MediaAnnotationItem[] {
  return items.map((item, index) =>
    item.number === index + 1 ? item : { ...item, number: index + 1 },
  );
}

export function sortVideoFramesAscending(
  frames: readonly VideoAnnotatedFrame[],
): VideoAnnotatedFrame[] {
  return [...frames].sort((a, b) => a.timestampSec - b.timestampSec);
}

export function buildAnnotatedFilename(
  originalFilename: string,
  timestampSec?: number,
): string {
  const trimmed = originalFilename.trim() || "media";
  const withoutExtension = trimmed.replace(/\.[^./\\]+$/u, "") || "media";
  const sanitized = withoutExtension
    .replace(/[^a-zA-Z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  const base = sanitized || "media";
  if (timestampSec === undefined) {
    return `${base}-annotated.png`;
  }
  const stamp = formatTimestamp(timestampSec).replaceAll(":", "-");
  return `${base}-${stamp}-annotated.png`;
}

export interface FormatImageTextInput {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly emptyNoteFallback: string;
  readonly header: string;
}

export function formatImageAnnotationsText({
  annotations,
  emptyNoteFallback,
  header,
}: FormatImageTextInput): string {
  if (annotations.length === 0) return "";
  const lines = annotations.map((item) => {
    const note = item.note.trim() || emptyNoteFallback;
    return `${item.number}. ${note}`;
  });
  return `${header}\n${lines.join("\n")}`;
}

export interface FormatVideoTextInput {
  readonly frames: readonly VideoAnnotatedFrame[];
  readonly emptyNoteFallback: string;
}

export function formatVideoAnnotationsText({
  frames,
  emptyNoteFallback,
}: FormatVideoTextInput): string {
  const sorted = sortVideoFramesAscending(frames).filter(
    (frame) => frame.annotations.length > 0,
  );
  if (sorted.length === 0) return "";
  const lines: string[] = [];
  for (const frame of sorted) {
    const stamp = formatTimestamp(frame.timestampSec);
    for (const item of frame.annotations) {
      const note = item.note.trim() || emptyNoteFallback;
      lines.push(`[${stamp}] #${item.number} ${note}`);
    }
  }
  return lines.join("\n");
}

export function mergeDraftWithAnnotationText(
  existingDraft: string,
  annotationText: string,
): string {
  const next = annotationText.trim();
  if (!next) return existingDraft;
  if (!existingDraft.trim()) return next;
  return `${existingDraft}\n\n${next}`;
}

export interface AnnotationHistorySnapshot {
  readonly frames: readonly VideoAnnotatedFrame[];
  readonly activeFrameId: string;
}

export interface MediaAnnotationState {
  readonly mode: "image" | "video";
  readonly tool: AnnotationTool;
  readonly frames: readonly VideoAnnotatedFrame[];
  readonly activeFrameId: string;
  readonly selectedId: string | null;
  readonly editingId: string | null;
  readonly past: readonly AnnotationHistorySnapshot[];
  readonly nextIdSeq: number;
}

export type MediaAnnotationAction =
  | { readonly type: "set_tool"; readonly tool: AnnotationTool }
  | {
      readonly type: "set_image_dimensions";
      readonly naturalWidth: number;
      readonly naturalHeight: number;
    }
  | { readonly type: "add_pin"; readonly x: number; readonly y: number }
  | { readonly type: "add_box"; readonly rect: NormalizedBoxRect }
  | {
      readonly type: "select_annotation";
      readonly id: string | null;
      readonly openEditor?: boolean;
    }
  | { readonly type: "close_editor" }
  | { readonly type: "update_note"; readonly id: string; readonly note: string }
  | {
      readonly type: "move_pin";
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly recordHistory?: boolean;
    }
  | {
      readonly type: "update_box";
      readonly id: string;
      readonly rect: NormalizedBoxRect;
      readonly recordHistory?: boolean;
    }
  | {
      readonly type: "push_history_snapshot";
      readonly snapshot: AnnotationHistorySnapshot;
    }
  | { readonly type: "delete_annotation"; readonly id: string }
  | { readonly type: "clear_active_frame" }
  | { readonly type: "add_video_frame"; readonly frame: CapturedFrameData }
  | { readonly type: "select_video_frame"; readonly frameId: string }
  | { readonly type: "delete_video_frame"; readonly frameId: string }
  | { readonly type: "undo" };

export function createInitialImageAnnotationState(input: {
  readonly src: string;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
}): MediaAnnotationState {
  const frameId = "image-frame";
  return {
    mode: "image",
    tool: "pin",
    frames: [
      {
        id: frameId,
        timestampSec: 0,
        dataUrl: input.src,
        naturalWidth: input.naturalWidth ?? 0,
        naturalHeight: input.naturalHeight ?? 0,
        annotations: [],
      },
    ],
    activeFrameId: frameId,
    selectedId: null,
    editingId: null,
    past: [],
    nextIdSeq: 1,
  };
}

export function createInitialVideoAnnotationState(
  initialFrame?: CapturedFrameData,
): MediaAnnotationState {
  if (!initialFrame) {
    return {
      mode: "video",
      tool: "pin",
      frames: [],
      activeFrameId: "",
      selectedId: null,
      editingId: null,
      past: [],
      nextIdSeq: 1,
    };
  }
  const frameId = "frame-1";
  return {
    mode: "video",
    tool: "pin",
    frames: [
      {
        id: frameId,
        timestampSec: initialFrame.timestampSec,
        dataUrl: initialFrame.dataUrl,
        naturalWidth: initialFrame.naturalWidth,
        naturalHeight: initialFrame.naturalHeight,
        annotations: [],
      },
    ],
    activeFrameId: frameId,
    selectedId: null,
    editingId: null,
    past: [],
    nextIdSeq: 2,
  };
}

export function getActiveFrame(
  state: MediaAnnotationState,
): VideoAnnotatedFrame | undefined {
  return (
    state.frames.find((frame) => frame.id === state.activeFrameId) ??
    state.frames[0]
  );
}

export function getTotalAnnotationCount(state: MediaAnnotationState): number {
  return state.frames.reduce((sum, frame) => sum + frame.annotations.length, 0);
}

export function getAnnotatedFrameCount(state: MediaAnnotationState): number {
  return state.frames.filter((frame) => frame.annotations.length > 0).length;
}

export function createHistorySnapshot(
  state: MediaAnnotationState,
): AnnotationHistorySnapshot {
  return {
    frames: state.frames,
    activeFrameId: state.activeFrameId,
  };
}

function appendHistory(
  past: readonly AnnotationHistorySnapshot[],
  snapshot: AnnotationHistorySnapshot,
): readonly AnnotationHistorySnapshot[] {
  const next = [...past, snapshot];
  return next.length > MAX_HISTORY_ENTRIES
    ? next.slice(next.length - MAX_HISTORY_ENTRIES)
    : next;
}

function updateActiveFrame(
  state: MediaAnnotationState,
  updater: (frame: VideoAnnotatedFrame) => VideoAnnotatedFrame,
): readonly VideoAnnotatedFrame[] {
  return state.frames.map((frame) =>
    frame.id === state.activeFrameId ? updater(frame) : frame,
  );
}

export function mediaAnnotationReducer(
  state: MediaAnnotationState,
  action: MediaAnnotationAction,
): MediaAnnotationState {
  switch (action.type) {
    case "set_tool":
      return state.tool === action.tool
        ? state
        : { ...state, tool: action.tool };

    case "set_image_dimensions":
      return {
        ...state,
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          naturalWidth: action.naturalWidth,
          naturalHeight: action.naturalHeight,
        })),
      };

    case "add_pin": {
      const active = getActiveFrame(state);
      if (!active) return state;
      const id = `ann-${state.nextIdSeq}`;
      const pin: PinAnnotation = {
        kind: "pin",
        id,
        number: active.annotations.length + 1,
        x: clampNormalized(action.x),
        y: clampNormalized(action.y),
        note: "",
      };
      return {
        ...state,
        past: appendHistory(state.past, createHistorySnapshot(state)),
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          annotations: [...frame.annotations, pin],
        })),
        selectedId: id,
        editingId: id,
        nextIdSeq: state.nextIdSeq + 1,
      };
    }

    case "add_box": {
      const active = getActiveFrame(state);
      if (!active) return state;
      const clamped = clampBoxRect(action.rect);
      const id = `ann-${state.nextIdSeq}`;
      const box: BoxAnnotation = {
        kind: "box",
        id,
        number: active.annotations.length + 1,
        x: clamped.x,
        y: clamped.y,
        width: clamped.width,
        height: clamped.height,
        note: "",
      };
      return {
        ...state,
        past: appendHistory(state.past, createHistorySnapshot(state)),
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          annotations: [...frame.annotations, box],
        })),
        selectedId: id,
        editingId: id,
        nextIdSeq: state.nextIdSeq + 1,
      };
    }

    case "select_annotation":
      return {
        ...state,
        selectedId: action.id,
        editingId: action.openEditor ? action.id : null,
      };

    case "close_editor":
      return state.editingId === null ? state : { ...state, editingId: null };

    case "update_note": {
      const active = getActiveFrame(state);
      const existing = active?.annotations.find(
        (item) => item.id === action.id,
      );
      if (!existing) return state;
      if (existing.note === action.note) return state;
      return {
        ...state,
        past: appendHistory(state.past, createHistorySnapshot(state)),
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          annotations: frame.annotations.map((item) =>
            item.id === action.id ? { ...item, note: action.note } : item,
          ),
        })),
      };
    }

    case "move_pin": {
      const active = getActiveFrame(state);
      const existing = active?.annotations.find(
        (item) => item.id === action.id,
      );
      if (!existing || existing.kind !== "pin") return state;
      const nextX = clampNormalized(action.x);
      const nextY = clampNormalized(action.y);
      if (existing.x === nextX && existing.y === nextY) return state;
      return {
        ...state,
        past: action.recordHistory
          ? appendHistory(state.past, createHistorySnapshot(state))
          : state.past,
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          annotations: frame.annotations.map((item) =>
            item.id === action.id && item.kind === "pin"
              ? { ...item, x: nextX, y: nextY }
              : item,
          ),
        })),
      };
    }

    case "update_box": {
      const active = getActiveFrame(state);
      const existing = active?.annotations.find(
        (item) => item.id === action.id,
      );
      if (!existing || existing.kind !== "box") return state;
      const nextRect = clampBoxRect(action.rect);
      if (
        existing.x === nextRect.x &&
        existing.y === nextRect.y &&
        existing.width === nextRect.width &&
        existing.height === nextRect.height
      ) {
        return state;
      }
      return {
        ...state,
        past: action.recordHistory
          ? appendHistory(state.past, createHistorySnapshot(state))
          : state.past,
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          annotations: frame.annotations.map((item) =>
            item.id === action.id && item.kind === "box"
              ? {
                  ...item,
                  x: nextRect.x,
                  y: nextRect.y,
                  width: nextRect.width,
                  height: nextRect.height,
                }
              : item,
          ),
        })),
      };
    }

    case "push_history_snapshot":
      return {
        ...state,
        past: appendHistory(state.past, action.snapshot),
      };

    case "delete_annotation": {
      const active = getActiveFrame(state);
      if (
        !active ||
        !active.annotations.some((item) => item.id === action.id)
      ) {
        return state;
      }
      return {
        ...state,
        past: appendHistory(state.past, createHistorySnapshot(state)),
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          annotations: renumberAnnotations(
            frame.annotations.filter((item) => item.id !== action.id),
          ),
        })),
        selectedId: state.selectedId === action.id ? null : state.selectedId,
        editingId: state.editingId === action.id ? null : state.editingId,
      };
    }

    case "clear_active_frame": {
      const active = getActiveFrame(state);
      if (!active || active.annotations.length === 0) return state;
      return {
        ...state,
        past: appendHistory(state.past, createHistorySnapshot(state)),
        frames: updateActiveFrame(state, (frame) => ({
          ...frame,
          annotations: [],
        })),
        selectedId: null,
        editingId: null,
      };
    }

    case "add_video_frame": {
      const normalizedSec =
        Number.isFinite(action.frame.timestampSec) &&
        action.frame.timestampSec >= 0
          ? Math.round(action.frame.timestampSec * 10) / 10
          : 0;
      // Reuse existing frame slot if user captures the exact same second.
      const existingSameSecond = state.frames.find(
        (candidate) =>
          Math.floor(candidate.timestampSec) === Math.floor(normalizedSec),
      );
      if (existingSameSecond) {
        return {
          ...state,
          past: appendHistory(state.past, createHistorySnapshot(state)),
          frames: state.frames.map((candidate) =>
            candidate.id === existingSameSecond.id
              ? {
                  ...candidate,
                  dataUrl: action.frame.dataUrl,
                  naturalWidth: action.frame.naturalWidth,
                  naturalHeight: action.frame.naturalHeight,
                  timestampSec: normalizedSec,
                }
              : candidate,
          ),
          activeFrameId: existingSameSecond.id,
          selectedId: null,
          editingId: null,
        };
      }
      if (state.frames.length >= MAX_VIDEO_FRAMES) {
        return state;
      }
      const id = `frame-${state.nextIdSeq}`;
      const added: VideoAnnotatedFrame = {
        id,
        timestampSec: normalizedSec,
        dataUrl: action.frame.dataUrl,
        naturalWidth: action.frame.naturalWidth,
        naturalHeight: action.frame.naturalHeight,
        annotations: [],
      };
      const sorted = sortVideoFramesAscending([...state.frames, added]);
      return {
        ...state,
        past: appendHistory(state.past, createHistorySnapshot(state)),
        frames: sorted,
        activeFrameId: id,
        selectedId: null,
        editingId: null,
        nextIdSeq: state.nextIdSeq + 1,
      };
    }

    case "select_video_frame":
      if (
        state.activeFrameId === action.frameId ||
        !state.frames.some((frame) => frame.id === action.frameId)
      ) {
        return state;
      }
      return {
        ...state,
        activeFrameId: action.frameId,
        selectedId: null,
        editingId: null,
      };

    case "delete_video_frame": {
      const index = state.frames.findIndex(
        (frame) => frame.id === action.frameId,
      );
      if (index === -1) return state;
      const remaining = state.frames.filter(
        (frame) => frame.id !== action.frameId,
      );
      const nextActive =
        state.activeFrameId === action.frameId
          ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? "")
          : state.activeFrameId;
      return {
        ...state,
        past: appendHistory(state.past, createHistorySnapshot(state)),
        frames: remaining,
        activeFrameId: nextActive,
        selectedId: null,
        editingId: null,
      };
    }

    case "undo": {
      if (state.past.length === 0) return state;
      const previous = state.past[state.past.length - 1]!;
      return {
        ...state,
        frames: previous.frames,
        activeFrameId: previous.activeFrameId,
        selectedId: null,
        editingId: null,
        past: state.past.slice(0, -1),
      };
    }

    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}
