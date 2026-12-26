import {
  AlertCircleIcon,
  ArrowRight01Icon,
  BellOffIcon,
  Clock01Icon,
  MoreHorizontalIcon,
  Plug01Icon,
  SparklesIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { VoiceRisk } from "@/features/rooms/chat/voice-mode/voice-ui-bridge";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { actionHomeMessages as m } from "./action-home.messages";
import {
  actionHomeSourceLabel,
  actionHomeVerbLabel,
  formatActionHomeFact,
  formatCompactDueTime,
} from "./action-home-model";
import type { ActionHomeItem, ActionHomeVerbKind } from "./types";

function sourceIcon(source: ActionHomeItem["source"]) {
  switch (source) {
    case "needs_you":
      return AlertCircleIcon;
    case "look_around":
      return SparklesIcon;
    case "connector_alert":
      return Plug01Icon;
    case "due_followup":
      return Clock01Icon;
    default:
      return AlertCircleIcon;
  }
}

function statusDotClass(item: ActionHomeItem): string {
  if (item.priority === "urgent" || item.overdue) {
    return "bg-app-danger";
  }
  if (item.source === "connector_alert" || item.priority === "high") {
    return "bg-telemetry-warn";
  }
  return "bg-muted-foreground/55";
}

function actionHomeVerbVoiceRisk(
  verb: ActionHomeVerbKind,
): VoiceRisk | undefined {
  switch (verb) {
    case "send_draft":
    case "approve":
    case "archive_done":
      return "never";
    default:
      return undefined;
  }
}

export interface ActionHomeCardProps {
  readonly busy?: boolean;
  readonly compact?: boolean;
  readonly item: ActionHomeItem;
  readonly onExecuteVerb: (
    item: ActionHomeItem,
    verbOverride?: ActionHomeVerbKind | "decline",
  ) => void;
  readonly onIgnoreOnce: (item: ActionHomeItem) => void;
  readonly onMuteSimilar: (item: ActionHomeItem) => void;
}

export function ActionHomeCard({
  busy = false,
  compact = false,
  item,
  onExecuteVerb,
  onIgnoreOnce,
  onMuteSimilar,
}: ActionHomeCardProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);

  const factText = formatActionHomeFact(item, t, locale);
  const sourceLabel = actionHomeSourceLabel(item.source, t);
  const primaryVerbLabel = actionHomeVerbLabel(item.verb_kind, t);
  const secondaryVerbLabel = item.secondary_verb_kind
    ? actionHomeVerbLabel(item.secondary_verb_kind, t)
    : null;
  const dueText = item.due_at ? formatCompactDueTime(item.due_at, locale) : "";

  const quietMenuItems: ActionMenuItem[] = [
    ...(item.decision?.can_quick_approve
      ? [
          {
            disabled: busy,
            id: `decline:${item.id}`,
            label: t(m.actionDecline),
            onSelect: () => onExecuteVerb(item, "decline"),
            voiceRisk: "never" as const,
          },
        ]
      : []),
    {
      disabled: busy,
      icon: <Icon icon={ViewOffIcon} size={14} />,
      id: `ignore:${item.id}`,
      label: t(m.ignoreOnce),
      onSelect: () => onIgnoreOnce(item),
      voiceRisk: "never" as const,
    },
    ...(item.can_mute && item.mute_key
      ? [
          {
            disabled: busy,
            icon: <Icon icon={BellOffIcon} size={14} />,
            id: `mute:${item.id}`,
            label: t(m.muteSimilar),
            onSelect: () => onMuteSimilar(item),
            voiceRisk: "never" as const,
          },
        ]
      : []),
  ];

  return (
    <article
      className={cn(
        "group flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border border-border/85 bg-card transition-colors duration-150 hover:border-border-hover",
        compact ? "px-3 py-2.5" : "px-3.5 py-3",
      )}
      data-action-home-source={item.source}
      data-testid={`action-home-card-${item.id}`}
    >
      {/* Top meta hairline: quiet source pill + context + overflow menu */}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-muted-foreground">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground/85">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                statusDotClass(item),
              )}
            />
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={sourceIcon(item.source)}
              size={12}
            />
            <span>{sourceLabel}</span>
          </span>
          {item.context_label ? (
            <span className="truncate text-muted-foreground">
              {item.context_label}
            </span>
          ) : null}
          {item.overdue ? (
            <span className="shrink-0 rounded-full bg-(--app-status-danger-surface) px-1.5 py-px font-medium text-(--app-status-danger-text) tabular-nums">
              {t(m.overdueBadge)}
            </span>
          ) : dueText ? (
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {t(m.dueAtLabel, { time: dueText })}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {!compact ? (
            <button
              aria-label={
                compactAriaTarget(factText)
                  ? t(uxa.ignoreActionTarget, {
                      target: compactAriaTarget(factText),
                    })
                  : t(m.ignoreOnce)
              }
              className="inline-flex h-6 items-center rounded-md px-1.5 text-[11px] font-medium text-muted-foreground opacity-80 transition-colors hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 max-sm:hidden"
              data-testid={`action-home-ignore-${item.id}`}
              data-voice-risk="never"
              disabled={busy}
              onClick={() => onIgnoreOnce(item)}
              type="button"
            >
              {t(m.ignoreOnce)}
            </button>
          ) : null}
          <ActionMenu
            buttonClassName="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            items={quietMenuItems}
            label={
              compactAriaTarget(factText)
                ? t(uxa.moreActionsTarget, {
                    target: compactAriaTarget(factText),
                  })
                : t(m.moreCardActions)
            }
            placement="bottom-end"
            trigger={<Icon icon={MoreHorizontalIcon} size={14} />}
          />
        </div>
      </div>

      {/* One-sentence fact */}
      <p className="line-clamp-2 min-w-0 text-[13px] leading-snug font-medium text-foreground [overflow-wrap:anywhere]">
        {factText}
      </p>

      {/* One-click verb actions */}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 pt-0.5">
        <Button
          aria-label={
            compactAriaTarget(factText)
              ? t(uxa.actionOnTarget, {
                  action: primaryVerbLabel,
                  target: compactAriaTarget(factText),
                })
              : undefined
          }
          className="min-h-8 max-w-full"
          data-testid={`action-home-primary-${item.id}`}
          data-voice-risk={actionHomeVerbVoiceRisk(item.verb_kind)}
          disabled={busy}
          loading={busy}
          onClick={() => onExecuteVerb(item)}
          size="compact"
          tone={item.verb_kind === "review" ? "secondary" : "primary"}
        >
          <span className="truncate">{primaryVerbLabel}</span>
          {item.verb_kind === "review" ? (
            <Icon className="shrink-0" icon={ArrowRight01Icon} size={12} />
          ) : null}
        </Button>

        {secondaryVerbLabel && item.secondary_verb_kind ? (
          <Button
            aria-label={
              compactAriaTarget(factText)
                ? t(uxa.actionOnTarget, {
                    action: secondaryVerbLabel,
                    target: compactAriaTarget(factText),
                  })
                : undefined
            }
            className="min-h-8 max-w-full"
            data-testid={`action-home-secondary-${item.id}`}
            data-voice-risk={actionHomeVerbVoiceRisk(item.secondary_verb_kind)}
            disabled={busy}
            onClick={() => onExecuteVerb(item, item.secondary_verb_kind)}
            size="compact"
            tone="secondary"
          >
            <span className="truncate">{secondaryVerbLabel}</span>
          </Button>
        ) : null}

        {item.can_mute && item.mute_key && !compact ? (
          <button
            aria-label={
              compactAriaTarget(factText)
                ? t(uxa.muteSimilarTarget, {
                    target: compactAriaTarget(factText),
                  })
                : t(m.muteSimilar)
            }
            className="ml-auto inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 max-sm:ml-0"
            data-testid={`action-home-mute-${item.id}`}
            data-voice-risk="never"
            disabled={busy}
            onClick={() => onMuteSimilar(item)}
            type="button"
          >
            <Icon icon={BellOffIcon} size={11} />
            <span className="truncate">{t(m.muteSimilar)}</span>
          </button>
        ) : null}
      </div>
    </article>
  );
}
