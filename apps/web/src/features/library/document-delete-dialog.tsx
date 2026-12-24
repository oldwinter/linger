import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { libraryMessages as m } from "./library.messages";

export function DocumentDeleteDialog({
  canRestore = true,
  children,
  disabled,
  heading,
  error,
  onCancel,
  onConfirm,
  pending,
  title,
}: {
  canRestore?: boolean;
  children?: ReactNode;
  disabled?: boolean;
  heading?: string;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  pending: boolean;
  title: string;
}) {
  const t = useT();
  return (
    <LibraryDeleteDialog
      description={t(
        canRestore ? m.deleteDocumentBody : m.deleteDocumentBodyNonRestorable,
        { title },
      )}
      heading={heading ?? t(m.deleteDocumentTitle)}
      disabled={disabled}
      error={error}
      pending={pending}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      {children}
    </LibraryDeleteDialog>
  );
}

export function LibraryDeleteDialog({
  children,
  description,
  heading,
  error,
  pending,
  onCancel,
  onConfirm,
  disabled,
}: {
  children?: ReactNode;
  description: string;
  heading: string;
  error?: string | null;
  pending: boolean;
  disabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  return (
    <ModalDialog
      closeOnBackdrop={!pending}
      description={description}
      onClose={() => {
        if (!pending) onCancel();
      }}
      size="sm"
      title={heading}
      footer={
        <>
          <Button disabled={pending} onClick={onCancel} tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={disabled}
            loading={pending}
            onClick={onConfirm}
            tone="danger"
          >
            {t(commonMessages.delete)}
          </Button>
        </>
      }
    >
      {children}
      {error ? (
        <p className="px-5 py-4 text-sm text-app-danger" role="alert">
          {error}
        </p>
      ) : null}
    </ModalDialog>
  );
}
