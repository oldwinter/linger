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

export function cursorPercentPosition(cursor: OpenKitchenCursor): {
  readonly leftPct: number;
  readonly topPct: number;
} {
  const vw = cursor.viewportWidth > 0 ? cursor.viewportWidth : 1280;
  const vh = cursor.viewportHeight > 0 ? cursor.viewportHeight : 800;
  return {
    leftPct: Math.min(98, Math.max(2, (cursor.x / vw) * 100)),
    topPct: Math.min(98, Math.max(2, (cursor.y / vh) * 100)),
  };
}

export function OpenKitchenCursorOverlay({
  cursor,
  compact = false,
}: {
  cursor?: OpenKitchenCursor;
  compact?: boolean;
}) {
  const t = useT();
  if (!cursor) return null;
  const { leftPct, topPct } = cursorPercentPosition(cursor);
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
      className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-1/2 transition-all duration-200 ease-out motion-reduce:transition-none"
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
