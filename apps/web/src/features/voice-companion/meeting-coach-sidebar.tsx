import {
  Alert02Icon,
  Analytics01Icon,
  BookOpen01Icon,
  Delete02Icon,
  Notification01Icon,
  NotificationOff01Icon,
  PinIcon,
} from "@hugeicons/core-free-icons";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { StatusPill } from "@/components/ui/status-pill";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import type {
  CoachCard,
  CoachCardCategory,
  MeetingCoachStateSnapshot,
} from "./types";
import { voiceCompanionStrings as m } from "./voice-companion.messages";
import { voiceCompanionUxMessages as ux } from "./voice-companion-ux.messages";
import { formatTimeMs } from "./wav-utils";

const EPOCH_MS_THRESHOLD = 1_000_000_000_000;

function formatCoachCardTime(ms: number, locale: string): string {
  if (!Number.isFinite(ms) || ms < 0) return formatTimeMs(0);
  if (ms >= EPOCH_MS_THRESHOLD) {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  }
  return formatTimeMs(ms);
}

type CoachFilter = "all" | CoachCardCategory;

export interface MeetingCoachSidebarProps {
  readonly state: MeetingCoachStateSnapshot;
  readonly isUpdating?: boolean;
  readonly errorMessage?: string | null;
  readonly compact?: boolean;
  readonly onReset?: () => Promise<void> | void;
  readonly onToggleQuietMode: (quietMode: boolean) => Promise<void> | void;
  readonly onTogglePinCard: (
    cardId: string,
    pinned: boolean,
  ) => Promise<void> | void;
}

function categoryMeta(
  t: ReturnType<typeof useT>,
  category: CoachCardCategory,
): {
  readonly label: string;
  readonly tone: "info" | "neutral" | "success" | "warning";
  readonly icon: IconSvgElement;
} {
  switch (category) {
    case "jargon_gloss":
      return {
        label: t(m.categoryJargon),
        tone: "info",
        icon: BookOpen01Icon,
      };
    case "key_figure":
      return {
        label: t(m.categoryKeyFigure),
        tone: "success",
        icon: Analytics01Icon,
      };
    case "commitment_or_risk":
      return {
        label: t(m.categoryRisk),
        tone: "warning",
        icon: Alert02Icon,
      };
    default: {
      const rawValue: unknown = category;
      const raw = typeof rawValue === "string" ? rawValue.trim() : "";
      return {
        label: raw || t(m.categoryOther),
        tone: "neutral",
        icon: BookOpen01Icon,
      };
    }
  }
}

/**
 * Private Live Meeting Coach sidebar displaying the local-only zero-cloud
 * shield, quiet/active toggle, category filters (Jargon, Key Figures, Risks &
 * Questions), and one-click pin-to-notes actions.
 */
function runWithBooleanLock(
  lockRef: { current: boolean },
  action: () => Promise<void> | void,
) {
  if (lockRef.current) return;
  lockRef.current = true;
  let result: Promise<void> | void;
  try {
    result = action();
  } catch (error) {
    lockRef.current = false;
    throw error;
  }
  if (result && typeof result.then === "function") {
    void Promise.resolve(result)
      .catch(() => undefined)
      .finally(() => {
        lockRef.current = false;
      });
  } else {
    lockRef.current = false;
  }
}

export function MeetingCoachSidebar({
  compact = false,
  errorMessage,
  isUpdating = false,
  onReset,
  onTogglePinCard,
  onToggleQuietMode,
  state,
}: MeetingCoachSidebarProps) {
  const t = useT();
  const [filter, setFilter] = useState<CoachFilter>("all");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const resetInFlightRef = useRef(false);
  const quietModeInFlightRef = useRef(false);
  const pinInFlightRef = useRef(new Set<string>());

  function handlePinCard(cardId: string, pinned: boolean) {
    if (pinInFlightRef.current.has(cardId)) return;
    pinInFlightRef.current.add(cardId);
    let result: Promise<void> | void;
    try {
      result = onTogglePinCard(cardId, pinned);
    } catch (error) {
      pinInFlightRef.current.delete(cardId);
      throw error;
    }
    if (result && typeof result.then === "function") {
      void Promise.resolve(result)
        .catch(() => undefined)
        .finally(() => {
          pinInFlightRef.current.delete(cardId);
        });
    } else {
      pinInFlightRef.current.delete(cardId);
    }
  }

  const filterTabs: readonly SegmentedTab<CoachFilter>[] = [
    { id: "all", label: t(m.filterAll) },
    { id: "jargon_gloss", label: t(m.filterJargon) },
    { id: "key_figure", label: t(m.filterKeyFigures) },
    { id: "commitment_or_risk", label: t(m.filterRisks) },
  ];

  const cards: readonly CoachCard[] = Array.isArray(state.cards)
    ? state.cards.filter((card) => typeof card?.id === "string")
    : [];
  const visibleCards = cards.filter((card) => {
    if (filter !== "all" && card.category !== filter) return false;
    if (pinnedOnly && !card.pinned) return false;
    return true;
  });

  const pinnedCount = cards.filter((card) => card.pinned).length;

  return (
    <aside
      aria-label={t(m.coachHeading)}
      className={cn(
        "flex flex-col gap-3.5",
        compact
          ? "min-w-0"
          : "rounded-xl border border-app-border bg-app-surface p-4 shadow-sm",
      )}
      data-voice-companion-section="meeting-coach-sidebar"
    >
      {/* Header + Clear + Quiet / Active toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-app-ink">
            {t(m.coachHeading)}
          </h2>
          <p className="text-xs text-app-muted">{t(m.coachSubtitle)}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {onReset ? (
            <Button
              aria-label={t(m.coachResetAriaLabel)}
              data-voice-risk="never"
              disabled={isUpdating}
              onClick={() =>
                runWithBooleanLock(resetInFlightRef, () => onReset())
              }
              size="compact"
              tone="ghost"
            >
              <Icon icon={Delete02Icon} size={14} />
              {t(m.coachResetButton)}
            </Button>
          ) : null}
          <Button
            aria-pressed={state.quietMode}
            disabled={isUpdating}
            onClick={() =>
              runWithBooleanLock(quietModeInFlightRef, () =>
                onToggleQuietMode(!state.quietMode),
              )
            }
            size="compact"
            tone={state.quietMode ? "secondary" : "subtle"}
          >
            <Icon
              icon={
                state.quietMode ? NotificationOff01Icon : Notification01Icon
              }
              size={14}
            />
            {state.quietMode ? t(m.coachModeQuiet) : t(m.coachModeActive)}
          </Button>
        </div>
      </div>

      {state.quietMode ? (
        <FormFeedback tone="warning">{t(m.coachQuietBanner)}</FormFeedback>
      ) : null}

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {/* Filter bar + Pinned only toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedTabs
          items={filterTabs}
          label={t(m.coachFilterLabel)}
          onChange={(next) => setFilter(next)}
          value={filter}
        />

        <button
          aria-pressed={pinnedOnly}
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            pinnedOnly
              ? "border-primary bg-primary text-primary-foreground"
              : "border-app-border bg-app-surface-soft text-app-muted hover:text-app-ink",
          )}
          onClick={() => setPinnedOnly((current) => !current)}
          type="button"
        >
          <Icon icon={PinIcon} size={12} />
          <span>{t(m.pinnedNotesCount, { count: String(pinnedCount) })}</span>
        </button>
      </div>

      {/* Hint cards list */}
      {visibleCards.length === 0 ? (
        <div className="rounded-lg bg-app-surface-soft px-3 py-6 text-center">
          <p className="text-xs font-medium text-app-ink">
            {t(m.coachEmptyTitle)}
          </p>
          <p className="mt-1 text-xs text-app-muted">{t(m.coachEmptyBody)}</p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {visibleCards.map((card) => (
            <CoachCardRow
              card={card}
              disabled={isUpdating}
              key={card.id}
              onTogglePin={handlePinCard}
            />
          ))}
        </ul>
      )}
    </aside>
  );
}

function CoachCardRow({
  card,
  disabled,
  onTogglePin,
}: {
  readonly card: CoachCard;
  readonly disabled: boolean;
  readonly onTogglePin: (
    cardId: string,
    pinned: boolean,
  ) => Promise<void> | void;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const meta = categoryMeta(t, card.category);

  return (
    <li
      className="rounded-lg border border-app-border bg-app-canvas p-3"
      data-coach-category={card.category}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <StatusPill tone={meta.tone}>
            <span className="inline-flex items-center gap-1">
              <Icon icon={meta.icon} size={12} />
              {meta.label}
            </span>
          </StatusPill>
          <span className="break-words [overflow-wrap:anywhere] text-xs font-medium text-app-muted">
            {card.speaker}
          </span>
          <span className="text-xs tabular-nums text-app-muted">
            {formatCoachCardTime(card.createdAtMs, locale)}
          </span>
        </div>

        <Button
          aria-label={
            compactAriaTarget(card.title)
              ? card.pinned
                ? t(ux.unpinCardAria, { title: compactAriaTarget(card.title) })
                : t(ux.pinCardAria, { title: compactAriaTarget(card.title) })
              : t(card.pinned ? m.pinnedToNotes : m.pinToNotes)
          }
          aria-pressed={card.pinned}
          data-voice-risk="never"
          disabled={disabled}
          onClick={() => {
            void onTogglePin(card.id, !card.pinned);
          }}
          size="compact"
          tone={card.pinned ? "primary" : "ghost"}
        >
          <Icon icon={PinIcon} size={14} />
          {card.pinned ? t(m.pinnedToNotes) : t(m.pinToNotes)}
        </Button>
      </div>

      <h3 className="mt-2 break-words [overflow-wrap:anywhere] text-xs font-semibold text-app-ink">
        {card.title}
      </h3>
      <p className="mt-1 break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-app-body">
        {card.summary}
      </p>

      {card.followUpQuestion ? (
        <div className="mt-2 break-words [overflow-wrap:anywhere] rounded-md border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-1.5 text-xs text-app-ink">
          <span className="font-semibold text-(--app-status-warning-text)">
            {`${t(m.followUpLabel)}: `}
          </span>
          <span>{card.followUpQuestion}</span>
        </div>
      ) : null}

      <p className="mt-2 break-words [overflow-wrap:anywhere] border-l-2 border-app-border-strong pl-2 text-xs text-app-muted">
        {`"${card.sourceExcerpt}"`}
      </p>
    </li>
  );
}
