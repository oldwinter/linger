import { Delete02Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import {
  MIN_BOX_DRAG_PX,
  MIN_BOX_SIZE_NORMALIZED,
  clampBoxRect,
  clampNormalized,
  pixelToNormalizedPoint,
  type AnnotationHistorySnapshot,
  type NormalizedBoxRect,
} from "./media-annotation-model";
import { mediaAnnotationMessages as m } from "./media-annotation.messages";
import type {
  AnnotationTool,
  BoxAnnotation,
  MediaAnnotationItem,
  PinAnnotation,
} from "./media-annotation-types";

export interface MediaAnnotationStageProps {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly editingId: string | null;
  readonly filename: string;
  readonly imageSrc: string;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
  readonly onAddBox: (rect: NormalizedBoxRect) => void;
  readonly onAddPin: (x: number, y: number) => void;
  readonly onCaptureHistorySnapshot: () => AnnotationHistorySnapshot;
  readonly onCloseEditor: () => void;
  readonly onCommitDragHistory: (snapshot: AnnotationHistorySnapshot) => void;
  readonly onDeleteAnnotation: (id: string) => void;
  readonly onImageError?: () => void;
  readonly onImageLoaded?: (width: number, height: number) => void;
  readonly onMovePin: (id: string, x: number, y: number) => void;
  readonly onSelectAnnotation: (
    id: string | null,
    openEditor?: boolean,
  ) => void;
  readonly onSubmitShortcut: (pendingNote?: {
    readonly id: string;
    readonly note: string;
  }) => void;
  readonly onUpdateBox: (id: string, rect: NormalizedBoxRect) => void;
  readonly onUpdateNote: (id: string, note: string) => void;
  readonly selectedId: string | null;
  readonly timestampLabel?: string;
  readonly tool: AnnotationTool;
}

interface DraftBoxState {
  readonly startX: number;
  readonly startY: number;
  readonly currentX: number;
  readonly currentY: number;
  readonly startPxX: number;
  readonly startPxY: number;
  readonly currentPxX: number;
  readonly currentPxY: number;
}

type DragInteraction =
  | {
      readonly kind: "move_pin";
      readonly id: string;
      readonly pointerId: number;
      readonly startClientX: number;
      readonly startClientY: number;
      readonly moved: boolean;
      readonly snapshot: AnnotationHistorySnapshot;
    }
  | {
      readonly kind: "move_box";
      readonly id: string;
      readonly pointerId: number;
      readonly startClientX: number;
      readonly startClientY: number;
      readonly origin: NormalizedBoxRect;
      readonly moved: boolean;
      readonly snapshot: AnnotationHistorySnapshot;
    }
  | {
      readonly kind: "resize_box";
      readonly id: string;
      readonly pointerId: number;
      readonly origin: NormalizedBoxRect;
      readonly moved: boolean;
      readonly snapshot: AnnotationHistorySnapshot;
    };

const DRAG_CLICK_THRESHOLD_PX = 4;

/**
 * Interactive Pin & Box annotation stage. Keeps the interactive overlay locked
 * to the rendered media dimensions so normalized `[0, 1]` coordinates align
 * identically between live preview and offscreen PNG export.
 */
export function MediaAnnotationStage({
  annotations,
  editingId,
  filename,
  imageSrc,
  naturalHeight,
  naturalWidth,
  onAddBox,
  onAddPin,
  onCaptureHistorySnapshot,
  onCloseEditor,
  onCommitDragHistory,
  onDeleteAnnotation,
  onImageError,
  onImageLoaded,
  onMovePin,
  onSelectAnnotation,
  onSubmitShortcut,
  onUpdateBox,
  onUpdateNote,
  selectedId,
  timestampLabel,
  tool,
}: MediaAnnotationStageProps) {
  const t = useT();
  const viewportRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [draftBox, setDraftBox] = useState<DraftBoxState | null>(null);
  const [boxPointerId, setBoxPointerId] = useState<number | null>(null);
  const dragRef = useRef<DragInteraction | null>(null);
  const pendingNoteCommitRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || naturalWidth <= 0 || naturalHeight <= 0) {
      setStageSize(null);
      return;
    }

    const measure = () => {
      const rect = viewport.getBoundingClientRect();
      const pad = rect.width < 520 ? 16 : 36;
      const availW = Math.max(0, rect.width - pad);
      const availH = Math.max(0, rect.height - pad);
      if (availW <= 0 || availH <= 0) return;
      const scale = Math.min(availW / naturalWidth, availH / naturalHeight);
      setStageSize({
        width: Math.max(1, Math.round(naturalWidth * scale)),
        height: Math.max(1, Math.round(naturalHeight * scale)),
      });
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [naturalHeight, naturalWidth]);

  function getSurfaceCoords(clientX: number, clientY: number) {
    const surface = surfaceRef.current;
    if (!surface) return null;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const px = Math.min(rect.width, Math.max(0, clientX - rect.left));
    const py = Math.min(rect.height, Math.max(0, clientY - rect.top));
    const normalized = pixelToNormalizedPoint(px, py, rect.width, rect.height);
    return {
      nx: normalized.x,
      ny: normalized.y,
      px,
      py,
      rect,
    };
  }

  function handleSurfacePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    // Ignore pointer downs originating inside markers or the floating note popover.
    if (
      event.target instanceof Element &&
      event.target.closest("[data-annotation-interactive='true']")
    ) {
      return;
    }
    const coords = getSurfaceCoords(event.clientX, event.clientY);
    if (!coords) return;

    // Commit any in-progress note text before dropping the next marker.
    pendingNoteCommitRef.current?.();

    if (tool === "pin") {
      event.preventDefault();
      onAddPin(coords.nx, coords.ny);
      return;
    }

    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setBoxPointerId(event.pointerId);
    setDraftBox({
      startX: coords.nx,
      startY: coords.ny,
      currentX: coords.nx,
      currentY: coords.ny,
      startPxX: coords.px,
      startPxY: coords.py,
      currentPxX: coords.px,
      currentPxY: coords.py,
    });
  }

  function handleSurfacePointerMove(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      const coords = getSurfaceCoords(event.clientX, event.clientY);
      if (!coords) return;
      if (drag.kind === "move_pin") {
        const dist = Math.hypot(
          event.clientX - drag.startClientX,
          event.clientY - drag.startClientY,
        );
        if (!drag.moved && dist < DRAG_CLICK_THRESHOLD_PX) return;
        dragRef.current = { ...drag, moved: true };
        onMovePin(drag.id, coords.nx, coords.ny);
        return;
      }
      if (drag.kind === "move_box") {
        const dxPx = event.clientX - drag.startClientX;
        const dyPx = event.clientY - drag.startClientY;
        if (!drag.moved && Math.hypot(dxPx, dyPx) < DRAG_CLICK_THRESHOLD_PX) {
          return;
        }
        dragRef.current = { ...drag, moved: true };
        const dxNorm = dxPx / coords.rect.width;
        const dyNorm = dyPx / coords.rect.height;
        onUpdateBox(drag.id, {
          x: drag.origin.x + dxNorm,
          y: drag.origin.y + dyNorm,
          width: drag.origin.width,
          height: drag.origin.height,
        });
        return;
      }
      if (drag.kind === "resize_box") {
        dragRef.current = { ...drag, moved: true };
        const nextWidth = Math.max(
          MIN_BOX_SIZE_NORMALIZED,
          coords.nx - drag.origin.x,
        );
        const nextHeight = Math.max(
          MIN_BOX_SIZE_NORMALIZED,
          coords.ny - drag.origin.y,
        );
        onUpdateBox(drag.id, {
          x: drag.origin.x,
          y: drag.origin.y,
          width: Math.min(1 - drag.origin.x, nextWidth),
          height: Math.min(1 - drag.origin.y, nextHeight),
        });
        return;
      }
    }

    if (draftBox && boxPointerId === event.pointerId) {
      const coords = getSurfaceCoords(event.clientX, event.clientY);
      if (!coords) return;
      setDraftBox((current) =>
        current
          ? {
              ...current,
              currentX: coords.nx,
              currentY: coords.ny,
              currentPxX: coords.px,
              currentPxY: coords.py,
            }
          : null,
      );
    }
  }

  function handleSurfacePointerUp(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      dragRef.current = null;
      if (drag.moved) {
        onCommitDragHistory(drag.snapshot);
      } else if (drag.kind === "move_pin" || drag.kind === "move_box") {
        onSelectAnnotation(drag.id, true);
      }
      return;
    }

    if (draftBox && boxPointerId === event.pointerId) {
      const widthPx = Math.abs(draftBox.currentPxX - draftBox.startPxX);
      const heightPx = Math.abs(draftBox.currentPxY - draftBox.startPxY);
      const minX = Math.min(draftBox.startX, draftBox.currentX);
      const minY = Math.min(draftBox.startY, draftBox.currentY);
      const widthNorm = Math.abs(draftBox.currentX - draftBox.startX);
      const heightNorm = Math.abs(draftBox.currentY - draftBox.startY);
      setDraftBox(null);
      setBoxPointerId(null);

      if (
        widthPx >= MIN_BOX_DRAG_PX &&
        heightPx >= MIN_BOX_DRAG_PX &&
        widthNorm >= MIN_BOX_SIZE_NORMALIZED &&
        heightNorm >= MIN_BOX_SIZE_NORMALIZED
      ) {
        onAddBox(
          clampBoxRect({
            x: minX,
            y: minY,
            width: widthNorm,
            height: heightNorm,
          }),
        );
      }
    }
  }

  function startPinDrag(
    pin: PinAnnotation,
    event: PointerEvent<HTMLButtonElement>,
  ) {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
    onSelectAnnotation(pin.id, false);
    dragRef.current = {
      kind: "move_pin",
      id: pin.id,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      moved: false,
      snapshot: onCaptureHistorySnapshot(),
    };
  }

  function startBoxMove(
    box: BoxAnnotation,
    event: PointerEvent<HTMLButtonElement>,
  ) {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
    onSelectAnnotation(box.id, false);
    dragRef.current = {
      kind: "move_box",
      id: box.id,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      origin: {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
      },
      moved: false,
      snapshot: onCaptureHistorySnapshot(),
    };
  }

  function startBoxResize(
    box: BoxAnnotation,
    event: PointerEvent<HTMLButtonElement>,
  ) {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
    onSelectAnnotation(box.id, false);
    dragRef.current = {
      kind: "resize_box",
      id: box.id,
      pointerId: event.pointerId,
      origin: {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
      },
      moved: false,
      snapshot: onCaptureHistorySnapshot(),
    };
  }

  const editingItem = editingId
    ? (annotations.find((item) => item.id === editingId) ?? null)
    : null;

  const draftPreviewRect = draftBox
    ? {
        left: `${Math.min(draftBox.startX, draftBox.currentX) * 100}%`,
        top: `${Math.min(draftBox.startY, draftBox.currentY) * 100}%`,
        width: `${Math.abs(draftBox.currentX - draftBox.startX) * 100}%`,
        height: `${Math.abs(draftBox.currentY - draftBox.startY) * 100}%`,
      }
    : null;

  return (
    <div
      className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-app-canvas p-2 sm:p-4"
      ref={viewportRef}
    >
      <div
        className={`relative select-none rounded-xl bg-app-surface shadow-xl ring-1 ring-app-border ${
          tool === "box" ? "cursor-crosshair" : "cursor-cell"
        }`}
        data-annotation-stage="true"
        data-testid="media-annotation-stage"
        onPointerCancel={() => {
          dragRef.current = null;
          setDraftBox(null);
          setBoxPointerId(null);
        }}
        onPointerDown={handleSurfacePointerDown}
        onPointerMove={handleSurfacePointerMove}
        onPointerUp={handleSurfacePointerUp}
        ref={surfaceRef}
        style={
          stageSize
            ? {
                width: `${stageSize.width}px`,
                height: `${stageSize.height}px`,
                touchAction: "none",
              }
            : {
                maxWidth: "100%",
                maxHeight: "100%",
                touchAction: "none",
              }
        }
      >
        <img
          alt={filename}
          className="pointer-events-none block h-full w-full rounded-xl object-contain select-none"
          draggable={false}
          onError={onImageError}
          onLoad={(event) => {
            const img = event.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              onImageLoaded?.(img.naturalWidth, img.naturalHeight);
            }
          }}
          src={imageSrc}
        />

        {timestampLabel ? (
          <div
            className="pointer-events-none absolute top-3 left-3 z-10 inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-black/80 px-2.5 py-1 font-mono text-xs font-semibold tabular-nums text-white shadow-md backdrop-blur-xs"
            data-testid="media-annotation-stage-timestamp"
          >
            <span className="size-2 rounded-full bg-app-voice-end" />
            <span>{timestampLabel}</span>
          </div>
        ) : null}

        {annotations.map((item) =>
          item.kind === "box" ? (
            <BoxMarker
              box={item}
              key={item.id}
              onKeyOpen={() => onSelectAnnotation(item.id, true)}
              onPointerDownMove={(event) => startBoxMove(item, event)}
              onPointerDownResize={(event) => startBoxResize(item, event)}
              selected={selectedId === item.id}
            />
          ) : null,
        )}

        {annotations.map((item) =>
          item.kind === "pin" ? (
            <PinMarker
              key={item.id}
              onKeyOpen={() => onSelectAnnotation(item.id, true)}
              onPointerDown={(event) => startPinDrag(item, event)}
              pin={item}
              selected={selectedId === item.id}
            />
          ) : null,
        )}

        {draftPreviewRect ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute z-20 rounded-lg border-2 border-app-voice-end bg-app-voice-end/15 shadow-sm ring-1 ring-white/80"
            data-testid="media-annotation-draft-box"
            style={draftPreviewRect}
          />
        ) : null}

        {editingItem ? (
          <InlineNotePopover
            commitRef={pendingNoteCommitRef}
            item={editingItem}
            key={editingItem.id}
            onClose={onCloseEditor}
            onCommitAndSubmit={(nextNote) => {
              onUpdateNote(editingItem.id, nextNote);
              onCloseEditor();
              onSubmitShortcut({ id: editingItem.id, note: nextNote });
            }}
            onCommitNote={(nextNote) => {
              onUpdateNote(editingItem.id, nextNote);
              onCloseEditor();
            }}
            onDelete={() => onDeleteAnnotation(editingItem.id)}
            stageWidth={stageSize?.width ?? 0}
          />
        ) : null}

        {annotations.length === 0 && !draftBox ? (
          <div className="pointer-events-none absolute inset-x-3 bottom-3 z-10 flex justify-center">
            <span className="rounded-full border border-app-border bg-popover/95 px-3 py-1 text-xs font-medium text-app-muted shadow-md backdrop-blur-sm">
              {t(m.emptyStageHint)}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function PinMarker({
  onKeyOpen,
  onPointerDown,
  pin,
  selected,
}: {
  readonly onKeyOpen: () => void;
  readonly onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
  readonly pin: PinAnnotation;
  readonly selected: boolean;
}) {
  const t = useT();
  const label = pin.note.trim()
    ? t(m.editAnnotationAria, {
        number: pin.number,
        summary: pin.note.trim(),
      })
    : t(m.editAnnotationUntitled, { number: pin.number });
  return (
    <button
      aria-label={label}
      className={`absolute z-20 flex size-7 -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-full border-2 border-white bg-app-voice-end text-xs font-bold tabular-nums text-white shadow-md transition-transform duration-150 motion-reduce:transition-none active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
        selected ? "scale-110 ring-2 ring-app-focus" : "hover:scale-105"
      }`}
      data-annotation-id={pin.id}
      data-annotation-interactive="true"
      data-annotation-kind="pin"
      data-testid={`annotation-pin-${pin.number}`}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          onKeyOpen();
        }
      }}
      onPointerDown={onPointerDown}
      style={{
        left: `${clampNormalized(pin.x) * 100}%`,
        top: `${clampNormalized(pin.y) * 100}%`,
      }}
      title={pin.note.trim() || undefined}
      type="button"
    >
      {pin.number}
    </button>
  );
}

function BoxMarker({
  box,
  onKeyOpen,
  onPointerDownMove,
  onPointerDownResize,
  selected,
}: {
  readonly box: BoxAnnotation;
  readonly onKeyOpen: () => void;
  readonly onPointerDownMove: (event: PointerEvent<HTMLButtonElement>) => void;
  readonly onPointerDownResize: (
    event: PointerEvent<HTMLButtonElement>,
  ) => void;
  readonly selected: boolean;
}) {
  const t = useT();
  const label = box.note.trim()
    ? t(m.editAnnotationAria, {
        number: box.number,
        summary: box.note.trim(),
      })
    : t(m.editAnnotationUntitled, { number: box.number });

  return (
    <div
      className="absolute z-10"
      data-annotation-id={box.id}
      data-annotation-interactive="true"
      data-annotation-kind="box"
      data-testid={`annotation-box-${box.number}`}
      style={{
        left: `${box.x * 100}%`,
        top: `${box.y * 100}%`,
        width: `${box.width * 100}%`,
        height: `${box.height * 100}%`,
      }}
    >
      <button
        aria-label={label}
        className={`h-full w-full cursor-move rounded-lg border-2 border-app-voice-end bg-app-voice-end/15 shadow-sm ring-1 ring-white/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
          selected ? "ring-2 ring-app-focus" : ""
        }`}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            onKeyOpen();
          }
        }}
        onPointerDown={onPointerDownMove}
        title={box.note.trim() || undefined}
        type="button"
      >
        <span className="absolute -top-3 -left-3 flex size-6 items-center justify-center rounded-full border-2 border-white bg-app-voice-end text-[11px] font-bold tabular-nums text-white shadow-md">
          {box.number}
        </span>
      </button>
      <button
        aria-label={t(m.resizeBoxAria, { number: box.number })}
        className="absolute -right-2 -bottom-2 size-4 cursor-nwse-resize rounded-full border-2 border-white bg-app-voice-end shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        data-annotation-interactive="true"
        onPointerDown={onPointerDownResize}
        type="button"
      />
    </div>
  );
}

function InlineNotePopover({
  commitRef,
  item,
  onClose,
  onCommitAndSubmit,
  onCommitNote,
  onDelete,
  stageWidth,
}: {
  readonly commitRef: { current: (() => void) | null };
  readonly item: MediaAnnotationItem;
  readonly onClose: () => void;
  readonly onCommitAndSubmit: (note: string) => void;
  readonly onCommitNote: (note: string) => void;
  readonly onDelete: () => void;
  readonly stageWidth: number;
}) {
  const t = useT();
  const [draftNote, setDraftNote] = useState(item.note);
  const draftNoteRef = useRef(draftNote);
  draftNoteRef.current = draftNote;
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    commitRef.current = () => {
      onCommitNote(draftNoteRef.current);
    };
    return () => {
      commitRef.current = null;
    };
  }, [commitRef, onCommitNote]);

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, []);

  // Clamp horizontal center against real measured stage width so the popover
  // never clips off the edge on 375px mobile or near right/left borders.
  const anchorX =
    item.kind === "pin" ? item.x : item.x + Math.min(item.width / 2, 0.45);
  const anchorY = item.kind === "pin" ? item.y : item.y + item.height;
  const openAbove = anchorY > 0.64;
  const popoverTargetPx = 256;
  const edgeMarginPx = 8;
  const leftStyle =
    stageWidth > 0
      ? stageWidth <= popoverTargetPx + edgeMarginPx * 2
        ? "50%"
        : `${Math.min(
            stageWidth - popoverTargetPx / 2 - edgeMarginPx,
            Math.max(popoverTargetPx / 2 + edgeMarginPx, anchorX * stageWidth),
          )}px`
      : `${Math.min(82, Math.max(18, anchorX * 100))}%`;
  const topPercent = openAbove
    ? Math.max(14, item.y * 100 - 4)
    : Math.min(88, anchorY * 100 + 4);

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      onCommitAndSubmit(draftNote);
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      onCommitNote(draftNote);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }

  return (
    <div
      className="absolute z-30 w-64 max-w-[calc(100%-16px)] rounded-xl border border-app-border-strong bg-popover p-2 text-app-ink shadow-xl"
      data-annotation-interactive="true"
      data-testid="media-annotation-note-popover"
      onPointerDown={(event) => event.stopPropagation()}
      style={{
        left: leftStyle,
        top: `${topPercent}%`,
        transform: openAbove ? "translate(-50%, -100%)" : "translate(-50%, 0)",
      }}
    >
      <div className="flex items-center gap-1.5">
        <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-app-voice-end text-[11px] font-bold tabular-nums text-white">
          {item.number}
        </span>
        <input
          aria-label={t(m.noteInputLabel, { number: item.number })}
          className="h-7 min-w-0 flex-1 rounded-md border border-app-border bg-app-surface px-2 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none"
          data-testid="media-annotation-note-input"
          maxLength={240}
          onChange={(event) => setDraftNote(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t(m.notePlaceholder, { number: item.number })}
          ref={inputRef}
          type="text"
          value={draftNote}
        />
        <button
          aria-label={t(m.saveNote)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="media-annotation-note-confirm"
          onClick={() => onCommitNote(draftNote)}
          title={t(m.saveNote)}
          type="button"
        >
          <Icon icon={Tick02Icon} size={14} />
        </button>
        <button
          aria-label={t(m.deleteAnnotation, { number: item.number })}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-status-danger-surface hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="media-annotation-note-delete"
          data-voice-risk="never"
          onClick={onDelete}
          title={t(m.deleteAnnotation, { number: item.number })}
          type="button"
        >
          <Icon icon={Delete02Icon} size={14} />
        </button>
      </div>
    </div>
  );
}
