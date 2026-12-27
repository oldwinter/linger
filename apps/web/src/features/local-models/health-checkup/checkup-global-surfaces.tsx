import {
  Activity01Icon,
  ArrowRight01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import {
  QueryClientContext,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, useInRouterContext, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  CHECKUP_DANGER_SURFACE_CLASS,
  useCheckupInterfaceMode,
} from "./checkup-command-copy";

import {
  dismissLocalHealthFinding,
  invalidateLocalHealthQueries,
  type LocalHealthComputerSummary,
  tenantLocalHealthSummaryQueryOptions,
} from "./checkup-queries";
import {
  getComputerAmbientSummary,
  resolveLocalAgentComputerId,
  selectAmbientTargetComputer,
  shouldBreakThroughSnooze,
} from "./checkup-rules";
import { checkupMessages as m } from "./local-model-checkup.messages";

const LazyLocalModelCheckupStrip = lazy(async () => ({
  default: (await import("./checkup-strip")).LocalModelCheckupStrip,
}));

const LazyLocalModelCheckupModal = lazy(async () => ({
  default: (await import("./checkup-modal")).LocalModelCheckupModal,
}));

const SIMPLE_IDLE_DEBOUNCE_MS = 2_500;
let simpleIdleDebounceMsForTest: number | null = null;

export function setSimpleIdleDebounceMsForTest(ms: number | null): void {
  simpleIdleDebounceMsForTest = ms;
}

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(() => {
    simpleIdleDebounceMsForTest = null;
  });
}
const BLOCKING_OVERLAY_SELECTOR =
  'dialog[open], [role="dialog"][aria-modal="true"], [role="menu"], [aria-busy="true"], [data-approval-pending]';

function hasBlockingOverlayOrHiddenPage(): boolean {
  if (typeof document === "undefined") return true;
  return (
    document.visibilityState !== "visible" ||
    !document.hasFocus() ||
    Boolean(document.querySelector(BLOCKING_OVERLAY_SELECTOR))
  );
}

/**
 * L1 Simple Mode gentle proactive notice above the room composer.
 * Reuses the exact 2500ms idle debounce and overlay/draft/busy collision guard
 * from `mode-controls.tsx`, and opens the checkup modal in place without
 * leaving chat.
 */
interface SimpleModeCheckupNoticeProps {
  readonly busy: boolean;
  readonly tenantId: string;
  readonly renderSuggestion?: (busy: boolean) => ReactNode;
}

export function SimpleModeCheckupNotice({
  busy,
  tenantId,
  renderSuggestion,
}: SimpleModeCheckupNoticeProps) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const mode = useCheckupInterfaceMode();

  if (
    !mode?.simple ||
    !runtime ||
    !queryClient ||
    typeof runtime.client.api?.GET !== "function"
  ) {
    return renderSuggestion?.(busy) ?? null;
  }

  return (
    <SimpleModeCheckupNoticeConnected
      renderSuggestion={renderSuggestion}
      busy={busy || Boolean(mode.busy)}
      client={runtime.client}
      tenantId={tenantId}
    />
  );
}

function SimpleModeCheckupNoticeConnected({
  busy,
  client,
  tenantId,
  renderSuggestion,
}: SimpleModeCheckupNoticeProps & { readonly client: TeamHubClient }) {
  const t = useT();
  const queryClient = useQueryClient();
  const [idleReady, setIdleReady] = useState(false);
  const [hiddenFingerprints, setHiddenFingerprints] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [openModalComputerId, setOpenModalComputerId] = useState<string | null>(
    null,
  );
  const dismissInFlightRef = useRef(false);

  const summaryQuery = useQuery({
    ...tenantLocalHealthSummaryQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });

  const target = selectAmbientTargetComputer(summaryQuery.data);
  const targetKey = target
    ? `${target.computer_id}:${target.active_report_fingerprint ?? target.active_report_id ?? target.status}`
    : "";
  const suppressedLocally =
    targetKey !== "" && hiddenFingerprints.has(targetKey);
  const eligible =
    !busy &&
    target !== null &&
    !suppressedLocally &&
    openModalComputerId === null;

  // Strictly keyed on primitive `eligible` so parent rerenders never reset the 2.5s timer.
  // Once revealed, user clicks inside the notice must reach their button handlers without
  // capture-phase `pointerdown` tearing down the strip first (same contract as `mode-controls.tsx`).
  useEffect(() => {
    if (!eligible) {
      setIdleReady(false);
      return;
    }
    let revealed = false;
    const delayMs =
      import.meta.env.MODE === "test" && simpleIdleDebounceMsForTest !== null
        ? simpleIdleDebounceMsForTest
        : SIMPLE_IDLE_DEBOUNCE_MS;
    let timer = window.setTimeout(checkIdle, delayMs);
    function checkIdle() {
      if (hasBlockingOverlayOrHiddenPage()) return;
      revealed = true;
      setIdleReady(true);
    }
    function postpone() {
      if (revealed) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(checkIdle, delayMs);
    }
    window.addEventListener("focus", postpone, true);
    window.addEventListener("keydown", postpone, true);
    window.addEventListener("pointerdown", postpone, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", postpone, true);
      window.removeEventListener("keydown", postpone, true);
      window.removeEventListener("pointerdown", postpone, true);
    };
  }, [eligible]);

  const dismissMutation = useMutation({
    mutationFn: (input: {
      target: LocalHealthComputerSummary;
      action: "dismiss" | "snooze";
    }) => {
      const reportId = input.target.active_report_id;
      if (!reportId) return Promise.resolve(null);
      return dismissLocalHealthFinding(
        client,
        tenantId,
        input.target.computer_id,
        {
          action: input.action,
          ...(input.action === "snooze" ? { snooze_days: 7 } : {}),
          ...(input.action === "dismiss" && input.target.top_rule_id
            ? { rule_id: input.target.top_rule_id }
            : {}),
          ...(input.action === "dismiss" &&
          input.target.active_report_fingerprint
            ? { dedup_fingerprint: input.target.active_report_fingerprint }
            : {}),
          report_id: reportId,
        },
      );
    },
    onSettled: () => {
      dismissInFlightRef.current = false;
    },
    onSuccess: (_res, input) => {
      showToast({
        message:
          input.action === "snooze"
            ? t(m.snoozeSuccessToast)
            : t(m.dismissSuccessToast),
        tone: "neutral",
      });
      void invalidateLocalHealthQueries(
        queryClient,
        tenantId,
        input.target.computer_id,
      );
    },
  });

  function hideAndPersist(action: "dismiss" | "snooze") {
    if (!target || dismissInFlightRef.current || dismissMutation.isPending) {
      return;
    }
    dismissInFlightRef.current = true;
    setHiddenFingerprints((prev) => new Set(prev).add(targetKey));
    setIdleReady(false);
    try {
      dismissMutation.mutate({ action, target });
    } catch (error) {
      dismissInFlightRef.current = false;
      throw error;
    }
  }

  const showStrip = eligible && idleReady && target !== null;
  const isDanger =
    target !== null &&
    shouldBreakThroughSnooze(target.status, target.rollback_recommended);
  const noticeText =
    target?.status === "regressed" || target?.rollback_recommended
      ? t(m.simpleNoticeHeadlineRegressed)
      : target?.status === "critical"
        ? t(m.simpleNoticeHeadlineCritical)
        : t(m.simpleNoticeHeadlineAdvisory);

  return (
    <>
      {/* A pending health notice takes priority through its idle delay and review.
          Keep the optional host mounted so its own state survives. */}
      {renderSuggestion?.(busy || eligible || openModalComputerId !== null)}
      {showStrip ? (
        <div
          className={cn(
            "mb-2 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-xs",
            isDanger ? CHECKUP_DANGER_SURFACE_CLASS : "border-border bg-card",
          )}
          data-testid="simple-mode-checkup-notice"
          role="status"
        >
          <Icon
            className={cn(
              "shrink-0",
              isDanger ? "text-app-danger" : "text-app-warning",
            )}
            icon={SparklesIcon}
            size={15}
          />
          <span className="mr-auto min-w-0 text-foreground">{noticeText}</span>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              data-testid="simple-notice-review-button"
              onClick={() => setOpenModalComputerId(target.computer_id)}
              size="compact"
              tone="primary"
            >
              {t(m.simpleNoticeReviewButton)}
            </Button>
            <Button
              data-testid="simple-notice-snooze-button"
              data-voice-risk="never"
              onClick={() => hideAndPersist("snooze")}
              size="compact"
              tone="ghost"
            >
              {t(m.snoozeSevenDays)}
            </Button>
            <Button
              data-testid="simple-notice-ignore-button"
              data-voice-risk="never"
              onClick={() => hideAndPersist("dismiss")}
              size="compact"
              tone="ghost"
            >
              {t(m.ignoreThisType)}
            </Button>
          </div>
        </div>
      ) : null}

      {openModalComputerId ? (
        <Suspense fallback={null}>
          <LazyLocalModelCheckupModal
            client={client}
            computerId={openModalComputerId}
            onClose={() => setOpenModalComputerId(null)}
            open
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/**
 * L1 Expert ambient strip at the bottom of Live Center, mirroring
 * `LiveCenterNetworkStrip`. Returns `null` when healthy/collecting/snoozed and
 * NEVER contributes to `needsYouCount`.
 */
export function LiveCenterCheckupStrip({
  onNavigate,
  tenantId,
}: {
  readonly onNavigate?: () => void;
  readonly tenantId: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  if (
    !runtime ||
    !queryClient ||
    typeof runtime.client.api?.GET !== "function"
  ) {
    return null;
  }
  return (
    <LiveCenterCheckupStripConnected
      client={runtime.client}
      onNavigate={onNavigate}
      tenantId={tenantId}
    />
  );
}

function LiveCenterCheckupStripConnected({
  client,
  onNavigate,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly onNavigate?: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const summaryQuery = useQuery({
    ...tenantLocalHealthSummaryQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });

  const target = selectAmbientTargetComputer(summaryQuery.data);
  if (!target) return null;

  const isDanger = shouldBreakThroughSnooze(
    target.status,
    target.rollback_recommended,
  );
  const checkupPath = `/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(target.computer_id)}&checkup=open`;
  const detailText =
    target.status === "regressed" || target.rollback_recommended
      ? t(m.liveCenterRegressed)
      : target.status === "critical"
        ? t(m.liveCenterCritical)
        : t(m.liveCenterAdvisory, {
            count: Math.max(1, target.actionable_finding_count),
          });

  return (
    <section
      aria-label={t(m.liveCenterTitle)}
      className={cn(
        "flex flex-col gap-1.5 rounded-xl border px-3 py-2.5",
        isDanger
          ? CHECKUP_DANGER_SURFACE_CLASS
          : "border-border/75 bg-app-surface-soft/50",
      )}
      data-checkup-severity={target.status}
      data-testid="live-center-checkup-strip"
    >
      <div className="flex items-center justify-between gap-2">
        <div
          className={cn(
            "flex min-w-0 items-center gap-1.5",
            "text-xs font-medium text-foreground",
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              isDanger ? "bg-telemetry-bad" : "bg-telemetry-warn",
            )}
          />
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Activity01Icon}
            size={13}
          />
          <span className="truncate">{t(m.liveCenterTitle)}</span>
        </div>
        <Link
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium",
            "text-muted-foreground transition-colors hover:text-foreground",
          )}
          onClick={onNavigate}
          to={checkupPath}
        >
          <span>{t(m.liveCenterOpen)}</span>
          <Icon icon={ArrowRight01Icon} size={11} />
        </Link>
      </div>
      <p className="text-[11px] text-muted-foreground">{detailText}</p>
    </section>
  );
}

/**
 * L1 micro-indicator next to `DirectAgentModelSwitch` — only lights up a 6px
 * dot when the current Agent uses a local model on a computer with an
 * unsnoozed advisory, critical bottleneck, or regressed tuning snapshot.
 */
export function ModelSwitchCheckupDot({
  client,
  runtime,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly runtime:
    | {
        readonly placement?: {
          readonly type?: string;
          readonly computer_id?: string | null;
        } | null;
      }
    | null
    | undefined;
  readonly tenantId: string;
}) {
  const t = useT();
  const [modalOpen, setModalOpen] = useState(false);
  const computerId = resolveLocalAgentComputerId(runtime);

  const summaryQuery = useQuery({
    ...tenantLocalHealthSummaryQueryOptions(client, tenantId),
    enabled: Boolean(tenantId && computerId),
  });

  if (!computerId) return null;
  const match = getComputerAmbientSummary(summaryQuery.data, computerId);
  if (!match) return null;

  const isDanger = shouldBreakThroughSnooze(
    match.status,
    match.rollback_recommended,
  );
  const title =
    match.status === "regressed" || match.rollback_recommended
      ? t(m.modelSwitchDotRegressedTitle)
      : match.status === "critical"
        ? t(m.modelSwitchDotCriticalTitle)
        : t(m.modelSwitchDotAdvisoryTitle);

  return (
    <>
      <button
        aria-label={title}
        className="inline-flex size-5 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-checkup-dot-tone={isDanger ? "danger" : "warning"}
        data-testid="model-switch-checkup-dot"
        onClick={() => setModalOpen(true)}
        title={title}
        type="button"
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 rounded-full",
            isDanger ? "bg-telemetry-bad" : "bg-telemetry-warn",
          )}
        />
      </button>
      {modalOpen ? (
        <Suspense fallback={null}>
          <LazyLocalModelCheckupModal
            client={client}
            computerId={computerId}
            onClose={() => setModalOpen(false)}
            open
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/**
 * Zero-bloat L0 slot mounted inside `LiveHardwareBudgetBar` (`hub-search-drawer.tsx`)
 * so `local-models-page.tsx` keeps 0 net lines added while still consuming
 * `?checkup=open` from deep links (Live Center, System Monitor, Desktop Tray).
 */
export function LocalModelCheckupSlot({
  client,
  computerId,
  offline,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly offline: boolean;
  readonly tenantId: string;
}) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return (
      <Suspense fallback={null}>
        <LazyLocalModelCheckupStrip
          client={client}
          computerId={computerId}
          offline={offline}
          tenantId={tenantId}
        />
      </Suspense>
    );
  }
  return (
    <LocalModelCheckupSlotWithParams
      client={client}
      computerId={computerId}
      offline={offline}
      tenantId={tenantId}
    />
  );
}

function LocalModelCheckupSlotWithParams({
  client,
  computerId,
  offline,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly computerId: string;
  readonly offline: boolean;
  readonly tenantId: string;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [open, setOpen] = useState(
    () => searchParams.get("checkup") === "open",
  );
  const queryWantsOpen = searchParams.get("checkup") === "open";

  useEffect(() => {
    if (queryWantsOpen) {
      setOpen(true);
    }
  }, [queryWantsOpen]);

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (!next && searchParams.get("checkup") === "open") {
      const updated = new URLSearchParams(searchParams);
      updated.delete("checkup");
      setSearchParams(updated, { replace: true });
    }
  }

  return (
    <Suspense fallback={null}>
      <LazyLocalModelCheckupStrip
        client={client}
        computerId={computerId}
        controlledOpen={open}
        offline={offline}
        onControlledOpenChange={handleOpenChange}
        tenantId={tenantId}
      />
    </Suspense>
  );
}

/**
 * Lightweight jump chip for `MagpieCockpit` when a bottleneck is observed on
 * this Local Computer, linking directly to `Settings > Models?checkup=open`.
 */
export function CockpitCheckupJumpChip({
  computerId,
  severity,
  tenantId,
}: {
  readonly computerId: string;
  readonly severity: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const href = `/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(computerId)}&checkup=open`;
  const chipClass = cn(
    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5",
    "text-[11px] font-medium transition-colors",
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    severity === "critical"
      ? cn(
          CHECKUP_DANGER_SURFACE_CLASS,
          "text-app-danger hover:bg-[var(--app-status-danger-surface)]/70",
        )
      : "border-border bg-muted/50 text-foreground hover:bg-muted",
  );
  const content = (
    <>
      <span>{t(m.cockpitJumpChip)}</span>
      <Icon icon={ArrowRight01Icon} size={11} />
    </>
  );
  if (inRouter) {
    return (
      <Link
        aria-label={t(m.cockpitJumpChipAria)}
        className={chipClass}
        data-testid="cockpit-checkup-jump-chip"
        to={href}
      >
        {content}
      </Link>
    );
  }
  return (
    <a
      aria-label={t(m.cockpitJumpChipAria)}
      className={chipClass}
      data-testid="cockpit-checkup-jump-chip"
      href={href}
    >
      {content}
    </a>
  );
}
