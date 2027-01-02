import type { CSSProperties } from "react";

import type { PrivacyRouterOverview } from "@/features/privacy-router/api";
import type { Translate } from "@/i18n/language";

import { localJuryMessages as m } from "./local-jury.messages";
import type { PrivacyChannelStatus } from "./privacy-channel";
import type { AirlockRedactionPreview } from "./redaction-preview";

/** Lets the composer toggle the hidden-trigger popover from a chip or menu click. */
export interface ComposerPrivacyShieldHandle {
  readonly toggleOpen: () => void;
}

export interface ComposerPrivacyShieldStatus {
  readonly available: boolean;
  readonly attention: boolean;
  readonly hasDanger: boolean;
  readonly hasDirectDraftWarning: boolean;
  readonly hasDraftRedaction: boolean;
  readonly isDirect: boolean;
  readonly isLocal: boolean;
  readonly isPaused: boolean;
  readonly isStrict: boolean;
  readonly labelText: string | null;
}

export const INITIAL_PRIVACY_SHIELD_STATUS: ComposerPrivacyShieldStatus = {
  available: false,
  attention: false,
  hasDanger: false,
  hasDirectDraftWarning: false,
  hasDraftRedaction: false,
  isDirect: false,
  isLocal: false,
  isPaused: false,
  isStrict: false,
  labelText: null,
};

export function computeComposerPrivacyShieldStatus(input: {
  readonly channel: PrivacyChannelStatus;
  readonly draftPreview: AirlockRedactionPreview;
  readonly overview: PrivacyRouterOverview | undefined;
  readonly t: Translate;
}): ComposerPrivacyShieldStatus {
  const { channel, draftPreview, overview, t } = input;
  if (!overview) {
    return {
      ...INITIAL_PRIVACY_SHIELD_STATUS,
      isDirect: channel.kind === "direct",
      isLocal: channel.kind === "local",
    };
  }
  const mode = overview.policy?.mode ?? "standard";
  const pendingTotal = Array.isArray(overview.pending_decisions)
    ? overview.pending_decisions.length
    : 0;
  const off = mode === "off";
  const direct = channel.kind === "direct";
  const local = channel.kind === "local";
  const danger =
    pendingTotal > 0 ||
    (!local && !direct && !off && draftPreview.blockedCount > 0);
  const directWarning = direct && draftPreview.totalMasked > 0;
  const hasDraftRedaction =
    !local && (direct || !off) && draftPreview.totalMasked > 0;
  const paused = !local && !direct && off;
  const strict = !local && !direct && mode === "strict";
  const labelText = danger
    ? pendingTotal > 0
      ? t(m.shieldTriggerPending, { count: pendingTotal })
      : t(m.shieldDraftBlocked, { count: draftPreview.blockedCount })
    : directWarning
      ? t(m.shieldTriggerDirectWarn, { count: draftPreview.totalMasked })
      : hasDraftRedaction
        ? t(m.shieldTriggerMasked, { count: draftPreview.totalMasked })
        : paused
          ? t(m.shieldTriggerOff)
          : null;
  return {
    available: true,
    attention: danger || directWarning,
    hasDanger: danger,
    hasDirectDraftWarning: directWarning,
    hasDraftRedaction,
    isDirect: direct,
    isLocal: local,
    isPaused: paused,
    isStrict: strict,
    labelText,
  };
}

/**
 * Computes clamped horizontal popover coordinates for `ComposerPrivacyShield`.
 * When `hideTrigger` collapses `container` to `0×0` inside the composer toolbar,
 * falls back to the composer box or `+` trigger bounds instead of bailing out.
 */
export function computePrivacyPopoverPosition(
  container: HTMLElement,
  hideTrigger: boolean,
): CSSProperties | undefined {
  if (typeof window === "undefined" || window.innerWidth < 640) {
    return undefined;
  }
  const containerRect = container.getBoundingClientRect();
  const boundaryEl = container.closest<HTMLElement>(
    ".message-composer-box, .room-chat-column",
  );
  const boundaryRect = boundaryEl?.getBoundingClientRect();
  const plusTriggerRect = hideTrigger
    ? boundaryEl
        ?.querySelector<HTMLElement>(
          "[data-testid='composer-plus-menu-trigger']",
        )
        ?.getBoundingClientRect()
    : undefined;
  const isDetached =
    containerRect.width === 0 &&
    containerRect.height === 0 &&
    containerRect.left === 0 &&
    containerRect.top === 0;
  if (!hideTrigger && containerRect.width === 0 && containerRect.height === 0) {
    return undefined;
  }
  if (isDetached && (!boundaryRect || boundaryRect.width === 0)) {
    return undefined;
  }
  const viewportMargin = 16;
  const activeBoundary =
    boundaryRect && boundaryRect.width > 0 ? boundaryRect : undefined;
  const minLeft = activeBoundary
    ? Math.max(viewportMargin, activeBoundary.left)
    : viewportMargin;
  const maxRight = activeBoundary
    ? Math.min(window.innerWidth - viewportMargin, activeBoundary.right)
    : window.innerWidth - viewportMargin;
  const availableWidth = Math.max(240, maxRight - minLeft);
  const targetWidth = Math.min(368, availableWidth);
  const anchorLeft =
    hideTrigger && plusTriggerRect && plusTriggerRect.width > 0
      ? plusTriggerRect.left
      : hideTrigger && activeBoundary
        ? activeBoundary.left
        : containerRect.left;
  const clampedLeft = Math.max(
    minLeft,
    Math.min(anchorLeft, maxRight - targetWidth),
  );
  const offsetLeft = Math.round(clampedLeft - containerRect.left);
  return {
    left: `${String(offsetLeft)}px`,
    width: `${String(Math.round(targetWidth))}px`,
    maxWidth: `${String(Math.round(availableWidth))}px`,
  };
}
