import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

export function RecapCardShell({
  children,
  className,
  collapseLabel,
  dismissLabel,
  dismissTestId,
  expandLabel,
  expanded,
  icon,
  iconSize = 16,
  onDismiss,
  onToggleExpanded,
  regionLabel,
  subtitle,
  testId,
  title,
  toggleTestId,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly collapseLabel: string;
  readonly dismissLabel: string;
  readonly dismissTestId: string;
  readonly expandLabel: string;
  readonly expanded: boolean;
  readonly icon: IconSvgElement;
  readonly iconSize?: number;
  readonly onDismiss: () => void;
  readonly onToggleExpanded: () => void;
  readonly regionLabel: string;
  readonly subtitle: string;
  readonly testId: string;
  readonly title: string;
  readonly toggleTestId: string;
}) {
  const t = useT();
  const safeTitle = compactAriaTarget(title);
  const toggleActionLabel = expanded ? collapseLabel : expandLabel;
  return (
    <section
      aria-label={regionLabel}
      className={className ?? "room-readable my-2"}
      data-testid={testId}
    >
      <div className="overflow-hidden rounded-2xl border border-app-border bg-app-surface shadow-xs">
        <div className="flex items-center gap-2.5 px-3.5 py-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-app-surface-soft text-app-ink">
            <Icon icon={icon} size={iconSize} />
          </span>

          <button
            aria-expanded={expanded}
            className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid={toggleTestId}
            onClick={onToggleExpanded}
            type="button"
          >
            <span className="block truncate text-sm font-semibold text-app-ink">
              {title}
            </span>
            <span className="block truncate text-xs tabular-nums text-app-muted">
              {subtitle}
            </span>
          </button>

          <button
            aria-expanded={expanded}
            aria-label={
              safeTitle
                ? t(uxa.recapToggleTarget, {
                    action: toggleActionLabel,
                    title: safeTitle,
                  })
                : toggleActionLabel
            }
            className="grid size-7 shrink-0 place-items-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            onClick={onToggleExpanded}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-150 motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>

          <button
            aria-label={dismissLabel}
            className="grid size-7 shrink-0 place-items-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid={dismissTestId}
            data-voice-close
            onClick={onDismiss}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </div>

        {expanded ? (
          <div className="space-y-3 border-t border-app-border px-3.5 py-3">
            {children}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function RecapActionRow({
  checked,
  followUpLabel,
  followUpTestId,
  onFollowUp,
  onToggle,
  text,
}: {
  readonly checked: boolean;
  readonly followUpLabel?: string;
  readonly followUpTestId?: string;
  readonly onFollowUp?: () => void;
  readonly onToggle: () => void;
  readonly text: string;
}) {
  const t = useT();
  const safeText = compactAriaTarget(text);
  return (
    <li className="flex items-start gap-2 rounded-xl border border-app-border bg-app-canvas px-2.5 py-2">
      <input
        aria-label={
          safeText
            ? t(
                checked ? uxa.recapUncheckItemTarget : uxa.recapCheckItemTarget,
                { item: safeText },
              )
            : t(checked ? uxa.recapUncheckItem : uxa.recapCheckItem)
        }
        checked={checked}
        className="mt-0.5 size-3.5 shrink-0 cursor-pointer accent-current"
        onChange={onToggle}
        type="checkbox"
      />
      <span
        className={cn(
          "min-w-0 flex-1 text-xs leading-5 text-app-ink [overflow-wrap:anywhere]",
          checked && "line-through text-app-muted",
        )}
      >
        {text}
      </span>
      {onFollowUp && followUpLabel ? (
        <button
          aria-label={
            safeText
              ? t(uxa.recapFollowUpTarget, {
                  action: followUpLabel,
                  item: safeText,
                })
              : undefined
          }
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-app-border bg-app-surface px-2 py-0.5 text-[11px] font-medium text-app-ink transition-colors hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          data-testid={followUpTestId}
          onClick={onFollowUp}
          type="button"
        >
          <span>{followUpLabel}</span>
          <Icon icon={ArrowRight01Icon} size={11} />
        </button>
      ) : null}
    </li>
  );
}
