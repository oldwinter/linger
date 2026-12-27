import type {
  AnnotationTool,
  BoxAnnotation,
  CapturedFrameData,
  MediaAnnotationItem,
  PinAnnotation,
  RedactAnnotation,
  VideoAnnotatedFrame,
} from "./media-annotation-types";

export const MAX_EXPORT_EDGE_PX = 2048;
export const MIN_BOX_SIZE_NORMALIZED = 0.015;
export const MIN_BOX_DRAG_PX = 12;
export const MAX_VIDEO_FRAMES = 5;
/**
 * Upper bound on safe media timestamps in seconds (`<= MAX_SAFE_INTEGER / 1000`)
 * so scaling by 10/100/1000 never overflows to `Infinity` or loses integer precision.
 */
export const MAX_SAFE_MEDIA_SECONDS = Math.floor(
  Number.MAX_SAFE_INTEGER / 1000,
);
const MAX_HISTORY_ENTRIES = 50;
/** Cap on distinct cached frame media entries retained for Undo recovery. */
const MAX_RETAINED_MEDIA_ENTRIES = 10;
/** Two captures within 0.05s belong to the same 0.1s video scrubber step. */
const SAME_TENTH_EPSILON_SEC = 0.05;
const COVERAGE_EPSILON = 1e-9;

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

export interface FormatTimestampOptions {
  readonly includeTenths?: boolean;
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

export function isSafeMediaSeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SAFE_MEDIA_SECONDS &&
    Number.isFinite(value * 10)
  );
}

/**
 * Truncates (floors) seconds to 0.1s precision without ever carrying `14.98s`
 * up into the next whole second (`15.0s`).
 */
export function truncateTimestampTenths(seconds: number): number {
  if (!isSafeMediaSeconds(seconds) || seconds <= 0) return 0;
  const scaled = (seconds + 1e-9) * 10;
  if (!Number.isFinite(scaled)) return 0;
  return Math.floor(scaled) / 10;
}

/**
 * Formats seconds into `MM:SS` under 1 hour or `H:MM:SS` at 1 hour and above.
 * When `includeTenths` is set, appends `.d` truncated to 0.1s (`14.98 -> 00:14.9`).
 */
export function formatTimestamp(
  seconds: number,
  options?: FormatTimestampOptions,
): string {
  const truncated = truncateTimestampTenths(seconds);
  const totalTenths = Math.round(truncated * 10);
  if (!Number.isFinite(totalTenths) || totalTenths < 0) {
    return options?.includeTenths ? "00:00.0" : "00:00";
  }
  const wholeSeconds = Math.floor(totalTenths / 10);
  const tenths = totalTenths % 10;
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const secs = wholeSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  const base = hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  return options?.includeTenths ? `${base}.${tenths}` : base;
}

/**
 * Computes unambiguous display timestamps for a set of video frames. Frames
 * that share the same whole second automatically show 0.1s precision
 * (e.g., `00:14.1` and `00:14.9`) while distinct seconds stay compact (`00:28`).
 */
export function resolveFrameTimestampLabels(
  frames: readonly Pick<VideoAnnotatedFrame, "id" | "timestampSec">[],
): ReadonlyMap<string, string> {
  const countsByWholeSecond = new Map<number, number>();
  for (const frame of frames) {
    const whole = Math.floor(truncateTimestampTenths(frame.timestampSec));
    countsByWholeSecond.set(whole, (countsByWholeSecond.get(whole) ?? 0) + 1);
  }
  const labels = new Map<string, string>();
  for (const frame of frames) {
    const whole = Math.floor(truncateTimestampTenths(frame.timestampSec));
    const includeTenths = (countsByWholeSecond.get(whole) ?? 0) > 1;
    labels.set(
      frame.id,
      formatTimestamp(frame.timestampSec, { includeTenths }),
    );
  }
  return labels;
}

export function renumberAnnotations(
  items: readonly MediaAnnotationItem[],
): MediaAnnotationItem[] {
  let calloutSeq = 0;
  let redactSeq = 0;
  return items.map((item) => {
    const nextNumber = item.kind === "redact" ? ++redactSeq : ++calloutSeq;
    return item.number === nextNumber ? item : { ...item, number: nextNumber };
  });
}

export function sortVideoFramesAscending(
  frames: readonly VideoAnnotatedFrame[],
): VideoAnnotatedFrame[] {
  return [...frames].sort((a, b) => a.timestampSec - b.timestampSec);
}

export function buildAnnotatedFilename(
  originalFilename: string,
  timestampLabel?: string,
): string {
  const trimmed = originalFilename.trim() || "media";
  const withoutExtension = trimmed.replace(/\.[^./\\]+$/u, "") || "media";
  const sanitized = withoutExtension
    .replace(/[^a-zA-Z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  const base = sanitized || "media";
  if (!timestampLabel) {
    return `${base}-annotated.png`;
  }
  const stamp = timestampLabel.replaceAll(":", "-");
  return `${base}-${stamp}-annotated.png`;
}

export interface FormatImageTextInput {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly emptyNoteFallback: string;
  readonly header: string;
}

export function doNormalizedRectsIntersect(
  a: NormalizedBoxRect,
  b: NormalizedBoxRect,
): boolean {
  const ca = clampBoxRect(a);
  const cb = clampBoxRect(b);
  return (
    Math.min(ca.x + ca.width, cb.x + cb.width) >
      Math.max(ca.x, cb.x) + COVERAGE_EPSILON &&
    Math.min(ca.y + ca.height, cb.y + cb.height) >
      Math.max(ca.y, cb.y) + COVERAGE_EPSILON
  );
}

export function isPointCoveredByRedactions(
  point: { readonly x: number; readonly y: number },
  redactions: readonly NormalizedBoxRect[],
): boolean {
  if (redactions.length === 0) return false;
  const px = clampNormalized(point.x);
  const py = clampNormalized(point.y);
  return redactions.some((mask) => {
    const clamped = clampBoxRect(mask);
    return (
      px >= clamped.x - COVERAGE_EPSILON &&
      px <= clamped.x + clamped.width + COVERAGE_EPSILON &&
      py >= clamped.y - COVERAGE_EPSILON &&
      py <= clamped.y + clamped.height + COVERAGE_EPSILON
    );
  });
}

/**
 * Returns `true` when the union of `redactions` completely covers `target`
 * in normalized frame coordinates.
 */
export function isRectFullyCoveredByRedactions(
  target: NormalizedBoxRect,
  redactions: readonly NormalizedBoxRect[],
): boolean {
  if (redactions.length === 0) return false;
  const box = clampBoxRect(target);
  const tx0 = box.x;
  const ty0 = box.y;
  const tx1 = box.x + box.width;
  const ty1 = box.y + box.height;

  const clipped: {
    readonly x0: number;
    readonly x1: number;
    readonly y0: number;
    readonly y1: number;
  }[] = [];

  for (const rawMask of redactions) {
    const mask = clampBoxRect(rawMask);
    const x0 = Math.max(tx0, mask.x);
    const y0 = Math.max(ty0, mask.y);
    const x1 = Math.min(tx1, mask.x + mask.width);
    const y1 = Math.min(ty1, mask.y + mask.height);
    if (x1 <= x0 + COVERAGE_EPSILON || y1 <= y0 + COVERAGE_EPSILON) {
      continue;
    }
    if (
      x0 <= tx0 + COVERAGE_EPSILON &&
      x1 >= tx1 - COVERAGE_EPSILON &&
      y0 <= ty0 + COVERAGE_EPSILON &&
      y1 >= ty1 - COVERAGE_EPSILON
    ) {
      return true;
    }
    clipped.push({ x0, x1, y0, y1 });
  }
  if (clipped.length === 0) return false;

  const yCoords = new Set<number>([ty0, ty1]);
  for (const r of clipped) {
    yCoords.add(r.y0);
    yCoords.add(r.y1);
  }
  const sortedY = [...yCoords].sort((a, b) => a - b);

  for (let i = 0; i < sortedY.length - 1; i += 1) {
    const yStart = sortedY[i]!;
    const yEnd = sortedY[i + 1]!;
    if (yEnd - yStart <= COVERAGE_EPSILON) continue;
    const midY = (yStart + yEnd) / 2;
    const xIntervals = clipped
      .filter((r) => r.y0 <= midY && r.y1 >= midY)
      .sort((a, b) => a.x0 - b.x0);
    let coveredX = tx0;
    for (const interval of xIntervals) {
      if (interval.x0 > coveredX + COVERAGE_EPSILON) {
        return false;
      }
      if (interval.x1 > coveredX) {
        coveredX = interval.x1;
      }
    }
    if (coveredX < tx1 - COVERAGE_EPSILON) {
      return false;
    }
  }
  return true;
}

export function isAnnotationCoveredByRedactions(
  item: MediaAnnotationItem,
  redactions: readonly NormalizedBoxRect[],
): boolean {
  if (item.kind === "redact") return true;
  if (redactions.length === 0) return false;
  if (item.kind === "pin") {
    return isPointCoveredByRedactions(item, redactions);
  }
  return isRectFullyCoveredByRedactions(item, redactions);
}

function clearOcrNotesUnderMask(
  annotations: readonly MediaAnnotationItem[],
  mask: NormalizedBoxRect,
): readonly MediaAnnotationItem[] {
  let changed = false;
  const next = annotations.map((item) => {
    if (
      item.kind === "box" &&
      item.noteSource === "ocr" &&
      item.note.length > 0 &&
      doNormalizedRectsIntersect(item, mask)
    ) {
      changed = true;
      return { ...item, note: "", noteSource: undefined };
    }
    return item;
  });
  return changed ? next : annotations;
}

export function formatImageAnnotationsText({
  annotations,
  emptyNoteFallback,
  header,
}: FormatImageTextInput): string {
  const redactions = annotations.filter(
    (item): item is RedactAnnotation => item.kind === "redact",
  );
  const callouts = annotations.filter(
    (item) =>
      item.kind !== "redact" &&
      !isAnnotationCoveredByRedactions(item, redactions),
  );
  if (callouts.length === 0) return "";
  const lines = callouts.map((item) => {
    const note = item.note.trim() || emptyNoteFallback;
    return `${item.number}. ${note}`;
  });
  return `${header}\n${lines.join("\n")}`;
}

export interface FormatVideoTextInput {
  readonly frames: readonly VideoAnnotatedFrame[];
  readonly emptyNoteFallback: string;
  readonly timestampLabels?: ReadonlyMap<string, string>;
}

export function formatVideoAnnotationsText({
  frames,
  emptyNoteFallback,
  timestampLabels,
}: FormatVideoTextInput): string {
  const sorted = sortVideoFramesAscending(frames);
  const labels = timestampLabels ?? resolveFrameTimestampLabels(frames);
  const lines: string[] = [];
  for (const frame of sorted) {
    const redactions = frame.annotations.filter(
      (item): item is RedactAnnotation => item.kind === "redact",
    );
    const stamp = labels.get(frame.id) ?? formatTimestamp(frame.timestampSec);
    for (const item of frame.annotations) {
      if (
        item.kind === "redact" ||
        isAnnotationCoveredByRedactions(item, redactions)
      ) {
        continue;
      }
      const note = item.note.trim() || emptyNoteFallback;
      lines.push(`[${stamp}] #${item.number} ${note}`);
    }
  }
  return lines.join("\n");
}

interface FrameMediaRecord {
  readonly dataUrl: string;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
}

/**
 * Lightweight snapshot stored in the undo stack: holds only frame metadata,
 * annotations, and `mediaKey` references rather than duplicating large PNG
 * base64 strings across up to 50 history entries.
 */
export interface FrameHistoryEntry {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly id: string;
  readonly mediaKey: string;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
  readonly timestampSec: number;
}

export interface AnnotationHistorySnapshot {
  readonly activeFrameId: string;
  readonly frames: readonly FrameHistoryEntry[];
}

export interface MediaAnnotationState {
  readonly mode: "image" | "video";
  readonly tool: AnnotationTool;
  readonly frames: readonly VideoAnnotatedFrame[];
  readonly activeFrameId: string;
  readonly selectedId: string | null;
  readonly editingId: string | null;
  readonly past: readonly AnnotationHistorySnapshot[];
  readonly mediaPool: Readonly<Record<string, FrameMediaRecord>>;
  readonly frameMediaKeys: Readonly<Record<string, string>>;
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
  | {
      readonly type: "add_box";
      readonly rect: NormalizedBoxRect;
      readonly id?: string;
      readonly note?: string;
      readonly openEditor?: boolean;
    }
  | { readonly type: "add_redact"; readonly rect: NormalizedBoxRect }
  | {
      readonly type: "select_annotation";
      readonly id: string | null;
      readonly openEditor?: boolean;
    }
  | { readonly type: "close_editor" }
  | {
      readonly type: "update_note";
      readonly id: string;
      readonly note: string;
      readonly fromOcr?: boolean;
    }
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
      readonly type: "update_redact";
      readonly id: string;
      readonly rect: NormalizedBoxRect;
      readonly recordHistory?: boolean;
    }
  | {
      readonly type: "push_history_snapshot";
      readonly snapshot: AnnotationHistorySnapshot;
      readonly changedRedactId?: string;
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
  const mediaKey = "media-1";
  const naturalWidth = input.naturalWidth ?? 0;
  const naturalHeight = input.naturalHeight ?? 0;
  return {
    mode: "image",
    tool: "pin",
    frames: [
      {
        id: frameId,
        timestampSec: 0,
        dataUrl: input.src,
        naturalWidth,
        naturalHeight,
        annotations: [],
      },
    ],
    activeFrameId: frameId,
    selectedId: null,
    editingId: null,
    past: [],
    mediaPool: {
      [mediaKey]: { dataUrl: input.src, naturalHeight, naturalWidth },
    },
    frameMediaKeys: { [frameId]: mediaKey },
    nextIdSeq: 2,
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
      mediaPool: {},
      frameMediaKeys: {},
      nextIdSeq: 1,
    };
  }
  const frameId = "frame-1";
  const mediaKey = "media-1";
  const timestampSec = truncateTimestampTenths(initialFrame.timestampSec);
  return {
    mode: "video",
    tool: "pin",
    frames: [
      {
        id: frameId,
        timestampSec,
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
    mediaPool: {
      [mediaKey]: {
        dataUrl: initialFrame.dataUrl,
        naturalHeight: initialFrame.naturalHeight,
        naturalWidth: initialFrame.naturalWidth,
      },
    },
    frameMediaKeys: { [frameId]: mediaKey },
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

export function getRedactionCount(state: MediaAnnotationState): number {
  return state.frames.reduce(
    (sum, frame) =>
      sum + frame.annotations.filter((item) => item.kind === "redact").length,
    0,
  );
}

export function getCalloutAnnotationCount(state: MediaAnnotationState): number {
  return state.frames.reduce(
    (sum, frame) =>
      sum + frame.annotations.filter((item) => item.kind !== "redact").length,
    0,
  );
}

export function getAnnotatedFrameCount(state: MediaAnnotationState): number {
  return state.frames.filter((frame) => frame.annotations.length > 0).length;
}

export function createHistorySnapshot(
  state: MediaAnnotationState,
): AnnotationHistorySnapshot {
  return {
    activeFrameId: state.activeFrameId,
    frames: state.frames.map((frame) => ({
      annotations: frame.annotations,
      id: frame.id,
      mediaKey: state.frameMediaKeys[frame.id] ?? frame.id,
      naturalHeight: frame.naturalHeight,
      naturalWidth: frame.naturalWidth,
      timestampSec: frame.timestampSec,
    })),
  };
}

function pruneHistoryAndMedia(
  frames: readonly VideoAnnotatedFrame[],
  frameMediaKeys: Readonly<Record<string, string>>,
  past: readonly AnnotationHistorySnapshot[],
  mediaPool: Readonly<Record<string, FrameMediaRecord>>,
): {
  readonly mediaPool: Readonly<Record<string, FrameMediaRecord>>;
  readonly past: readonly AnnotationHistorySnapshot[];
} {
  let trimmedPast =
    past.length > MAX_HISTORY_ENTRIES
      ? past.slice(past.length - MAX_HISTORY_ENTRIES)
      : past;

  const activeKeys = new Set<string>();
  for (const frame of frames) {
    const key = frameMediaKeys[frame.id];
    if (key) activeKeys.add(key);
  }

  // Drop oldest history entries if retaining deleted/replaced frame PNGs would
  // exceed MAX_RETAINED_MEDIA_ENTRIES unique data URLs in memory.
  while (trimmedPast.length > 0) {
    const referenced = new Set<string>(activeKeys);
    for (const snap of trimmedPast) {
      for (const entry of snap.frames) referenced.add(entry.mediaKey);
    }
    if (referenced.size <= MAX_RETAINED_MEDIA_ENTRIES) break;
    trimmedPast = trimmedPast.slice(1);
  }

  const keepKeys = new Set<string>(activeKeys);
  for (const snap of trimmedPast) {
    for (const entry of snap.frames) keepKeys.add(entry.mediaKey);
  }

  const nextPool: Record<string, FrameMediaRecord> = {};
  for (const key of keepKeys) {
    const record = mediaPool[key];
    if (record) nextPool[key] = record;
  }
  return { mediaPool: nextPool, past: trimmedPast };
}

function appendHistory(
  state: MediaAnnotationState,
  nextFrames: readonly VideoAnnotatedFrame[],
  nextFrameMediaKeys: Readonly<Record<string, string>>,
  nextMediaPool: Readonly<Record<string, FrameMediaRecord>>,
  snapshot: AnnotationHistorySnapshot = createHistorySnapshot(state),
) {
  return pruneHistoryAndMedia(
    nextFrames,
    nextFrameMediaKeys,
    [...state.past, snapshot],
    nextMediaPool,
  );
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

    case "set_image_dimensions": {
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        naturalWidth: action.naturalWidth,
        naturalHeight: action.naturalHeight,
      }));
      const activeKey = state.frameMediaKeys[state.activeFrameId];
      const existingMedia = activeKey ? state.mediaPool[activeKey] : undefined;
      return {
        ...state,
        frames: nextFrames,
        mediaPool:
          activeKey && existingMedia
            ? {
                ...state.mediaPool,
                [activeKey]: {
                  ...existingMedia,
                  naturalHeight: action.naturalHeight,
                  naturalWidth: action.naturalWidth,
                },
              }
            : state.mediaPool,
      };
    }

    case "add_pin": {
      const active = getActiveFrame(state);
      if (!active) return state;
      const id = `ann-${state.nextIdSeq}`;
      const calloutNumber =
        active.annotations.filter((item) => item.kind !== "redact").length + 1;
      const pin: PinAnnotation = {
        kind: "pin",
        id,
        number: calloutNumber,
        x: clampNormalized(action.x),
        y: clampNormalized(action.y),
        note: "",
      };
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        annotations: [...frame.annotations, pin],
      }));
      const history = appendHistory(
        state,
        nextFrames,
        state.frameMediaKeys,
        state.mediaPool,
      );
      return {
        ...state,
        ...history,
        frames: nextFrames,
        selectedId: id,
        editingId: id,
        nextIdSeq: state.nextIdSeq + 1,
      };
    }

    case "add_box": {
      const active = getActiveFrame(state);
      if (!active) return state;
      const clamped = clampBoxRect(action.rect);
      const id = action.id ?? `ann-${state.nextIdSeq}`;
      const calloutNumber =
        active.annotations.filter((item) => item.kind !== "redact").length + 1;
      const box: BoxAnnotation = {
        kind: "box",
        id,
        number: calloutNumber,
        x: clamped.x,
        y: clamped.y,
        width: clamped.width,
        height: clamped.height,
        note: action.note ?? "",
      };
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        annotations: [...frame.annotations, box],
      }));
      const history = appendHistory(
        state,
        nextFrames,
        state.frameMediaKeys,
        state.mediaPool,
      );
      return {
        ...state,
        ...history,
        frames: nextFrames,
        selectedId: id,
        editingId: action.openEditor === false ? null : id,
        nextIdSeq: state.nextIdSeq + 1,
      };
    }

    case "add_redact": {
      const active = getActiveFrame(state);
      if (!active) return state;
      const clamped = clampBoxRect(action.rect);
      const id = `ann-${state.nextIdSeq}`;
      const redactNumber =
        active.annotations.filter((item) => item.kind === "redact").length + 1;
      const mask: RedactAnnotation = {
        kind: "redact",
        id,
        number: redactNumber,
        x: clamped.x,
        y: clamped.y,
        width: clamped.width,
        height: clamped.height,
        note: "",
      };
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        annotations: [...clearOcrNotesUnderMask(frame.annotations, mask), mask],
      }));
      const history = appendHistory(
        state,
        nextFrames,
        state.frameMediaKeys,
        state.mediaPool,
      );
      return {
        ...state,
        ...history,
        frames: nextFrames,
        selectedId: id,
        editingId: null,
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
      const nextNoteSource =
        existing.kind === "box" && action.fromOcr ? "ocr" : undefined;
      if (
        existing.note === action.note &&
        (existing.kind !== "box" || existing.noteSource === nextNoteSource)
      ) {
        return state;
      }
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        annotations: frame.annotations.map((item) => {
          if (item.id !== action.id) return item;
          if (item.kind === "box") {
            return {
              ...item,
              note: action.note,
              noteSource: nextNoteSource,
            };
          }
          return { ...item, note: action.note };
        }),
      }));
      const history = appendHistory(
        state,
        nextFrames,
        state.frameMediaKeys,
        state.mediaPool,
      );
      return {
        ...state,
        ...history,
        frames: nextFrames,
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
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        annotations: frame.annotations.map((item) =>
          item.id === action.id && item.kind === "pin"
            ? { ...item, x: nextX, y: nextY }
            : item,
        ),
      }));
      const history = action.recordHistory
        ? appendHistory(
            state,
            nextFrames,
            state.frameMediaKeys,
            state.mediaPool,
          )
        : { mediaPool: state.mediaPool, past: state.past };
      return {
        ...state,
        ...history,
        frames: nextFrames,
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
      const nextFrames = updateActiveFrame(state, (frame) => ({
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
      }));
      const history = action.recordHistory
        ? appendHistory(
            state,
            nextFrames,
            state.frameMediaKeys,
            state.mediaPool,
          )
        : { mediaPool: state.mediaPool, past: state.past };
      return {
        ...state,
        ...history,
        frames: nextFrames,
      };
    }

    case "update_redact": {
      const active = getActiveFrame(state);
      const existing = active?.annotations.find(
        (item) => item.id === action.id,
      );
      if (!existing || existing.kind !== "redact") return state;
      const nextRect = clampBoxRect(action.rect);
      if (
        existing.x === nextRect.x &&
        existing.y === nextRect.y &&
        existing.width === nextRect.width &&
        existing.height === nextRect.height
      ) {
        return state;
      }
      const nextFrames = updateActiveFrame(state, (frame) => {
        const updatedAnnotations = frame.annotations.map((item) =>
          item.id === action.id && item.kind === "redact"
            ? {
                ...item,
                x: nextRect.x,
                y: nextRect.y,
                width: nextRect.width,
                height: nextRect.height,
              }
            : item,
        );
        return {
          ...frame,
          annotations: action.recordHistory
            ? clearOcrNotesUnderMask(updatedAnnotations, nextRect)
            : updatedAnnotations,
        };
      });
      const history = action.recordHistory
        ? appendHistory(
            state,
            nextFrames,
            state.frameMediaKeys,
            state.mediaPool,
          )
        : { mediaPool: state.mediaPool, past: state.past };
      return {
        ...state,
        ...history,
        frames: nextFrames,
      };
    }

    case "push_history_snapshot": {
      let nextFrames = state.frames;
      if (action.changedRedactId) {
        const active = getActiveFrame(state);
        const changedMask = active?.annotations.find(
          (item): item is RedactAnnotation =>
            item.kind === "redact" && item.id === action.changedRedactId,
        );
        if (changedMask) {
          nextFrames = updateActiveFrame(state, (frame) => ({
            ...frame,
            annotations: clearOcrNotesUnderMask(frame.annotations, changedMask),
          }));
        }
      }
      const history = appendHistory(
        state,
        nextFrames,
        state.frameMediaKeys,
        state.mediaPool,
        action.snapshot,
      );
      return {
        ...state,
        ...history,
        frames: nextFrames,
      };
    }

    case "delete_annotation": {
      const active = getActiveFrame(state);
      if (
        !active ||
        !active.annotations.some((item) => item.id === action.id)
      ) {
        return state;
      }
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        annotations: renumberAnnotations(
          frame.annotations.filter((item) => item.id !== action.id),
        ),
      }));
      const history = appendHistory(
        state,
        nextFrames,
        state.frameMediaKeys,
        state.mediaPool,
      );
      return {
        ...state,
        ...history,
        frames: nextFrames,
        selectedId: state.selectedId === action.id ? null : state.selectedId,
        editingId: state.editingId === action.id ? null : state.editingId,
      };
    }

    case "clear_active_frame": {
      const active = getActiveFrame(state);
      if (!active || active.annotations.length === 0) return state;
      const nextFrames = updateActiveFrame(state, (frame) => ({
        ...frame,
        annotations: [],
      }));
      const history = appendHistory(
        state,
        nextFrames,
        state.frameMediaKeys,
        state.mediaPool,
      );
      return {
        ...state,
        ...history,
        frames: nextFrames,
        selectedId: null,
        editingId: null,
      };
    }

    case "add_video_frame": {
      const normalizedSec = truncateTimestampTenths(action.frame.timestampSec);
      // Only treat captures within the same 0.1s step as the same moment —
      // never merge distinct moments inside the same whole second (e.g. 14.1 vs 14.9).
      const existingSameTenth = state.frames.find(
        (candidate) =>
          Math.abs(candidate.timestampSec - normalizedSec) <
          SAME_TENTH_EPSILON_SEC,
      );
      if (existingSameTenth) {
        // Focus the already captured moment without overwriting or copying annotations.
        return {
          ...state,
          activeFrameId: existingSameTenth.id,
          selectedId: null,
          editingId: null,
        };
      }
      if (state.frames.length >= MAX_VIDEO_FRAMES) {
        return state;
      }

      const id = `frame-${state.nextIdSeq}`;
      const mediaKey = `media-${state.nextIdSeq}`;
      const added: VideoAnnotatedFrame = {
        id,
        timestampSec: normalizedSec,
        dataUrl: action.frame.dataUrl,
        naturalWidth: action.frame.naturalWidth,
        naturalHeight: action.frame.naturalHeight,
        annotations: [],
      };
      const sorted = sortVideoFramesAscending([...state.frames, added]);
      const nextFrameMediaKeys = {
        ...state.frameMediaKeys,
        [id]: mediaKey,
      };
      const nextMediaPool = {
        ...state.mediaPool,
        [mediaKey]: {
          dataUrl: action.frame.dataUrl,
          naturalHeight: action.frame.naturalHeight,
          naturalWidth: action.frame.naturalWidth,
        },
      };

      // Establishing a frame from empty state sets the baseline without pushing
      // an empty undo snapshot, while still pruning retained mediaPool entries
      // when prior frame deletions remain in `past`.
      const history =
        state.frames.length === 0
          ? pruneHistoryAndMedia(
              sorted,
              nextFrameMediaKeys,
              state.past,
              nextMediaPool,
            )
          : appendHistory(state, sorted, nextFrameMediaKeys, nextMediaPool);

      return {
        ...state,
        ...history,
        frames: sorted,
        frameMediaKeys: nextFrameMediaKeys,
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
      const nextFrameMediaKeys: Record<string, string> = {};
      for (const frame of remaining) {
        const key = state.frameMediaKeys[frame.id];
        if (key) nextFrameMediaKeys[frame.id] = key;
      }
      const history = appendHistory(
        state,
        remaining,
        nextFrameMediaKeys,
        state.mediaPool,
      );
      return {
        ...state,
        ...history,
        frames: remaining,
        frameMediaKeys: nextFrameMediaKeys,
        activeFrameId: nextActive,
        selectedId: null,
        editingId: null,
      };
    }

    case "undo": {
      if (state.past.length === 0) return state;
      const previous = state.past[state.past.length - 1]!;
      const restoredFrames: VideoAnnotatedFrame[] = [];
      const restoredMediaKeys: Record<string, string> = {};
      for (const entry of previous.frames) {
        const media = state.mediaPool[entry.mediaKey];
        if (!media) continue;
        restoredFrames.push({
          annotations: entry.annotations,
          dataUrl: media.dataUrl,
          id: entry.id,
          naturalHeight: entry.naturalHeight || media.naturalHeight,
          naturalWidth: entry.naturalWidth || media.naturalWidth,
          timestampSec: entry.timestampSec,
        });
        restoredMediaKeys[entry.id] = entry.mediaKey;
      }
      const remainingPast = state.past.slice(0, -1);
      const pruned = pruneHistoryAndMedia(
        restoredFrames,
        restoredMediaKeys,
        remainingPast,
        state.mediaPool,
      );
      return {
        ...state,
        ...pruned,
        frames: restoredFrames,
        frameMediaKeys: restoredMediaKeys,
        activeFrameId: restoredFrames.some(
          (frame) => frame.id === previous.activeFrameId,
        )
          ? previous.activeFrameId
          : (restoredFrames[0]?.id ?? ""),
        selectedId: null,
        editingId: null,
      };
    }

    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}
