import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { cleanupMessages as m } from "@/features/rooms/safe-cleanup-lingerx/safe-cleanup.messages";
import { useCleanupOnline } from "@/features/rooms/safe-cleanup-lingerx/use-cleanup-online";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { automationTargetMessages } from "../automation-targets.messages";

export function SafeDeleteDialog({
  name,
  confirmLabel,
  busy,
  canPause,
  onClose,
  onDelete,
  onPause,
}: {
  name: string;
  confirmLabel: string;
  busy: boolean;
  canPause: boolean;
  onClose: () => void;
  onDelete: () => void;
  onPause: () => void;
}) {
  const t = useT();
  const group = useId();
  const online = useCleanupOnline();
  const [remove, setRemove] = useState(false);
  return (
    <ModalDialog
      title={t(canPause ? m.routineTitle : m.inactiveTitle)}
      description={name}
      size="sm"
      onClose={onClose}
      footer={
        <>
          <Button
            aria-label={t(automationTargetMessages.action, {
              action: t(commonMessages.cancel),
              target: name,
            })}
            data-voice-close=""
            onClick={onClose}
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            aria-label={remove ? confirmLabel : undefined}
            tone={remove ? "danger" : "primary"}
            disabled={busy || (!online && (remove || canPause))}
            onClick={() => {
              if (remove) onDelete();
              else if (canPause) onPause();
              onClose();
            }}
          >
            {remove
              ? t(m.removeAction)
              : canPause
                ? t(m.pauseAction)
                : t(m.keep)}
          </Button>
        </>
      }
    >
      <div className="grid gap-3 px-5 py-1">
        {[false, true].map((hard) => (
          <label
            key={String(hard)}
            aria-label={t(hard ? m.remove : canPause ? m.pause : m.keepOption)}
            className="flex cursor-pointer items-start gap-3 rounded-xl border border-border p-3 has-checked:border-primary has-checked:bg-primary/5"
          >
            <input
              type="radio"
              name={group}
              checked={remove === hard}
              disabled={busy}
              onChange={() => setRemove(hard)}
              className="mt-1 shrink-0 accent-primary"
            />
            <span className="grid gap-1">
              <span className="text-sm font-medium">
                {t(hard ? m.remove : canPause ? m.pause : m.keepOption)}
              </span>
              <span className="text-xs leading-5 text-app-muted">
                {t(hard ? m.removeHint : canPause ? m.pauseHint : m.keepHint)}
              </span>
            </span>
          </label>
        ))}
        {!online && (remove || canPause) && (
          <p role="alert" className="text-xs text-app-danger">
            {t(m.offline)}
          </p>
        )}
      </div>
    </ModalDialog>
  );
}
