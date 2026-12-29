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
  TaskAdd01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { GoalProgressBar } from "./goal-progress";
import { personalPulseMessages as m } from "./personal-pulse.messages";
import { PersonalPulseNav } from "./personal-pulse-nav";
import {
  getPulseAuthEpoch,
  personalGoalsQueryKey,
  useCreatePersonalGoal,
  useDeletePersonalGoal,
  usePersonalGoals,
  usePromoteIdeaToGoal,
  usePulseAuthStatus,
  useRefreshPersonalGoals,
  useSendToAnotherMe,
  useSpawnGoalWorkItem,
  useUpdatePersonalGoal,
  type GoalStatusFilter,
  type PersonalGoal,
  type PersonalGoalCadence,
  type PersonalGoalHealth,
  type PersonalGoalLinkedWorkItem,
  type PersonalGoalListResponse,
  type PersonalGoalRecommendation,
} from "./queries";
import {
  GoalAdvancedConstraints,
  GoalQuickCreate,
} from "./v2-lingerx/ideas-goals-v2-components";
import { personalPulseV2Messages as v2m } from "./v2-lingerx/personal-pulse-v2.messages";
import {
  GOAL_CHECKPOINTS_MAX,
  normalizeGoalCheckpointsInput,
  resolveGoalCoachNudge,
  safeCheckpoints,
  safeGoalRecommendations,
  safeGoals,
  safeLinkedWorkItems,
  safeStringList,
  truncateCodePoints,
} from "./v2-lingerx/personal-pulse-v2-model";

const MONOCHROME_TAB_INDICATOR_STYLE = {
  "--app-focus": "var(--app-ink)",
} as CSSProperties;

type PillTone = "danger" | "info" | "neutral" | "success" | "warning";

const safeText = (value: unknown) => (typeof value === "string" ? value : "");

function isPersonalGoalCadence(value: string): value is PersonalGoalCadence {
  return (
    value === "daily" ||
    value === "weekly" ||
    value === "on_change" ||
    value === "manual"
  );
}

function linkedWorkItemStatusBadge(wi: PersonalGoalLinkedWorkItem) {
  if (wi.execution_status === "waiting_for_approval") {
    return {
      label: v2m.goalLinkedStatusWaitingApproval,
      tone: "warning" as PillTone,
    };
  }
  if (
    (wi.state === "resolved" && wi.resolution === "failed") ||
    wi.execution_status === "failed"
  ) {
    return { label: v2m.goalLinkedStatusProblem, tone: "danger" as PillTone };
  }
  if (wi.state === "resolved" && wi.resolution === "completed") {
    return {
      label: v2m.goalLinkedStatusCompleted,
      tone: "success" as PillTone,
    };
  }
  if (wi.state === "resolved") {
    return {
      label: v2m.goalLinkedStatusClosed,
      tone: "neutral" as PillTone,
    };
  }
  if (wi.execution_status === "running" || wi.state === "in_progress") {
    return { label: v2m.goalLinkedStatusInProgress, tone: "info" as PillTone };
  }
  if (wi.state === "waiting") {
    return {
      label: v2m.goalLinkedStatusWaiting,
      tone: "neutral" as PillTone,
    };
  }
  return { label: v2m.goalLinkedStatusOpen, tone: "neutral" as PillTone };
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

function healthLabelMessage(health: PersonalGoalHealth | undefined) {
  switch (health) {
    case "on_track":
      return v2m.goalHealthOnTrack;
    case "drifting":
      return v2m.goalHealthDrifting;
    case "waiting_on_you":
      return v2m.goalHealthWaiting;
    case "achieved":
      return v2m.goalHealthAchieved;
    case "paused":
      return v2m.goalHealthPaused;
    default:
      return v2m.goalHealthOnTrack;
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

function safeNonNegativeCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function recommendationKey(rec: PersonalGoalRecommendation): string {
  return rec.source_key || rec.source_idea_id || rec.title;
}

interface GoalInlineError {
  readonly conflict?: boolean;
  readonly text: string;
}

interface PendingDeleteGoalToken {
  readonly authEpoch: number;
  readonly goal: PersonalGoal;
  readonly tenantId: string;
  readonly token: number;
}

export function GoalsPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const authStatus = usePulseAuthStatus();
  const principalScope = authStatus.resolvedAccountId ?? "__unowned__";
  return (
    <GoalsPageContent
      authEpoch={authStatus.authEpoch}
      key={`${tenantId}\0${authStatus.authEpoch}\0${principalScope}`}
      principalScope={principalScope}
      tenantId={tenantId}
    />
  );
}

function useGoalsPageController(
  authEpoch: number,
  principalScope: string,
  tenantId: string,
) {
  const { language, t } = useTranslation();
  const queryClient = useQueryClient();
  const runtime = useOptionalTeamHubRuntime();
  const activeScopeRef = useRef(`${tenantId}\0${authEpoch}`);
  const scopeSeqRef = useRef(0);
  const refreshInFlightRef = useRef(false);
  const deleteInFlightRef = useRef(false);
  const adoptInFlightKeysRef = useRef<Set<string>>(new Set());
  const nextDeleteTokenRef = useRef(0);
  const activeDeleteTokenRef = useRef<{
    readonly authEpoch: number;
    readonly targetId: string;
    readonly tenantId: string;
    readonly token: number;
  } | null>(null);

  useEffect(() => {
    const adoptInFlightKeys = adoptInFlightKeysRef.current;
    activeScopeRef.current = `${tenantId}\0${authEpoch}`;
    scopeSeqRef.current += 1;
    refreshInFlightRef.current = false;
    deleteInFlightRef.current = false;
    activeDeleteTokenRef.current = null;
    adoptInFlightKeys.clear();
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
      refreshInFlightRef.current = false;
      deleteInFlightRef.current = false;
      activeDeleteTokenRef.current = null;
      adoptInFlightKeys.clear();
    };
  }, [authEpoch, tenantId]);

  const [searchParams, setSearchParams] = useSearchParams();
  const [statusFilter, setStatusFilter] = useState<GoalStatusFilter>("active");
  const [deletingGoal, setDeletingGoal] =
    useState<PendingDeleteGoalToken | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [adoptingKeys, setAdoptingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [goalErrors, setGoalErrors] = useState<
    ReadonlyMap<string, GoalInlineError>
  >(() => new Map());
  const [banner, setBanner] = useState<{
    readonly text: string;
    readonly isError?: boolean;
    readonly linkTo?: string;
    readonly linkLabel?: string;
    readonly actionLabel?: string;
    readonly onAction?: () => void;
  } | null>(null);

  const goalsQuery = usePersonalGoals(tenantId, statusFilter);
  const refreshGoalsMutation = useRefreshPersonalGoals(tenantId);
  const createGoal = useCreatePersonalGoal(tenantId);
  const promoteIdea = usePromoteIdeaToGoal(tenantId);
  const updateGoal = useUpdatePersonalGoal(tenantId);
  const deleteGoal = useDeletePersonalGoal(tenantId);
  const spawnWorkItem = useSpawnGoalWorkItem(tenantId);
  const sendToAnotherMe = useSendToAnotherMe(tenantId);

  const goals = useMemo(
    () => safeGoals(goalsQuery.data?.items),
    [goalsQuery.data?.items],
  );
  const recommendations = useMemo(
    () => safeGoalRecommendations(goalsQuery.data?.recommendations).slice(0, 3),
    [goalsQuery.data?.recommendations],
  );

  function resolveBucketCount(bucket: "active" | "achieved"): number {
    const currentState = queryClient.getQueryState<PersonalGoalListResponse>(
      personalGoalsQueryKey(
        tenantId,
        statusFilter,
        language,
        authEpoch,
        principalScope,
      ),
    );
    const serverVal =
      !goalsQuery.isPlaceholderData && !currentState?.isInvalidated
        ? safeNonNegativeCount(goalsQuery.data?.summary?.[bucket])
        : 0;
    if (serverVal > 0) return serverVal;
    if (
      !goalsQuery.isPlaceholderData &&
      goalsQuery.data !== undefined &&
      (statusFilter === bucket || statusFilter === "all")
    ) {
      return goals.filter((g) => g.status === bucket).length;
    }
    const bucketState = queryClient.getQueryState<PersonalGoalListResponse>(
      personalGoalsQueryKey(
        tenantId,
        bucket,
        language,
        authEpoch,
        principalScope,
      ),
    );
    const allState = queryClient.getQueryState<PersonalGoalListResponse>(
      personalGoalsQueryKey(
        tenantId,
        "all",
        language,
        authEpoch,
        principalScope,
      ),
    );
    const countFromState = (
      state:
        | {
            readonly data?: PersonalGoalListResponse;
            readonly isInvalidated?: boolean;
          }
        | undefined,
    ): number => {
      if (!state?.data) return 0;
      if (!state.isInvalidated) {
        const cachedSummary = safeNonNegativeCount(
          state.data.summary?.[bucket],
        );
        if (cachedSummary > 0) return cachedSummary;
      }
      return safeGoals(state.data.items).filter((g) => g.status === bucket)
        .length;
    };
    const bucketFresh = Boolean(
      bucketState?.data && !bucketState.isInvalidated,
    );
    const allFresh = Boolean(allState?.data && !allState.isInvalidated);
    const bucketAt = bucketState?.data ? bucketState.dataUpdatedAt : -1;
    const allAt = allState?.data ? allState.dataUpdatedAt : -1;
    if (bucketFresh && !allFresh && bucketState?.data) {
      return countFromState(bucketState);
    }
    if (allFresh && !bucketFresh && allState?.data) {
      return countFromState(allState);
    }
    if (bucketAt >= allAt && bucketState?.data) {
      return countFromState(bucketState);
    }
    if (allState?.data) {
      return countFromState(allState);
    }
    const cachedEntries = queryClient.getQueriesData<PersonalGoalListResponse>({
      queryKey: ["personal-pulse", "goals", tenantId, authEpoch],
    });
    let bestSummary = 0;
    let bestUpdatedAt = -1;
    for (const [key, data] of cachedEntries) {
      if (!data?.summary) continue;
      const meta = key[4] as { readonly principalScope?: string } | undefined;
      if ((meta?.principalScope ?? "__unowned__") !== principalScope) continue;
      const st = queryClient.getQueryState<PersonalGoalListResponse>(key);
      const updatedAt = st?.dataUpdatedAt ?? 0;
      const val = safeNonNegativeCount(data.summary[bucket]);
      if (updatedAt >= bestUpdatedAt && val > 0) {
        bestUpdatedAt = updatedAt;
        bestSummary = val;
      }
    }
    if (bestSummary > 0) return bestSummary;
    if (!goalsQuery.isPlaceholderData) {
      return goals.filter((g) => g.status === bucket).length;
    }
    return 0;
  }

  const activeCount = resolveBucketCount("active");
  const achievedCount = resolveBucketCount("achieved");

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
            activeCount > 0
              ? `${t(v2m.goalsStatusActive)} (${activeCount})`
              : t(v2m.goalsStatusActive),
        },
        {
          id: "achieved",
          label:
            achievedCount > 0
              ? `${t(v2m.goalsStatusAchieved)} (${achievedCount})`
              : t(v2m.goalsStatusAchieved),
        },
        { id: "paused", label: t(v2m.goalsStatusPaused) },
        { id: "archived", label: t(m.goalsTabArchived) },
        { id: "all", label: t(v2m.goalsStatusAll) },
      ],
      [achievedCount, activeCount, t],
    );

  function selectGoal(goalId: string) {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("goal", goalId);
      return next;
    });
  }

  function clearGoalError(goalId: string) {
    setGoalErrors((current) => {
      if (!current.has(goalId)) return current;
      const next = new Map(current);
      next.delete(goalId);
      return next;
    });
  }

  function setGoalError(goalId: string, error: GoalInlineError) {
    setGoalErrors((current) => {
      const next = new Map(current);
      next.set(goalId, error);
      return next;
    });
  }

  function handleGoalMutationError(error: unknown, targetGoalId?: string) {
    if (error instanceof TeamHubError) {
      if (error.code === "GOAL_CONTRACT_LOCKED") {
        const message = t(m.goalContractLockedError);
        if (targetGoalId) {
          setGoalError(targetGoalId, { text: message });
        } else {
          setBanner({ isError: true, text: message });
        }
        showToast({ message, tone: "danger" });
        return;
      }
      if (error.code === "GOAL_CONTRACT_REVISION_CONFLICT") {
        const message = t(v2m.goalRevisionConflictError);
        if (targetGoalId) {
          setGoalError(targetGoalId, { conflict: true, text: message });
        } else {
          setBanner({
            actionLabel: t(v2m.goalRefreshLatestButton),
            isError: true,
            onAction: () => {
              void goalsQuery.refetch();
            },
            text: message,
          });
        }
        showToast({ message, tone: "danger" });
        return;
      }
    }
    const message = t(m.goalSaveFailed);
    if (targetGoalId) {
      setGoalError(targetGoalId, { text: message });
    } else {
      setBanner({ isError: true, text: message });
    }
    showToast({ message, tone: "danger" });
  }

  function isCurrentScope(reqScope: string, scopeSeq: number): boolean {
    return (
      activeScopeRef.current === reqScope &&
      scopeSeqRef.current === scopeSeq &&
      getPulseAuthEpoch(queryClient, runtime) === authEpoch
    );
  }

  function closeDeleteDialog() {
    activeDeleteTokenRef.current = null;
    setDeletingGoal(null);
    setDeleteError(null);
  }

  function openDeleteDialog(target: PersonalGoal) {
    const liveEpoch = getPulseAuthEpoch(queryClient, runtime);
    if (liveEpoch !== authEpoch) return;
    const token = ++nextDeleteTokenRef.current;
    activeDeleteTokenRef.current = {
      authEpoch: liveEpoch,
      targetId: target.id,
      tenantId,
      token,
    };
    setDeleteError(null);
    setDeletingGoal({ authEpoch: liveEpoch, goal: target, tenantId, token });
  }

  async function handleRefreshGoals() {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    try {
      await refreshGoalsMutation.mutateAsync({
        locale: language,
        status: statusFilter,
      });
    } catch {
      if (isCurrentScope(reqScope, scopeSeq)) {
        const message = t(m.loadFailed);
        setBanner({ isError: true, text: message });
        showToast({ message, tone: "danger" });
      }
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        refreshInFlightRef.current = false;
      }
    }
  }

  async function handleQuickCreateGoal(
    body: Parameters<typeof createGoal.mutateAsync>[0],
  ): Promise<boolean> {
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    setBanner(null);
    try {
      const created = await createGoal.mutateAsync(body);
      if (!isCurrentScope(reqScope, scopeSeq)) return false;
      setStatusFilter("active");
      selectGoal(created.id);
      return true;
    } catch (err) {
      if (!isCurrentScope(reqScope, scopeSeq)) return false;
      handleGoalMutationError(err);
      return false;
    }
  }

  async function handleAdoptRecommendation(rec: PersonalGoalRecommendation) {
    const recKey = recommendationKey(rec);
    if (adoptInFlightKeysRef.current.has(recKey)) return;
    adoptInFlightKeysRef.current.add(recKey);
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    setAdoptingKeys((current) => {
      const next = new Set(current);
      next.add(recKey);
      return next;
    });
    setBanner(null);
    const checkpoints = normalizeGoalCheckpointsInput(
      safeStringList(rec.checkpoints).map((title) => ({
        kind: "manual" as const,
        title,
      })),
    );
    const cleanedTitle = truncateCodePoints(safeText(rec.title), 140);
    const cleanedOutcome =
      truncateCodePoints(safeText(rec.outcome), 800) || undefined;
    try {
      const created = rec.source_idea_id
        ? (
            await promoteIdea.mutateAsync({
              body: {
                cadence: rec.cadence ?? "weekly",
                checkpoints: checkpoints.length > 0 ? checkpoints : undefined,
                contract_locked: false,
                locale: language,
                outcome: cleanedOutcome,
                title: cleanedTitle,
              },
              ideaId: rec.source_idea_id,
            })
          ).goal
        : await createGoal.mutateAsync({
            cadence: rec.cadence ?? "weekly",
            checkpoints: checkpoints.length > 0 ? checkpoints : undefined,
            contract_locked: false,
            outcome: cleanedOutcome,
            title: cleanedTitle,
          });
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      setStatusFilter("active");
      selectGoal(created.id);
    } catch (err) {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      handleGoalMutationError(err);
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        adoptInFlightKeysRef.current.delete(recKey);
        setAdoptingKeys((current) => {
          if (!current.has(recKey)) return current;
          const next = new Set(current);
          next.delete(recKey);
          return next;
        });
      }
    }
  }

  async function handleConfirmDeleteGoal(capturedToken: number) {
    const liveEpoch = getPulseAuthEpoch(queryClient, runtime);
    if (!deletingGoal) return;
    if (liveEpoch !== authEpoch) {
      closeDeleteDialog();
      return;
    }
    if (deleteInFlightRef.current) {
      return;
    }
    const active = activeDeleteTokenRef.current;
    if (
      !active ||
      active.token !== capturedToken ||
      deletingGoal.token !== capturedToken ||
      active.authEpoch !== liveEpoch ||
      active.authEpoch !== authEpoch ||
      active.tenantId !== tenantId ||
      active.targetId !== deletingGoal.goal.id
    ) {
      closeDeleteDialog();
      return;
    }
    const targetGoalId = active.targetId;
    const ownedGoal = goals.find((item) => item.id === targetGoalId);
    if (
      !ownedGoal ||
      (ownedGoal.tenant_id && ownedGoal.tenant_id !== tenantId)
    ) {
      closeDeleteDialog();
      return;
    }
    // Consume the single-use confirmation token synchronously before dispatch.
    activeDeleteTokenRef.current = null;
    deleteInFlightRef.current = true;
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    setDeleteError(null);
    try {
      await deleteGoal.mutateAsync({
        goalId: targetGoalId,
        previousStatus: ownedGoal.status,
      });
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      clearGoalError(targetGoalId);
      setDeletingGoal(null);
    } catch {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      const retryToken = ++nextDeleteTokenRef.current;
      activeDeleteTokenRef.current = {
        authEpoch,
        targetId: targetGoalId,
        tenantId,
        token: retryToken,
      };
      setDeletingGoal((current) =>
        current && current.goal.id === targetGoalId
          ? { ...current, token: retryToken }
          : current,
      );
      setDeleteError(t(m.goalDeleteFailed));
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        deleteInFlightRef.current = false;
      }
    }
  }

  async function handleSpawnSelectedWorkItem(
    targetGoal: PersonalGoal,
    title: string,
    description: string,
    checkpointId?: string,
  ) {
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    const targetGoalId = targetGoal.id;
    clearGoalError(targetGoalId);
    setBanner(null);
    try {
      const res = await spawnWorkItem.mutateAsync({
        checkpointId,
        description,
        goalId: targetGoalId,
        goalTitle: targetGoal.title,
        title,
      });
      if (!isCurrentScope(reqScope, scopeSeq) || res.goalDeleted) return;
      setBanner({
        linkLabel: t(m.checkpointOpenWorkItem),
        linkTo: `/t/${encodeURIComponent(tenantId)}/dashboard/${encodeURIComponent(res.workItem.id)}`,
        text: t(m.goalSpawnSuccess),
      });
    } catch (err) {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      handleGoalMutationError(err, targetGoalId);
    }
  }

  async function handleSteerSelectedGoal(
    targetGoal: PersonalGoal,
    directive: string,
  ): Promise<boolean> {
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    const targetGoalId = targetGoal.id;
    clearGoalError(targetGoalId);
    setBanner(null);
    const boundaries = targetGoal.boundaries;
    const writePolicy = safeText(boundaries?.write_policy).trim();
    const budgetCap = safeText(boundaries?.budget_cap).trim();
    const quietHours = safeText(boundaries?.quiet_hours).trim();
    const boundaryNotes = safeText(boundaries?.notes).trim();
    const prompt = [
      t(m.goalSteerPromptHeader, {
        revision: targetGoal.contract_revision,
        title: targetGoal.title,
      }),
      targetGoal.outcome
        ? t(m.goalSteerPromptOutcome, {
            outcome: targetGoal.outcome,
          })
        : "",
      writePolicy
        ? t(m.goalSteerPromptWritePolicy, {
            policy: writePolicy,
          })
        : "",
      budgetCap
        ? t(m.goalSteerPromptBudgetCap, {
            cap: budgetCap,
          })
        : "",
      quietHours
        ? t(m.goalSteerPromptQuietHours, {
            hours: quietHours,
          })
        : "",
      boundaryNotes
        ? t(m.goalSteerPromptNotes, {
            notes: boundaryNotes,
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
      if (!isCurrentScope(reqScope, scopeSeq)) return false;
      const message = t(m.anotherMeUnavailable);
      setGoalError(targetGoalId, { text: message });
      showToast({ message, tone: "danger" });
      return false;
    }
    if (!isCurrentScope(reqScope, scopeSeq)) return false;
    try {
      await updateGoal.mutateAsync({
        body: { record_checkin: true },
        goalId: targetGoalId,
      });
    } catch {
      // Message already delivered to Another Me.
    }
    if (!isCurrentScope(reqScope, scopeSeq)) return false;
    setBanner({
      linkLabel: t(v2m.openAssistantChat),
      linkTo: `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`,
      text: t(v2m.sentToAssistant),
    });
    return true;
  }

  async function handleUpdateSelectedGoal(
    targetGoal: PersonalGoal,
    body: GoalUpdatePayload,
  ): Promise<PersonalGoal | null> {
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    const targetGoalId = targetGoal.id;
    clearGoalError(targetGoalId);
    setBanner(null);
    const previousStatus = targetGoal.status;
    try {
      const updated = await updateGoal.mutateAsync({
        body,
        goalId: targetGoalId,
      });
      if (!isCurrentScope(reqScope, scopeSeq)) return null;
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
      return updated;
    } catch (err) {
      if (!isCurrentScope(reqScope, scopeSeq)) return null;
      handleGoalMutationError(err, targetGoalId);
      return null;
    }
  }

  return {
    adoptingKeys,
    banner,
    clearGoalError,
    closeDeleteDialog,
    createGoal,
    deleteError,
    deleteGoal,
    deletingGoal,
    goalErrors,
    goals,
    goalsQuery,
    handleAdoptRecommendation,
    handleConfirmDeleteGoal,
    handleQuickCreateGoal,
    handleRefreshGoals,
    handleSpawnSelectedWorkItem,
    handleSteerSelectedGoal,
    handleUpdateSelectedGoal,
    openDeleteDialog,
    recommendations,
    refreshGoalsMutation,
    selectedGoal,
    selectGoal,
    sendToAnotherMe,
    setBanner,
    setStatusFilter,
    spawnWorkItem,
    statusFilter,
    statusTabs,
    updateGoal,
  };
}

function GoalListSidebar({
  goals,
  onSelectGoal,
  selectedGoalId,
}: {
  readonly goals: readonly PersonalGoal[];
  readonly onSelectGoal: (goalId: string) => void;
  readonly selectedGoalId: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      {goals.map((goal) => {
        const active = goal.id === selectedGoalId;
        const checkpoints = safeCheckpoints(goal.checkpoints);
        const verifiedCount = checkpoints.filter((c) => c.verified).length;
        const nudgePreview = resolveGoalCoachNudge(goal);
        return (
          <button
            aria-current={active ? "true" : undefined}
            className={cn(
              "flex w-full min-w-0 flex-col gap-3 rounded-xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-foreground bg-card"
                : "border-border bg-card/80 hover:border-border-hover hover:bg-card",
            )}
            data-voice-readonly=""
            key={goal.id}
            onClick={() => onSelectGoal(goal.id)}
            type="button"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <StatusPill tone={healthBadgeTone(goal.health)}>
                {t(healthLabelMessage(goal.health))}
              </StatusPill>
              {goal.contract_locked ? (
                <Icon
                  aria-label={t(v2m.goalAdvancedLockedTag)}
                  className="text-muted-foreground"
                  icon={LockIcon}
                  size={12}
                />
              ) : null}
            </div>

            <div className="min-w-0">
              <h2 className="text-[15px] font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                {goal.title}
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">
                {t(cadenceMessage(goal.cadence))}
                {goal.target_date
                  ? ` · ${t(m.goalTargetDateLabel, { date: goal.target_date })}`
                  : ""}
              </p>
              {nudgePreview ? (
                <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                  {nudgePreview}
                </p>
              ) : null}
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
  );
}

function GoalRecommendationsSection({
  adoptingKeys,
  onAdopt,
  recommendations,
}: {
  readonly adoptingKeys: ReadonlySet<string>;
  readonly onAdopt: (rec: PersonalGoalRecommendation) => void;
  readonly recommendations: readonly PersonalGoalRecommendation[];
}) {
  const { t } = useTranslation();
  if (recommendations.length === 0) return null;
  return (
    <section
      aria-label={t(v2m.goalRecommendationsTitle)}
      className="flex flex-col gap-3 pt-1"
    >
      <div>
        <h2 className="text-xs font-medium text-foreground">
          {t(v2m.goalRecommendationsTitle)}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t(v2m.goalRecommendationsSubtitle)}
        </p>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        {recommendations.map((rec) => {
          const recKey = recommendationKey(rec);
          const isAdopting = adoptingKeys.has(recKey);
          return (
            <article
              className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 transition-colors hover:border-border-hover"
              key={recKey}
            >
              <div className="flex min-w-0 flex-col gap-2">
                <StatusPill tone="info">
                  {t(cadenceMessage(rec.cadence))}
                </StatusPill>
                <h3 className="text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                  {rec.title}
                </h3>
                {rec.rationale ? (
                  <p className="rounded-lg bg-app-surface-soft px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                    {rec.rationale}
                  </p>
                ) : rec.outcome ? (
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                    {rec.outcome}
                  </p>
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
                data-voice-risk="confirm"
                loading={isAdopting}
                onClick={() => onAdopt(rec)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {isAdopting ? null : <Icon icon={Flag01Icon} size={12} />}
                {t(v2m.goalRecommendationAddButton)}
              </Button>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function GoalsPageContent({
  authEpoch,
  principalScope,
  tenantId,
}: {
  readonly authEpoch: number;
  readonly principalScope: string;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const {
    adoptingKeys,
    banner,
    clearGoalError,
    closeDeleteDialog,
    createGoal,
    deleteError,
    deleteGoal,
    deletingGoal,
    goalErrors,
    goals,
    goalsQuery,
    handleAdoptRecommendation,
    handleConfirmDeleteGoal,
    handleQuickCreateGoal,
    handleRefreshGoals,
    handleSpawnSelectedWorkItem,
    handleSteerSelectedGoal,
    handleUpdateSelectedGoal,
    openDeleteDialog,
    recommendations,
    refreshGoalsMutation,
    selectedGoal,
    selectGoal,
    sendToAnotherMe,
    setBanner,
    setStatusFilter,
    spawnWorkItem,
    statusFilter,
    statusTabs,
    updateGoal,
  } = useGoalsPageController(authEpoch, principalScope, tenantId);

  return (
    <main
      aria-label={t(m.goalsTitle)}
      className="workspace-scrollbar flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto bg-app-canvas"
    >
      <div
        className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-5 px-4 py-6 sm:px-8 sm:py-8"
        data-pulse-shell="goals"
      >
        <PersonalPulseNav active="goals" tenantId={tenantId} />

        {/* Header */}
        <header className="flex flex-col gap-4 border-b border-border pb-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-2xl">
            <h1 className="text-2xl font-medium tracking-tight text-foreground">
              {t(m.goalsTitle)}
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              {t(v2m.goalsSubtitle)}
            </p>
          </div>

          <Button
            className="rounded-lg"
            data-testid="goals-refresh-btn"
            data-voice-risk="confirm"
            loading={goalsQuery.isFetching || refreshGoalsMutation.isPending}
            onClick={() => void handleRefreshGoals()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {goalsQuery.isFetching || refreshGoalsMutation.isPending ? null : (
              <Icon icon={RefreshIcon} size={13} />
            )}
            {t(v2m.goalsRefreshButton)}
          </Button>
        </header>

        {/* One-line Quick Create */}
        <GoalQuickCreate
          isSubmitting={createGoal.isPending}
          onCreate={handleQuickCreateGoal}
          tenantId={tenantId}
        />

        {banner ? (
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs",
              banner.isError
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "border-border bg-card text-foreground",
            )}
            role={banner.isError ? "alert" : "status"}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
              <Icon
                className="shrink-0"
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
                data-voice-close=""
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

        {/* Goals Coach Layout */}
        {goalsQuery.isError ? (
          <div
            className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5"
            role="alert"
          >
            <p className="text-sm text-destructive">{t(m.loadFailed)}</p>
            <Button
              className="rounded-lg"
              data-voice-risk="confirm"
              onClick={() => void handleRefreshGoals()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.retry)}
            </Button>
          </div>
        ) : goalsQuery.isPending && !goalsQuery.data ? (
          <div className="grid gap-5 lg:grid-cols-[340px_minmax(0,1fr)]">
            <Skeleton className="h-64 rounded-xl" />
            <Skeleton className="h-80 rounded-xl" />
          </div>
        ) : goals.length > 0 && selectedGoal ? (
          <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]">
            <GoalListSidebar
              goals={goals}
              onSelectGoal={selectGoal}
              selectedGoalId={selectedGoal.id}
            />

            <GoalCoachInspector
              busyState={{
                deleting: deleteGoal.isPending,
                saving: updateGoal.isPending,
                spawning: spawnWorkItem.isPending,
                steering: sendToAnotherMe.isPending,
              }}
              goal={selectedGoal}
              goalError={goalErrors.get(selectedGoal.id)}
              key={`${tenantId}\0${selectedGoal.id}`}
              onDismissError={() => clearGoalError(selectedGoal.id)}
              onRefreshLatest={() => {
                clearGoalError(selectedGoal.id);
                void goalsQuery.refetch();
              }}
              onRequestDelete={() => openDeleteDialog(selectedGoal)}
              onSpawnWorkItem={(title, description, checkpointId) =>
                handleSpawnSelectedWorkItem(
                  selectedGoal,
                  title,
                  description,
                  checkpointId,
                )
              }
              onSteer={(directive) =>
                handleSteerSelectedGoal(selectedGoal, directive)
              }
              onUpdate={(body) => handleUpdateSelectedGoal(selectedGoal, body)}
              tenantId={tenantId}
            />
          </div>
        ) : (
          <div className="flex flex-col items-start gap-2 rounded-xl border border-border bg-app-surface-soft/50 px-6 py-5">
            <p className="text-sm font-medium text-foreground">
              {t(m.goalsEmptyTitle)}
            </p>
            <p className="max-w-xl text-sm leading-relaxed text-muted-foreground">
              {t(v2m.goalsSubtitle)}
            </p>
          </div>
        )}

        <GoalRecommendationsSection
          adoptingKeys={adoptingKeys}
          onAdopt={(rec) => void handleAdoptRecommendation(rec)}
          recommendations={recommendations}
        />
      </div>

      {deletingGoal ? (
        <ConfirmDialog
          confirmLabel={t(m.goalDeleteConfirm)}
          confirmTone="danger"
          description={t(m.goalDeleteDescription, {
            title: deletingGoal.goal.title,
          })}
          error={deleteError}
          onCancel={closeDeleteDialog}
          onConfirm={() => void handleConfirmDeleteGoal(deletingGoal.token)}
          pending={deleteGoal.isPending}
          title={t(m.goalDeleteConfirm)}
        />
      ) : null}
    </main>
  );
}

interface GoalCoachBusyState {
  readonly deleting: boolean;
  readonly saving: boolean;
  readonly spawning: boolean;
  readonly steering: boolean;
}

interface GoalBriefDraft {
  readonly cadence: PersonalGoalCadence;
  readonly contractRevision: number;
  readonly outcome: string;
  readonly targetDate: string;
  readonly title: string;
}

type GoalUpdatePayload = Parameters<
  ReturnType<typeof useUpdatePersonalGoal>["mutateAsync"]
>[0]["body"];

function serializeCheckpoints(checkpoints: ReturnType<typeof safeCheckpoints>) {
  return normalizeGoalCheckpointsInput(
    checkpoints.map((cp) => ({
      evidence_note: cp.evidence_note,
      id: cp.id,
      kind: cp.kind,
      title: cp.title,
      verified: cp.verified,
      work_item_id: cp.work_item_id,
    })),
  );
}

function GoalBriefEditForm({
  busyState,
  draft,
  goalRevision,
  isMutating,
  isStale,
  onCancel,
  onChangeDraft,
  onReloadLatest,
  onSubmit,
}: {
  readonly busyState: GoalCoachBusyState;
  readonly draft: GoalBriefDraft;
  readonly goalRevision: number;
  readonly isMutating: boolean;
  readonly isStale: boolean;
  readonly onCancel: () => void;
  readonly onChangeDraft: (patch: Partial<GoalBriefDraft>) => void;
  readonly onReloadLatest: () => void;
  readonly onSubmit: (event: FormEvent) => void;
}) {
  const { t } = useTranslation();
  return (
    <form
      className="flex flex-col gap-3 rounded-xl border border-border bg-app-surface-soft/50 p-4"
      onSubmit={onSubmit}
    >
      {isStale ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          role="alert"
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {t(v2m.goalDraftStaleRevisionBanner, {
              newRev: goalRevision,
              oldRev: draft.contractRevision,
            })}
          </span>
          <button
            className="shrink-0 rounded font-medium underline underline-offset-2"
            data-voice-readonly=""
            onClick={onReloadLatest}
            type="button"
          >
            {t(v2m.goalDraftLoadLatestButton)}
          </button>
        </div>
      ) : null}
      <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
        {t(m.fieldTitleLabel)}
        <input
          className="ui-field-control w-full text-sm text-foreground"
          maxLength={140}
          onChange={(e) => onChangeDraft({ title: e.target.value })}
          required
          type="text"
          value={draft.title}
        />
      </label>
      <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
        {t(v2m.goalsQuickCreateOutcomePlaceholder)}
        <textarea
          className="ui-field-control min-h-16 w-full text-sm text-foreground"
          maxLength={800}
          onChange={(e) => onChangeDraft({ outcome: e.target.value })}
          value={draft.outcome}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
          {t(m.fieldCadenceLabel)}
          <Select
            aria-label={t(m.fieldCadenceLabel)}
            className="w-full !border-border bg-card text-xs"
            disabled={isMutating}
            onValueChange={(value) => {
              if (isPersonalGoalCadence(value)) {
                onChangeDraft({ cadence: value });
              }
            }}
            value={draft.cadence}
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
            onChange={(e) => onChangeDraft({ targetDate: e.target.value })}
            type="date"
            value={draft.targetDate}
          />
        </label>
      </div>
      <div className="flex justify-end gap-2">
        <Button
          className="rounded-lg"
          disabled={busyState.saving}
          onClick={onCancel}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(m.cancel)}
        </Button>
        <Button
          className="rounded-lg"
          data-voice-risk="confirm"
          disabled={!draft.title.trim() || busyState.deleting}
          loading={busyState.saving}
          size="compact"
          tone="primary"
          type="submit"
        >
          {t(m.save)}
        </Button>
      </div>
    </form>
  );
}

interface GoalInspectorHeaderProps {
  readonly busyState: GoalCoachBusyState;
  readonly goal: PersonalGoal;
  readonly onRequestDelete: () => void;
  readonly onUpdate: (body: GoalUpdatePayload) => Promise<PersonalGoal | null>;
  readonly tenantId: string;
}

function GoalInspectorHeader({
  busyState,
  goal,
  onRequestDelete,
  onUpdate,
  tenantId,
}: GoalInspectorHeaderProps) {
  const { t } = useTranslation();
  const [briefDraft, setBriefDraft] = useState<GoalBriefDraft | null>(null);
  const actionInFlightRef = useRef(false);
  const briefDraftGenRef = useRef(0);
  const activeGoalIdRef = useRef(goal.id);
  const isMutating = busyState.saving || busyState.deleting;

  useEffect(() => {
    activeGoalIdRef.current = goal.id;
    actionInFlightRef.current = false;
    briefDraftGenRef.current += 1;
    return () => {
      activeGoalIdRef.current = "";
      actionInFlightRef.current = false;
      briefDraftGenRef.current += 1;
    };
  }, [goal.id]);

  function openBriefDraft() {
    briefDraftGenRef.current += 1;
    setBriefDraft({
      cadence: goal.cadence ?? "weekly",
      contractRevision: goal.contract_revision,
      outcome: safeText(goal.outcome),
      targetDate: safeText(goal.target_date),
      title: safeText(goal.title),
    });
  }

  function updateBriefDraft(patch: Partial<GoalBriefDraft>) {
    briefDraftGenRef.current += 1;
    setBriefDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  }

  function cancelBriefDraft() {
    briefDraftGenRef.current += 1;
    setBriefDraft(null);
  }

  async function runHeaderUpdate(
    body: GoalUpdatePayload,
  ): Promise<PersonalGoal | null> {
    if (actionInFlightRef.current || isMutating) return null;
    actionInFlightRef.current = true;
    const reqGoalId = goal.id;
    try {
      return await onUpdate(body);
    } finally {
      if (activeGoalIdRef.current === reqGoalId) {
        actionInFlightRef.current = false;
      }
    }
  }

  async function handleSaveBrief(event: FormEvent) {
    event.preventDefault();
    if (!briefDraft) return;
    const cleanedTitle = truncateCodePoints(briefDraft.title, 140);
    if (!cleanedTitle || goal.contract_locked) return;
    const reqGoalId = goal.id;
    const submittedGen = briefDraftGenRef.current;
    const submittedRevision = briefDraft.contractRevision;
    const savedGoal = await runHeaderUpdate({
      cadence: briefDraft.cadence,
      expected_contract_revision: submittedRevision,
      outcome: truncateCodePoints(briefDraft.outcome, 800),
      target_date: briefDraft.targetDate.trim(),
      title: cleanedTitle,
    });
    if (savedGoal && activeGoalIdRef.current === reqGoalId) {
      if (briefDraftGenRef.current === submittedGen) {
        setBriefDraft(null);
      } else {
        setBriefDraft((cur) =>
          cur && cur.contractRevision === submittedRevision
            ? { ...cur, contractRevision: savedGoal.contract_revision }
            : cur,
        );
      }
    }
  }

  const isStaleBriefDraft =
    briefDraft !== null && goal.contract_revision > briefDraft.contractRevision;

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={healthBadgeTone(goal.health)}>
              {t(healthLabelMessage(goal.health))}
            </StatusPill>
            <span className="inline-flex items-center gap-1 rounded-md bg-app-surface-soft px-2 py-0.5 text-[11px] text-muted-foreground">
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
                className="inline-flex items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground hover:underline"
                to={`/t/${encodeURIComponent(tenantId)}/ideas`}
              >
                <Icon icon={Idea01Icon} size={12} />
                {t(m.goalBornFromIdea)}
              </Link>
            ) : null}
          </div>

          <h2 className="mt-2 text-xl font-medium tracking-tight text-foreground [overflow-wrap:anywhere]">
            {goal.title}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!goal.contract_locked ? (
            <Button
              className="rounded-lg"
              data-voice-readonly=""
              disabled={isMutating}
              onClick={() =>
                briefDraft ? cancelBriefDraft() : openBriefDraft()
              }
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
                data-voice-risk="confirm"
                disabled={isMutating}
                onClick={() => void runHeaderUpdate({ status: "paused" })}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.goalStatusPause)}
              </Button>
              <Button
                className="rounded-lg"
                data-voice-risk="confirm"
                disabled={isMutating}
                onClick={() => void runHeaderUpdate({ status: "achieved" })}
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
              data-voice-risk="confirm"
              disabled={isMutating}
              onClick={() =>
                void runHeaderUpdate({ health: "on_track", status: "active" })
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
            onClick={() => void runHeaderUpdate({ status: "archived" })}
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

      {briefDraft && !goal.contract_locked ? (
        <GoalBriefEditForm
          busyState={busyState}
          draft={briefDraft}
          goalRevision={goal.contract_revision}
          isMutating={isMutating}
          isStale={isStaleBriefDraft}
          onCancel={cancelBriefDraft}
          onChangeDraft={updateBriefDraft}
          onReloadLatest={openBriefDraft}
          onSubmit={(event) => void handleSaveBrief(event)}
        />
      ) : goal.outcome ? (
        <p className="text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          {goal.outcome}
        </p>
      ) : null}
    </>
  );
}

function GoalMilestonesSection({
  checkpoints,
  goal,
  isMutating,
  linkedById,
  newStepTitle,
  onAddStep,
  onNewStepTitleChange,
  onRemoveStep,
  onVerifyCheckpoint,
  verifiedCount,
}: {
  readonly checkpoints: ReturnType<typeof safeCheckpoints>;
  readonly goal: PersonalGoal;
  readonly isMutating: boolean;
  readonly linkedById: ReadonlyMap<
    string,
    ReturnType<typeof safeLinkedWorkItems>[number]
  >;
  readonly newStepTitle: string;
  readonly onAddStep: (event: FormEvent) => void;
  readonly onNewStepTitleChange: (value: string) => void;
  readonly onRemoveStep: (checkpointId: string) => void;
  readonly onVerifyCheckpoint: (input: {
    readonly checkpointId: string;
    readonly evidenceNote?: string;
    readonly verified: boolean;
  }) => Promise<PersonalGoal | null>;
  readonly verifiedCount: number;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-foreground">
          {t(v2m.goalMilestonesTitle)}
        </h3>
      </div>

      <GoalProgressBar
        progressPercent={goal.progress_percent}
        totalCheckpoints={checkpoints.length}
        verifiedCount={verifiedCount}
      />

      {checkpoints.length > 0 ? (
        <ul className="flex flex-col divide-y divide-border/70 rounded-xl border border-border/80 bg-app-surface">
          {checkpoints.map((cp) => {
            const linkedWi =
              cp.linked_work_item ??
              (cp.work_item_id ? linkedById.get(cp.work_item_id) : undefined);
            const linkedStatus = linkedWi
              ? linkedWorkItemStatusBadge(linkedWi)
              : null;
            const compactCp = compactAriaTarget(cp.title);
            return (
              <li
                className="flex flex-wrap items-start justify-between gap-2 p-3"
                key={cp.id}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <button
                    aria-label={
                      compactCp
                        ? t(
                            cp.verified
                              ? uxa.unverifyCheckpointTarget
                              : uxa.verifyCheckpointTarget,
                            { title: compactCp },
                          )
                        : cp.verified
                          ? t(m.checkpointUnverify)
                          : t(m.checkpointVerify)
                    }
                    className={cn(
                      "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                      cp.verified
                        ? "border-foreground bg-foreground text-background"
                        : "border-border-hover bg-card text-transparent hover:border-foreground",
                    )}
                    data-voice-risk="confirm"
                    disabled={isMutating}
                    onClick={() =>
                      void onVerifyCheckpoint({
                        checkpointId: cp.id,
                        verified: !cp.verified,
                      })
                    }
                    type="button"
                  >
                    <Icon icon={Tick02Icon} size={12} />
                  </button>

                  <div className="min-w-0 flex-1">
                    <p
                      className={cn(
                        "text-sm leading-snug [overflow-wrap:anywhere]",
                        cp.verified
                          ? "text-muted-foreground line-through"
                          : "text-foreground",
                      )}
                    >
                      {cp.title}
                    </p>
                    {linkedStatus ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <StatusPill tone={linkedStatus.tone}>
                          {t(linkedStatus.label)}
                        </StatusPill>
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {!goal.contract_locked ? (
                    <button
                      aria-label={
                        compactCp
                          ? t(uxa.removeCheckpointTarget, {
                              title: compactCp,
                            })
                          : t(m.goalCheckpointRemove)
                      }
                      className="inline-flex size-6 items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      data-voice-risk="never"
                      disabled={isMutating}
                      onClick={() => onRemoveStep(cp.id)}
                      title={t(m.goalCheckpointRemove)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={11} />
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {goal.contract_locked ? (
        <p className="text-xs text-muted-foreground">
          {t(v2m.goalMilestoneLockedHint)}
        </p>
      ) : (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={onAddStep}
        >
          <input
            className="min-w-0 flex-1 rounded-lg border border-border bg-app-surface px-3 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
            maxLength={180}
            onChange={(event) => onNewStepTitleChange(event.target.value)}
            placeholder={t(v2m.goalMilestoneAddPlaceholder)}
            type="text"
            value={newStepTitle}
          />
          <Button
            className="rounded-lg"
            data-voice-risk="confirm"
            disabled={
              !newStepTitle.trim() ||
              isMutating ||
              checkpoints.length >= GOAL_CHECKPOINTS_MAX
            }
            size="compact"
            tone="secondary"
            type="submit"
          >
            <Icon icon={PlusSignIcon} size={12} />
            {t(m.checkpointAddButton)}
          </Button>
        </form>
      )}
    </div>
  );
}

function GoalLinkedWorkSection({
  busyState,
  fallbackLinkedIds,
  goal,
  linkedSummaries,
  onSpawnWorkItem,
  onUpdate,
  tenantId,
}: {
  readonly busyState: GoalCoachBusyState;
  readonly fallbackLinkedIds: readonly string[];
  readonly goal: PersonalGoal;
  readonly linkedSummaries: ReturnType<typeof safeLinkedWorkItems>;
  readonly onSpawnWorkItem: (
    title: string,
    description: string,
    checkpointId?: string,
  ) => Promise<void>;
  readonly onUpdate: (body: GoalUpdatePayload) => Promise<PersonalGoal | null>;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const isMutating = busyState.saving || busyState.deleting;
  const unlinkInFlightIdsRef = useRef<Set<string>>(new Set());
  const activeGoalIdRef = useRef(goal.id);

  useEffect(() => {
    const unlinkInFlightIds = unlinkInFlightIdsRef.current;
    activeGoalIdRef.current = goal.id;
    unlinkInFlightIds.clear();
    return () => {
      activeGoalIdRef.current = "";
      unlinkInFlightIds.clear();
    };
  }, [goal.id]);

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-foreground">
          {t(v2m.goalLinkedItemsTitle)}
        </h3>
        <div className="flex items-center gap-2">
          <Link
            className="inline-flex items-center gap-1 rounded text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground hover:underline"
            to={`/t/${encodeURIComponent(tenantId)}/dashboard?goal=${encodeURIComponent(goal.id)}`}
          >
            {t(m.goalViewInTasks)}
            <Icon icon={ArrowRight01Icon} size={11} />
          </Link>
          <Button
            className="rounded-lg"
            data-voice-risk="never"
            disabled={busyState.deleting}
            loading={busyState.spawning}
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
            {busyState.spawning ? null : (
              <Icon icon={TaskAdd01Icon} size={12} />
            )}
            {t(v2m.goalHandToAssistantButton)}
          </Button>
        </div>
      </div>

      {linkedSummaries.length > 0 || fallbackLinkedIds.length > 0 ? (
        <ul className="flex flex-col gap-1.5">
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
                  <span className="min-w-0 flex-1 truncate">{wi.title}</span>
                  <StatusPill tone={status.tone}>{t(status.label)}</StatusPill>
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
                  onClick={() => {
                    if (unlinkInFlightIdsRef.current.has(wi.id)) return;
                    unlinkInFlightIdsRef.current.add(wi.id);
                    const reqGoalId = goal.id;
                    void onUpdate({ unlink_work_item_id: wi.id }).finally(
                      () => {
                        if (activeGoalIdRef.current === reqGoalId) {
                          unlinkInFlightIdsRef.current.delete(wi.id);
                        }
                      },
                    );
                  }}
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
                <span className="min-w-0 flex-1 truncate">{wiId}</span>
                <Icon className="shrink-0" icon={ArrowRight01Icon} size={12} />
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
                onClick={() => {
                  if (unlinkInFlightIdsRef.current.has(wiId)) return;
                  unlinkInFlightIdsRef.current.add(wiId);
                  const reqGoalId = goal.id;
                  void onUpdate({ unlink_work_item_id: wiId }).finally(() => {
                    if (activeGoalIdRef.current === reqGoalId) {
                      unlinkInFlightIdsRef.current.delete(wiId);
                    }
                  });
                }}
                title={t(m.goalUnlinkWorkItem)}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t(v2m.goalLinkedItemsEmpty)}
        </p>
      )}
    </div>
  );
}

interface GoalCoachInspectorProps {
  readonly busyState: GoalCoachBusyState;
  readonly goal: PersonalGoal;
  readonly goalError?: GoalInlineError;
  readonly onDismissError: () => void;
  readonly onRefreshLatest: () => void;
  readonly onRequestDelete: () => void;
  readonly onSpawnWorkItem: (
    title: string,
    description: string,
    checkpointId?: string,
  ) => Promise<void>;
  readonly onSteer: (directive: string) => Promise<boolean>;
  readonly onUpdate: (body: GoalUpdatePayload) => Promise<PersonalGoal | null>;
  readonly tenantId: string;
}

function GoalCoachNudgeBanner({
  coachNudge,
  deleting,
  goal,
  goalError,
  nextPendingStep,
  onAdvance,
  onDismissError,
  onRefreshLatest,
  spawning,
}: {
  readonly coachNudge: string | undefined;
  readonly deleting: boolean;
  readonly goal: PersonalGoal;
  readonly goalError?: GoalInlineError;
  readonly nextPendingStep?: ReturnType<typeof safeCheckpoints>[number];
  readonly onAdvance: (
    title: string,
    description: string,
    checkpointId?: string,
  ) => void;
  readonly onDismissError: () => void;
  readonly onRefreshLatest: () => void;
  readonly spawning: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {goalError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive"
          role="alert"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
            <Icon className="shrink-0" icon={AlertCircleIcon} size={14} />
            {goalError.text}
          </span>
          <div className="flex items-center gap-2">
            {goalError.conflict ? (
              <button
                className="inline-flex items-center gap-1 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-voice-risk="confirm"
                onClick={onRefreshLatest}
                type="button"
              >
                {t(v2m.goalRefreshLatestButton)}
                <Icon icon={ArrowRight01Icon} size={12} />
              </button>
            ) : null}
            <button
              aria-label={t(m.close)}
              className="inline-flex size-5 items-center justify-center rounded text-current opacity-70 hover:opacity-100"
              data-voice-close=""
              onClick={onDismissError}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        </div>
      ) : null}

      {goal.status === "active" && coachNudge ? (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-lake-500/25 bg-lake-500/5 px-4 py-3.5"
          data-testid="goal-coach-nudge"
        >
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-medium text-muted-foreground">
              {t(v2m.goalCoachNudgeLabel)}
            </p>
            <p className="mt-1 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">
              {coachNudge}
            </p>
          </div>
          <Button
            className="shrink-0 rounded-lg"
            data-testid="goal-coach-advance-btn"
            data-voice-risk="never"
            disabled={deleting}
            loading={spawning}
            onClick={() =>
              onAdvance(
                nextPendingStep
                  ? nextPendingStep.title
                  : t(m.goalSpawnWorkTitle, { title: goal.title }),
                coachNudge || goal.outcome || goal.title,
                nextPendingStep?.id,
              )
            }
            size="compact"
            tone="primary"
            type="button"
          >
            {spawning ? null : <Icon icon={SentIcon} size={13} />}
            {t(v2m.goalCoachAdvanceButton)}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function GoalCoachInspector(props: GoalCoachInspectorProps) {
  const {
    busyState,
    goal,
    goalError,
    onDismissError,
    onRefreshLatest,
    onRequestDelete,
    onSpawnWorkItem,
    onSteer,
    onUpdate,
    tenantId,
  } = props;
  const { t } = useTranslation();
  const goalScopeKey = `${tenantId}\0${goal.id}`;
  const activeGoalScopeRef = useRef(goalScopeKey);
  const newStepDraftGenRef = useRef(0);
  const steerDraftGenRef = useRef(0);
  const locksRef = useRef({
    addStep: false,
    checkpointIds: new Set<string>(),
    removeStepIds: new Set<string>(),
    spawn: false,
    steer: false,
  });

  useEffect(() => {
    const locks = locksRef.current;
    const reset = (scope: string) => {
      activeGoalScopeRef.current = scope;
      newStepDraftGenRef.current += 1;
      steerDraftGenRef.current += 1;
      locks.spawn = false;
      locks.steer = false;
      locks.addStep = false;
      locks.checkpointIds.clear();
      locks.removeStepIds.clear();
    };
    reset(goalScopeKey);
    return () => reset("");
  }, [goalScopeKey]);

  const [newStepTitle, setNewStepTitle] = useState("");
  const [steerInput, setSteerInput] = useState("");

  function handleNewStepTitleChange(next: string) {
    newStepDraftGenRef.current += 1;
    setNewStepTitle(next);
  }

  function handleSteerInputChange(next: string) {
    steerDraftGenRef.current += 1;
    setSteerInput(next);
  }

  const checkpoints = safeCheckpoints(goal.checkpoints);
  const linkedSummaries = safeLinkedWorkItems(goal.linked_work_items);
  const linkedById = new Map(linkedSummaries.map((wi) => [wi.id, wi]));
  const fallbackLinkedIds = safeStringList(goal.linked_work_item_ids).filter(
    (id) => !linkedById.has(id),
  );

  const isMutating = busyState.saving || busyState.deleting;
  const coachNudge = resolveGoalCoachNudge(goal);
  const verifiedCount = checkpoints.filter((cp) => cp.verified).length;
  const nextPendingStep = checkpoints.find((cp) => !cp.verified);

  async function handleVerifyCheckpoint(input: {
    readonly checkpointId: string;
    readonly evidenceNote?: string;
    readonly verified: boolean;
  }): Promise<PersonalGoal | null> {
    const ids = locksRef.current.checkpointIds;
    if (isMutating || ids.has(input.checkpointId)) return null;
    ids.add(input.checkpointId);
    const reqScope = goalScopeKey;
    try {
      return await onUpdate({
        checkpoint_verification: {
          checkpoint_id: input.checkpointId,
          ...(input.evidenceNote ? { evidence_note: input.evidenceNote } : {}),
          verified: input.verified,
        },
      });
    } finally {
      if (activeGoalScopeRef.current === reqScope) {
        ids.delete(input.checkpointId);
      }
    }
  }

  async function handleAddStep(event: FormEvent) {
    event.preventDefault();
    const cleaned = truncateCodePoints(newStepTitle, 180);
    if (
      !cleaned ||
      goal.contract_locked ||
      isMutating ||
      locksRef.current.addStep ||
      checkpoints.length >= GOAL_CHECKPOINTS_MAX
    ) {
      return;
    }
    locksRef.current.addStep = true;
    const reqScope = goalScopeKey;
    const submittedGen = newStepDraftGenRef.current;
    try {
      const saved = await onUpdate({
        checkpoints: normalizeGoalCheckpointsInput([
          ...serializeCheckpoints(checkpoints),
          { kind: "manual", title: cleaned },
        ]),
        expected_contract_revision: goal.contract_revision,
      });
      if (
        saved &&
        activeGoalScopeRef.current === reqScope &&
        newStepDraftGenRef.current === submittedGen
      ) {
        setNewStepTitle("");
      }
    } finally {
      if (activeGoalScopeRef.current === reqScope)
        locksRef.current.addStep = false;
    }
  }

  async function handleRemoveStep(checkpointId: string) {
    const ids = locksRef.current.removeStepIds;
    if (goal.contract_locked || isMutating || ids.has(checkpointId)) return;
    ids.add(checkpointId);
    const reqScope = goalScopeKey;
    try {
      await onUpdate({
        checkpoints: serializeCheckpoints(
          checkpoints.filter((cp) => cp.id !== checkpointId),
        ),
        expected_contract_revision: goal.contract_revision,
      });
    } finally {
      if (activeGoalScopeRef.current === reqScope) ids.delete(checkpointId);
    }
  }

  async function handleSafeSpawn(
    title: string,
    description: string,
    checkpointId?: string,
  ) {
    if (locksRef.current.spawn || busyState.spawning || busyState.deleting)
      return;
    locksRef.current.spawn = true;
    const reqScope = goalScopeKey;
    try {
      await onSpawnWorkItem(title, description, checkpointId);
    } finally {
      if (activeGoalScopeRef.current === reqScope)
        locksRef.current.spawn = false;
    }
  }

  async function handleSteerSubmit(event: FormEvent) {
    event.preventDefault();
    const text = steerInput.trim();
    if (
      !text ||
      locksRef.current.steer ||
      busyState.steering ||
      busyState.deleting
    )
      return;
    locksRef.current.steer = true;
    const reqScope = goalScopeKey;
    const submittedGen = steerDraftGenRef.current;
    try {
      const sent = await onSteer(text);
      if (
        sent &&
        activeGoalScopeRef.current === reqScope &&
        steerDraftGenRef.current === submittedGen
      ) {
        setSteerInput("");
      }
    } finally {
      if (activeGoalScopeRef.current === reqScope)
        locksRef.current.steer = false;
    }
  }

  return (
    <section
      className="flex min-w-0 flex-col gap-5 rounded-2xl border border-border bg-card p-5 sm:p-6"
      data-testid="goal-coach-inspector"
    >
      <GoalInspectorHeader
        busyState={busyState}
        goal={goal}
        onRequestDelete={onRequestDelete}
        onUpdate={onUpdate}
        tenantId={tenantId}
      />

      <GoalCoachNudgeBanner
        coachNudge={coachNudge}
        deleting={busyState.deleting}
        goal={goal}
        goalError={goalError}
        nextPendingStep={nextPendingStep}
        onAdvance={(title, description, checkpointId) =>
          void handleSafeSpawn(title, description, checkpointId)
        }
        onDismissError={onDismissError}
        onRefreshLatest={onRefreshLatest}
        spawning={busyState.spawning}
      />

      <GoalMilestonesSection
        checkpoints={checkpoints}
        goal={goal}
        isMutating={isMutating}
        linkedById={linkedById}
        newStepTitle={newStepTitle}
        onAddStep={(event) => void handleAddStep(event)}
        onNewStepTitleChange={handleNewStepTitleChange}
        onRemoveStep={(checkpointId) => void handleRemoveStep(checkpointId)}
        onVerifyCheckpoint={handleVerifyCheckpoint}
        verifiedCount={verifiedCount}
      />

      <GoalLinkedWorkSection
        busyState={busyState}
        fallbackLinkedIds={fallbackLinkedIds}
        goal={goal}
        linkedSummaries={linkedSummaries}
        onSpawnWorkItem={handleSafeSpawn}
        onUpdate={onUpdate}
        tenantId={tenantId}
      />

      <form
        className="flex flex-col gap-2 rounded-xl border border-border bg-app-surface-soft/70 p-3 sm:flex-row sm:items-center"
        onSubmit={(event) => void handleSteerSubmit(event)}
      >
        <input
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-app-placeholder focus:outline-none"
          maxLength={400}
          onChange={(event) => handleSteerInputChange(event.target.value)}
          placeholder={t(v2m.goalCoachMessagePlaceholder)}
          type="text"
          value={steerInput}
        />
        <Button
          className="rounded-lg"
          data-voice-risk="never"
          disabled={!steerInput.trim() || busyState.deleting}
          loading={busyState.steering}
          size="compact"
          tone="primary"
          type="submit"
        >
          {busyState.steering ? null : <Icon icon={SentIcon} size={13} />}
          {t(v2m.goalCoachMessageSend)}
        </Button>
      </form>

      <GoalAdvancedConstraints
        goal={goal}
        isMutating={isMutating}
        onUpdate={onUpdate}
        onVerifyCheckpoint={handleVerifyCheckpoint}
      />
    </section>
  );
}
