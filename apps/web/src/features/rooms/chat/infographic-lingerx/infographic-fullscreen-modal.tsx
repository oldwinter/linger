import {
  Cancel01Icon,
  Download01Icon,
  Image01Icon,
  Refresh01Icon,
  Tick02Icon,
  ZoomInIcon,
  ZoomOutIcon,
} from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { getOpenModalDialogs } from "@/lib/modal-presence";

import { infographicMessages as m } from "./infographic-lingerx.messages";

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 5;
const BUTTON_ZOOM_STEP = 1.2;
const WHEEL_ZOOM_IN = 1.05;
const WHEEL_ZOOM_OUT = 0.95;

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface InfographicFullscreenModalProps {
  readonly canExport: boolean;
  readonly onClose: () => void;
  readonly onCopyPng: () => void;
  readonly onDownloadSvg: () => void;
  readonly openerElement: HTMLElement | null;
  readonly pngCopied: boolean;
  readonly sanitizedSvg: string;
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function isTopMostModal(dialog: HTMLElement): boolean {
  const modals = getOpenModalDialogs();
  return modals.length === 0 || modals[modals.length - 1] === dialog;
}

export function InfographicFullscreenModal({
  canExport,
  onClose,
  onCopyPng,
  onDownloadSvg,
  openerElement,
  pngCopied,
  sanitizedSvg,
}: InfographicFullscreenModalProps) {
  const t = useT();
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const svgHostRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{
    panX: number;
    panY: number;
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);

  const handleClose = useCallback(() => {
    onClose();
    const opener = openerElement;
    if (opener) {
      queueMicrotask(() => {
        if (opener.isConnected) {
          opener.focus({ preventScroll: true });
        }
      });
    }
  }, [onClose, openerElement]);

  // Move initial focus inside the dialog when opened.
  useEffect(() => {
    closeButtonRef.current?.focus({ preventScroll: true });
  }, []);

  // Mount sanitized SVG into the modal canvas.
  useEffect(() => {
    const host = svgHostRef.current;
    if (!host) return;
    const parsed = new DOMParser().parseFromString(sanitizedSvg, "text/html");
    const svgNode = parsed.querySelector("svg");
    if (!svgNode) {
      host.replaceChildren();
      return;
    }
    const imported = document.importNode(svgNode, true);
    if (imported instanceof SVGElement) {
      imported.style.maxHeight = "80vh";
      imported.style.maxWidth = "90vw";
      imported.style.height = "auto";
    }
    host.replaceChildren(imported);
  }, [sanitizedSvg]);

  // Keyboard navigation: top-most modal yield, Escape close, and full Tab/Shift+Tab focus trap.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (!isTopMostModal(dialog)) return;

      if (event.key === "Escape") {
        if (
          event.defaultPrevented ||
          event.isComposing ||
          event.keyCode === 229
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        handleClose();
        return;
      }

      if (event.key !== "Tab") return;

      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter(
        (el) =>
          el.tabIndex !== -1 &&
          !el.hasAttribute("disabled") &&
          el.getAttribute("aria-hidden") !== "true",
      );

      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;

      if (active === dialog || !dialog.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
        return;
      }

      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleClose]);

  // Attach a non-passive wheel listener on the fullscreen stage so wheel zoom
  // never emits passive-listener console warnings.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      const factor = event.deltaY < 0 ? WHEEL_ZOOM_IN : WHEEL_ZOOM_OUT;
      setZoom((current) => clampZoom(Number((current * factor).toFixed(4))));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragOriginRef.current) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragOriginRef.current = {
      panX: pan.x,
      panY: pan.y,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    setPan({
      x: origin.panX + (event.clientX - origin.startX),
      y: origin.panY + (event.clientY - origin.startY),
    });
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore if pointer capture was already released.
    }
  };

  const isTransformed = zoom !== 1 || pan.x !== 0 || pan.y !== 0;
  const zoomPercent = Math.round(zoom * 100);

  const modalContent = (
    <div
      aria-label={t(m.fullscreenDialogLabel)}
      aria-modal="true"
      className="fixed inset-0 flex flex-col bg-app-canvas/95 backdrop-blur-sm focus:outline-none"
      data-testid="infographic-fullscreen-modal"
      ref={dialogRef}
      role="dialog"
      style={{ zIndex: 150 }}
      tabIndex={-1}
    >
      {/* Top right-aligned toolbar with WebkitAppRegion: no-drag clearing macOS traffic lights */}
      <div
        className="flex shrink-0 items-center justify-end gap-1.5 border-b border-app-border bg-app-surface px-4 py-2.5"
        style={
          { paddingLeft: "6rem", WebkitAppRegion: "no-drag" } as CSSProperties
        }
      >
        <div className="inline-flex items-center gap-1 rounded-lg border border-app-border bg-app-surface-soft px-1.5 py-0.5">
          <button
            aria-label={t(m.zoomOut)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-40"
            disabled={zoom <= MIN_ZOOM}
            onClick={() =>
              setZoom((current) =>
                clampZoom(Number((current / BUTTON_ZOOM_STEP).toFixed(4))),
              )
            }
            title={t(m.zoomOut)}
            type="button"
          >
            <Icon icon={ZoomOutIcon} size={15} />
          </button>
          <span
            className="min-w-12 text-center text-xs font-medium text-app-ink tabular-nums select-none"
            data-testid="infographic-fullscreen-zoom-pct"
          >
            {zoomPercent}%
          </span>
          <button
            aria-label={t(m.zoomIn)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus disabled:opacity-40"
            disabled={zoom >= MAX_ZOOM}
            onClick={() =>
              setZoom((current) =>
                clampZoom(Number((current * BUTTON_ZOOM_STEP).toFixed(4))),
              )
            }
            title={t(m.zoomIn)}
            type="button"
          >
            <Icon icon={ZoomInIcon} size={15} />
          </button>
          {isTransformed ? (
            <button
              aria-label={t(m.fitView)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              title={t(m.fitView)}
              type="button"
            >
              <Icon icon={Refresh01Icon} size={14} />
            </button>
          ) : null}
        </div>

        <button
          aria-label={t(m.downloadSvg)}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-app-border bg-app-surface text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          disabled={!canExport}
          onClick={onDownloadSvg}
          title={t(m.downloadSvg)}
          type="button"
        >
          <Icon icon={Download01Icon} size={15} />
        </button>

        <button
          aria-label={t(pngCopied ? m.copiedPng : m.copyPng)}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-app-border bg-app-surface text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          disabled={!canExport}
          onClick={onCopyPng}
          title={t(pngCopied ? m.copiedPng : m.copyPng)}
          type="button"
        >
          <Icon icon={pngCopied ? Tick02Icon : Image01Icon} size={15} />
        </button>

        <button
          aria-label={t(m.closeFullscreen)}
          className="ml-1 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-app-border bg-app-surface text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          data-voice-close=""
          onClick={handleClose}
          ref={closeButtonRef}
          title={t(m.closeFullscreen)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={16} />
        </button>
      </div>

      {/* Interactive pan/zoom stage */}
      <div
        className={cn(
          "relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden p-6 select-none",
          dragging ? "cursor-grabbing" : "cursor-grab",
        )}
        data-testid="infographic-fullscreen-stage"
        onLostPointerCapture={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        ref={stageRef}
      >
        <div
          aria-label={t(m.canvasLabel)}
          className={cn(
            "flex max-h-full max-w-full items-center justify-center",
            !dragging && "transition-transform duration-100 ease-out",
          )}
          ref={svgHostRef}
          role="img"
          style={{
            fontFamily:
              "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans SC', sans-serif",
            letterSpacing: "0px",
            lineHeight: "normal",
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            wordBreak: "normal",
          }}
        />
      </div>

      {/* Calm bottom hint */}
      <div className="flex shrink-0 items-center justify-center border-t border-app-border/70 bg-app-surface/75 px-4 py-2">
        <p className="m-0 text-xs text-app-muted">{t(m.fullscreenHint)}</p>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
