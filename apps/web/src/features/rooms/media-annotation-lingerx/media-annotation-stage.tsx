import {
  Copy01Icon,
  Delete02Icon,
  EyeIcon,
  ShieldCheckIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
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
import { isImeComposition } from "@/lib/ime";

import {
  ANNOTATION_MARKER_FILL,
  ANNOTATION_MARKER_FILL_SOFT,
  ANNOTATION_MARKER_RING,
  resolveBoxPlacement,
  resolveCanonicalTimestampPlacement,
  resolvePinPlacements,
  type ResolvedBoxPlacement,
  type ResolvedPinPlacement,
} from "./media-annotation-geometry";
import { copyTextToClipboard } from "./media-annotation-local-ai";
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
  RedactAnnotation,
} from "./media-annotation-types";

export interface MediaAnnotationStageProps {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly disabled?: boolean;
  readonly editingId: string | null;
  readonly editingNoteDraft: string;
  readonly filename: string;
  readonly imageSrc: string;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
  readonly ocrBusyBoxId?: string | null;
  readonly onAddBox: (rect: NormalizedBoxRect) => void;
  readonly onAddOcrBox?: (rect: NormalizedBoxRect) => void;
  readonly onAddPin: (x: number, y: number) => void;
  readonly onAddRedact?: (rect: NormalizedBoxRect) => void;
  readonly onCancelEditor: () => void;
  readonly onCaptureHistorySnapshot: () => AnnotationHistorySnapshot;
  readonly onChangeNoteDraft: (id: string, note: string) => void;
  readonly onCommitDragHistory: (
    snapshot: AnnotationHistorySnapshot,
    changedRedactId?: string,
  ) => void;
  readonly onCommitNoteDraft: () => void;
  readonly onDeleteAnnotation: (id: string) => void;
  readonly onImageError?: () => void;
  readonly onImageLoaded?: (width: number, height: number) => void;
  readonly onImeEscapeGuard?: () => void;
  readonly onMovePin: (id: string, x: number, y: number) => void;
  readonly onScanBoxText?: (box: BoxAnnotation) => void;
  readonly onSelectAnnotation: (
    id: string | null,
    openEditor?: boolean,
  ) => void;
  readonly onSubmitShortcut: () => void;
  readonly onUpdateBox: (id: string, rect: NormalizedBoxRect) => void;
  readonly onUpdateRedact?: (id: string, rect: NormalizedBoxRect) => void;
  readonly selectedId: string | null;
  readonly timestampLabel?: string;
  readonly tool: AnnotationTool;
}

interface StageLayout {
  readonly stageHeight: number;
  readonly stageWidth: number;
  readonly viewportHeight: number;
  readonly viewportWidth: number;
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
      readonly originX: number;
      readonly originY: number;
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
    }
  | {
      readonly kind: "move_redact";
      readonly id: string;
      readonly pointerId: number;
      readonly startClientX: number;
      readonly startClientY: number;
      readonly origin: NormalizedBoxRect;
      readonly moved: boolean;
      readonly snapshot: AnnotationHistorySnapshot;
    }
  | {
      readonly kind: "resize_redact";
      readonly id: string;
      readonly pointerId: number;
      readonly origin: NormalizedBoxRect;
      readonly moved: boolean;
      readonly snapshot: AnnotationHistorySnapshot;
    };

const DRAG_CLICK_THRESHOLD_PX = 4;
const POPOVER_TARGET_WIDTH_PX = 272;
const POPOVER_EDGE_MARGIN_PX = 12;
// Keep the mask palette in the lazy studio instead of generating global utilities.
const MOSAIC_PREVIEW_STYLE = {
  backgroundColor: "#18181b",
  backgroundImage: "repeating-conic-gradient(#18181b 0% 25%, #27272a 0% 50%)",
  backgroundSize: "12px 12px",
};

/**
 * Interactive Pin & Box annotation stage. Keeps the interactive overlay locked
 * to the rendered media dimensions and shares exact anchor/callout/collision
 * geometry with the offscreen PNG exporter.
 */
export function MediaAnnotationStage({
  annotations,
  disabled = false,
  editingId,
  editingNoteDraft,
  filename,
  imageSrc,
  naturalHeight,
  naturalWidth,
  ocrBusyBoxId = null,
  onAddBox,
  onAddOcrBox,
  onAddPin,
  onAddRedact,
  onCancelEditor,
  onCaptureHistorySnapshot,
  onChangeNoteDraft,
  onCommitDragHistory,
  onCommitNoteDraft,
  onDeleteAnnotation,
  onImageError,
  onImageLoaded,
  onImeEscapeGuard,
  onMovePin,
  onScanBoxText,
  onSelectAnnotation,
  onSubmitShortcut,
  onUpdateBox,
  onUpdateRedact,
  selectedId,
  timestampLabel,
  tool,
}: MediaAnnotationStageProps) {
  const t = useT();
  const viewportRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<StageLayout | null>(null);
  const [draftBox, setDraftBox] = useState<DraftBoxState | null>(null);
  const [boxPointerId, setBoxPointerId] = useState<number | null>(null);
  const dragRef = useRef<DragInteraction | null>(null);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) {
      setLayout(null);
      return;
    }

    const measure = () => {
      const rect = viewport.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const pad = rect.width < 520 ? 16 : 36;
      const availW = Math.max(0, rect.width - pad);
      const availH = Math.max(0, rect.height - pad);
      if (availW <= 0 || availH <= 0) return;
      if (naturalWidth > 0 && naturalHeight > 0) {
        const scale = Math.min(availW / naturalWidth, availH / naturalHeight);
        setLayout({
          stageHeight: Math.max(1, Math.round(naturalHeight * scale)),
          stageWidth: Math.max(1, Math.round(naturalWidth * scale)),
          viewportHeight: Math.round(rect.height),
          viewportWidth: Math.round(rect.width),
        });
      } else {
        setLayout({
          stageHeight: 0,
          stageWidth: 0,
          viewportHeight: Math.round(rect.height),
          viewportWidth: Math.round(rect.width),
        });
      }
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

  function handleViewportPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0 || !editingId) return;
    if (
      event.target instanceof Element &&
      (event.target.closest("[data-annotation-interactive='true']") ||
        event.target.closest("[data-annotation-stage='true']"))
    ) {
      return;
    }
    onCommitNoteDraft();
  }

  function handleSurfacePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled || event.button !== 0) return;
    // Ignore pointer downs originating inside markers or the floating note popover.
    if (
      event.target instanceof Element &&
      event.target.closest("[data-annotation-interactive='true']")
    ) {
      return;
    }
    const coords = getSurfaceCoords(event.clientX, event.clientY);
    if (!coords) return;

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
    if (disabled) return;
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      const surface = surfaceRef.current;
      const rect = surface?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      if (drag.kind === "move_pin") {
        const dxPx = event.clientX - drag.startClientX;
        const dyPx = event.clientY - drag.startClientY;
        if (!drag.moved && Math.hypot(dxPx, dyPx) < DRAG_CLICK_THRESHOLD_PX) {
          return;
        }
        dragRef.current = { ...drag, moved: true };
        const dxNorm = dxPx / rect.width;
        const dyNorm = dyPx / rect.height;
        onMovePin(
          drag.id,
          clampNormalized(drag.originX + dxNorm),
          clampNormalized(drag.originY + dyNorm),
        );
        return;
      }
      if (drag.kind === "move_box") {
        const dxPx = event.clientX - drag.startClientX;
        const dyPx = event.clientY - drag.startClientY;
        if (!drag.moved && Math.hypot(dxPx, dyPx) < DRAG_CLICK_THRESHOLD_PX) {
          return;
        }
        dragRef.current = { ...drag, moved: true };
        const dxNorm = dxPx / rect.width;
        const dyNorm = dyPx / rect.height;
        onUpdateBox(drag.id, {
          x: drag.origin.x + dxNorm,
          y: drag.origin.y + dyNorm,
          width: drag.origin.width,
          height: drag.origin.height,
        });
        return;
      }
      if (drag.kind === "resize_box") {
        const coords = getSurfaceCoords(event.clientX, event.clientY);
        if (!coords) return;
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
      if (drag.kind === "move_redact") {
        const dxPx = event.clientX - drag.startClientX;
        const dyPx = event.clientY - drag.startClientY;
        if (!drag.moved && Math.hypot(dxPx, dyPx) < DRAG_CLICK_THRESHOLD_PX) {
          return;
        }
        dragRef.current = { ...drag, moved: true };
        const dxNorm = dxPx / rect.width;
        const dyNorm = dyPx / rect.height;
        onUpdateRedact?.(drag.id, {
          x: drag.origin.x + dxNorm,
          y: drag.origin.y + dyNorm,
          width: drag.origin.width,
          height: drag.origin.height,
        });
        return;
      }
      if (drag.kind === "resize_redact") {
        const coords = getSurfaceCoords(event.clientX, event.clientY);
        if (!coords) return;
        dragRef.current = { ...drag, moved: true };
        const nextWidth = Math.max(
          MIN_BOX_SIZE_NORMALIZED,
          coords.nx - drag.origin.x,
        );
        const nextHeight = Math.max(
          MIN_BOX_SIZE_NORMALIZED,
          coords.ny - drag.origin.y,
        );
        onUpdateRedact?.(drag.id, {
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
    if (disabled) {
      dragRef.current = null;
      return;
    }
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      dragRef.current = null;
      if (drag.moved) {
        onCommitDragHistory(
          drag.snapshot,
          drag.kind === "move_redact" || drag.kind === "resize_redact"
            ? drag.id
            : undefined,
        );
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
        const rect = clampBoxRect({
          x: minX,
          y: minY,
          width: widthNorm,
          height: heightNorm,
        });
        if (tool === "redact" && onAddRedact) {
          onAddRedact(rect);
        } else if (tool === "ocr" && onAddOcrBox) {
          onAddOcrBox(rect);
        } else {
          onAddBox(rect);
        }
      }
    }
  }

  function startPinDrag(
    pin: PinAnnotation,
    event: PointerEvent<HTMLButtonElement>,
  ) {
    if (disabled || event.button !== 0) return;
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
      originX: pin.x,
      originY: pin.y,
      moved: false,
      snapshot: onCaptureHistorySnapshot(),
    };
  }

  function startBoxMove(
    box: BoxAnnotation,
    event: PointerEvent<HTMLButtonElement>,
  ) {
    if (disabled || event.button !== 0) return;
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
    if (disabled || event.button !== 0) return;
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

  function startRedactMove(
    mask: RedactAnnotation,
    event: PointerEvent<HTMLButtonElement>,
  ) {
    if (disabled || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
    onSelectAnnotation(mask.id, false);
    dragRef.current = {
      kind: "move_redact",
      id: mask.id,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      origin: {
        x: mask.x,
        y: mask.y,
        width: mask.width,
        height: mask.height,
      },
      moved: false,
      snapshot: onCaptureHistorySnapshot(),
    };
  }

  function startRedactResize(
    mask: RedactAnnotation,
    event: PointerEvent<HTMLButtonElement>,
  ) {
    if (disabled || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    surfaceRef.current?.setPointerCapture?.(event.pointerId);
    onSelectAnnotation(mask.id, false);
    dragRef.current = {
      kind: "resize_redact",
      id: mask.id,
      pointerId: event.pointerId,
      origin: {
        x: mask.x,
        y: mask.y,
        width: mask.width,
        height: mask.height,
      },
      moved: false,
      snapshot: onCaptureHistorySnapshot(),
    };
  }

  const renderStageSize = (() => {
    if (layout && layout.stageWidth > 0 && layout.stageHeight > 0) {
      return { height: layout.stageHeight, width: layout.stageWidth };
    }
    if (naturalWidth > 0 && naturalHeight > 0) {
      const scale = Math.min(640 / naturalWidth, 480 / naturalHeight);
      return {
        height: Math.max(1, Math.round(naturalHeight * scale)),
        width: Math.max(1, Math.round(naturalWidth * scale)),
      };
    }
    return { height: 480, width: 640 };
  })();

  const pinItems = annotations.filter(
    (item): item is PinAnnotation => item.kind === "pin",
  );
  const boxItems = annotations.filter(
    (item): item is BoxAnnotation => item.kind === "box",
  );
  const redactItems = annotations.filter(
    (item): item is RedactAnnotation => item.kind === "redact",
  );
  const pinPlacements = resolvePinPlacements(
    pinItems,
    renderStageSize.width,
    renderStageSize.height,
  );
  const pinPlacementById = new Map<string, ResolvedPinPlacement>(
    pinPlacements.map((placement) => [placement.id, placement]),
  );
  const boxPlacementById = new Map<string, ResolvedBoxPlacement>(
    boxItems.map((box) => [
      box.id,
      resolveBoxPlacement(box, renderStageSize.width, renderStageSize.height),
    ]),
  );
  const calloutPins = pinPlacements.filter((placement) => placement.hasCallout);

  const canonicalTimestamp = timestampLabel
    ? resolveCanonicalTimestampPlacement({
        annotations,
        label: timestampLabel,
        naturalHeight:
          naturalHeight > 0 ? naturalHeight : renderStageSize.height,
        naturalWidth: naturalWidth > 0 ? naturalWidth : renderStageSize.width,
      })
    : null;
  const previewTimestampScale = canonicalTimestamp
    ? Math.min(
        renderStageSize.width / Math.max(1, canonicalTimestamp.exportWidth),
        renderStageSize.height / Math.max(1, canonicalTimestamp.exportHeight),
      )
    : 1;
  const previewPillRect = canonicalTimestamp
    ? {
        bottom:
          ((canonicalTimestamp.pill.y + canonicalTimestamp.pill.height) /
            Math.max(1, canonicalTimestamp.exportHeight)) *
          renderStageSize.height,
        left:
          (canonicalTimestamp.pill.x /
            Math.max(1, canonicalTimestamp.exportWidth)) *
          renderStageSize.width,
        right:
          ((canonicalTimestamp.pill.x + canonicalTimestamp.pill.width) /
            Math.max(1, canonicalTimestamp.exportWidth)) *
          renderStageSize.width,
        top:
          (canonicalTimestamp.pill.y /
            Math.max(1, canonicalTimestamp.exportHeight)) *
          renderStageSize.height,
      }
    : null;
  const previewTimestampShortEdgePx = previewPillRect
    ? Math.min(
        previewPillRect.right - previewPillRect.left,
        previewPillRect.bottom - previewPillRect.top,
      )
    : 0;
  // On narrow stages, minimum-size interactive pin buttons can expand beyond
  // scaled export bounds and touch the duplicate stage pill; hide the stage
  // pill when it overlaps any stage marker or shrinks below 12px (top toolbar
  // and full-resolution exported PNG retain the full timestamp cleanly).
  const stageTimestampOverlapsMarker = Boolean(
    previewPillRect &&
    (pinPlacements.some((pin) => {
      const renderedRadius =
        Math.max(12, Math.min(28, Math.round(pin.radius * 2))) / 2;
      const left = Math.min(
        pin.badgeX - renderedRadius,
        pin.hasCallout ? pin.anchorX - pin.anchorDotRadius : pin.badgeX,
      );
      const right = Math.max(
        pin.badgeX + renderedRadius,
        pin.hasCallout ? pin.anchorX + pin.anchorDotRadius : pin.badgeX,
      );
      const top = Math.min(
        pin.badgeY - renderedRadius,
        pin.hasCallout ? pin.anchorY - pin.anchorDotRadius : pin.badgeY,
      );
      const bottom = Math.max(
        pin.badgeY + renderedRadius,
        pin.hasCallout ? pin.anchorY + pin.anchorDotRadius : pin.badgeY,
      );
      return (
        Math.min(previewPillRect.right, right) >
          Math.max(previewPillRect.left, left) &&
        Math.min(previewPillRect.bottom, bottom) >
          Math.max(previewPillRect.top, top)
      );
    }) ||
      [...boxPlacementById.values()].some((box) => {
        const badgeRadius =
          Math.max(12, Math.min(24, Math.round(box.radius * 2))) / 2;
        const left = Math.min(box.x, box.badgeX - badgeRadius);
        const right = Math.max(box.x + box.width, box.badgeX + badgeRadius);
        const top = Math.min(box.y, box.badgeY - badgeRadius);
        const bottom = Math.max(box.y + box.height, box.badgeY + badgeRadius);
        return (
          Math.min(previewPillRect.right, right) >
            Math.max(previewPillRect.left, left) &&
          Math.min(previewPillRect.bottom, bottom) >
            Math.max(previewPillRect.top, top)
        );
      })),
  );
  const showStageTimestamp = Boolean(
    timestampLabel &&
    canonicalTimestamp &&
    previewTimestampShortEdgePx >= 12 &&
    !stageTimestampOverlapsMarker,
  );

  const editingItem = editingId
    ? (annotations.find((item) => item.id === editingId) ?? null)
    : null;

  const activeDraftBox = disabled ? null : draftBox;
  const draftPreviewRect = activeDraftBox
    ? {
        left: `${Math.min(activeDraftBox.startX, activeDraftBox.currentX) * 100}%`,
        top: `${Math.min(activeDraftBox.startY, activeDraftBox.currentY) * 100}%`,
        width: `${Math.abs(activeDraftBox.currentX - activeDraftBox.startX) * 100}%`,
        height: `${Math.abs(activeDraftBox.currentY - activeDraftBox.startY) * 100}%`,
      }
    : null;

  const hasMeasuredStage = Boolean(
    layout && layout.stageWidth > 0 && layout.stageHeight > 0,
  );

  return (
    <div
      className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-app-canvas p-2 sm:p-4"
      data-testid="media-annotation-viewport"
      onPointerDown={handleViewportPointerDown}
      ref={viewportRef}
    >
      <div
        className={`relative select-none rounded-xl bg-app-surface shadow-xl ring-1 ring-app-border ${
          disabled
            ? "cursor-wait"
            : tool === "box" || tool === "redact" || tool === "ocr"
              ? "cursor-crosshair"
              : "cursor-cell"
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
          hasMeasuredStage && layout
            ? {
                width: `${layout.stageWidth}px`,
                height: `${layout.stageHeight}px`,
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

        {showStageTimestamp && canonicalTimestamp ? (
          <div
            className="pointer-events-none absolute z-10 flex items-center justify-center overflow-hidden rounded-full border border-white/20 bg-black/85 font-mono font-semibold leading-none whitespace-nowrap tabular-nums text-white shadow-md backdrop-blur-xs"
            data-corner={canonicalTimestamp.pill.corner}
            data-orientation={canonicalTimestamp.pill.orientation}
            data-testid="media-annotation-stage-timestamp"
            style={{
              fontSize: `${Math.max(6, canonicalTimestamp.pill.fontSize * previewTimestampScale)}px`,
              gap: `${Math.max(2, canonicalTimestamp.pill.dotGap * previewTimestampScale)}px`,
              height: `${(canonicalTimestamp.pill.height / Math.max(1, canonicalTimestamp.exportHeight)) * 100}%`,
              left: `${(canonicalTimestamp.pill.x / Math.max(1, canonicalTimestamp.exportWidth)) * 100}%`,
              top: `${(canonicalTimestamp.pill.y / Math.max(1, canonicalTimestamp.exportHeight)) * 100}%`,
              width: `${(canonicalTimestamp.pill.width / Math.max(1, canonicalTimestamp.exportWidth)) * 100}%`,
              ...(canonicalTimestamp.pill.orientation === "vertical"
                ? { writingMode: "vertical-rl" as const }
                : {}),
            }}
          >
            <span
              className="shrink-0 rounded-full"
              style={{
                backgroundColor: ANNOTATION_MARKER_FILL,
                height: `${Math.max(3, canonicalTimestamp.pill.dotRadius * 2 * previewTimestampScale)}px`,
                width: `${Math.max(3, canonicalTimestamp.pill.dotRadius * 2 * previewTimestampScale)}px`,
              }}
            />
            <span>{timestampLabel}</span>
          </div>
        ) : null}

        {calloutPins.length > 0 ? (
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-15 h-full w-full overflow-visible"
            data-testid="media-annotation-callout-lines"
            preserveAspectRatio="none"
            viewBox={`0 0 ${renderStageSize.width} ${renderStageSize.height}`}
          >
            {calloutPins.map((placement) => {
              const dist = Math.hypot(
                placement.anchorX - placement.badgeX,
                placement.anchorY - placement.badgeY,
              );
              const renderedRadius =
                Math.max(12, Math.min(28, Math.round(placement.radius * 2))) /
                2;
              const startX =
                dist > renderedRadius
                  ? placement.badgeX +
                    ((placement.anchorX - placement.badgeX) / dist) *
                      renderedRadius
                  : placement.badgeX;
              const startY =
                dist > renderedRadius
                  ? placement.badgeY +
                    ((placement.anchorY - placement.badgeY) / dist) *
                      renderedRadius
                  : placement.badgeY;
              return (
                <g key={placement.id}>
                  <line
                    stroke="rgba(255, 255, 255, 0.92)"
                    strokeLinecap="round"
                    strokeWidth={3.5}
                    x1={startX}
                    x2={placement.anchorX}
                    y1={startY}
                    y2={placement.anchorY}
                  />
                  <line
                    stroke={ANNOTATION_MARKER_FILL}
                    strokeLinecap="round"
                    strokeWidth={1.75}
                    x1={startX}
                    x2={placement.anchorX}
                    y1={startY}
                    y2={placement.anchorY}
                  />
                  <circle
                    cx={placement.anchorX}
                    cy={placement.anchorY}
                    fill={ANNOTATION_MARKER_FILL}
                    r={placement.anchorDotRadius}
                    stroke={ANNOTATION_MARKER_RING}
                    strokeWidth={1.25}
                  />
                </g>
              );
            })}
          </svg>
        ) : null}

        {redactItems.map((item) => (
          <RedactMarker
            disabled={disabled}
            key={item.id}
            mask={item}
            onDelete={() => onDeleteAnnotation(item.id)}
            onPointerDownMove={(event) => startRedactMove(item, event)}
            onPointerDownResize={(event) => startRedactResize(item, event)}
            selected={selectedId === item.id}
          />
        ))}

        {boxItems.map((item) => {
          const placement = boxPlacementById.get(item.id);
          if (!placement) return null;
          return (
            <BoxMarker
              box={item}
              disabled={disabled}
              key={item.id}
              onKeyOpen={() => onSelectAnnotation(item.id, true)}
              onPointerDownMove={(event) => startBoxMove(item, event)}
              onPointerDownResize={(event) => startBoxResize(item, event)}
              placement={placement}
              selected={selectedId === item.id}
            />
          );
        })}

        {pinItems.map((item) => {
          const placement = pinPlacementById.get(item.id);
          if (!placement) return null;
          return (
            <PinMarker
              disabled={disabled}
              key={item.id}
              onKeyOpen={() => onSelectAnnotation(item.id, true)}
              onPointerDown={(event) => startPinDrag(item, event)}
              pin={item}
              placement={placement}
              selected={selectedId === item.id}
              stageHeight={renderStageSize.height}
              stageWidth={renderStageSize.width}
            />
          );
        })}

        {draftPreviewRect ? (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute z-20 rounded-lg border-2 shadow-sm ring-1 ring-white/80 ${
              tool === "ocr" ? "border-dashed" : ""
            }`}
            data-draft-tool={tool}
            data-testid="media-annotation-draft-box"
            style={
              tool === "redact"
                ? {
                    ...draftPreviewRect,
                    ...MOSAIC_PREVIEW_STYLE,
                    borderColor: "#e4e4e7",
                  }
                : tool === "ocr"
                  ? {
                      ...draftPreviewRect,
                      backgroundColor: "rgba(2, 132, 199, 0.14)",
                      borderColor: "#0284c7",
                    }
                  : {
                      ...draftPreviewRect,
                      backgroundColor: ANNOTATION_MARKER_FILL_SOFT,
                      borderColor: ANNOTATION_MARKER_FILL,
                    }
            }
          />
        ) : null}

        {annotations.length === 0 && !activeDraftBox ? (
          <div className="pointer-events-none absolute inset-x-3 bottom-3 z-10 flex justify-center">
            <span className="rounded-full border border-app-border bg-popover/95 px-3 py-1 text-xs font-medium text-app-muted shadow-md backdrop-blur-sm">
              {t(m.emptyStageHint)}
            </span>
          </div>
        ) : null}
      </div>

      {/* Render note editor in the outer viewport container so ultra-tall or
          narrow stages (e.g. 800x8000 screenshots) never squeeze the input. */}
      {editingItem && editingItem.kind !== "redact" ? (
        <InlineNotePopover
          disabled={disabled}
          draftNote={editingNoteDraft}
          item={editingItem}
          key={editingItem.id}
          layout={layout}
          naturalHeight={naturalHeight}
          naturalWidth={naturalWidth}
          ocrBusy={ocrBusyBoxId === editingItem.id}
          onCancel={onCancelEditor}
          onChangeDraft={(next) => onChangeNoteDraft(editingItem.id, next)}
          onCommit={onCommitNoteDraft}
          onCommitAndSubmit={onSubmitShortcut}
          onDelete={() => onDeleteAnnotation(editingItem.id)}
          onImeEscapeGuard={onImeEscapeGuard}
          onScanBoxText={
            editingItem.kind === "box" && onScanBoxText
              ? () => onScanBoxText(editingItem)
              : undefined
          }
          renderStageWidth={renderStageSize.width}
        />
      ) : null}
    </div>
  );
}

function PinMarker({
  disabled,
  onKeyOpen,
  onPointerDown,
  pin,
  placement,
  selected,
  stageHeight,
  stageWidth,
}: {
  readonly disabled: boolean;
  readonly onKeyOpen: () => void;
  readonly onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
  readonly pin: PinAnnotation;
  readonly placement: ResolvedPinPlacement;
  readonly selected: boolean;
  readonly stageHeight: number;
  readonly stageWidth: number;
}) {
  const t = useT();
  const label = pin.note.trim()
    ? t(m.editAnnotationAria, {
        number: pin.number,
        summary: pin.note.trim(),
      })
    : t(m.editAnnotationUntitled, { number: pin.number });
  const diameter = Math.max(12, Math.min(28, Math.round(placement.radius * 2)));
  const fontSize = Math.max(9, Math.min(12, Math.round(diameter * 0.44)));

  return (
    <button
      aria-label={label}
      className={`absolute z-20 flex -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-full border-2 border-white font-bold tabular-nums text-white shadow-md transition-transform duration-150 motion-reduce:transition-none active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:cursor-wait ${
        selected ? "scale-110 ring-2 ring-app-focus" : "hover:scale-105"
      }`}
      data-annotation-id={pin.id}
      data-annotation-interactive="true"
      data-annotation-kind="pin"
      data-has-callout={placement.hasCallout ? "true" : undefined}
      data-testid={`annotation-pin-${pin.number}`}
      disabled={disabled}
      onKeyDown={(event) => {
        if (
          (event.key === "Enter" || event.key === " ") &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey
        ) {
          event.preventDefault();
          event.stopPropagation();
          onKeyOpen();
        }
      }}
      onPointerDown={onPointerDown}
      style={{
        backgroundColor: ANNOTATION_MARKER_FILL,
        fontSize: `${fontSize}px`,
        height: `${diameter}px`,
        left: `${(placement.badgeX / Math.max(1, stageWidth)) * 100}%`,
        top: `${(placement.badgeY / Math.max(1, stageHeight)) * 100}%`,
        width: `${diameter}px`,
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
  disabled,
  onKeyOpen,
  onPointerDownMove,
  onPointerDownResize,
  placement,
  selected,
}: {
  readonly box: BoxAnnotation;
  readonly disabled: boolean;
  readonly onKeyOpen: () => void;
  readonly onPointerDownMove: (event: PointerEvent<HTMLButtonElement>) => void;
  readonly onPointerDownResize: (
    event: PointerEvent<HTMLButtonElement>,
  ) => void;
  readonly placement: ResolvedBoxPlacement;
  readonly selected: boolean;
}) {
  const t = useT();
  const label = box.note.trim()
    ? t(m.editAnnotationAria, {
        number: box.number,
        summary: box.note.trim(),
      })
    : t(m.editAnnotationUntitled, { number: box.number });
  const badgeDiameter = Math.max(
    12,
    Math.min(24, Math.round(placement.radius * 2)),
  );
  const badgeFontSize = Math.max(
    9,
    Math.min(11, Math.round(badgeDiameter * 0.46)),
  );
  const badgeOffsetX = placement.badgeX - placement.x;
  const badgeOffsetY = placement.badgeY - placement.y;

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
        className={`h-full w-full cursor-move rounded-lg border-2 shadow-sm ring-1 ring-white/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:cursor-wait ${
          selected ? "ring-2 ring-app-focus" : ""
        }`}
        disabled={disabled}
        onKeyDown={(event) => {
          if (
            (event.key === "Enter" || event.key === " ") &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            onKeyOpen();
          }
        }}
        onPointerDown={onPointerDownMove}
        style={{
          backgroundColor: ANNOTATION_MARKER_FILL_SOFT,
          borderColor: ANNOTATION_MARKER_FILL,
        }}
        title={box.note.trim() || undefined}
        type="button"
      >
        <span
          className="absolute flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white font-bold tabular-nums text-white shadow-md"
          style={{
            backgroundColor: ANNOTATION_MARKER_FILL,
            fontSize: `${badgeFontSize}px`,
            height: `${badgeDiameter}px`,
            left: `${badgeOffsetX}px`,
            top: `${badgeOffsetY}px`,
            width: `${badgeDiameter}px`,
          }}
        >
          {box.number}
        </span>
      </button>
      <button
        aria-label={t(m.resizeBoxAria, { number: box.number })}
        className="absolute -right-2 -bottom-2 size-4 cursor-nwse-resize rounded-full border-2 border-white shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:cursor-wait"
        data-annotation-interactive="true"
        disabled={disabled}
        onPointerDown={onPointerDownResize}
        style={{ backgroundColor: ANNOTATION_MARKER_FILL }}
        type="button"
      />
    </div>
  );
}

function RedactMarker({
  disabled,
  mask,
  onDelete,
  onPointerDownMove,
  onPointerDownResize,
  selected,
}: {
  readonly disabled: boolean;
  readonly mask: RedactAnnotation;
  readonly onDelete: () => void;
  readonly onPointerDownMove: (event: PointerEvent<HTMLButtonElement>) => void;
  readonly onPointerDownResize: (
    event: PointerEvent<HTMLButtonElement>,
  ) => void;
  readonly selected: boolean;
}) {
  const t = useT();
  const label = t(m.redactMarkerAria, { number: mask.number });

  return (
    <div
      className="group/redact absolute z-12"
      data-annotation-id={mask.id}
      data-annotation-interactive="true"
      data-annotation-kind="redact"
      data-testid={`annotation-redact-${mask.number}`}
      style={{
        left: `${mask.x * 100}%`,
        top: `${mask.y * 100}%`,
        width: `${mask.width * 100}%`,
        height: `${mask.height * 100}%`,
      }}
    >
      <button
        aria-label={label}
        className={`h-full w-full cursor-move rounded-sm border shadow-sm transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:cursor-wait ${
          selected ? "ring-2 ring-app-focus" : ""
        }`}
        disabled={disabled}
        onKeyDown={(event) => {
          if (
            (event.key === "Backspace" || event.key === "Delete") &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            onDelete();
          }
        }}
        onPointerDown={onPointerDownMove}
        style={{ ...MOSAIC_PREVIEW_STYLE, borderColor: "#d4d4d8cc" }}
        title={label}
        type="button"
      >
        <span
          className="pointer-events-none absolute top-1 left-1 inline-flex size-5 items-center justify-center rounded-full text-zinc-100"
          style={{
            backgroundColor:
              "color-mix(in oklab, var(--color-zinc-900) 90%, transparent)",
            boxShadow: "0 0 0 1px #fff6",
          }}
        >
          <Icon icon={ShieldCheckIcon} size={11} />
        </span>
      </button>
      <button
        aria-label={t(m.deleteRedactAria, { number: mask.number })}
        className="absolute -top-2 -right-2 inline-flex size-5 items-center justify-center rounded-full border bg-zinc-900 text-zinc-100 shadow-sm transition-colors hover:bg-destructive hover:text-destructive-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
        data-annotation-interactive="true"
        data-testid={`annotation-redact-delete-${mask.number}`}
        data-voice-risk="never"
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          onDelete();
        }}
        style={{ borderColor: "#fffc" }}
        title={t(m.deleteRedactAria, { number: mask.number })}
        type="button"
      >
        <Icon icon={Delete02Icon} size={11} />
      </button>
      <button
        aria-label={t(m.resizeRedactAria, { number: mask.number })}
        className="absolute -right-2 -bottom-2 size-4 cursor-nwse-resize rounded-full border-2 border-white shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:cursor-wait"
        data-annotation-interactive="true"
        disabled={disabled}
        onPointerDown={onPointerDownResize}
        style={{ backgroundColor: "#27272a" }}
        type="button"
      />
    </div>
  );
}

function InlineNotePopover({
  disabled,
  draftNote,
  item,
  layout,
  naturalHeight,
  naturalWidth,
  ocrBusy = false,
  onCancel,
  onChangeDraft,
  onCommit,
  onCommitAndSubmit,
  onDelete,
  onImeEscapeGuard,
  onScanBoxText,
  renderStageWidth,
}: {
  readonly disabled: boolean;
  readonly draftNote: string;
  readonly item: PinAnnotation | BoxAnnotation;
  readonly layout: StageLayout | null;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
  readonly ocrBusy?: boolean;
  readonly onCancel: () => void;
  readonly onChangeDraft: (note: string) => void;
  readonly onCommit: () => void;
  readonly onCommitAndSubmit: () => void;
  readonly onDelete: () => void;
  readonly onImeEscapeGuard?: () => void;
  readonly onScanBoxText?: () => void;
  readonly renderStageWidth: number;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => {
      cancelAnimationFrame(id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const isTallPortrait =
    naturalWidth > 0 &&
    naturalHeight > 0 &&
    naturalHeight / naturalWidth >= 3.5;
  const isDocked =
    isTallPortrait ||
    renderStageWidth < 220 ||
    (layout !== null && layout.viewportWidth > 0 && layout.viewportWidth < 480);

  const anchorXNorm =
    item.kind === "pin" ? item.x : item.x + Math.min(item.width / 2, 0.45);
  const anchorYNorm = item.kind === "pin" ? item.y : item.y + item.height;

  const floatingStyle = (() => {
    if (isDocked) return undefined;
    if (
      layout &&
      layout.viewportWidth > 0 &&
      layout.viewportHeight > 0 &&
      layout.stageWidth > 0 &&
      layout.stageHeight > 0
    ) {
      const stageOffsetX = (layout.viewportWidth - layout.stageWidth) / 2;
      const stageOffsetY = (layout.viewportHeight - layout.stageHeight) / 2;
      const anchorX = stageOffsetX + anchorXNorm * layout.stageWidth;
      const anchorY = stageOffsetY + anchorYNorm * layout.stageHeight;
      const clampedLeft =
        layout.viewportWidth <=
        POPOVER_TARGET_WIDTH_PX + POPOVER_EDGE_MARGIN_PX * 2
          ? layout.viewportWidth / 2
          : Math.min(
              layout.viewportWidth -
                POPOVER_TARGET_WIDTH_PX / 2 -
                POPOVER_EDGE_MARGIN_PX,
              Math.max(
                POPOVER_TARGET_WIDTH_PX / 2 + POPOVER_EDGE_MARGIN_PX,
                anchorX,
              ),
            );
      const openAbove = anchorY > layout.viewportHeight * 0.64;
      const topPx = openAbove
        ? Math.max(64, stageOffsetY + item.y * layout.stageHeight - 18)
        : Math.min(layout.viewportHeight - 64, anchorY + 20);
      return {
        left: `${Math.round(clampedLeft)}px`,
        top: `${Math.round(topPx)}px`,
        transform: openAbove ? "translate(-50%, -100%)" : "translate(-50%, 0)",
      };
    }

    const openAbove = anchorYNorm > 0.64;
    return {
      left: `${Math.min(78, Math.max(22, anchorXNorm * 100))}%`,
      top: `${
        openAbove
          ? Math.max(16, item.y * 100 - 4)
          : Math.min(86, anchorYNorm * 100 + 4)
      }%`,
      transform: openAbove ? "translate(-50%, -100%)" : "translate(-50%, 0)",
    };
  })();

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isImeComposition(event)) {
      event.stopPropagation();
      if (event.key === "Escape") {
        onImeEscapeGuard?.();
      }
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      onCommitAndSubmit();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      onCommit();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }
  }

  return (
    <div
      className={
        isDocked
          ? "absolute inset-x-3 bottom-3 z-30 mx-auto w-[min(26rem,calc(100%-24px))] rounded-xl border border-app-border-strong bg-popover p-2.5 text-app-ink shadow-xl"
          : "absolute z-30 w-68 max-w-[calc(100%-24px)] rounded-xl border border-app-border-strong bg-popover p-2 text-app-ink shadow-xl"
      }
      data-annotation-interactive="true"
      data-popover-mode={isDocked ? "docked" : "floating"}
      data-testid="media-annotation-note-popover"
      onPointerDown={(event) => event.stopPropagation()}
      style={floatingStyle}
    >
      <div className="flex items-center gap-1.5">
        <span
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold tabular-nums text-white"
          style={{ backgroundColor: ANNOTATION_MARKER_FILL }}
        >
          {item.number}
        </span>
        <input
          aria-label={t(m.noteInputLabel, { number: item.number })}
          className="h-7 min-w-0 flex-1 rounded-md border border-app-border bg-app-surface px-2 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none disabled:opacity-60"
          data-testid="media-annotation-note-input"
          disabled={disabled}
          maxLength={1000}
          onChange={(event) => onChangeDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t(m.notePlaceholder, { number: item.number })}
          ref={inputRef}
          type="text"
          value={draftNote}
        />
        {onScanBoxText ? (
          <button
            aria-label={t(m.scanBoxText)}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-testid="media-annotation-note-ocr"
            disabled={disabled || ocrBusy}
            onClick={onScanBoxText}
            title={t(m.scanBoxText)}
            type="button"
          >
            <Icon icon={EyeIcon} size={14} />
          </button>
        ) : null}
        {draftNote.trim().length > 0 ? (
          <button
            aria-label={t(copied ? m.copiedNote : m.copyNote)}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-testid="media-annotation-note-copy"
            disabled={disabled}
            onClick={() => {
              void copyTextToClipboard(draftNote.trim())
                .then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                  copyTimerRef.current = setTimeout(
                    () => setCopied(false),
                    1600,
                  );
                })
                .catch(() => {});
            }}
            title={t(copied ? m.copiedNote : m.copyNote)}
            type="button"
          >
            <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
          </button>
        ) : null}
        <button
          aria-label={t(m.saveNote)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          data-testid="media-annotation-note-confirm"
          disabled={disabled}
          onClick={onCommit}
          title={t(m.saveNote)}
          type="button"
        >
          <Icon icon={Tick02Icon} size={14} />
        </button>
        <button
          aria-label={t(m.deleteAnnotation, { number: item.number })}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-status-danger-surface hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          data-testid="media-annotation-note-delete"
          data-voice-risk="never"
          disabled={disabled}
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
