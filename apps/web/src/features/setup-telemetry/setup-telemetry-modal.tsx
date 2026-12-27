import { Cancel01Icon, SecurityCheckIcon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { setupTelemetryMessages as m } from "./setup-telemetry.messages";

export interface SetupTelemetryModalProps {
  readonly closing?: boolean;
  readonly errorMessage?: string | null;
  readonly submitting?: boolean;
  readonly onDismiss: () => void;
  readonly onShare: () => void;
}

/**
 * Craft Porcelain v3 one-time anonymous setup telemetry opt-in dialog.
 * Mounted inside the shared top-layer <ModalDialog> so native stacking,
 * Escape cancellation, focus trapping, and screen-reader isolation match every
 * other workspace dialog while keeping the v3 proportions and porcelain chrome.
 */
export function SetupTelemetryModal({
  closing = false,
  errorMessage = null,
  submitting = false,
  onDismiss,
  onShare,
}: SetupTelemetryModalProps) {
  const t = useT();
  const innerRef = useRef<HTMLDivElement>(null);
  // Capture the opener before the child dialog moves focus in its layout effect.
  const [previousFocus] = useState(() =>
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  useEffect(() => {
    const inner = innerRef.current;
    if (inner) {
      if (
        document.activeElement instanceof HTMLElement &&
        inner.contains(document.activeElement) &&
        document.activeElement !== inner
      ) {
        document.activeElement.blur();
      }
      inner.focus({ focusVisible: false, preventScroll: true });
    }
    return () => {
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [previousFocus]);

  return (
    <ModalDialog
      ariaLabel={t(m.title)}
      className={
        closing
          ? "linger-telemetry-dialog is-closing"
          : "linger-telemetry-dialog"
      }
      closeOnBackdrop={!submitting}
      onClose={onDismiss}
    >
      <div
        className="linger-telemetry-inner"
        data-closing={closing ? "true" : undefined}
        data-setup-telemetry-modal=""
        data-testid="setup-telemetry-dialog"
        ref={innerRef}
        tabIndex={-1}
      >
        <button
          aria-label={t(commonMessages.close)}
          className="linger-telemetry-close"
          data-voice-close=""
          disabled={submitting}
          onClick={onDismiss}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>

        <div className="linger-telemetry-main">
          <div className="linger-telemetry-head">
            <div className="linger-telemetry-mark">
              <img
                alt=""
                aria-hidden="true"
                className="linger-telemetry-mark-img"
                draggable={false}
                src="/favicon.svg"
              />
            </div>
            <h2 className="linger-telemetry-title">{t(m.title)}</h2>
          </div>

          <p className="linger-telemetry-body">{t(m.body)}</p>

          <p className="linger-telemetry-privacy">
            <span aria-hidden="true" className="linger-telemetry-shield">
              <Icon icon={SecurityCheckIcon} size={14} />
            </span>
            <span>
              <RichMessage
                message={m.privacyNote}
                tags={{
                  strong: (text) => <strong>{text}</strong>,
                }}
              />
            </span>
          </p>

          {errorMessage ? (
            <p
              className="linger-telemetry-error"
              data-testid="setup-telemetry-error"
              role="alert"
            >
              <span aria-hidden="true" className="linger-telemetry-error-dot" />
              <span>{errorMessage}</span>
            </p>
          ) : null}
        </div>

        <div className="linger-telemetry-footer">
          <button
            className="linger-telemetry-btn linger-telemetry-btn-secondary"
            data-voice-close=""
            disabled={submitting}
            onClick={onDismiss}
            type="button"
          >
            {t(m.dismiss)}
          </button>
          <button
            aria-busy={submitting || undefined}
            className="linger-telemetry-btn linger-telemetry-btn-primary"
            data-voice-risk="confirm"
            disabled={submitting}
            onClick={onShare}
            type="button"
          >
            {t(m.share)}
          </button>
        </div>
      </div>
    </ModalDialog>
  );
}
