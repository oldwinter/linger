import {
  Alert02Icon,
  Cancel01Icon,
  File01Icon,
  LinkSquare01Icon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";

import { useEffect, useId, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import {
  dismissPendingDeepLinkAirgapConfirmation,
  dismissPendingDeepLinkAsk,
  useDeepLinkStore,
} from "./deep-link-store";
import { localVaultsMessages as m } from "./local-vaults.messages";
import type { DeepLinkAskPrefill } from "./types";

export function formatDeepLinkDraft(prefill: DeepLinkAskPrefill): string {
  const contextPrefix =
    prefill.vaultId && prefill.relativePath
      ? `[Local Vault Reference: vault_id=${prefill.vaultId} path=${prefill.relativePath}]\n\n`
      : prefill.vaultId
        ? `[Local Vault Reference: vault_id=${prefill.vaultId}]\n\n`
        : "";
  return `${contextPrefix}${prefill.prompt}`;
}

export type DeepLinkAutoFillSkippedReason =
  | "existing_draft"
  | "unresolved_room";

export interface DeepLinkAskBannerProps {
  readonly roomId?: string;
  readonly autoFillSkippedReason?: DeepLinkAutoFillSkippedReason;
  readonly onApplyToDraft?: (prefill: DeepLinkAskPrefill) => void;
  readonly onAppendToDraft?: (prefill: DeepLinkAskPrefill) => void;
}

/**
 * Safety preview banner shown above the Room composer box whenever an external
 * `linger://ask?...` deep link lands. Strictly prefill-only: never invokes
 * POST /messages on its own, never silently overwrites non-empty drafts or
 * injects into an unresolved room, and surfaces stripped/blocked parameters.
 */
export function DeepLinkAskBanner({
  roomId,
  autoFillSkippedReason,
  onApplyToDraft,
  onAppendToDraft,
}: DeepLinkAskBannerProps) {
  const t = useT();
  const { pendingAsk } = useDeepLinkStore();

  if (!pendingAsk) return null;
  if (pendingAsk.roomId && roomId && pendingAsk.roomId !== roomId) return null;

  const formattedDraft = formatDeepLinkDraft(pendingAsk).trim();
  const vaultDisplayName =
    pendingAsk.vaultLabel?.trim() || pendingAsk.vaultName;
  const noticeText =
    autoFillSkippedReason === "existing_draft"
      ? t(m.deepLinkDraftPreserved)
      : autoFillSkippedReason === "unresolved_room"
        ? t(m.deepLinkSelectRoomNotice)
        : t(m.deepLinkPrefillNotice);

  return (
    <div
      className="mb-2 min-w-0 rounded-xl border border-border bg-secondary p-3 text-xs text-foreground"
      data-deep-link-ask-banner="true"
      data-deep-link-draft-preserved={
        autoFillSkippedReason === "existing_draft" ? "true" : undefined
      }
      data-deep-link-prefill-only="true"
      role="status"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span className="mt-0.5 shrink-0 text-primary">
            <Icon icon={Shield01Icon} size={15} />
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5 font-medium">
              <span>{t(m.deepLinkPrefillTitle)}</span>
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                <Icon
                  icon={autoFillSkippedReason ? LinkSquare01Icon : Tick02Icon}
                  size={10}
                />
                {t(m.deepLinkPrefillBadge)}
              </span>
            </div>
            <p className="text-muted-foreground">{noticeText}</p>
            {autoFillSkippedReason && formattedDraft ? (
              <p className="line-clamp-2 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-foreground">
                {formattedDraft}
              </p>
            ) : null}
            {pendingAsk.ignoredAutoSend ? (
              <p
                className="flex items-center gap-1 font-medium text-destructive"
                data-deep-link-autosend-blocked="true"
              >
                <Icon icon={Alert02Icon} size={12} />
                <span>{t(m.deepLinkAutoSendBlocked)}</span>
              </p>
            ) : null}
            {vaultDisplayName && pendingAsk.relativePath ? (
              <p
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-foreground"
                data-deep-link-verified-file="true"
              >
                <Icon icon={File01Icon} size={12} />
                <span className="truncate">
                  {t(m.deepLinkFileVerified, {
                    vault: vaultDisplayName,
                    path: pendingAsk.relativePath,
                  })}
                </span>
              </p>
            ) : null}
            {pendingAsk.blockedFileReason ? (
              <p
                className="flex items-center gap-1 rounded-md border border-destructive/30 bg-background px-2 py-1 text-[11px] text-destructive"
                data-deep-link-file-blocked="true"
              >
                <Icon icon={Alert02Icon} size={12} />
                <span className="break-all">
                  {t(m.deepLinkFileBlocked, {
                    path: pendingAsk.blockedFileRaw ?? "",
                  })}
                </span>
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {autoFillSkippedReason === "existing_draft" && onAppendToDraft ? (
            <Button
              className="h-7 px-2 text-[11px]"
              data-deep-link-append-draft="true"
              onClick={() => onAppendToDraft(pendingAsk)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.deepLinkAppendDraft)}
            </Button>
          ) : null}
          {autoFillSkippedReason && onApplyToDraft ? (
            <Button
              className="h-7 px-2 text-[11px]"
              data-deep-link-apply-draft="true"
              onClick={() => onApplyToDraft(pendingAsk)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {autoFillSkippedReason === "existing_draft"
                ? t(m.deepLinkReplaceDraft)
                : t(m.deepLinkApplyToDraft)}
            </Button>
          ) : null}
          <Button
            aria-label={t(m.deepLinkDismiss)}
            className="h-7 px-2 text-[11px]"
            data-voice-close="true"
            onClick={() => dismissPendingDeepLinkAsk(pendingAsk.id)}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={Cancel01Icon} size={13} />
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface DeepLinkAirgapConfirmBannerProps {
  readonly onOpenSettings: () => void;
}

/**
 * Explicit confirmation notice shown when an external `linger://airgap?action=off`
 * or `toggle` deep link arrives — never silently disables Air-Gap mode.
 */
export function DeepLinkAirgapConfirmBanner({
  onOpenSettings,
}: DeepLinkAirgapConfirmBannerProps) {
  const t = useT();
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const { pendingAirgapConfirmation } = useDeepLinkStore();
  const { available, enabled } = useAirgap();
  const isOpen = Boolean(pendingAirgapConfirmation);

  useEffect(() => {
    if (!isOpen) return;
    const dialog = dialogRef.current;
    const active = document.activeElement;
    openerRef.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement &&
      !dialog?.contains(active)
        ? active
        : null;
    if (dialog) {
      const safeCloseButton = dialog.querySelector<HTMLElement>(
        "button[data-voice-close]:not([disabled])",
      );
      (safeCloseButton ?? dialog).focus();
    }
    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (!opener) return;
      queueMicrotask(() => {
        if (dialog?.isConnected) return;
        const activeAfter = document.activeElement;
        if (
          activeAfter !== null &&
          activeAfter !== document.body &&
          activeAfter !== document.documentElement
        ) {
          return;
        }
        if (opener.isConnected && !opener.closest("[inert]")) {
          opener.focus();
        }
      });
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !isImeComposition(event)
      ) {
        const doc = event.view?.document ?? document;
        if (doc.querySelector('[aria-modal="true"], dialog[open]')) return;
        event.preventDefault();
        dismissPendingDeepLinkAirgapConfirmation();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen]);

  if (!pendingAirgapConfirmation) return null;

  const alreadyOff =
    available && !enabled && pendingAirgapConfirmation.action === "off";
  const title = alreadyOff
    ? m.airgapAlreadyOff
    : pendingAirgapConfirmation.action === "toggle"
      ? m.airgapToggleTitle
      : m.airgapConfirmTitle;

  return (
    <div
      aria-describedby={descId}
      aria-labelledby={titleId}
      className="fixed right-4 bottom-4 z-50 max-w-md rounded-xl border border-border bg-card p-4 shadow-lg focus:outline-none"
      data-deep-link-airgap-confirm="true"
      ref={dialogRef}
      role="alertdialog"
      tabIndex={-1}
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0 text-primary">
          <Icon icon={Shield01Icon} size={18} />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <h3 className="text-sm font-semibold text-foreground" id={titleId}>
            {t(title)}
          </h3>
          <p
            className="text-xs leading-relaxed text-muted-foreground"
            id={descId}
          >
            {t(alreadyOff ? m.airgapUnchanged : m.airgapConfirmBody)}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              data-voice-risk="never"
              onClick={() => {
                dismissPendingDeepLinkAirgapConfirmation();
                onOpenSettings();
              }}
              size="compact"
              tone="primary"
              type="button"
            >
              {t(m.airgapConfirmReview)}
            </Button>
            <Button
              data-voice-close="true"
              onClick={() => dismissPendingDeepLinkAirgapConfirmation()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(
                available && enabled
                  ? m.airgapConfirmCancel
                  : commonMessages.close,
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
