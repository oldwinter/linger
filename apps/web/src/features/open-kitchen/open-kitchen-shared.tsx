import {
  Cursor01Icon,
  Key01Icon,
  LockPasswordIcon,
  QrCodeIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { openKitchenMessages as m } from "./open-kitchen.messages";
import type {
  OpenKitchenBlocker,
  OpenKitchenCursor,
} from "./open-kitchen-types";

export function blockerIcon(blocker?: OpenKitchenBlocker) {
  switch (blocker?.kind) {
    case "qr_code":
      return QrCodeIcon;
    case "passkey_sso":
      return Key01Icon;
    case "two_factor":
      return LockPasswordIcon;
    case "captcha":
      return Shield01Icon;
    default:
      return LockPasswordIcon;
  }
}

export function blockerDescription(
  t: Translate,
  blocker?: OpenKitchenBlocker,
): string {
  const domain = blocker?.domain || t(m.blockerGenericSite);
  switch (blocker?.kind) {
    case "qr_code":
      return t(m.blockerQrCode, { domain });
    case "passkey_sso":
      return t(m.blockerPasskeySso, { domain });
    case "two_factor":
      return t(m.blockerTwoFactor, { domain });
    case "captcha":
      return t(m.blockerCaptcha, { domain });
    default:
      return t(m.blockerLoginForm, { domain });
  }
}

export interface OpenKitchenMediaContentBox {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
}

export interface OpenKitchenMediaLayout {
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly mediaWidth?: number;
  readonly mediaHeight?: number;
}

/**
 * Computes the rendered content box for an `object-contain` media element
 * inside a container of `(containerWidth, containerHeight)`.
 */
export function computeContainedMediaBox(
  containerWidth: number,
  containerHeight: number,
  mediaWidth: number,
  mediaHeight: number,
): OpenKitchenMediaContentBox | null {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    !Number.isFinite(mediaWidth) ||
    !Number.isFinite(mediaHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    mediaWidth <= 0 ||
    mediaHeight <= 0
  ) {
    return null;
  }
  const scale = Math.min(
    containerWidth / mediaWidth,
    containerHeight / mediaHeight,
  );
  const width = mediaWidth * scale;
  const height = mediaHeight * scale;
  return {
    offsetX: (containerWidth - width) / 2,
    offsetY: (containerHeight - height) / 2,
    width,
    height,
  };
}

/**
 * Resolves intrinsic pixel dimensions from an `<img>` or `<video>` element,
 * falling back to frame metadata or the default 1280x800 viewport.
 */
export function resolveMediaIntrinsicSize(
  mediaEl: HTMLImageElement | HTMLVideoElement | null,
  fallbackWidth?: number,
  fallbackHeight?: number,
): { readonly width: number; readonly height: number } {
  if (
    mediaEl &&
    "videoWidth" in mediaEl &&
    mediaEl.videoWidth > 0 &&
    mediaEl.videoHeight > 0
  ) {
    return { width: mediaEl.videoWidth, height: mediaEl.videoHeight };
  }
  if (
    mediaEl &&
    "naturalWidth" in mediaEl &&
    mediaEl.naturalWidth > 0 &&
    mediaEl.naturalHeight > 0
  ) {
    return { width: mediaEl.naturalWidth, height: mediaEl.naturalHeight };
  }
  return {
    width:
      fallbackWidth && Number.isFinite(fallbackWidth) && fallbackWidth > 0
        ? fallbackWidth
        : 1280,
    height:
      fallbackHeight && Number.isFinite(fallbackHeight) && fallbackHeight > 0
        ? fallbackHeight
        : 800,
  };
}

/**
 * Maps a client pointer coordinate inside an `object-contain` stage container
 * into logical remote viewport coordinates. Returns `null` when the pointer
 * lands inside the horizontal or vertical letterbox bars outside the media.
 */
function clampCursorPercent(value: number, fallback = 50): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(98, Math.max(2, value));
}

export function mapClientPointToContainedViewport(params: {
  readonly clientX: number;
  readonly clientY: number;
  readonly containerRect: Pick<
    DOMRectReadOnly,
    "left" | "top" | "width" | "height"
  >;
  readonly mediaWidth: number;
  readonly mediaHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}): { readonly x: number; readonly y: number } | null {
  if (
    !Number.isFinite(params.clientX) ||
    !Number.isFinite(params.clientY) ||
    !Number.isFinite(params.containerRect.left) ||
    !Number.isFinite(params.containerRect.top) ||
    !Number.isFinite(params.containerRect.width) ||
    !Number.isFinite(params.containerRect.height) ||
    !Number.isFinite(params.mediaWidth) ||
    !Number.isFinite(params.mediaHeight) ||
    !Number.isFinite(params.viewportWidth) ||
    !Number.isFinite(params.viewportHeight)
  ) {
    return null;
  }
  const box = computeContainedMediaBox(
    params.containerRect.width,
    params.containerRect.height,
    params.mediaWidth,
    params.mediaHeight,
  );
  if (!box) return null;
  const localX = params.clientX - params.containerRect.left - box.offsetX;
  const localY = params.clientY - params.containerRect.top - box.offsetY;
  if (
    !Number.isFinite(localX) ||
    !Number.isFinite(localY) ||
    localX < 0 ||
    localX > box.width ||
    localY < 0 ||
    localY > box.height
  ) {
    return null;
  }
  const vw =
    params.viewportWidth > 0 ? params.viewportWidth : params.mediaWidth;
  const vh =
    params.viewportHeight > 0 ? params.viewportHeight : params.mediaHeight;
  const normX = Math.min(1, Math.max(0, localX / box.width));
  const normY = Math.min(1, Math.max(0, localY / box.height));
  const mappedX = Math.round(normX * vw);
  const mappedY = Math.round(normY * vh);
  if (!Number.isFinite(mappedX) || !Number.isFinite(mappedY)) {
    return null;
  }
  return {
    x: mappedX,
    y: mappedY,
  };
}

export function cursorPercentPosition(
  cursor: OpenKitchenCursor,
  mediaLayout?: OpenKitchenMediaLayout | null,
): {
  readonly leftPct: number;
  readonly topPct: number;
} {
  const vw =
    Number.isFinite(cursor.viewportWidth) && cursor.viewportWidth > 0
      ? cursor.viewportWidth
      : 1280;
  const vh =
    Number.isFinite(cursor.viewportHeight) && cursor.viewportHeight > 0
      ? cursor.viewportHeight
      : 800;
  const rawRatioX = Number.isFinite(cursor.x) ? cursor.x / vw : 0.5;
  const rawRatioY = Number.isFinite(cursor.y) ? cursor.y / vh : 0.5;
  const normX = Number.isFinite(rawRatioX)
    ? Math.min(1, Math.max(0, rawRatioX))
    : 0.5;
  const normY = Number.isFinite(rawRatioY)
    ? Math.min(1, Math.max(0, rawRatioY))
    : 0.5;
  if (
    mediaLayout &&
    Number.isFinite(mediaLayout.containerWidth) &&
    Number.isFinite(mediaLayout.containerHeight) &&
    mediaLayout.containerWidth > 0 &&
    mediaLayout.containerHeight > 0
  ) {
    const mw =
      mediaLayout.mediaWidth !== undefined &&
      Number.isFinite(mediaLayout.mediaWidth) &&
      mediaLayout.mediaWidth > 0
        ? mediaLayout.mediaWidth
        : vw;
    const mh =
      mediaLayout.mediaHeight !== undefined &&
      Number.isFinite(mediaLayout.mediaHeight) &&
      mediaLayout.mediaHeight > 0
        ? mediaLayout.mediaHeight
        : vh;
    const box = computeContainedMediaBox(
      mediaLayout.containerWidth,
      mediaLayout.containerHeight,
      mw,
      mh,
    );
    if (box) {
      const px = box.offsetX + normX * box.width;
      const py = box.offsetY + normY * box.height;
      return {
        leftPct: clampCursorPercent((px / mediaLayout.containerWidth) * 100),
        topPct: clampCursorPercent((py / mediaLayout.containerHeight) * 100),
      };
    }
  }
  return {
    leftPct: clampCursorPercent(normX * 100),
    topPct: clampCursorPercent(normY * 100),
  };
}

export function OpenKitchenCursorOverlay({
  cursor,
  compact = false,
  mediaLayout,
}: {
  cursor?: OpenKitchenCursor;
  compact?: boolean;
  mediaLayout?: OpenKitchenMediaLayout | null;
}) {
  const t = useT();
  if (!cursor) return null;
  const { leftPct, topPct } = cursorPercentPosition(cursor, mediaLayout);
  const actionText =
    cursor.label ||
    (cursor.action === "type"
      ? t(m.cursorActionType)
      : cursor.action === "scroll"
        ? t(m.cursorActionScroll)
        : cursor.action === "hover" || cursor.action === "move"
          ? t(m.cursorActionHover)
          : t(m.cursorActionClick));

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-1/2 transition-[top,left] duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none"
      data-testid="open-kitchen-cursor-highlight"
      style={{ left: `${leftPct}%`, top: `${topPct}%` }}
    >
      <span className="absolute -inset-1.5 rounded-full bg-amber-500/15 ring-2 ring-amber-500/80" />
      <span className="relative flex size-5 items-center justify-center rounded-full bg-card text-amber-500 shadow-md ring-2 ring-amber-500">
        <Icon icon={Cursor01Icon} size={compact ? 11 : 12} />
      </span>
      {!compact && actionText ? (
        <span className="mt-1 inline-block max-w-44 truncate rounded-full bg-card px-2 py-0.5 text-2xs font-medium text-foreground shadow-sm ring-1 ring-border">
          {actionText}
        </span>
      ) : null}
    </div>
  );
}
