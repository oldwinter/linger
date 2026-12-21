import { useT } from "@/i18n/use-translation";

import { composerUxMessages } from "./composer-ux.messages";
import type { ComposerResizeController } from "./use-composer-resize";
import "@/app/room-chat-surface.css";

export interface ComposerResizeHandleProps {
  readonly controller: ComposerResizeController;
}

/**
 * Quiet Raycast-style top-edge splitter for adjusting composer height via
 * pointer drag (with Pointer Capture), keyboard arrows, or double-click reset.
 */
export function ComposerResizeHandle({
  controller,
}: ComposerResizeHandleProps) {
  const t = useT();
  const {
    effectiveCustomHeightPx,
    isDragging,
    maxHeightPx,
    minHeightPx,
    onDoubleClick,
    onKeyDown,
    onLostPointerCapture,
    onPointerCancel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
  } = controller;

  const valueNow = effectiveCustomHeightPx ?? minHeightPx;
  const valueText =
    effectiveCustomHeightPx !== null
      ? t(composerUxMessages.resizeHandleValueCustom, {
          height: String(effectiveCustomHeightPx),
        })
      : t(composerUxMessages.resizeHandleValueAuto);

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- WAI-ARIA focusable window splitter uses role="separator" with keyboard arrows and pointer drag.
    <div
      aria-label={t(composerUxMessages.resizeHandleAria)}
      aria-orientation="horizontal"
      aria-valuemax={maxHeightPx}
      aria-valuemin={minHeightPx}
      aria-valuenow={valueNow}
      aria-valuetext={valueText}
      className="composer-resize-handle"
      data-custom-height={effectiveCustomHeightPx !== null ? "true" : undefined}
      data-dragging={isDragging ? "true" : undefined}
      data-testid="composer-resize-handle"
      data-voice-risk="never"
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
      onLostPointerCapture={onLostPointerCapture}
      onPointerCancel={onPointerCancel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      role="separator"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WAI-ARIA focusable window splitter uses tabIndex={0} on role="separator".
      tabIndex={0}
      title={t(composerUxMessages.resizeHandleTooltip)}
    >
      <span aria-hidden="true" className="composer-resize-handle-pill" />
    </div>
  );
}
