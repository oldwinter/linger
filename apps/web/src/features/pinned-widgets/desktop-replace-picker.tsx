import { Cancel01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { pinnedWidgetsMessages as m } from "./pinned-widgets.messages";

export interface ReplaceableFloatingWindow {
  readonly widgetId: string;
  readonly title: string;
}

/**
 * Inline 3-window replacement picker shown when the user tries to float a 4th
 * live card on Desktop. Avoids native window.confirm prompts.
 */
export function DesktopReplacePicker({
  busy = false,
  candidates,
  onCancel,
  onReplace,
  targetTitle,
}: {
  busy?: boolean;
  candidates: readonly ReplaceableFloatingWindow[];
  onCancel: () => void;
  onReplace: (replaceWidgetId: string) => void;
  targetTitle: string;
}) {
  const t = useT();

  return (
    <div
      aria-label={t(m.replacePickerTitle)}
      className="space-y-2 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) p-2.5 text-xs shadow-sm"
      data-testid="desktop-replace-picker"
      role="region"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-medium text-(--app-status-warning-text)">
            {t(m.replacePickerTitle)}
          </p>
          <p className="mt-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            {t(m.replacePickerDescription, { title: targetTitle })}
          </p>
        </div>
        <button
          aria-label={t(m.cancelAction)}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-9"
          data-voice-close
          disabled={busy}
          onClick={onCancel}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      {candidates.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          {t(m.replacePickerEmpty)}
        </p>
      ) : (
        <ul className="space-y-1">
          {candidates.map((candidate) => (
            <li
              className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-app-surface px-2 py-1.5"
              key={candidate.widgetId}
            >
              <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                {candidate.title}
              </span>
              <Button
                className="shrink-0"
                disabled={busy}
                onClick={() => onReplace(candidate.widgetId)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.replaceWindowAction)}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
