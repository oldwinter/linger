import {
  AlertCircleIcon,
  Archive02Icon,
  ArrowRight01Icon,
  Calendar03Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Flag01Icon,
  Idea01Icon,
  LockIcon,
  PencilEdit01Icon,
  PlusSignIcon,
  RefreshIcon,
  SentIcon,
  Shield01Icon,
  ShieldCheckIcon,
  TaskAdd01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { GoalProgressBar } from "./goal-progress";
import { personalPulseMessages as m } from "./personal-pulse.messages";
import { PersonalPulseNav } from "./personal-pulse-nav";
import {
  useCreatePersonalGoal,
  useDeletePersonalGoal,
  usePersonalGoals,
  usePromoteIdeaToGoal,
  useSendToAnotherMe,
  useSpawnGoalWorkItem,
  useUpdatePersonalGoal,
  type GoalStatusFilter,
  type PersonalGoal,
  type PersonalGoalCadence,
  type PersonalGoalCheckpoint,
  type PersonalGoalHealth,
  type PersonalGoalLinkedWorkItem,
  type PersonalGoalRecommendation,
  type PersonalGoalStatus,
} from "./queries";

const MONOCHROME_TAB_INDICATOR_STYLE = {
  "--app-focus": "var(--app-ink)",
} as CSSProperties;

type PillTone = "danger" | "info" | "neutral" | "success" | "warning";

const safeText = (value: unknown) => (typeof value === "string" ? value : "");
const safeList = <T,>(v: readonly T[] | null | undefined): T[] =>
  Array.isArray(v) ? v.filter(Boolean) : [];

function isPersonalGoalCadence(value: string): value is PersonalGoalCadence {
  return (
    value === "daily" ||
    value === "weekly" ||
    value === "on_change" ||
    value === "manual"
  );
}

function isPersonalGoalCheckpointKind(
  value: string,
): value is PersonalGoalCheckpoint["kind"] {
  return (
    value === "manual" || value === "work_item" || value === "local_evidence"
  );
}

function healthReasonMessage(reason: string | undefined) {
  switch (reason) {
    case "approval_needed":
      return m.goalHealthReasonApproval;
    case "work_item_failed":
      return m.goalHealthReasonFailed;
    case "work_item_waiting":
      return m.goalHealthReasonWaiting;
    case "checkpoint_ready_to_verify":
      return m.goalHealthReasonReadyToVerify;
    case "past_target_date":
      return m.goalHealthReasonPastTarget;
    case "cadence_overdue":
      return m.goalHealthReasonCadenceOverdue;
    case "behind_schedule":
      return m.goalHealthReasonBehindSchedule;
    case "stagnant":
      return m.goalHealthReasonStagnant;
    default:
      return null;
  }
}

function linkedWorkItemStatusBadge(wi: PersonalGoalLinkedWorkItem) {
  if (wi.execution_status === "waiting_for_approval") {
    return {
      label: m.goalLinkedStatusWaitingApproval,
      tone: "warning" as PillTone,
    };
  }
  if (
    (wi.state === "resolved" && wi.resolution === "failed") ||
    wi.execution_status === "failed"
  ) {
    return { label: m.goalLinkedStatusFailed, tone: "danger" as PillTone };
  }
  if (wi.state === "resolved" && wi.resolution === "completed") {
    return { label: m.goalLinkedStatusCompleted, tone: "success" as PillTone };
  }
  if (wi.state === "resolved") {
    return { label: m.goalLinkedStatusClosed, tone: "neutral" as PillTone };
  }
  if (wi.execution_status === "running") {
    return { label: m.goalLinkedStatusRunning, tone: "info" as PillTone };
  }
  if (wi.state === "waiting") {
    return { label: m.goalLinkedStatusWaiting, tone: "warning" as PillTone };
  }
  if (wi.state === "in_progress") {
    return { label: m.goalLinkedStatusInProgress, tone: "info" as PillTone };
  }
  return { label: m.goalLinkedStatusOpen, tone: "neutral" as PillTone };
}

function healthBadgeTone(health: PersonalGoalHealth | undefined): PillTone {
  switch (health) {
    case "on_track":
    case "achieved":
      return "success";
    case "drifting":
      return "warning";
    case "waiting_on_you":
      return "danger";
    case "paused":
    default:
      return "neutral";
  }
}

function healthMessage(health: PersonalGoalHealth | undefined) {
  switch (health) {
    case "on_track":
      return m.goalHealthOnTrack;
    case "drifting":
      return m.goalHealthDrifting;
    case "waiting_on_you":
      return m.goalHealthWaiting;
    case "achieved":
      return m.goalHealthAchieved;
    case "paused":
      return m.goalHealthPaused;
    default:
      return m.goalHealthOnTrack;
  }
}

function cadenceMessage(cadence: PersonalGoalCadence | undefined) {
  switch (cadence) {
    case "daily":
      return m.goalCadenceDaily;
    case "weekly":
      return m.goalCadenceWeekly;
    case "on_change":
      return m.goalCadenceOnChange;
    case "manual":
      return m.goalCadenceManual;
    default:
      return m.goalCadenceWeekly;
  }
}

function checkpointKindMessage(
  kind: PersonalGoalCheckpoint["kind"] | undefined,
) {
  switch (kind) {
    case "manual":
      return m.checkpointKindManual;
    case "work_item":
      return m.checkpointKindWorkItem;
    case "local_evidence":
      return m.checkpointKindEvidence;
    default:
      return m.checkpointKindManual;
  }
}

interface GoalStatusBucketStats {
  readonly count: number;
  readonly lockedContracts: number;
  readonly totalCheckpoints: number;
  readonly verifiedCheckpoints: number;
}

type GoalBucketsByStatus = Record<PersonalGoalStatus, GoalStatusBucketStats>;

interface GoalSummaryValues {
  readonly achieved: number;
  readonly active: number;
  readonly locked_contracts: number;
  readonly total_checkpoints: number;
  readonly verified_checkpoints: number;
}

interface GoalSummaryBaselineState {
  readonly buckets: GoalBucketsByStatus;
  readonly tenantId: string;
}

const EMPTY_GOAL_BUCKET: GoalStatusBucketStats = {
  count: 0,
  lockedContracts: 0,
  totalCheckpoints: 0,
  verifiedCheckpoints: 0,
};

function createEmptyGoalBuckets(): GoalBucketsByStatus {
  return {
    achieved: EMPTY_GOAL_BUCKET,
    active: EMPTY_GOAL_BUCKET,
    archived: EMPTY_GOAL_BUCKET,
    paused: EMPTY_GOAL_BUCKET,
  };
}

function safeNonNegativeCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function normalizeGoalSummary(
  raw: Partial<GoalSummaryValues> | null | undefined,
): GoalSummaryValues {
  return {
    achieved: safeNonNegativeCount(raw?.achieved),
    active: safeNonNegativeCount(raw?.active),
    locked_contracts: safeNonNegativeCount(raw?.locked_contracts),
    total_checkpoints: safeNonNegativeCount(raw?.total_checkpoints),
    verified_checkpoints: safeNonNegativeCount(raw?.verified_checkpoints),
  };
}

function hasPositiveGoalSummary(summary: GoalSummaryValues): boolean {
  return (
    summary.active > 0 ||
    summary.achieved > 0 ||
    summary.locked_contracts > 0 ||
    summary.total_checkpoints > 0 ||
    summary.verified_checkpoints > 0
  );
}

function goalBucketEqual(
  a: GoalStatusBucketStats,
  b: GoalStatusBucketStats,
): boolean {
  return (
    a.count === b.count &&
    a.lockedContracts === b.lockedContracts &&
    a.totalCheckpoints === b.totalCheckpoints &&
    a.verifiedCheckpoints === b.verifiedCheckpoints
  );
}

function goalBucketsEqual(
  a: GoalBucketsByStatus,
  b: GoalBucketsByStatus,
): boolean {
  return (
    goalBucketEqual(a.active, b.active) &&
    goalBucketEqual(a.achieved, b.achieved) &&
    goalBucketEqual(a.paused, b.paused) &&
    goalBucketEqual(a.archived, b.archived)
  );
}

function goalStatusKey(
  status: PersonalGoal["status"] | undefined,
): PersonalGoalStatus {
  switch (status) {
    case "achieved":
    case "paused":
    case "archived":
      return status;
    case "active":
    default:
      return "active";
  }
}

function buildGoalBuckets(items: readonly PersonalGoal[]): GoalBucketsByStatus {
  const mutable: Record<
    PersonalGoalStatus,
    {
      count: number;
      lockedContracts: number;
      totalCheckpoints: number;
      verifiedCheckpoints: number;
    }
  > = {
    achieved: {
      count: 0,
      lockedContracts: 0,
      totalCheckpoints: 0,
      verifiedCheckpoints: 0,
    },
    active: {
      count: 0,
      lockedContracts: 0,
      totalCheckpoints: 0,
      verifiedCheckpoints: 0,
    },
    archived: {
      count: 0,
      lockedContracts: 0,
      totalCheckpoints: 0,
      verifiedCheckpoints: 0,
    },
    paused: {
      count: 0,
      lockedContracts: 0,
      totalCheckpoints: 0,
      verifiedCheckpoints: 0,
    },
  };
  for (const goal of items) {
    const bucket = mutable[goalStatusKey(goal.status)];
    bucket.count += 1;
    if (goal.contract_locked) bucket.lockedContracts += 1;
    const checkpoints = safeList(goal.checkpoints);
    bucket.totalCheckpoints += checkpoints.length;
    bucket.verifiedCheckpoints += checkpoints.filter(
      (cp) => cp.verified,
    ).length;
  }
  return mutable;
}

function mergeFilteredGoalBuckets(
  baseline: GoalBucketsByStatus,
  statusFilter: GoalStatusFilter,
  derived: GoalBucketsByStatus,
): GoalBucketsByStatus {
  if (statusFilter === "all") {
    return derived;
  }
  const pickBucket = (status: PersonalGoalStatus): GoalStatusBucketStats => {
    if (statusFilter === status) {
      return derived[status];
    }
    return derived[status].count > baseline[status].count
      ? derived[status]
      : baseline[status];
  };
  return {
    achieved: pickBucket("achieved"),
    active: pickBucket("active"),
    archived: pickBucket("archived"),
    paused: pickBucket("paused"),
  };
}

function summarizeGoalBuckets(buckets: GoalBucketsByStatus): GoalSummaryValues {
  return {
    achieved: buckets.achieved.count,
    active: buckets.active.count,
    locked_contracts:
      buckets.active.lockedContracts +
      buckets.achieved.lockedContracts +
      buckets.paused.lockedContracts +
      buckets.archived.lockedContracts,
    total_checkpoints:
      buckets.active.totalCheckpoints +
      buckets.achieved.totalCheckpoints +
      buckets.paused.totalCheckpoints +
      buckets.archived.totalCheckpoints,
    verified_checkpoints:
      buckets.active.verifiedCheckpoints +
      buckets.achieved.verifiedCheckpoints +
      buckets.paused.verifiedCheckpoints +
      buckets.archived.verifiedCheckpoints,
  };
}

export function GoalsPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <GoalsPageContent key={tenantId} tenantId={tenantId} />;
}

function GoalsPageContent({ tenantId }: { readonly tenantId: string }) {
  const { t } = useTranslation();
  const activeScopeRef = useRef(tenantId);
  const scopeSeqRef = useRef(0);
  useEffect(() => {
    activeScopeRef.current = tenantId;
    scopeSeqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
    };
  }, [tenantId]);
  const [searchParams, setSearchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState<GoalStatusFilter>("active");
  const [createOpen, setCreateOpen] = useState(false);
  const [deletingGoal, setDeletingGoal] = useState<PersonalGoal | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [initialTemplateIdx, setInitialTemplateIdx] = useState<number | null>(
    null,
  );
  const [initialRecommendation, setInitialRecommendation] =
    useState<PersonalGoalRecommendation | null>(null);
  const [banner, setBanner] = useState<{
    text: string;
    isError?: boolean;
    linkTo?: string;
    linkLabel?: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);

  const [fallbackBaseline, setFallbackBaseline] =
    useState<GoalSummaryBaselineState | null>(null);

  const goalsQuery = usePersonalGoals(tenantId, statusFilter);
  const createGoal = useCreatePersonalGoal(tenantId);
  const promoteIdea = usePromoteIdeaToGoal(tenantId);
  const updateGoal = useUpdatePersonalGoal(tenantId);
  const deleteGoal = useDeletePersonalGoal(tenantId);
  const spawnWorkItem = useSpawnGoalWorkItem(tenantId);
  const sendToAnotherMe = useSendToAnotherMe(tenantId);

  const activeResponse = goalsQuery.isPlaceholderData
    ? undefined
    : goalsQuery.data;
  const activeGoals = useMemo(
    () => safeList(activeResponse?.items),
    [activeResponse?.items],
  );
  const goals = useMemo(
    () => safeList(goalsQuery.data?.items),
    [goalsQuery.data?.items],
  );
  const recommendations = useMemo(
    () => safeList(goalsQuery.data?.recommendations),
    [goalsQuery.data?.recommendations],
  );
  const serverSummary = useMemo(
    () => normalizeGoalSummary(activeResponse?.summary),
    [activeResponse?.summary],
  );
  const hasServerSummary =
    Boolean(activeResponse) && hasPositiveGoalSummary(serverSummary);
  const scopedFallback =
    fallbackBaseline?.tenantId === tenantId ? fallbackBaseline : null;
  const shouldFetchAllBaseline =
    statusFilter !== "all" && Boolean(activeResponse) && !hasServerSummary;
  const allGoalsFallbackQuery = usePersonalGoals(tenantId, "all", {
    enabled: shouldFetchAllBaseline,
  });
  const allFallbackResponse = allGoalsFallbackQuery.isPlaceholderData
    ? undefined
    : allGoalsFallbackQuery.data;
  const activeUpdatedAt = goalsQuery.isPlaceholderData
    ? 0
    : goalsQuery.dataUpdatedAt;
  const allFallbackUpdatedAt = allGoalsFallbackQuery.isPlaceholderData
    ? 0
    : allGoalsFallbackQuery.dataUpdatedAt;

  useEffect(() => {
    if (!allFallbackResponse) return;
    const nextBuckets = buildGoalBuckets(safeList(allFallbackResponse.items));
    const hasPositiveAll = hasPositiveGoalSummary(
      summarizeGoalBuckets(nextBuckets),
    );
    setFallbackBaseline((prev) => {
      if (!hasPositiveAll) {
        return prev?.tenantId === tenantId ? null : prev;
      }
      if (
        prev &&
        prev.tenantId === tenantId &&
        goalBucketsEqual(prev.buckets, nextBuckets)
      ) {
        return prev;
      }
      return {
        buckets: nextBuckets,
        tenantId,
      };
    });
  }, [allFallbackResponse, allFallbackUpdatedAt, tenantId]);

  useEffect(() => {
    if (!activeResponse) return;
    if (hasServerSummary) {
      setFallbackBaseline((prev) =>
        prev?.tenantId === tenantId ? null : prev,
      );
      return;
    }
    if (statusFilter !== "all" && allFallbackUpdatedAt > activeUpdatedAt) {
      return;
    }
    const derived = buildGoalBuckets(activeGoals);
    setFallbackBaseline((prev) => {
      const base =
        prev?.tenantId === tenantId ? prev.buckets : createEmptyGoalBuckets();
      const nextBuckets = mergeFilteredGoalBuckets(base, statusFilter, derived);
      if (!hasPositiveGoalSummary(summarizeGoalBuckets(nextBuckets))) {
        return prev?.tenantId === tenantId ? null : prev;
      }
      if (
        prev &&
        prev.tenantId === tenantId &&
        goalBucketsEqual(prev.buckets, nextBuckets)
      ) {
        return prev;
      }
      return {
        buckets: nextBuckets,
        tenantId,
      };
    });
  }, [
    activeGoals,
    activeResponse,
    activeUpdatedAt,
    allFallbackUpdatedAt,
    hasServerSummary,
    statusFilter,
    tenantId,
  ]);

  const lastActiveSyncRef = useRef<{
    readonly allUpdatedAt: number;
    readonly fetchStatus: typeof goalsQuery.fetchStatus;
    readonly statusFilter: GoalStatusFilter;
    readonly tenantId: string;
    readonly updatedAt: number;
  } | null>(null);
  const refetchAllFallback = allGoalsFallbackQuery.refetch;
  const allFallbackFetchStatus = allGoalsFallbackQuery.fetchStatus;
  useEffect(() => {
    const prev = lastActiveSyncRef.current;
    const finishedSameTabRefetch =
      prev !== null &&
      prev.tenantId === tenantId &&
      prev.statusFilter === statusFilter &&
      ((prev.fetchStatus === "fetching" && goalsQuery.fetchStatus === "idle") ||
        activeUpdatedAt > prev.updatedAt);
    lastActiveSyncRef.current = {
      allUpdatedAt: allFallbackUpdatedAt,
      fetchStatus: goalsQuery.fetchStatus,
      statusFilter,
      tenantId,
      updatedAt: activeUpdatedAt,
    };
    if (
      finishedSameTabRefetch &&
      Boolean(activeResponse) &&
      !hasServerSummary &&
      statusFilter !== "all" &&
      allFallbackUpdatedAt > 0 &&
      allFallbackUpdatedAt <= (prev?.allUpdatedAt ?? 0) &&
      allFallbackFetchStatus === "idle"
    ) {
      void refetchAllFallback({ cancelRefetch: false });
    }
  }, [
    activeResponse,
    activeUpdatedAt,
    allFallbackFetchStatus,
    allFallbackUpdatedAt,
    goalsQuery.fetchStatus,
    hasServerSummary,
    refetchAllFallback,
    statusFilter,
    tenantId,
  ]);

  async function handleRefreshGoals() {
    const result = await goalsQuery.refetch();
    if (
      statusFilter !== "all" &&
      !hasPositiveGoalSummary(normalizeGoalSummary(result.data?.summary))
    ) {
      await refetchAllFallback({ cancelRefetch: false });
    }
  }

  const summary = useMemo(() => {
    if (hasServerSummary) {
      return serverSummary;
    }
    const base = scopedFallback?.buckets ?? createEmptyGoalBuckets();
    if (!activeResponse) {
      return scopedFallback
        ? summarizeGoalBuckets(base)
        : normalizeGoalSummary(goalsQuery.data?.summary);
    }
    if (statusFilter === "all") {
      return summarizeGoalBuckets(buildGoalBuckets(activeGoals));
    }
    if (allFallbackUpdatedAt > activeUpdatedAt) {
      return summarizeGoalBuckets(base);
    }
    const derived = buildGoalBuckets(activeGoals);
    return summarizeGoalBuckets(
      mergeFilteredGoalBuckets(base, statusFilter, derived),
    );
  }, [
    activeGoals,
    activeResponse,
    activeUpdatedAt,
    allFallbackUpdatedAt,
    goalsQuery.data?.summary,
    hasServerSummary,
    scopedFallback,
    serverSummary,
    statusFilter,
  ]);

  const requestedGoalId = searchParams.get("goal");
  const autoExpandedForGoalRef = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedGoalId) {
      autoExpandedForGoalRef.current = null;
      return;
    }
    if (
      statusFilter !== "all" &&
      goalsQuery.isSuccess &&
      !goals.some((g) => g.id === requestedGoalId) &&
      autoExpandedForGoalRef.current !== requestedGoalId
    ) {
      autoExpandedForGoalRef.current = requestedGoalId;
      setStatusFilter("all");
    }
  }, [goals, goalsQuery.isSuccess, requestedGoalId, statusFilter]);

  const selectedGoal = useMemo(() => {
    if (requestedGoalId) {
      const match = goals.find((g) => g.id === requestedGoalId);
      if (match) return match;
    }
    return goals[0] ?? null;
  }, [goals, requestedGoalId]);

  const statusTabs: readonly { id: GoalStatusFilter; label: string }[] =
    useMemo(
      () => [
        {
          id: "active",
          label:
            summary.active > 0
              ? `${t(m.goalsTabActive)} (${summary.active})`
              : t(m.goalsTabActive),
        },
        {
          id: "achieved",
          label:
            summary.achieved > 0
              ? `${t(m.goalsTabAchieved)} (${summary.achieved})`
              : t(m.goalsTabAchieved),
        },
        { id: "paused", label: t(m.goalsTabPaused) },
        { id: "archived", label: t(m.goalsTabArchived) },
        { id: "all", label: t(m.goalsTabAll) },
      ],
      [summary.achieved, summary.active, t],
    );

  function selectGoal(goalId: string) {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("goal", goalId);
      return next;
    });
  }

  function handleGoalMutationError(error: unknown) {
    const message =
      error instanceof TeamHubError && error.code === "GOAL_CONTRACT_LOCKED"
        ? t(m.goalContractLockedError)
        : t(m.goalSaveFailed);
    setBanner({ isError: true, text: message });
    showToast({ message, tone: "danger" });
  }

  async function handleConfirmDeleteGoal() {
    if (!deletingGoal) return;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    const targetGoalId = deletingGoal.id;
    setDeleteError(null);
    try {
      await deleteGoal.mutateAsync(targetGoalId);
      if (isScopeStale()) return;
      setDeletingGoal(null);
    } catch {
      if (isScopeStale()) return;
      setDeleteError(t(m.goalDeleteFailed));
    }
  }

  return (
    <main className="workspace-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto bg-app-canvas">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-6 sm:px-8 sm:py-8">
        <PersonalPulseNav active="goals" tenantId={tenantId} />

        {/* Header */}
        <header className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-2xl">
            <h1 className="text-2xl font-medium tracking-tight text-foreground">
              {t(m.goalsTitle)}
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              {t(m.goalsSubtitle)}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              className="rounded-lg"
              loading={
                goalsQuery.isFetching || allGoalsFallbackQuery.isFetching
              }
              onClick={() => void handleRefreshGoals()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {goalsQuery.isFetching ||
              allGoalsFallbackQuery.isFetching ? null : (
                <Icon icon={RefreshIcon} size={13} />
              )}
              {t(m.refresh)}
            </Button>
            <Button
              className="rounded-lg"
              onClick={() => {
                setInitialTemplateIdx(null);
                setInitialRecommendation(null);
                setCreateOpen(true);
              }}
              size="default"
              tone="primary"
              type="button"
            >
              <Icon icon={PlusSignIcon} size={14} />
              {t(m.newGoalButton)}
            </Button>
          </div>
        </header>

        {/* Stationery Summary Ledger */}
        <dl className="grid grid-cols-2 divide-y divide-border/70 border-b border-border pb-2 sm:grid-cols-4 sm:divide-x sm:divide-y-0">
          <SummaryCell
            label={t(m.metricActiveGoals)}
            value={`${summary.active}`}
          />
          <SummaryCell
            label={t(m.metricLockedContracts)}
            value={`${summary.locked_contracts}`}
          />
          <SummaryCell
            label={t(m.metricVerifiedProofs)}
            value={`${summary.verified_checkpoints} / ${summary.total_checkpoints}`}
          />
          <SummaryCell
            label={t(m.goalsTabAchieved)}
            value={`${summary.achieved}`}
          />
        </dl>

        {banner ? (
          <div
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs ${
              banner.isError
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "border-border bg-card text-foreground"
            }`}
            role={banner.isError ? "alert" : "status"}
          >
            <span className="inline-flex items-center gap-1.5">
              <Icon
                icon={banner.isError ? AlertCircleIcon : CheckmarkCircle02Icon}
                size={14}
              />
              {banner.text}
            </span>
            <div className="flex items-center gap-2">
              {banner.actionLabel && banner.onAction ? (
                <button
                  className="inline-flex items-center gap-1 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    banner.onAction?.();
                    setBanner(null);
                  }}
                  type="button"
                >
                  {banner.actionLabel}
                  <Icon icon={ArrowRight01Icon} size={12} />
                </button>
              ) : null}
              {banner.linkTo && banner.linkLabel ? (
                <Link
                  className="inline-flex items-center gap-1 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={banner.linkTo}
                >
                  {banner.linkLabel}
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
              ) : null}
              <button
                aria-label={t(m.close)}
                className="inline-flex size-6 items-center justify-center rounded-md text-current opacity-70 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-voice-close
                onClick={() => setBanner(null)}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={13} />
              </button>
            </div>
          </div>
        ) : null}

        <div style={MONOCHROME_TAB_INDICATOR_STYLE}>
          <UnderlineTabs
            items={statusTabs}
            label={t(m.goalsTitle)}
            onChange={setStatusFilter}
            value={statusFilter}
          />
        </div>

        {/* Master-Detail Command Deck */}
        {goalsQuery.isError ? (
          <div
            className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5"
            role="alert"
          >
            <p className="text-sm text-destructive">{t(m.loadFailed)}</p>
            <Button
              className="rounded-lg"
              onClick={() => void handleRefreshGoals()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.retry)}
            </Button>
          </div>
        ) : goalsQuery.isPending && !goalsQuery.data ? (
          <div className="grid gap-5 lg:grid-cols-[360px_minmax(0,1fr)]">
            <Skeleton className="h-72 rounded-xl" />
            <Skeleton className="h-96 rounded-xl" />
          </div>
        ) : goals.length > 0 && selectedGoal ? (
          <div className="grid items-start gap-5 lg:grid-cols-[minmax(300px,360px)_minmax(0,1fr)]">
            {/* Left Goal Brief List */}
            <div className="flex flex-col gap-2.5">
              {goals.map((goal) => {
                const active = goal.id === selectedGoal.id;
                const checkpoints = safeList(goal.checkpoints);
                const verifiedCount = checkpoints.filter(
                  (c) => c.verified,
                ).length;
                return (
                  <button
                    aria-current={active ? "true" : undefined}
                    className={`flex w-full flex-col gap-3 rounded-xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      active
                        ? "border-foreground bg-card shadow-xs"
                        : "border-border bg-card/75 hover:border-border-hover hover:bg-card"
                    }`}
                    key={goal.id}
                    onClick={() => selectGoal(goal.id)}
                    type="button"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <StatusPill tone={healthBadgeTone(goal.health)}>
                        {t(healthMessage(goal.health))}
                      </StatusPill>
                      {goal.contract_locked ? (
                        <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground">
                          <Icon icon={LockIcon} size={11} />
                          {t(m.contractRevisionShort, {
                            revision: goal.contract_revision,
                          })}
                        </span>
                      ) : (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {t(m.contractRevisionShort, {
                            revision: goal.contract_revision,
                          })}
                        </span>
                      )}
                    </div>

                    <div>
                      <h2 className="text-[15px] font-medium leading-snug text-foreground">
                        {goal.title}
                      </h2>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t(cadenceMessage(goal.cadence))}
                        {goal.target_date
                          ? ` · ${t(m.goalTargetDateLabel, { date: goal.target_date })}`
                          : ""}
                      </p>
                    </div>

                    <GoalProgressBar
                      progressPercent={goal.progress_percent}
                      totalCheckpoints={checkpoints.length}
                      verifiedCount={verifiedCount}
                    />
                  </button>
                );
              })}
            </div>

            {/* Right Command Deck Inspector */}
            <GoalInspectorPanel
              goal={selectedGoal}
              isDeleting={deleteGoal.isPending}
              isSaving={updateGoal.isPending}
              isSpawning={spawnWorkItem.isPending}
              isSteering={sendToAnotherMe.isPending}
              key={`${tenantId}\0${selectedGoal.id}`}
              onRequestDelete={() => {
                setDeleteError(null);
                setDeletingGoal(selectedGoal);
              }}
              onSpawnWorkItem={async (title, description, checkpointId) => {
                const reqScope = tenantId;
                const scopeSeq = scopeSeqRef.current;
                const isScopeStale = () =>
                  activeScopeRef.current !== reqScope ||
                  scopeSeqRef.current !== scopeSeq;
                setBanner(null);
                try {
                  const res = await spawnWorkItem.mutateAsync({
                    checkpointId,
                    description,
                    goalId: selectedGoal.id,
                    goalTitle: selectedGoal.title,
                    title,
                  });
                  if (isScopeStale()) return;
                  setBanner({
                    linkLabel: t(m.checkpointOpenWorkItem),
                    linkTo: `/t/${encodeURIComponent(reqScope)}/dashboard/${encodeURIComponent(res.workItem.id)}`,
                    text: t(m.goalSpawnSuccess),
                  });
                } catch (err) {
                  if (isScopeStale()) return;
                  handleGoalMutationError(err);
                }
              }}
              onSteer={async (directive) => {
                const reqScope = tenantId;
                const scopeSeq = scopeSeqRef.current;
                const isScopeStale = () =>
                  activeScopeRef.current !== reqScope ||
                  scopeSeqRef.current !== scopeSeq;
                const targetGoalId = selectedGoal.id;
                setBanner(null);
                const prompt = [
                  t(m.goalSteerPromptHeader, {
                    revision: selectedGoal.contract_revision,
                    title: selectedGoal.title,
                  }),
                  selectedGoal.outcome
                    ? t(m.goalSteerPromptOutcome, {
                        outcome: selectedGoal.outcome,
                      })
                    : "",
                  selectedGoal.boundaries?.write_policy
                    ? t(m.goalSteerPromptWritePolicy, {
                        policy: selectedGoal.boundaries.write_policy,
                      })
                    : "",
                  selectedGoal.boundaries?.budget_cap
                    ? t(m.goalSteerPromptBudgetCap, {
                        cap: selectedGoal.boundaries.budget_cap,
                      })
                    : "",
                  selectedGoal.boundaries?.quiet_hours
                    ? t(m.goalSteerPromptQuietHours, {
                        hours: selectedGoal.boundaries.quiet_hours,
                      })
                    : "",
                  selectedGoal.boundaries?.notes
                    ? t(m.goalSteerPromptNotes, {
                        notes: selectedGoal.boundaries.notes,
                      })
                    : "",
                  t(m.goalSteerPromptDirective, { directive }),
                ]
                  .filter(Boolean)
                  .join("\n");
                let roomId: string;
                try {
                  ({ roomId } = await sendToAnotherMe.mutateAsync(prompt));
                } catch {
                  if (isScopeStale()) return false;
                  const message = t(m.anotherMeUnavailable);
                  setBanner({ isError: true, text: message });
                  showToast({ message, tone: "danger" });
                  return false;
                }
                if (isScopeStale()) return false;
                try {
                  await updateGoal.mutateAsync({
                    body: { record_checkin: true },
                    goalId: targetGoalId,
                  });
                } catch {
                  // Steering directive was already delivered to Another Me.
                }
                if (isScopeStale()) return false;
                setBanner({
                  linkLabel: t(m.openAnotherMeChat),
                  linkTo: `/t/${encodeURIComponent(reqScope)}/rooms/${encodeURIComponent(roomId)}/chat`,
                  text: t(m.goalSteerSent),
                });
                return true;
              }}
              onUpdate={async (body) => {
                const reqScope = tenantId;
                const scopeSeq = scopeSeqRef.current;
                const isScopeStale = () =>
                  activeScopeRef.current !== reqScope ||
                  scopeSeqRef.current !== scopeSeq;
                setBanner(null);
                const previousStatus = selectedGoal.status;
                try {
                  const updated = await updateGoal.mutateAsync({
                    body,
                    goalId: selectedGoal.id,
                  });
                  if (isScopeStale()) return false;
                  if (
                    previousStatus === "active" &&
                    updated.status === "achieved" &&
                    body.checkpoint_verification?.verified &&
                    statusFilter === "active"
                  ) {
                    setBanner({
                      actionLabel: t(m.goalViewAchievedTab),
                      onAction: () => {
                        setStatusFilter("achieved");
                        selectGoal(updated.id);
                      },
                      text: t(m.goalAutoAchievedBanner, {
                        title: updated.title,
                      }),
                    });
                  } else if (body.record_checkin) {
                    setBanner({ text: t(m.goalCheckinRecorded) });
                  }
                  return true;
                } catch (err) {
                  if (isScopeStale()) return false;
                  handleGoalMutationError(err);
                  return false;
                }
              }}
              tenantId={tenantId}
            />
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-muted/25 px-6 py-5">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t(m.goalsEmptyTitle)}
                </p>
                <p className="mt-1 max-w-xl text-sm leading-relaxed text-muted-foreground">
                  {t(m.goalsEmptyBody)}
                </p>
              </div>
              <Button
                onClick={() => {
                  setInitialTemplateIdx(null);
                  setInitialRecommendation(null);
                  setCreateOpen(true);
                }}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={PlusSignIcon} size={13} />
                {t(m.newGoalButton)}
              </Button>
            </div>

            {recommendations.length > 0 ? (
              <GoalRecommendationsSection
                onAdopt={(rec) => {
                  setInitialTemplateIdx(null);
                  setInitialRecommendation(rec);
                  setCreateOpen(true);
                }}
                recommendations={recommendations}
              />
            ) : null}

            <section className="flex flex-col gap-3">
              <h2 className="text-xs font-medium text-muted-foreground">
                {t(m.goalModalTemplatesLabel)}
              </h2>
              <div className="grid gap-3 md:grid-cols-3">
                {[
                  {
                    index: 0,
                    outcome: t(m.templateResearchOutcome),
                    title: t(m.templateResearchTitle),
                  },
                  {
                    index: 1,
                    outcome: t(m.templateFollowupOutcome),
                    title: t(m.templateFollowupTitle),
                  },
                  {
                    index: 2,
                    outcome: t(m.templateDeepWorkOutcome),
                    title: t(m.templateDeepWorkTitle),
                  },
                ].map((tpl) => (
                  <button
                    className="group flex flex-col items-start justify-between gap-3 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-border-hover hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    key={tpl.index}
                    onClick={() => {
                      setInitialRecommendation(null);
                      setInitialTemplateIdx(tpl.index);
                      setCreateOpen(true);
                    }}
                    type="button"
                  >
                    <div>
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        0{tpl.index + 1}
                      </span>
                      <p className="mt-1 text-sm font-medium leading-snug text-foreground">
                        {tpl.title}
                      </p>
                      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                        {tpl.outcome}
                      </p>
                    </div>
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors group-hover:text-foreground">
                      {t(m.useTemplateButton)}
                      <Icon icon={ArrowRight01Icon} size={12} />
                    </span>
                  </button>
                ))}
              </div>
            </section>
          </div>
        )}

        {goals.length > 0 && recommendations.length > 0 ? (
          <GoalRecommendationsSection
            onAdopt={(rec) => {
              setInitialTemplateIdx(null);
              setInitialRecommendation(rec);
              setCreateOpen(true);
            }}
            recommendations={recommendations}
          />
        ) : null}
      </div>

      {createOpen ? (
        <CreateGoalModal
          initialRecommendation={initialRecommendation}
          initialTemplateIdx={initialTemplateIdx}
          isSubmitting={createGoal.isPending || promoteIdea.isPending}
          key={`${tenantId}\0${initialRecommendation?.source_key ?? ""}\0${initialTemplateIdx ?? ""}`}
          onClose={() => {
            setCreateOpen(false);
            setInitialRecommendation(null);
          }}
          onSubmit={async (body) => {
            const reqScope = tenantId;
            const scopeSeq = scopeSeqRef.current;
            const sourceIdeaId = initialRecommendation?.source_idea_id;
            const isScopeStale = () =>
              activeScopeRef.current !== reqScope ||
              scopeSeqRef.current !== scopeSeq;
            setBanner(null);
            try {
              const created = sourceIdeaId
                ? (
                    await promoteIdea.mutateAsync({
                      body,
                      ideaId: sourceIdeaId,
                    })
                  ).goal
                : await createGoal.mutateAsync(body);
              if (isScopeStale()) return;
              setCreateOpen(false);
              setInitialRecommendation(null);
              setStatusFilter("active");
              selectGoal(created.id);
            } catch (err) {
              if (isScopeStale()) return;
              handleGoalMutationError(err);
            }
          }}
        />
      ) : null}

      {deletingGoal ? (
        <ConfirmDialog
          confirmLabel={t(m.goalDeleteConfirm)}
          confirmTone="danger"
          description={t(m.goalDeleteDescription, {
            title: deletingGoal.title,
          })}
          error={deleteError}
          onCancel={() => {
            setDeletingGoal(null);
            setDeleteError(null);
          }}
          onConfirm={() => void handleConfirmDeleteGoal()}
          pending={deleteGoal.isPending}
          title={t(m.goalDeleteConfirm)}
        />
      ) : null}
    </main>
  );
}

function GoalInspectorPanel({
  goal,
  isDeleting,
  isSaving,
  isSpawning,
  isSteering,
  onRequestDelete,
  onSpawnWorkItem,
  onSteer,
  onUpdate,
  tenantId,
}: {
  readonly goal: PersonalGoal;
  readonly isDeleting: boolean;
  readonly isSaving: boolean;
  readonly isSpawning: boolean;
  readonly isSteering: boolean;
  readonly onRequestDelete: () => void;
  readonly onSpawnWorkItem: (
    title: string,
    description: string,
    checkpointId?: string,
  ) => Promise<void>;
  readonly onSteer: (directive: string) => Promise<boolean>;
  readonly onUpdate: (
    body: Parameters<
      ReturnType<typeof useUpdatePersonalGoal>["mutateAsync"]
    >[0]["body"],
  ) => Promise<boolean>;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const goalScopeKey = `${tenantId}\0${goal.id}`;
  const activeGoalScopeRef = useRef(goalScopeKey);
  const goalSeqRef = useRef(0);
  useEffect(() => {
    activeGoalScopeRef.current = goalScopeKey;
    goalSeqRef.current += 1;
    return () => {
      activeGoalScopeRef.current = "";
      goalSeqRef.current += 1;
    };
  }, [goalScopeKey]);
  const [verifyingCpId, setVerifyingCpId] = useState<string | null>(null);
  const [evidenceInput, setEvidenceInput] = useState("");
  const [newCheckpointTitle, setNewCheckpointTitle] = useState("");
  const [newCheckpointKind, setNewCheckpointKind] =
    useState<PersonalGoalCheckpoint["kind"]>("local_evidence");
  const [steerInput, setSteerInput] = useState("");
  const checkpoints = useMemo(
    () => safeList(goal.checkpoints),
    [goal.checkpoints],
  );
  const boundaries = goal.boundaries ?? {};
  const [editingBrief, setEditingBrief] = useState(false);
  const [editTitle, setEditTitle] = useState(safeText(goal.title));
  const [editOutcome, setEditOutcome] = useState(safeText(goal.outcome));
  const [editCadence, setEditCadence] = useState<PersonalGoalCadence>(
    goal.cadence ?? "weekly",
  );
  const [editTargetDate, setEditTargetDate] = useState(
    safeText(goal.target_date),
  );
  const [editWritePolicy, setEditWritePolicy] = useState(
    safeText(boundaries.write_policy),
  );
  const [editBudgetCap, setEditBudgetCap] = useState(
    safeText(boundaries.budget_cap),
  );
  const [editQuietHours, setEditQuietHours] = useState(
    safeText(boundaries.quiet_hours),
  );
  const [editNotes, setEditNotes] = useState(safeText(boundaries.notes));
  const isMutating = isSaving || isDeleting;
  const reasonMsg = healthReasonMessage(goal.health_reason);

  const linkedSummaries = useMemo(
    () => safeList(goal.linked_work_items),
    [goal.linked_work_items],
  );
  const linkedById = useMemo(
    () => new Map(linkedSummaries.map((wi) => [wi.id, wi])),
    [linkedSummaries],
  );
  const fallbackLinkedIds = useMemo(
    () =>
      safeList(goal.linked_work_item_ids).filter(
        (id): id is string => typeof id === "string" && !linkedById.has(id),
      ),
    [goal.linked_work_item_ids, linkedById],
  );

  function openBriefEditor() {
    setEditTitle(safeText(goal.title));
    setEditOutcome(safeText(goal.outcome));
    setEditCadence(goal.cadence ?? "weekly");
    setEditTargetDate(safeText(goal.target_date));
    setEditWritePolicy(safeText(boundaries.write_policy));
    setEditBudgetCap(safeText(boundaries.budget_cap));
    setEditQuietHours(safeText(boundaries.quiet_hours));
    setEditNotes(safeText(boundaries.notes));
    setEditingBrief(true);
  }

  async function handleSaveBrief(event: FormEvent) {
    event.preventDefault();
    const cleanedTitle = editTitle.trim();
    if (!cleanedTitle || goal.contract_locked || isMutating) return;
    const reqScope = goalScopeKey;
    const reqSeq = ++goalSeqRef.current;
    const saved = await onUpdate({
      boundaries: {
        budget_cap: editBudgetCap.trim() || undefined,
        notes: editNotes.trim() || undefined,
        quiet_hours: editQuietHours.trim() || undefined,
        write_policy: editWritePolicy.trim() || undefined,
      },
      cadence: editCadence,
      expected_contract_revision: goal.contract_revision,
      outcome: editOutcome.trim(),
      target_date: editTargetDate.trim(),
      title: cleanedTitle,
    });
    if (
      saved &&
      activeGoalScopeRef.current === reqScope &&
      goalSeqRef.current === reqSeq
    ) {
      setEditingBrief(false);
    }
  }

  function startVerifyCheckpoint(cp: PersonalGoalCheckpoint) {
    setVerifyingCpId(cp.id);
    if (cp.evidence_note) {
      setEvidenceInput(cp.evidence_note);
      return;
    }
    const linked =
      cp.linked_work_item ??
      (cp.work_item_id ? linkedById.get(cp.work_item_id) : undefined);
    if (cp.ready_to_verify && linked) {
      setEvidenceInput(
        t(m.goalCheckpointDefaultEvidence, {
          number: linked.number,
          title: linked.title,
        }),
      );
      return;
    }
    setEvidenceInput("");
  }

  async function handleAddCheckpoint(event: FormEvent) {
    event.preventDefault();
    const cleaned = newCheckpointTitle.trim();
    if (!cleaned || goal.contract_locked || isMutating) return;
    const reqScope = goalScopeKey;
    const reqSeq = ++goalSeqRef.current;
    const saved = await onUpdate({
      checkpoints: [
        ...checkpoints.map((cp) => ({
          evidence_note: cp.evidence_note,
          id: cp.id,
          kind: cp.kind,
          title: cp.title,
          verified: cp.verified,
          work_item_id: cp.work_item_id,
        })),
        { kind: newCheckpointKind, title: cleaned },
      ],
      expected_contract_revision: goal.contract_revision,
    });
    if (
      saved &&
      activeGoalScopeRef.current === reqScope &&
      goalSeqRef.current === reqSeq
    ) {
      setNewCheckpointTitle("");
    }
  }

  async function handleRemoveCheckpoint(checkpointId: string) {
    if (goal.contract_locked || isMutating) return;
    await onUpdate({
      checkpoints: checkpoints
        .filter((cp) => cp.id !== checkpointId)
        .map((cp) => ({
          evidence_note: cp.evidence_note,
          id: cp.id,
          kind: cp.kind,
          title: cp.title,
          verified: cp.verified,
          work_item_id: cp.work_item_id,
        })),
      expected_contract_revision: goal.contract_revision,
    });
  }

  async function handleConfirmVerify(checkpointId: string) {
    const reqScope = goalScopeKey;
    const reqSeq = ++goalSeqRef.current;
    const saved = await onUpdate({
      checkpoint_verification: {
        checkpoint_id: checkpointId,
        evidence_note: evidenceInput.trim() || undefined,
        verified: true,
      },
    });
    if (
      saved &&
      activeGoalScopeRef.current === reqScope &&
      goalSeqRef.current === reqSeq
    ) {
      setVerifyingCpId(null);
      setEvidenceInput("");
    }
  }

  async function handleSteerSubmit(event: FormEvent) {
    event.preventDefault();
    const text = steerInput.trim();
    if (!text || isSteering || isDeleting) return;
    const reqScope = goalScopeKey;
    const reqSeq = ++goalSeqRef.current;
    const sent = await onSteer(text);
    if (
      sent &&
      activeGoalScopeRef.current === reqScope &&
      goalSeqRef.current === reqSeq
    ) {
      setSteerInput("");
    }
  }

  return (
    <section className="flex min-w-0 flex-col gap-5 rounded-2xl border border-border bg-card p-6 shadow-xs">
      {/* Goal Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={healthBadgeTone(goal.health)}>
              {t(healthMessage(goal.health))}
            </StatusPill>
            <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
              <Icon icon={Calendar03Icon} size={12} />
              {t(cadenceMessage(goal.cadence))}
            </span>
            {goal.target_date ? (
              <span className="text-xs text-muted-foreground">
                {t(m.goalTargetDateLabel, { date: goal.target_date })}
              </span>
            ) : null}
            {goal.source_idea_id ? (
              <Link
                className="inline-flex items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={`/t/${encodeURIComponent(tenantId)}/ideas`}
              >
                <Icon icon={Idea01Icon} size={12} />
                {t(m.goalBornFromIdea)}
              </Link>
            ) : null}
          </div>

          <h2 className="mt-2 text-xl font-medium tracking-tight text-foreground">
            {goal.title}
          </h2>
          {reasonMsg &&
          (goal.health === "waiting_on_you" || goal.health === "drifting") ? (
            <p className="mt-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-foreground/85">
              <Icon icon={AlertCircleIcon} size={13} />
              {t(reasonMsg)}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!goal.contract_locked ? (
            <Button
              className="rounded-lg"
              disabled={isMutating}
              onClick={() => {
                if (editingBrief) {
                  setEditingBrief(false);
                } else {
                  openBriefEditor();
                }
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={PencilEdit01Icon} size={13} />
              {t(m.goalEditBriefButton)}
            </Button>
          ) : null}
          {goal.status === "active" ? (
            <>
              <Button
                className="rounded-lg"
                disabled={isMutating}
                onClick={() => void onUpdate({ status: "paused" })}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.goalStatusPause)}
              </Button>
              <Button
                className="rounded-lg"
                disabled={isMutating}
                onClick={() => void onUpdate({ status: "achieved" })}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={CheckmarkCircle02Icon} size={13} />
                {t(m.goalStatusAchieve)}
              </Button>
            </>
          ) : (
            <Button
              className="rounded-lg"
              disabled={isMutating}
              onClick={() =>
                void onUpdate({ health: "on_track", status: "active" })
              }
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.goalStatusResume)}
            </Button>
          )}
          <button
            aria-label={t(m.goalStatusArchive)}
            className="rounded-lg border border-border p-1.5 text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-voice-risk="never"
            disabled={isMutating}
            onClick={() => void onUpdate({ status: "archived" })}
            title={t(m.goalStatusArchive)}
            type="button"
          >
            <Icon icon={Archive02Icon} size={14} />
          </button>
          <button
            aria-label={t(m.goalDeleteConfirm)}
            className="rounded-lg border border-border p-1.5 text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-voice-risk="never"
            disabled={isMutating}
            onClick={onRequestDelete}
            title={t(m.goalDeleteConfirm)}
            type="button"
          >
            <Icon icon={Delete02Icon} size={14} />
          </button>
        </div>
      </div>

      {/* Outcome Brief / Unlocked Brief Editor */}
      {editingBrief && !goal.contract_locked ? (
        <form
          className="flex flex-col gap-3 rounded-xl border border-border bg-muted/35 p-4"
          onSubmit={(event) => void handleSaveBrief(event)}
        >
          <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
            {t(m.fieldTitleLabel)}
            <input
              className="ui-field-control w-full text-sm text-foreground"
              maxLength={140}
              onChange={(e) => setEditTitle(e.target.value)}
              required
              type="text"
              value={editTitle}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
            {t(m.fieldOutcomeLabel)}
            <textarea
              className="ui-field-control min-h-20 w-full text-sm text-foreground"
              maxLength={800}
              onChange={(e) => setEditOutcome(e.target.value)}
              value={editOutcome}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
              {t(m.fieldCadenceLabel)}
              <Select
                aria-label={t(m.fieldCadenceLabel)}
                className="w-full !border-border bg-card text-xs"
                disabled={isMutating}
                onValueChange={(value) => {
                  if (isPersonalGoalCadence(value)) setEditCadence(value);
                }}
                value={editCadence}
              >
                <SelectItem value="daily">{t(m.goalCadenceDaily)}</SelectItem>
                <SelectItem value="weekly">{t(m.goalCadenceWeekly)}</SelectItem>
                <SelectItem value="on_change">
                  {t(m.goalCadenceOnChange)}
                </SelectItem>
                <SelectItem value="manual">{t(m.goalCadenceManual)}</SelectItem>
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
              {t(m.fieldTargetDateLabel)}
              <input
                className="ui-field-control w-full text-xs text-foreground"
                onChange={(e) => setEditTargetDate(e.target.value)}
                type="date"
                value={editTargetDate}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
              {t(m.fieldQuietHoursLabel)}
              <input
                className="ui-field-control w-full text-xs text-foreground"
                maxLength={80}
                onChange={(e) => setEditQuietHours(e.target.value)}
                type="text"
                value={editQuietHours}
              />
            </label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
              {t(m.fieldWritePolicyLabel)}
              <input
                className="ui-field-control w-full text-xs text-foreground"
                maxLength={120}
                onChange={(e) => setEditWritePolicy(e.target.value)}
                type="text"
                value={editWritePolicy}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
              {t(m.fieldBudgetCapLabel)}
              <input
                className="ui-field-control w-full text-xs text-foreground placeholder:text-app-placeholder"
                maxLength={120}
                onChange={(e) => setEditBudgetCap(e.target.value)}
                placeholder={t(m.fieldBudgetCapPlaceholder)}
                type="text"
                value={editBudgetCap}
              />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
            {t(m.fieldNotesLabel)}
            <textarea
              className="ui-field-control min-h-16 w-full text-xs text-foreground placeholder:text-app-placeholder"
              maxLength={400}
              onChange={(e) => setEditNotes(e.target.value)}
              placeholder={t(m.fieldNotesPlaceholder)}
              value={editNotes}
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button
              className="rounded-lg"
              disabled={isSaving}
              onClick={() => setEditingBrief(false)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.cancel)}
            </Button>
            <Button
              className="rounded-lg"
              disabled={!editTitle.trim() || isDeleting}
              loading={isSaving}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(m.save)}
            </Button>
          </div>
        </form>
      ) : (
        <div className="rounded-xl bg-muted/55 p-4">
          <p className="text-[11px] font-medium tracking-wide text-muted-foreground">
            {t(m.goalOutcomeLabel)}
          </p>
          <p className="mt-1.5 text-sm leading-relaxed text-foreground">
            {goal.outcome || t(m.goalOutcomeEmpty)}
          </p>
        </div>
      )}

      {/* Recommended Next Step Callout */}
      {goal.status === "active" &&
      typeof goal.recommended_next_step === "string" &&
      goal.recommended_next_step.trim() ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-lake-500/25 bg-lake-500/5 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-medium text-muted-foreground">
              {t(m.goalNextStepLabel)}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
              {goal.recommended_next_step}
            </p>
          </div>
          {goal.recommended_next_action === "verify_checkpoint" ? (
            (() => {
              const targetCp =
                checkpoints.find((cp) => !cp.verified && cp.ready_to_verify) ??
                checkpoints.find((cp) => !cp.verified);
              if (!targetCp) return null;
              return (
                <Button
                  className="shrink-0 rounded-lg"
                  disabled={isMutating}
                  onClick={() => startVerifyCheckpoint(targetCp)}
                  size="compact"
                  tone="primary"
                  type="button"
                >
                  <Icon icon={Tick02Icon} size={13} />
                  {t(m.goalNextStepActionVerify)}
                </Button>
              );
            })()
          ) : goal.recommended_next_action === "spawn_task" ? (
            (() => {
              const targetCp = checkpoints.find(
                (cp) => !cp.verified && !cp.work_item_id,
              );
              return (
                <Button
                  className="shrink-0 rounded-lg"
                  disabled={isDeleting}
                  loading={isSpawning}
                  onClick={() =>
                    void onSpawnWorkItem(
                      targetCp
                        ? targetCp.title
                        : t(m.goalSpawnWorkTitle, { title: goal.title }),
                      goal.outcome || goal.title,
                      targetCp?.id,
                    )
                  }
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {isSpawning ? null : <Icon icon={TaskAdd01Icon} size={13} />}
                  {t(m.goalNextStepActionSpawn)}
                </Button>
              );
            })()
          ) : goal.recommended_next_action === "lock_contract" &&
            !goal.contract_locked ? (
            <Button
              className="shrink-0 rounded-lg"
              disabled={isMutating}
              onClick={() =>
                void onUpdate({
                  contract_locked: true,
                  expected_contract_revision: goal.contract_revision,
                })
              }
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={LockIcon} size={13} />
              {t(m.goalNextStepActionLock)}
            </Button>
          ) : goal.recommended_next_action === "mark_achieved" ? (
            <Button
              className="shrink-0 rounded-lg"
              disabled={isMutating}
              onClick={() => void onUpdate({ status: "achieved" })}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={CheckmarkCircle02Icon} size={13} />
              {t(m.goalNextStepActionAchieve)}
            </Button>
          ) : goal.recommended_next_action === "approve_task" ||
            goal.recommended_next_action === "review_failed_task" ||
            goal.recommended_next_action === "unblock_task" ? (
            <Link
              className={buttonClassName({
                className: "shrink-0 rounded-lg",
                size: "compact",
                tone: "secondary",
              })}
              to={`/t/${encodeURIComponent(tenantId)}/dashboard?goal=${encodeURIComponent(goal.id)}`}
            >
              {t(m.goalNextStepActionOpenTasks)}
              <Icon icon={ArrowRight01Icon} size={12} />
            </Link>
          ) : goal.recommended_next_action === "checkin" ? (
            <Button
              className="shrink-0 rounded-lg"
              disabled={isMutating}
              onClick={() => void onUpdate({ record_checkin: true })}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={CheckmarkCircle02Icon} size={13} />
              {t(m.goalNextStepActionCheckin)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Acceptance Criteria Panel */}
      <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <span
              className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ${
                goal.contract_locked
                  ? "bg-foreground text-background"
                  : "bg-muted text-foreground"
              }`}
            >
              <Icon
                icon={goal.contract_locked ? ShieldCheckIcon : Shield01Icon}
                size={16}
              />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">
                  {t(m.contractLockTitle)}
                </h3>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {t(
                    goal.contract_locked
                      ? m.contractLockedBadge
                      : m.contractDraftBadge,
                    { revision: goal.contract_revision },
                  )}
                </span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {t(
                  goal.contract_locked
                    ? m.contractLockedExplainer
                    : m.contractDraftExplainer,
                )}
              </p>
            </div>
          </div>

          <Button
            className="shrink-0 rounded-lg"
            disabled={isMutating}
            onClick={() =>
              void onUpdate({
                contract_locked: !goal.contract_locked,
                expected_contract_revision: goal.contract_revision,
              })
            }
            size="compact"
            tone={goal.contract_locked ? "secondary" : "primary"}
            type="button"
          >
            <Icon icon={LockIcon} size={13} />
            {t(
              goal.contract_locked
                ? m.unlockContractButton
                : m.lockContractButton,
            )}
          </Button>
        </div>

        {/* Checkpoints List */}
        <div className="mt-1 flex flex-col gap-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              {t(m.goalCheckpointsTitle)}
            </span>
            <span className="tabular-nums">
              {t(m.goalCheckpointCount, {
                total: checkpoints.length,
                verified: checkpoints.filter((cp) => cp.verified).length,
              })}
            </span>
          </div>

          <ul className="flex flex-col divide-y divide-border/70 rounded-xl border border-border/80 bg-app-surface">
            {checkpoints.map((cp) => {
              const isVerifying = verifyingCpId === cp.id;
              const linkedWi =
                cp.linked_work_item ??
                (cp.work_item_id ? linkedById.get(cp.work_item_id) : undefined);
              const linkedStatus = linkedWi
                ? linkedWorkItemStatusBadge(linkedWi)
                : null;
              return (
                <li
                  className={`flex flex-col gap-2 p-3 ${
                    cp.ready_to_verify && !cp.verified ? "bg-muted/35" : ""
                  }`}
                  key={cp.id}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <button
                        aria-label={
                          compactAriaTarget(cp.title)
                            ? t(
                                cp.verified
                                  ? uxa.unverifyCheckpointTarget
                                  : uxa.verifyCheckpointTarget,
                                { title: compactAriaTarget(cp.title) },
                              )
                            : cp.verified
                              ? t(m.checkpointUnverify)
                              : t(m.checkpointVerify)
                        }
                        className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                          cp.verified
                            ? "border-foreground bg-foreground text-background"
                            : "border-border-hover bg-card text-transparent hover:border-foreground"
                        }`}
                        disabled={isMutating}
                        onClick={() => {
                          if (cp.verified) {
                            void onUpdate({
                              checkpoint_verification: {
                                checkpoint_id: cp.id,
                                verified: false,
                              },
                            });
                          } else {
                            startVerifyCheckpoint(cp);
                          }
                        }}
                        type="button"
                      >
                        <Icon icon={Tick02Icon} size={12} />
                      </button>

                      <div className="min-w-0 flex-1">
                        <p
                          className={`text-sm leading-snug ${
                            cp.verified
                              ? "text-muted-foreground line-through"
                              : "text-foreground"
                          }`}
                        >
                          {cp.title}
                        </p>
                        {cp.ready_to_verify && !cp.verified && linkedWi ? (
                          <p className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-foreground">
                            <Icon icon={CheckmarkCircle02Icon} size={12} />
                            {t(m.goalCheckpointReadyBanner, {
                              number: linkedWi.number,
                            })}
                          </p>
                        ) : null}
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {t(checkpointKindMessage(cp.kind))}
                          </span>
                          {cp.evidence_digest ? (
                            <span className="rounded bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {cp.evidence_digest}
                            </span>
                          ) : null}
                          {cp.work_item_id ? (
                            <Link
                              className="inline-flex max-w-full items-center gap-1 rounded bg-card px-1.5 py-0.5 text-[10px] font-medium text-foreground underline-offset-2 hover:underline"
                              to={`/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(cp.work_item_id)}`}
                            >
                              <span className="truncate">
                                {linkedWi
                                  ? `#${linkedWi.number} · ${linkedWi.title}`
                                  : t(m.checkpointOpenWorkItem)}
                              </span>
                              <Icon
                                className="shrink-0"
                                icon={ArrowRight01Icon}
                                size={10}
                              />
                            </Link>
                          ) : null}
                          {linkedStatus ? (
                            <StatusPill tone={linkedStatus.tone}>
                              {t(linkedStatus.label)}
                            </StatusPill>
                          ) : null}
                        </div>
                        {cp.evidence_note ? (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {cp.evidence_note}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {!cp.work_item_id ? (
                        <button
                          aria-label={
                            compactAriaTarget(cp.title)
                              ? t(uxa.spawnCheckpointTaskTarget, {
                                  title: compactAriaTarget(cp.title),
                                })
                              : undefined
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                          disabled={isSpawning || isDeleting}
                          onClick={() =>
                            void onSpawnWorkItem(
                              cp.title,
                              goal.outcome || cp.title,
                              cp.id,
                            )
                          }
                          type="button"
                        >
                          <Icon icon={TaskAdd01Icon} size={12} />
                          {t(m.checkpointSpawnWorkItem)}
                        </button>
                      ) : null}
                      {!cp.verified && !isVerifying ? (
                        <button
                          aria-label={
                            compactAriaTarget(cp.title)
                              ? t(uxa.verifyCheckpointTarget, {
                                  title: compactAriaTarget(cp.title),
                                })
                              : undefined
                          }
                          className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                            cp.ready_to_verify
                              ? "border-foreground bg-foreground text-background hover:opacity-90"
                              : "border-border bg-card text-foreground hover:border-foreground"
                          }`}
                          disabled={isMutating}
                          onClick={() => startVerifyCheckpoint(cp)}
                          type="button"
                        >
                          {t(m.checkpointVerify)}
                        </button>
                      ) : null}
                      {!goal.contract_locked ? (
                        <button
                          aria-label={
                            compactAriaTarget(cp.title)
                              ? t(uxa.removeCheckpointTarget, {
                                  title: compactAriaTarget(cp.title),
                                })
                              : t(m.goalCheckpointRemove)
                          }
                          className="inline-flex size-6 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                          data-voice-risk="never"
                          disabled={isMutating}
                          onClick={() => void handleRemoveCheckpoint(cp.id)}
                          title={t(m.goalCheckpointRemove)}
                          type="button"
                        >
                          <Icon icon={Cancel01Icon} size={11} />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {isVerifying ? (
                    <div className="ml-7 flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5">
                      <input
                        className="w-full bg-transparent text-xs text-foreground placeholder:text-app-placeholder focus:outline-none"
                        maxLength={320}
                        onChange={(e) => setEvidenceInput(e.target.value)}
                        placeholder={t(m.checkpointEvidencePlaceholder)}
                        type="text"
                        value={evidenceInput}
                      />
                      <div className="flex justify-end gap-1.5">
                        <Button
                          className="rounded-lg"
                          disabled={isSaving}
                          onClick={() => setVerifyingCpId(null)}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          {t(m.cancel)}
                        </Button>
                        <Button
                          className="rounded-lg"
                          disabled={isDeleting}
                          loading={isSaving}
                          onClick={() => void handleConfirmVerify(cp.id)}
                          size="compact"
                          tone="primary"
                          type="button"
                        >
                          {isSaving ? null : (
                            <Icon icon={ShieldCheckIcon} size={12} />
                          )}
                          {t(m.checkpointVerifyConfirm)}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {!goal.contract_locked ? (
            <form
              className="mt-1 flex flex-wrap items-center gap-2"
              onSubmit={(event) => void handleAddCheckpoint(event)}
            >
              <Select
                aria-label={t(m.goalCheckpointsTitle)}
                className="w-32 shrink-0 !border-border bg-card text-xs"
                disabled={isMutating}
                onValueChange={(value) => {
                  if (isPersonalGoalCheckpointKind(value)) {
                    setNewCheckpointKind(value);
                  }
                }}
                value={newCheckpointKind}
              >
                <SelectItem value="local_evidence">
                  {t(m.checkpointKindEvidence)}
                </SelectItem>
                <SelectItem value="work_item">
                  {t(m.checkpointKindWorkItem)}
                </SelectItem>
                <SelectItem value="manual">
                  {t(m.checkpointKindManual)}
                </SelectItem>
              </Select>
              <input
                className="min-w-0 flex-1 rounded-lg border border-border bg-app-surface px-3 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
                maxLength={180}
                onChange={(e) => setNewCheckpointTitle(e.target.value)}
                placeholder={t(m.checkpointAddPlaceholder)}
                type="text"
                value={newCheckpointTitle}
              />
              <Button
                className="rounded-lg"
                disabled={!newCheckpointTitle.trim() || isMutating}
                size="compact"
                tone="secondary"
                type="submit"
              >
                <Icon icon={PlusSignIcon} size={12} />
                {t(m.checkpointAddButton)}
              </Button>
            </form>
          ) : null}
        </div>
      </div>

      {/* Boundaries & Linked Work Items */}
      <div className="grid gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-border p-4">
          <h3 className="text-xs font-medium tracking-wide text-muted-foreground">
            {t(m.goalBoundariesTitle)}
          </h3>
          <dl className="mt-3 flex flex-col gap-2.5 text-xs">
            <BoundaryRow
              label={t(m.boundaryWritePolicyLabel)}
              value={boundaries.write_policy || t(m.boundaryWritePolicyDefault)}
            />
            {boundaries.budget_cap ? (
              <BoundaryRow
                label={t(m.boundaryBudgetCapLabel)}
                value={boundaries.budget_cap}
              />
            ) : null}
            <BoundaryRow
              label={t(m.boundaryQuietHoursLabel)}
              value={boundaries.quiet_hours || t(m.boundaryQuietHoursDefault)}
            />
            {boundaries.notes ? (
              <BoundaryRow
                label={t(m.boundaryNotesLabel)}
                value={boundaries.notes}
              />
            ) : null}
          </dl>
        </div>

        <div className="flex flex-col justify-between gap-3 rounded-xl border border-border p-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium tracking-wide text-muted-foreground">
                {t(m.goalLinkedWorkTitle)}
              </h3>
              <Link
                className="inline-flex items-center gap-1 rounded text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={`/t/${encodeURIComponent(tenantId)}/dashboard?goal=${encodeURIComponent(goal.id)}`}
              >
                {t(m.goalViewInTasks)}
                <Icon icon={ArrowRight01Icon} size={11} />
              </Link>
            </div>
            {linkedSummaries.length > 0 || fallbackLinkedIds.length > 0 ? (
              <ul className="mt-2.5 flex flex-col gap-1.5">
                {linkedSummaries.map((wi) => {
                  const status = linkedWorkItemStatusBadge(wi);
                  return (
                    <li
                      className="flex items-center gap-1.5 rounded-lg border border-border bg-app-surface px-2.5 py-2"
                      key={wi.id}
                    >
                      <Link
                        className="flex min-w-0 flex-1 items-center justify-between gap-2 text-xs font-medium text-foreground transition-colors hover:underline"
                        to={`/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(wi.id)}`}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          <span className="mr-1.5 font-mono text-[11px] text-muted-foreground">
                            #{wi.number}
                          </span>
                          {wi.title}
                        </span>
                        <StatusPill tone={status.tone}>
                          {t(status.label)}
                        </StatusPill>
                      </Link>
                      <button
                        aria-label={
                          compactAriaTarget(wi.title || `#${wi.number}`)
                            ? t(uxa.unlinkWorkItemTarget, {
                                target: compactAriaTarget(
                                  wi.title || `#${wi.number}`,
                                ),
                              })
                            : t(m.goalUnlinkWorkItem)
                        }
                        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                        data-voice-risk="never"
                        disabled={isMutating}
                        onClick={() =>
                          void onUpdate({ unlink_work_item_id: wi.id })
                        }
                        title={t(m.goalUnlinkWorkItem)}
                        type="button"
                      >
                        <Icon icon={Cancel01Icon} size={11} />
                      </button>
                    </li>
                  );
                })}
                {fallbackLinkedIds.map((wiId) => (
                  <li
                    className="flex items-center gap-1.5 rounded-lg border border-border bg-app-surface px-2.5 py-2"
                    key={wiId}
                  >
                    <Link
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 text-xs font-medium text-foreground transition-colors hover:underline"
                      to={`/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(wiId)}`}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono">
                        {wiId}
                      </span>
                      <Icon
                        className="shrink-0"
                        icon={ArrowRight01Icon}
                        size={12}
                      />
                    </Link>
                    <button
                      aria-label={
                        compactAriaTarget(wiId)
                          ? t(uxa.unlinkWorkItemTarget, {
                              target: compactAriaTarget(wiId),
                            })
                          : t(m.goalUnlinkWorkItem)
                      }
                      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      data-voice-risk="never"
                      disabled={isMutating}
                      onClick={() =>
                        void onUpdate({ unlink_work_item_id: wiId })
                      }
                      title={t(m.goalUnlinkWorkItem)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={11} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                {t(m.goalLinkedWorkEmpty)}
              </p>
            )}
          </div>

          <Button
            className="rounded-lg"
            data-voice-risk="never"
            disabled={isDeleting}
            loading={isSpawning}
            onClick={() =>
              void onSpawnWorkItem(
                t(m.goalSpawnWorkTitle, { title: goal.title }),
                goal.outcome || goal.title,
              )
            }
            size="compact"
            tone="secondary"
            type="button"
          >
            {isSpawning ? null : <Icon icon={TaskAdd01Icon} size={13} />}
            {t(m.goalSpawnWorkButton)}
          </Button>
        </div>
      </div>

      {/* Steer Another Me Bar */}
      <form
        className="flex flex-col gap-2 rounded-xl border border-border bg-muted/45 p-3.5 sm:flex-row sm:items-center"
        onSubmit={(event) => void handleSteerSubmit(event)}
      >
        <input
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-app-placeholder focus:outline-none"
          maxLength={400}
          onChange={(e) => setSteerInput(e.target.value)}
          placeholder={t(m.goalSteerPlaceholder)}
          type="text"
          value={steerInput}
        />
        <Button
          className="rounded-lg"
          data-voice-risk="never"
          disabled={!steerInput.trim() || isDeleting}
          loading={isSteering}
          size="compact"
          tone="primary"
          type="submit"
        >
          {isSteering ? null : <Icon icon={SentIcon} size={13} />}
          {t(m.goalSteerButton)}
        </Button>
      </form>
    </section>
  );
}

function GoalRecommendationsSection({
  onAdopt,
  recommendations,
}: {
  readonly onAdopt: (rec: PersonalGoalRecommendation) => void;
  readonly recommendations: readonly PersonalGoalRecommendation[];
}) {
  const { t } = useTranslation();
  return (
    <section
      aria-label={t(m.goalRecommendationsTitle)}
      className="flex flex-col gap-3"
    >
      <div>
        <h2 className="text-xs font-medium text-foreground">
          {t(m.goalRecommendationsTitle)}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t(m.goalRecommendationsSubtitle)}
        </p>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        {recommendations.map((rec, idx) => {
          const checkpoints = safeList(rec.checkpoints);
          const evidence = safeList(rec.evidence);
          return (
            <article
              className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 transition-colors hover:border-border-hover"
              key={rec.source_key || `${rec.title}-${idx}`}
            >
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <StatusPill tone="info">
                    {t(cadenceMessage(rec.cadence))}
                  </StatusPill>
                  {typeof rec.confidence === "number" &&
                  Number.isFinite(rec.confidence) ? (
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {t(m.confidenceFit, { score: rec.confidence })}
                    </span>
                  ) : null}
                </div>
                <h3 className="text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                  {rec.title}
                </h3>
                {rec.outcome ? (
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                    {rec.outcome}
                  </p>
                ) : null}
                {rec.rationale ? (
                  <p className="rounded-lg bg-muted/45 px-2.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                    {rec.rationale}
                  </p>
                ) : null}
                {checkpoints.length > 0 || evidence.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    {checkpoints.length > 0 ? (
                      <span>
                        {t(m.goalRecommendationCheckpointsPreview, {
                          count: checkpoints.length,
                        })}
                      </span>
                    ) : null}
                    {evidence.slice(0, 2).map((ev, evIdx) => (
                      <span
                        className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground"
                        key={`${ev.kind}-${evIdx}`}
                      >
                        {ev.label}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              <Button
                aria-label={
                  compactAriaTarget(rec.title)
                    ? t(uxa.adoptGoalRecommendationTarget, {
                        title: compactAriaTarget(rec.title),
                      })
                    : undefined
                }
                className="self-start rounded-lg"
                onClick={() => onAdopt(rec)}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={Flag01Icon} size={12} />
                {t(m.goalRecommendationAdoptButton)}
              </Button>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function CreateGoalModal({
  initialRecommendation,
  initialTemplateIdx,
  isSubmitting,
  onClose,
  onSubmit,
}: {
  readonly initialRecommendation?: PersonalGoalRecommendation | null;
  readonly initialTemplateIdx?: number | null;
  readonly isSubmitting: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (
    body: Parameters<
      ReturnType<typeof useCreatePersonalGoal>["mutateAsync"]
    >[0],
  ) => Promise<void>;
}) {
  const { t } = useTranslation();
  const templates = [
    {
      checkpoints: t(m.templateResearchCheckpoints),
      outcome: t(m.templateResearchOutcome),
      title: t(m.templateResearchTitle),
    },
    {
      checkpoints: t(m.templateFollowupCheckpoints),
      outcome: t(m.templateFollowupOutcome),
      title: t(m.templateFollowupTitle),
    },
    {
      checkpoints: t(m.templateDeepWorkCheckpoints),
      outcome: t(m.templateDeepWorkOutcome),
      title: t(m.templateDeepWorkTitle),
    },
  ];
  const initialTemplate =
    typeof initialTemplateIdx === "number"
      ? templates[initialTemplateIdx]
      : undefined;
  const initialRecCheckpoints = initialRecommendation
    ? safeList(initialRecommendation.checkpoints).join("\n")
    : "";
  const [title, setTitle] = useState(
    initialRecommendation?.title ?? initialTemplate?.title ?? "",
  );
  const [outcome, setOutcome] = useState(
    initialRecommendation?.outcome ?? initialTemplate?.outcome ?? "",
  );
  const [cadence, setCadence] = useState<PersonalGoalCadence>(
    initialRecommendation?.cadence ?? "weekly",
  );
  const [targetDate, setTargetDate] = useState("");
  const [checkpointsText, setCheckpointsText] = useState(
    initialRecCheckpoints || initialTemplate?.checkpoints || "",
  );
  const [writePolicy, setWritePolicy] = useState(
    t(m.boundaryWritePolicyDefault),
  );
  const [budgetCap, setBudgetCap] = useState("");
  const [quietHours, setQuietHours] = useState(t(m.boundaryQuietHoursDefault));
  const [notes, setNotes] = useState("");
  const [lockContract, setLockContract] = useState(true);
  const submitInFlightRef = useRef(false);

  useEffect(() => {
    submitInFlightRef.current = false;
    return () => {
      submitInFlightRef.current = false;
    };
  }, []);

  async function handleFormSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitInFlightRef.current || isSubmitting) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) return;
    submitInFlightRef.current = true;
    const lines = checkpointsText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const checkpoints = lines.map((line, idx) => ({
      kind:
        idx === lines.length - 1
          ? ("local_evidence" as const)
          : ("work_item" as const),
      title: line,
    }));
    try {
      await onSubmit({
        boundaries: {
          budget_cap: budgetCap.trim() || undefined,
          notes: notes.trim() || undefined,
          quiet_hours: quietHours.trim() || undefined,
          write_policy: writePolicy.trim() || undefined,
        },
        cadence,
        checkpoints: checkpoints.length > 0 ? checkpoints : undefined,
        contract_locked: lockContract,
        outcome: outcome.trim() || undefined,
        target_date: targetDate.trim() || undefined,
        title: trimmedTitle,
      });
    } finally {
      submitInFlightRef.current = false;
    }
  }

  return (
    <ModalDialog
      closeOnBackdrop={!isSubmitting}
      description={t(m.goalModalSubtitle)}
      footer={
        <>
          <Button
            className="rounded-lg"
            disabled={isSubmitting}
            onClick={() => {
              if (!isSubmitting) onClose();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.cancel)}
          </Button>
          <Button
            className="rounded-lg"
            disabled={!title.trim()}
            form="create-goal-form"
            loading={isSubmitting}
            size="compact"
            tone="primary"
            type="submit"
          >
            {isSubmitting ? null : <Icon icon={Flag01Icon} size={13} />}
            {t(m.createGoalSubmit)}
          </Button>
        </>
      }
      onClose={() => {
        if (!isSubmitting) onClose();
      }}
      size="lg"
      title={t(m.goalModalTitle)}
    >
      <form
        className="flex flex-col gap-4 px-5 pt-1 pb-2"
        id="create-goal-form"
        onSubmit={(event) => void handleFormSubmit(event)}
      >
        <div>
          <p className="text-[11px] font-medium text-muted-foreground">
            {t(m.goalModalTemplatesLabel)}
          </p>
          <div className="mt-2 grid gap-2 sm:grid-cols-3">
            {templates.map((tpl) => (
              <button
                className="rounded-lg border border-border bg-app-surface p-2.5 text-left text-xs font-medium text-foreground transition-colors hover:border-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                key={tpl.title}
                onClick={() => {
                  setTitle(tpl.title);
                  setOutcome(tpl.outcome);
                  setCheckpointsText(tpl.checkpoints);
                }}
                type="button"
              >
                {tpl.title}
              </button>
            ))}
          </div>
        </div>

        <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
          {t(m.fieldTitleLabel)}
          <input
            className="ui-field-control w-full text-sm text-foreground placeholder:text-app-placeholder"
            maxLength={140}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t(m.fieldTitlePlaceholder)}
            required
            type="text"
            value={title}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
          {t(m.fieldOutcomeLabel)}
          <textarea
            className="ui-field-control min-h-20 w-full text-sm text-foreground placeholder:text-app-placeholder"
            maxLength={800}
            onChange={(e) => setOutcome(e.target.value)}
            placeholder={t(m.fieldOutcomePlaceholder)}
            value={outcome}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
          {t(m.fieldCheckpointsLabel)}
          <textarea
            className="ui-field-control min-h-20 w-full text-xs leading-relaxed text-foreground placeholder:text-app-placeholder"
            onChange={(e) => setCheckpointsText(e.target.value)}
            placeholder={t(m.fieldCheckpointsPlaceholder)}
            value={checkpointsText}
          />
        </label>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
            {t(m.fieldCadenceLabel)}
            <Select
              aria-label={t(m.fieldCadenceLabel)}
              className="w-full !border-border bg-card text-xs"
              disabled={isSubmitting}
              onValueChange={(value) => {
                if (isPersonalGoalCadence(value)) setCadence(value);
              }}
              value={cadence}
            >
              <SelectItem value="daily">{t(m.goalCadenceDaily)}</SelectItem>
              <SelectItem value="weekly">{t(m.goalCadenceWeekly)}</SelectItem>
              <SelectItem value="on_change">
                {t(m.goalCadenceOnChange)}
              </SelectItem>
              <SelectItem value="manual">{t(m.goalCadenceManual)}</SelectItem>
            </Select>
          </label>

          <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
            {t(m.fieldTargetDateLabel)}
            <input
              className="ui-field-control w-full text-xs text-foreground"
              onChange={(e) => setTargetDate(e.target.value)}
              type="date"
              value={targetDate}
            />
          </label>

          <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
            {t(m.fieldQuietHoursLabel)}
            <input
              className="ui-field-control w-full text-xs text-foreground"
              maxLength={80}
              onChange={(e) => setQuietHours(e.target.value)}
              type="text"
              value={quietHours}
            />
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
            {t(m.fieldWritePolicyLabel)}
            <input
              className="ui-field-control w-full text-xs text-foreground"
              maxLength={120}
              onChange={(e) => setWritePolicy(e.target.value)}
              type="text"
              value={writePolicy}
            />
          </label>

          <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
            {t(m.fieldBudgetCapLabel)}
            <input
              className="ui-field-control w-full text-xs text-foreground placeholder:text-app-placeholder"
              maxLength={120}
              onChange={(e) => setBudgetCap(e.target.value)}
              placeholder={t(m.fieldBudgetCapPlaceholder)}
              type="text"
              value={budgetCap}
            />
          </label>
        </div>

        <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
          {t(m.fieldNotesLabel)}
          <textarea
            className="ui-field-control min-h-16 w-full text-xs text-foreground placeholder:text-app-placeholder"
            maxLength={400}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={t(m.fieldNotesPlaceholder)}
            value={notes}
          />
        </label>

        <label className="flex items-center gap-2.5 rounded-lg border border-border bg-muted/50 px-3 py-2.5 text-xs font-medium text-foreground">
          <input
            checked={lockContract}
            className="size-4 accent-foreground"
            onChange={(e) => setLockContract(e.target.checked)}
            type="checkbox"
          />
          {t(m.fieldLockContractLabel)}
        </label>
      </form>
    </ModalDialog>
  );
}

function SummaryCell({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="flex flex-col gap-1.5 px-4 py-2 first:pl-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-[22px] leading-none font-medium tracking-[-0.02em] tabular-nums text-foreground">
        {value}
      </dd>
    </div>
  );
}

function BoundaryRow({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="text-foreground">{value}</dd>
    </div>
  );
}
