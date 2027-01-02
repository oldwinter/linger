import { BubbleChatLockIcon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { privacyMessages as m } from "./privacy-hold.messages";

export function PrivacyBanner({
  name,
  preview,
  disabled,
  editDisabled,
  embedded = false,
  onContinue,
  onEdit,
  onCancel,
}: {
  name?: string;
  preview?: string;
  disabled?: boolean;
  editDisabled?: boolean;
  embedded?: boolean;
  onContinue: () => void;
  onEdit: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <section
      role="alert"
      className={
        embedded
          ? "flex flex-wrap items-center gap-3 p-1 text-sm text-app-ink"
          : "room-readable mb-2 flex flex-wrap items-center gap-3 rounded-xl border border-app-warning/40 bg-[var(--app-status-warning-surface)] p-3 text-sm text-app-ink"
      }
    >
      <div className="flex min-w-0 flex-1 basis-64 items-start gap-2">
        <Icon
          className="mt-0.5 shrink-0 text-app-warning"
          icon={BubbleChatLockIcon}
          size={18}
        />
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <p className="font-medium">
            {name ? t(m.joined, { name }) : t(m.changed)}
          </p>
          {preview ? (
            <p className="mt-1 line-clamp-2 text-xs text-app-muted">
              {preview}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="compact"
          tone="primary"
          data-voice-risk="never"
          disabled={disabled}
          onClick={onContinue}
        >
          {t(m.resume)}
        </Button>
        <Button
          type="button"
          size="compact"
          tone="secondary"
          data-voice-risk="never"
          disabled={editDisabled}
          onClick={onEdit}
        >
          {t(m.edit)}
        </Button>
        <Button
          type="button"
          size="compact"
          data-voice-risk="never"
          onClick={onCancel}
        >
          {t(m.cancel)}
        </Button>
      </div>
    </section>
  );
}
