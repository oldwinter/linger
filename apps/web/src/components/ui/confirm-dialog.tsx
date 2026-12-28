import type { ReactNode, RefObject } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

export interface ConfirmDialogProps {
  cancelLabel?: string;
  children?: ReactNode;
  confirmDisabled?: boolean;
  confirmLabel: string;
  confirmTone?: "danger" | "primary";
  description?: ReactNode;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  pending?: boolean;
  returnFocusTo?: RefObject<HTMLElement | null> | (() => HTMLElement | null);
  title: string;
  voiceRisk?: "confirm" | "never";
}

/**
 * Reusable confirmation modal for destructive or high-impact settings actions.
 * Keeps Cancel as the first focused footer action so keyboard confirmation is
 * always deliberate, blocks backdrop/Escape dismiss while a mutation is in
 * flight, and surfaces mutation errors inline inside the dialog.
 */
export function ConfirmDialog({
  cancelLabel,
  children,
  confirmDisabled = false,
  confirmLabel,
  confirmTone = "danger",
  description,
  error,
  onCancel,
  onConfirm,
  pending = false,
  returnFocusTo,
  title,
  voiceRisk = confirmTone === "danger" ? "never" : "confirm",
}: ConfirmDialogProps) {
  const t = useT();
  const handleCancel = () => {
    if (!pending) onCancel();
  };

  return (
    <ModalDialog
      closeDisabled={pending}
      closeOnBackdrop={!pending}
      description={description}
      footer={
        <>
          <Button
            className="max-w-full whitespace-normal wrap-anywhere"
            data-autofocus=""
            data-voice-close=""
            disabled={pending}
            onClick={handleCancel}
            size="compact"
            tone="secondary"
            type="button"
          >
            {cancelLabel ?? t(commonMessages.cancel)}
          </Button>
          <Button
            className="max-w-full whitespace-normal wrap-anywhere"
            data-voice-risk={voiceRisk}
            disabled={confirmDisabled}
            loading={pending}
            onClick={onConfirm}
            size="compact"
            tone={confirmTone}
            type="button"
          >
            {confirmLabel}
          </Button>
        </>
      }
      onCancel={handleCancel}
      onClose={handleCancel}
      returnFocusTo={returnFocusTo}
      size="sm"
      title={title}
      trapFocus
    >
      {children}
      {error ? (
        <p className="px-5 py-3 text-xs text-app-danger" role="alert">
          {error}
        </p>
      ) : null}
    </ModalDialog>
  );
}
