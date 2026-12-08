import {
  Cancel01Icon,
  CoinsDollarIcon,
  CpuIcon,
  JudgeIcon,
  LinkSquare02Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { StatusPill } from "@/components/ui/status-pill";
import {
  createPrivacyRouterClient,
  type DecisionChoice,
  type GlossaryEntry,
  type PrivacyPolicyMode,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import { workloadLabelMessage } from "@/features/privacy-router/hybrid-routing-matrix";
import { PrivacyAirlockControls } from "@/features/privacy-router/privacy-shield-popover";
import { privacyRouterStrings } from "@/features/privacy-router/privacy-router.messages";
import {
  usePrivacyRouterOverview,
  usePurgePrivacySessionMutation,
  useSubmitAirlockDecisionMutation,
  useUpdateGlossaryMutation,
  useUpdatePrivacyPolicyMutation,
} from "@/features/privacy-router/queries";
import {
  formatTokenVolume,
  formatUsdAmount,
} from "@/features/privacy-router/savings-cockpit-card";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localJuryMessages as m } from "./local-jury.messages";
import {
  previewAirlockRedaction,
  type AirlockRedactionPreview,
} from "./redaction-preview";
import {
  purgeVolatileAirlockMessages,
  recordVolatileAirlockMessage,
  useRoomVolatileAirlockMessages,
  useVolatileAirlockMessage,
  type VolatileAirlockMessageRecord,
} from "./volatile-airlock-store";

type ShieldPopoverTab = "airlock" | "savings" | "jury";

export interface ComposerPrivacyShieldProps {
  readonly tenantId: string;
  readonly roomId: string;
  readonly draftBody: string;
  readonly onOpenJury: (seedTopic?: string) => void;
  readonly onOverviewSync?: (
    overview: PrivacyRouterOverview | undefined,
  ) => void;
  /** Optional injected client + computer ID for unit tests or embedded hosts. */
  readonly client?: PrivacyRouterClient;
  readonly computerId?: string;
}

function RenderedDualViewText({
  preview,
  showOriginal,
}: {
  readonly preview: AirlockRedactionPreview;
  readonly showOriginal: boolean;
}) {
  return (
    <p className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-app-ink">
      {preview.segments.map((segment, index) => {
        if (segment.kind === "text") {
          return <span key={index}>{segment.text}</span>;
        }
        return (
          <span
            className={cn(
              "mx-0.5 inline-flex items-center rounded px-1 py-px font-medium",
              segment.blocked
                ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                : showOriginal
                  ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                  : "bg-(--app-status-success-surface) text-(--app-status-success-text)",
            )}
            key={index}
          >
            {showOriginal ? segment.raw : segment.placeholder}
          </span>
        );
      })}
    </p>
  );
}

/**
 * Compact dual-view draft banner mounted above the Room composer whenever the
 * unsent draft matches at least one Airlock rule or glossary term. Supports
 * both pointer hover peek and keyboard/click toggle between cloud-masked view
 * and original view.
 */
export function ComposerAirlockDraftBar({
  preview,
  onOpenShield,
}: {
  readonly preview: AirlockRedactionPreview;
  readonly onOpenShield?: () => void;
}) {
  const t = useT();
  const [pinnedOriginal, setPinnedOriginal] = useState(false);
  const [hovered, setHovered] = useState(false);

  if (preview.policyMode === "off" || preview.totalMasked <= 0) {
    return null;
  }

  const showOriginal = pinnedOriginal || hovered;
  const hasBlocked = preview.blockedCount > 0;

  return (
    <div
      className={cn(
        "mb-1.5 flex flex-col gap-1.5 rounded-xl border px-3 py-2 text-xs transition-colors",
        hasBlocked
          ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface)"
          : "border-(--app-status-success-border) bg-(--app-status-success-surface)",
      )}
      data-airlock-draft-bar="true"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium">
          <Icon
            className={
              hasBlocked
                ? "shrink-0 text-(--app-status-danger-text)"
                : "shrink-0 text-(--app-status-success-text)"
            }
            icon={hasBlocked ? ShieldAlertIcon : ShieldCheckIcon}
            size={14}
          />
          <span
            className={cn(
              "tabular-nums",
              hasBlocked
                ? "text-(--app-status-danger-text)"
                : "text-(--app-status-success-text)",
            )}
          >
            {t(m.shieldDraftCount, { count: preview.totalMasked })}
            {hasBlocked
              ? ` · ${t(m.shieldDraftBlocked, { count: preview.blockedCount })}`
              : ""}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            aria-label={t(m.shieldBubbleToggleAria)}
            aria-pressed={pinnedOriginal}
            className="rounded-full border border-border bg-background/90 px-2 py-0.5 text-[11px] font-medium text-app-ink transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-airlock-draft-toggle="true"
            onClick={() => {
              setPinnedOriginal((prev) => !prev);
              setHovered(false);
            }}
            title={t(m.shieldHoverHint)}
            type="button"
          >
            {showOriginal ? t(m.shieldViewOriginal) : t(m.shieldViewCloud)}
          </button>
          {onOpenShield ? (
            <button
              className="text-[11px] font-medium text-app-muted underline-offset-2 hover:text-app-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={onOpenShield}
              type="button"
            >
              {t(m.shieldTriggerLabel)}
            </button>
          ) : null}
        </div>
      </div>
      <div
        className="max-h-20 overflow-y-auto rounded-lg bg-background/80 px-2.5 py-1.5"
        data-airlock-draft-preview="true"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        <RenderedDualViewText preview={preview} showOriginal={showOriginal} />
      </div>
      {preview.truncatedScan ? (
        <span className="text-[10px] text-app-muted">
          {t(m.shieldDraftTruncated)}
        </span>
      ) : null}
    </div>
  );
}

function SentRecordDualRow({
  record,
}: {
  readonly record: VolatileAirlockMessageRecord;
}) {
  const t = useT();
  const [pinnedOriginal, setPinnedOriginal] = useState(false);
  const [hovered, setHovered] = useState(false);
  const showOriginal = pinnedOriginal || hovered;

  return (
    <div className="flex flex-col gap-1 rounded-lg border border-border/80 bg-muted/30 p-2 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-(--app-status-success-text) tabular-nums">
          {t(m.shieldBubbleBadge, { count: record.totalMasked })}
        </span>
        <button
          aria-pressed={pinnedOriginal}
          className="rounded-full border border-border bg-background px-2 py-px text-[10px] font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-airlock-sent-toggle="true"
          onClick={() => {
            setPinnedOriginal((prev) => !prev);
            setHovered(false);
          }}
          type="button"
        >
          {showOriginal ? t(m.shieldViewOriginal) : t(m.shieldViewCloud)}
        </button>
      </div>
      <p
        className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-[11px] text-app-muted"
        data-airlock-sent-preview="true"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {showOriginal ? record.originalText : record.redactedText}
      </p>
    </div>
  );
}

/**
 * Tiny hover/click badge attached to a human user's own sent bubble when the
 * volatile in-RAM store holds an Airlock redaction snapshot for that message.
 */
export function MessageAirlockDualViewBadge({
  messageId,
}: {
  readonly messageId: string;
}) {
  const record = useVolatileAirlockMessage(messageId);
  const t = useT();
  const [pinnedCloud, setPinnedCloud] = useState(false);
  const [hovered, setHovered] = useState(false);

  if (!record) return null;

  const showCloudView = hovered || pinnedCloud;

  return (
    <div
      className="mt-1 flex max-w-full flex-col items-end gap-1"
      data-airlock-message-badge={messageId}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        aria-label={t(m.shieldBubbleToggleAria)}
        aria-pressed={pinnedCloud}
        className="inline-flex items-center gap-1 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-0.5 text-[10px] font-medium text-(--app-status-success-text) tabular-nums transition-colors hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setPinnedCloud((prev) => !prev)}
        title={t(m.shieldBubbleHoverPrompt)}
        type="button"
      >
        <Icon icon={ShieldCheckIcon} size={11} />
        <span>{t(m.shieldBubbleBadge, { count: record.totalMasked })}</span>
        <span className="opacity-75">
          · {showCloudView ? t(m.shieldViewCloud) : t(m.shieldViewOriginal)}
        </span>
      </button>
      {showCloudView ? (
        <div
          className="w-full max-w-md rounded-xl border border-(--app-status-success-border) bg-popover px-3 py-2 text-left text-xs text-app-ink shadow-sm"
          data-airlock-message-cloud-preview="true"
        >
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-(--app-status-success-text)">
            {t(m.shieldBubbleCloudTag)}
          </div>
          <p className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-app-ink">
            {record.redactedText}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Wrapper that computes the redaction preview inside the lazy chunk so the main
 * room composer chunk does not eagerly bundle detector regexes.
 */
export function ComposerLiveAirlockBar({
  draftBody,
  overview,
}: {
  readonly draftBody: string;
  readonly overview: PrivacyRouterOverview;
}) {
  const policyMode = overview?.policy?.mode ?? "off";
  const blockCategories = overview?.policy?.block_categories;
  const glossary = overview?.glossary;
  const preview = useMemo(
    () =>
      previewAirlockRedaction(draftBody, {
        policyMode,
        glossary,
        blockCategories,
      }),
    [blockCategories, draftBody, glossary, policyMode],
  );
  return <ComposerAirlockDraftBar preview={preview} />;
}

/**
 * Records a volatile in-RAM redaction snapshot for a committed outgoing human
 * message if the active Airlock policy matches any entity or glossary term.
 */
export function recordSentAirlockPreview(input: {
  readonly messageId: string;
  readonly roomId: string;
  readonly originalText: string;
  readonly overview: PrivacyRouterOverview;
}): void {
  const policyMode = input.overview?.policy?.mode ?? "off";
  if (policyMode === "off" || !input.originalText) return;
  const preview = previewAirlockRedaction(input.originalText, {
    policyMode,
    glossary: input.overview?.glossary,
    blockCategories: input.overview?.policy?.block_categories,
  });
  recordVolatileAirlockMessage({
    messageId: input.messageId,
    roomId: input.roomId,
    originalText: input.originalText,
    preview,
  });
}

/**
 * Light composer-toolbar Privacy Shield badge with upward-anchored popover for
 * Airlock policy + raw/redacted dual view, compact Monthly Savings Ledger, and
 * quick `/jury` launch. Silently hides when no local computer is bound or when
 * the caller lacks host-owner permission.
 */
export function ComposerPrivacyShield({
  client: clientOverride,
  computerId: computerIdProp,
  draftBody,
  onOpenJury,
  onOverviewSync,
  roomId,
  tenantId,
}: ComposerPrivacyShieldProps) {
  const t = useT();
  const dialogId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const [open, setOpen] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(
    undefined,
  );
  const [activeTab, setActiveTab] = useState<ShieldPopoverTab>("airlock");
  const [draftShowOriginal, setDraftShowOriginal] = useState(false);
  const [draftHovered, setDraftHovered] = useState(false);

  const activeComputer = useActiveComputer({
    tenantIdOverride: tenantId,
    computerIdOverride: computerIdProp,
  });
  const computerId =
    computerIdProp ??
    activeComputer.computerId ??
    (clientOverride ? "injected" : undefined);
  const queryComputerScope = computerId ?? "";

  const client = useMemo(
    () =>
      clientOverride ??
      createPrivacyRouterClient({
        tenantId,
        computerId: queryComputerScope,
      }),
    [clientOverride, queryComputerScope, tenantId],
  );

  const overviewQuery = usePrivacyRouterOverview(
    client,
    tenantId,
    queryComputerScope,
    Boolean(computerId),
  );
  const updatePolicy = useUpdatePrivacyPolicyMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const updateGlossary = useUpdateGlossaryMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const purgeSession = usePurgePrivacySessionMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const submitDecision = useSubmitAirlockDecisionMutation(
    client,
    tenantId,
    queryComputerScope,
  );

  const overview = overviewQuery.data;
  useEffect(() => {
    onOverviewSync?.(overview);
  }, [onOverviewSync, overview]);

  const recentSent = useRoomVolatileAirlockMessages(roomId);

  const draftPolicyMode = overview?.policy?.mode ?? "off";
  const draftBlockCategories = overview?.policy?.block_categories;
  const draftPreview = useMemo(
    () =>
      previewAirlockRedaction(draftBody, {
        policyMode: draftPolicyMode,
        glossary: overview?.glossary,
        blockCategories: draftBlockCategories,
      }),
    [draftBlockCategories, draftBody, draftPolicyMode, overview?.glossary],
  );

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    function handlePointerDown(event: MouseEvent) {
      if (document.querySelector("dialog[open]")) return;
      const target = event.target;
      if (
        target instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(target) &&
        !(target instanceof Element && target.closest("[data-select-portal]"))
      ) {
        setOpen(false);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(undefined);
      return;
    }

    function updatePosition() {
      if (typeof window === "undefined" || window.innerWidth < 640) {
        setPopoverStyle(undefined);
        return;
      }
      const container = containerRef.current;
      const popover = popoverRef.current;
      if (!container || !popover) return;
      const containerRect = container.getBoundingClientRect();
      if (containerRect.width === 0 && containerRect.height === 0) {
        return;
      }
      const viewportMargin = 16;
      const boundaryEl = container.closest<HTMLElement>(
        ".message-composer-box, .room-chat-column",
      );
      const boundaryRect = boundaryEl?.getBoundingClientRect();
      const activeBoundary =
        boundaryRect && boundaryRect.width > 0 ? boundaryRect : undefined;
      const minLeft = activeBoundary
        ? Math.max(viewportMargin, activeBoundary.left)
        : viewportMargin;
      const maxRight = activeBoundary
        ? Math.min(window.innerWidth - viewportMargin, activeBoundary.right)
        : window.innerWidth - viewportMargin;
      const availableWidth = Math.max(240, maxRight - minLeft);
      const targetWidth = Math.min(400, availableWidth);
      const clampedLeft = Math.max(
        minLeft,
        Math.min(containerRect.left, maxRight - targetWidth),
      );
      const offsetLeft = Math.round(clampedLeft - containerRect.left);
      setPopoverStyle({
        left: `${String(offsetLeft)}px`,
        width: `${String(Math.round(targetWidth))}px`,
        maxWidth: `${String(Math.round(availableWidth))}px`,
      });
    }

    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => {
      window.removeEventListener("resize", updatePosition);
    };
  }, [open]);

  if (!computerId || !overview) {
    return null;
  }

  const pendingDecisions = Array.isArray(overview.pending_decisions)
    ? overview.pending_decisions
    : [];
  const glossary = Array.isArray(overview.glossary) ? overview.glossary : [];
  const policy = overview.policy ?? { mode: "standard" };
  const sessionAudit = overview.session_audit ?? {
    entity_counts: {},
    session_id: "",
    total_masked: 0,
    total_rehydrated: 0,
  };
  const pendingCount = pendingDecisions.length;
  const isOff = policy.mode === "off";
  const maskedCount =
    draftPreview.totalMasked > 0
      ? draftPreview.totalMasked
      : (sessionAudit.total_masked ?? 0);
  const hasDanger = pendingCount > 0 || draftPreview.blockedCount > 0;
  const effectiveDraftOriginal = draftShowOriginal || draftHovered;

  const tabs: readonly SegmentedTab<ShieldPopoverTab>[] = [
    { id: "airlock", label: t(m.shieldTabAirlock) },
    { id: "savings", label: t(m.shieldTabSavings) },
    { id: "jury", label: t(m.shieldTabJury) },
  ];

  const rawSavings = overview.savings;
  const savingsLocalCalls = rawSavings?.total_local_calls ?? 0;
  const savingsCloudCalls = rawSavings?.total_cloud_calls ?? 0;
  const savingsEscalatedCalls = rawSavings?.total_escalated_calls ?? 0;
  const savingsMonthSavedUsd = rawSavings?.month_saved_usd ?? 0;
  const savingsMonthCloudSpentUsd = rawSavings?.month_cloud_spent_usd ?? 0;
  const savingsTotalSavedTokens = rawSavings?.total_saved_tokens ?? 0;
  const savingsMonthKey = rawSavings?.monthKey ?? "";
  const savingsPerTask = Array.isArray(rawSavings?.per_task)
    ? rawSavings.per_task
    : [];
  const hasTrackedUsage =
    savingsLocalCalls + savingsCloudCalls + savingsEscalatedCalls > 0 ||
    savingsMonthSavedUsd > 0 ||
    savingsMonthCloudSpentUsd > 0;
  const rawOffloadRatio = rawSavings?.local_offload_ratio_pct;
  const localPct = Math.min(
    100,
    Math.max(
      0,
      typeof rawOffloadRatio === "number" && Number.isFinite(rawOffloadRatio)
        ? Math.round(rawOffloadRatio * 10) / 10
        : 0,
    ),
  );
  const topWorkloads = [...savingsPerTask]
    .filter((row) => row && (row.localCalls > 0 || row.cloudCalls > 0))
    .sort((a, b) => b.savedUsd - a.savedUsd)
    .slice(0, 4);
  const runtimeAvail = overview.runtime_availability;
  const tokenUnit = t(privacyRouterStrings.tokenUnit);

  return (
    <div
      className="relative inline-flex max-w-full shrink-0"
      ref={containerRef}
    >
      <button
        aria-controls={open ? dialogId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t(m.shieldTriggerAria)}
        className={cn(
          "inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          hasDanger
            ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
            : isOff
              ? "border-border bg-muted/60 text-app-muted hover:text-app-ink"
              : "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)",
        )}
        data-composer-privacy-shield-trigger="true"
        onClick={() => setOpen((current) => !current)}
        ref={triggerRef}
        type="button"
      >
        <Icon
          className="shrink-0"
          icon={hasDanger ? ShieldAlertIcon : ShieldCheckIcon}
          size={13}
        />
        <span className="truncate tabular-nums">
          {pendingCount > 0
            ? t(m.shieldTriggerPending, { count: pendingCount })
            : isOff
              ? `${t(m.shieldTriggerLabel)} · ${t(m.shieldTriggerOff)}`
              : maskedCount > 0
                ? t(m.shieldTriggerMasked, { count: maskedCount })
                : t(m.shieldTriggerLabel)}
        </span>
      </button>

      {open ? (
        <div
          aria-label={t(m.shieldPopoverTitle)}
          className="fixed inset-x-3 bottom-20 z-40 flex max-h-[min(34rem,calc(100dvh-7rem))] flex-col gap-3 overflow-y-auto rounded-2xl border border-border bg-popover p-4 text-app-ink shadow-xl sm:absolute sm:inset-x-auto sm:bottom-[calc(100%+8px)] sm:left-0 sm:w-[min(25rem,calc(100vw-2rem))] sm:max-w-[min(25rem,calc(100vw-2rem))]"
          data-composer-privacy-shield-popover="true"
          id={dialogId}
          ref={popoverRef}
          role="dialog"
          style={popoverStyle}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Icon
                className={
                  hasDanger
                    ? "shrink-0 text-(--app-status-danger-text)"
                    : isOff
                      ? "shrink-0 text-app-muted"
                      : "shrink-0 text-(--app-status-success-text)"
                }
                icon={hasDanger ? ShieldAlertIcon : ShieldCheckIcon}
                size={16}
              />
              <h2 className="truncate text-sm font-semibold text-app-ink">
                {t(m.shieldPopoverTitle)}
              </h2>
            </div>
            <Button
              aria-label={t(commonMessages.close)}
              data-voice-close
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
              size="compactIcon"
              tone="ghost"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </Button>
          </div>

          <SegmentedTabs
            items={tabs}
            label={t(m.shieldPopoverTitle)}
            onChange={setActiveTab}
            value={activeTab}
          />

          {activeTab === "airlock" ? (
            <div className="flex flex-col gap-3">
              <p className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-[11px] leading-relaxed text-app-muted">
                {t(m.shieldScopeNotice)}
              </p>

              {/* Draft dual-view raw vs redacted toggle */}
              <section className="flex flex-col gap-1.5 rounded-xl border border-border/80 bg-muted/20 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-app-ink">
                    {t(m.shieldDraftPreviewTitle)}
                  </span>
                  {draftPreview.totalMasked > 0 ? (
                    <button
                      aria-pressed={draftShowOriginal}
                      className="rounded-full border border-border bg-background px-2 py-0.5 text-[10px] font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-airlock-popover-draft-toggle="true"
                      onClick={() => {
                        setDraftShowOriginal((prev) => !prev);
                        setDraftHovered(false);
                      }}
                      title={t(m.shieldHoverHint)}
                      type="button"
                    >
                      {effectiveDraftOriginal
                        ? t(m.shieldViewOriginal)
                        : t(m.shieldViewCloud)}
                    </button>
                  ) : null}
                </div>
                {draftPreview.totalMasked > 0 ? (
                  <div
                    className="max-h-24 overflow-y-auto rounded-lg bg-background px-2 py-1.5"
                    data-airlock-popover-draft-preview="true"
                    onMouseEnter={() => setDraftHovered(true)}
                    onMouseLeave={() => setDraftHovered(false)}
                  >
                    <RenderedDualViewText
                      preview={draftPreview}
                      showOriginal={effectiveDraftOriginal}
                    />
                  </div>
                ) : (
                  <p className="text-[11px] text-app-muted">
                    {t(m.shieldDraftClean)}
                  </p>
                )}
              </section>

              {recentSent.length > 0 ? (
                <section className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-medium text-app-muted">
                    {t(m.shieldRecentSentTitle)}
                  </span>
                  <div className="flex flex-col gap-1.5">
                    {recentSent.slice(0, 3).map((record) => (
                      <SentRecordDualRow
                        key={record.messageId}
                        record={record}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              <PrivacyAirlockControls
                compact
                glossary={glossary}
                isPurging={purgeSession.isPending}
                isSubmittingDecision={submitDecision.isPending}
                isUpdatingGlossary={updateGlossary.isPending}
                isUpdatingPolicy={updatePolicy.isPending}
                onPolicyModeChange={(mode: PrivacyPolicyMode) =>
                  updatePolicy.mutate({ mode })
                }
                onPurgeSession={(sessionId: string) => {
                  purgeVolatileAirlockMessages();
                  purgeSession.mutate(sessionId);
                }}
                onSubmitDecision={(
                  decisionId: string,
                  choice: DecisionChoice,
                ) => submitDecision.mutate({ decisionId, choice })}
                onUpdateGlossary={(entries: readonly GlossaryEntry[]) =>
                  updateGlossary.mutate(entries)
                }
                pendingDecisions={pendingDecisions}
                policy={policy}
                sessionAudit={sessionAudit}
              />
            </div>
          ) : null}

          {activeTab === "savings" ? (
            <div
              className="flex flex-col gap-3"
              data-composer-savings-ledger="true"
            >
              <div className="flex flex-col gap-1 rounded-xl border border-border/80 bg-muted/25 p-3">
                <div className="flex items-center justify-between gap-2 text-xs text-app-muted">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <Icon
                      className="text-(--app-status-success-text)"
                      icon={CoinsDollarIcon}
                      size={14}
                    />
                    {t(m.savingsCompactSaved)}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums">
                    {savingsMonthKey}
                  </span>
                </div>
                {hasTrackedUsage ? (
                  <>
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="text-2xl font-bold tracking-tight text-app-ink tabular-nums">
                        {formatUsdAmount(savingsMonthSavedUsd)}
                      </span>
                      <span className="rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text) tabular-nums">
                        {formatTokenVolume(savingsTotalSavedTokens, tokenUnit)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[11px] text-app-muted tabular-nums">
                      <span>
                        {t(m.savingsCompactLocalRatio, { pct: localPct })}
                      </span>
                      <span>
                        {t(m.savingsCompactSpent, {
                          amount: formatUsdAmount(savingsMonthCloudSpentUsd),
                        })}
                      </span>
                    </div>
                    <div
                      aria-label={t(m.savingsCompactTitle)}
                      aria-valuemax={100}
                      aria-valuemin={0}
                      aria-valuenow={Math.round(localPct)}
                      className="mt-1 h-2 w-full overflow-hidden rounded-full bg-muted"
                      role="progressbar"
                    >
                      <div
                        className="h-full rounded-full bg-telemetry-weights transition-[width] duration-300 motion-reduce:transition-none"
                        style={{ width: `${String(localPct)}%` }}
                      />
                    </div>
                    <p className="mt-1.5 text-[11px] text-app-muted tabular-nums">
                      {t(m.savingsCompactCalls, {
                        local: savingsLocalCalls,
                        cloud: savingsCloudCalls,
                        escalated: savingsEscalatedCalls,
                      })}
                    </p>
                  </>
                ) : (
                  <p
                    className="mt-1 text-xs leading-relaxed text-app-muted"
                    data-savings-zero-usage="true"
                  >
                    {t(m.savingsCompactEmpty)}
                  </p>
                )}
              </div>

              {runtimeAvail ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/20 px-3 py-2 text-[11px]">
                  <StatusPill
                    tone={
                      runtimeAvail.effectiveLocalAvailable
                        ? "success"
                        : runtimeAvail.memoryArbiterYielded
                          ? "warning"
                          : "neutral"
                    }
                  >
                    <Icon
                      className="mr-1 inline-block"
                      icon={CpuIcon}
                      size={11}
                    />
                    {runtimeAvail.effectiveLocalAvailable
                      ? t(m.savingsRuntimeLocalReady)
                      : runtimeAvail.memoryArbiterYielded
                        ? t(m.savingsRuntimeYielded)
                        : t(m.savingsRuntimeCloudOnly)}
                  </StatusPill>
                  {runtimeAvail.activeLocalModelId ? (
                    <span className="truncate font-mono text-[10px] text-app-muted">
                      {t(m.savingsRuntimeModel, {
                        model: runtimeAvail.activeLocalModelId,
                      })}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {topWorkloads.length > 0 ? (
                <ul className="divide-y divide-border/60 rounded-xl border border-border/80 text-xs">
                  {topWorkloads.map((row) => (
                    <li
                      className="flex items-center justify-between gap-2 px-3 py-2"
                      key={row.taskKind}
                    >
                      <span className="truncate text-app-ink">
                        {t(workloadLabelMessage(row.taskKind))}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] text-(--app-status-success-text) tabular-nums">
                        {formatUsdAmount(row.savedUsd)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : hasTrackedUsage ? (
                <p className="text-xs text-app-muted">
                  {t(m.savingsCompactEmpty)}
                </p>
              ) : null}

              <Link
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-border bg-background px-3 py-2 text-xs font-medium text-app-ink transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setOpen(false)}
                to={`/t/${encodeURIComponent(tenantId)}/settings/privacy-router?computer=${encodeURIComponent(computerId)}`}
              >
                <span>{t(m.shieldOpenFullSettings)}</span>
                <Icon icon={LinkSquare02Icon} size={13} />
              </Link>
            </div>
          ) : null}

          {activeTab === "jury" ? (
            <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-muted/20 p-3">
              <p className="text-xs leading-relaxed text-app-muted">
                {t(m.juryQuickIntro)}
              </p>
              <Button
                onClick={() => {
                  setOpen(false);
                  onOpenJury(draftBody.trim() || undefined);
                }}
                size="compact"
                tone="primary"
              >
                <Icon icon={JudgeIcon} size={14} />
                {draftBody.trim()
                  ? t(m.juryQuickLaunchWithDraft)
                  : t(m.juryQuickLaunch)}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
