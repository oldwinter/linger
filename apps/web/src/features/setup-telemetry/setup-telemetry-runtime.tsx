import "@/features/desktop-update/desktop-update.css";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useT } from "@/i18n/use-translation";

import { SetupTelemetryModal } from "./setup-telemetry-modal";
import { setupTelemetryMessages as m } from "./setup-telemetry.messages";

export interface DesktopSetupTelemetryApi {
  getState(): Promise<{ readonly eligible: boolean }>;
  respond(decision: "share" | "dismiss"): Promise<void>;
}

const SETTLE_DELAY_MS = 800;
const CLOSE_ANIMATION_MS = 100;
const SHARED_TOAST_MS = 2500;

const BLOCKING_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  ".linger-upd-toast",
].join(", ");

function readSetupTelemetryApi(): DesktopSetupTelemetryApi | undefined {
  if (typeof window === "undefined") return undefined;
  const api = (
    window as { lingerDesktop?: { setupTelemetry?: DesktopSetupTelemetryApi } }
  ).lingerDesktop?.setupTelemetry;
  return typeof api?.getState === "function" &&
    typeof api?.respond === "function"
    ? api
    : undefined;
}

/** True when any modal dialog or update completion capsule is currently visible. */
export function hasBlockingOverlay(): boolean {
  if (typeof document === "undefined") return false;
  const matches = document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR);
  for (const el of matches) {
    if (
      el.classList.contains("linger-telemetry-dialog") ||
      el.closest(".linger-telemetry-dialog, [data-setup-telemetry-modal]")
    ) {
      continue;
    }
    return true;
  }
  return false;
}

type ToastKind = "shared" | "error" | null;

/**
 * Lazy-loaded desktop controller for the one-time post-update setup telemetry
 * prompt. Waits until any update completion toast or modal dialog clears
 * (~800ms settle delay) before showing the dialog so two overlays never stack.
 */
export function SetupTelemetryRuntime() {
  const t = useT();
  const [api] = useState(readSetupTelemetryApi);
  const [eligible, setEligible] = useState(false);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [shareError, setShareError] = useState(false);
  const [toastKind, setToastKind] = useState<ToastKind>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const respondedRef = useRef(false);
  const closeTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api
      .getState()
      .then((state) => {
        if (active && state?.eligible) setEligible(true);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api]);

  useEffect(() => {
    if (!eligible || open || respondedRef.current) return;
    let settleTimer: number | undefined;

    const clearTimer = () => {
      if (settleTimer !== undefined) {
        window.clearTimeout(settleTimer);
        settleTimer = undefined;
      }
    };

    const evaluate = () => {
      if (respondedRef.current) {
        clearTimer();
        return;
      }
      if (hasBlockingOverlay()) {
        clearTimer();
        return;
      }
      if (settleTimer === undefined) {
        settleTimer = window.setTimeout(() => {
          settleTimer = undefined;
          if (!respondedRef.current && !hasBlockingOverlay()) {
            setOpen(true);
          }
        }, SETTLE_DELAY_MS);
      }
    };

    evaluate();
    const observer = new MutationObserver(evaluate);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "aria-modal", "role", "class"],
    });

    return () => {
      observer.disconnect();
      clearTimer();
    };
  }, [eligible, open]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (closeTimerRef.current !== undefined) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    if (!toastKind) return;
    const timer = window.setTimeout(() => {
      setToastKind(null);
    }, SHARED_TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [toastKind]);

  const beginClose = useCallback(() => {
    setEligible(false);
    setClosing(true);
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      if (!mountedRef.current) return;
      setOpen(false);
      setClosing(false);
    }, CLOSE_ANIMATION_MS);
  }, []);

  const finish = useCallback(
    (decision: "share" | "dismiss") => {
      if (respondedRef.current || inFlightRef.current) return;
      if (!api) {
        respondedRef.current = true;
        setShareError(false);
        beginClose();
        return;
      }

      inFlightRef.current = true;
      setSubmitting(true);
      setShareError(false);

      // Route synchronous throws and async rejections through the same failure
      // path before entering closing state so the dialog never wedges open.
      let pending: Promise<void>;
      try {
        pending = Promise.resolve(api.respond(decision));
      } catch (error) {
        pending = Promise.reject(error);
      }

      void pending.then(
        () => {
          inFlightRef.current = false;
          if (!mountedRef.current) return;
          respondedRef.current = true;
          setSubmitting(false);
          if (decision === "share") {
            setToastKind("shared");
          }
          beginClose();
        },
        () => {
          inFlightRef.current = false;
          if (!mountedRef.current) return;
          setSubmitting(false);
          if (decision === "share") {
            respondedRef.current = false;
            setClosing(false);
            setShareError(true);
            return;
          }
          // Never trap the user in a top-layer dialog when dismiss IPC fails.
          respondedRef.current = true;
          setToastKind("error");
          beginClose();
        },
      );
    },
    [api, beginClose],
  );

  const handleDismiss = useCallback(() => finish("dismiss"), [finish]);
  const handleShare = useCallback(() => finish("share"), [finish]);

  if (typeof document === "undefined") return null;

  return (
    <>
      {open ? (
        <SetupTelemetryModal
          closing={closing}
          errorMessage={shareError ? t(m.shareError) : null}
          onDismiss={handleDismiss}
          onShare={handleShare}
          submitting={submitting}
        />
      ) : null}
      {toastKind === "shared"
        ? createPortal(
            <div
              aria-live="polite"
              className="linger-telemetry-toast"
              data-testid="setup-telemetry-toast"
              role="status"
            >
              <span aria-hidden="true" className="linger-telemetry-toast-dot" />
              <span>{t(m.sharedToast)}</span>
            </div>,
            document.body,
          )
        : null}
      {toastKind === "error"
        ? createPortal(
            <div
              aria-live="assertive"
              className="linger-telemetry-toast"
              data-testid="setup-telemetry-error-toast"
              role="alert"
            >
              <span
                aria-hidden="true"
                className="linger-telemetry-toast-dot"
                data-tone="error"
              />
              <span>{t(m.dismissError)}</span>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export default SetupTelemetryRuntime;
