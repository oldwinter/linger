import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Idea01Icon,
  PlusSignIcon,
  RefreshIcon,
  SentIcon,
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
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { showToast } from "@/components/ui/toast-store";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { personalPulseMessages as m } from "./personal-pulse.messages";
import { PersonalPulseNav } from "./personal-pulse-nav";
import {
  getPulseAuthEpoch,
  useCreatePersonalIdea,
  useDeletePersonalIdea,
  useDistillPersonalIdeas,
  usePersonalIdeas,
  usePromoteIdeaToGoal,
  usePulseAuthStatus,
  useSendToAnotherMe,
  useUpdatePersonalIdea,
  type PersonalIdea,
  type PersonalIdeaStatus,
} from "./queries";
import { IdeaCardV2 } from "./v2-lingerx/ideas-goals-v2-components";
import { personalPulseV2Messages as v2m } from "./v2-lingerx/personal-pulse-v2.messages";
import {
  normalizeGoalCheckpointsInput,
  normalizeIdeaTags,
  normalizeSuggestionCategory,
  resolveIdeaRunPrompt,
  safeIdeas,
  safeScalarString,
  safeStringList,
  truncateCodePoints,
  type IdeaCategoryFilter,
} from "./v2-lingerx/personal-pulse-v2-model";

type IdeasStatusView = "pending" | "promoted" | "dismissed";

const MONOCHROME_TAB_INDICATOR_STYLE = {
  "--app-focus": "var(--app-ink)",
} as CSSProperties;

const CATEGORY_FILTER_OPTIONS = [
  { id: "all", label: v2m.ideasCategoryAll },
  { id: "errand", label: v2m.ideasCategoryErrand },
  { id: "connection", label: v2m.ideasCategoryConnection },
  { id: "unblock", label: v2m.ideasCategoryUnblock },
  { id: "wiki_gap", label: v2m.ideasCategoryWikiGap },
] as const;

interface IdeaCaptureDraft {
  readonly expanded: boolean;
  readonly firstStep: string;
  readonly summary: string;
  readonly tags: string;
  readonly title: string;
  readonly whyNow: string;
}

interface IdeaEditDraft {
  readonly firstStep: string;
  readonly id: string;
  readonly summary: string;
  readonly tags: string;
  readonly title: string;
  readonly whyNow: string;
}

const INITIAL_CAPTURE_DRAFT: IdeaCaptureDraft = {
  expanded: false,
  firstStep: "",
  summary: "",
  tags: "",
  title: "",
  whyNow: "",
};

function parseCommaTags(raw: string): string[] {
  return normalizeIdeaTags(raw.split(","));
}

interface PendingDeleteIdeaToken {
  readonly authEpoch: number;
  readonly idea: PersonalIdea;
  readonly tenantId: string;
  readonly token: number;
}

function safeNonNegativeCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

export function IdeasPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const authStatus = usePulseAuthStatus();
  const accountScope = authStatus.resolvedAccountId ?? "";
  return (
    <IdeasPageContent
      authEpoch={authStatus.authEpoch}
      key={`${tenantId}\0${authStatus.authEpoch}\0${accountScope}`}
      tenantId={tenantId}
    />
  );
}

function useIdeasPageController(authEpoch: number, tenantId: string) {
  const { language, t } = useTranslation();
  const queryClient = useQueryClient();
  const runtime = useOptionalTeamHubRuntime();
  const lifeAlchemyEnabled = useExperimentalFeature("life-alchemy");
  const activeScopeRef = useRef(`${tenantId}\0${authEpoch}`);
  const scopeSeqRef = useRef(0);
  const distillSeqRef = useRef(0);
  const captureInFlightRef = useRef(false);
  const captureDraftGenRef = useRef(0);
  const editDraftGenRef = useRef(0);
  const editTargetIdRef = useRef<string | null>(null);
  const distillInFlightRef = useRef(false);
  const composingRef = useRef(false);
  const ideaWriteInFlightIdsRef = useRef<Set<string>>(new Set());
  const runInFlightIdsRef = useRef<Set<string>>(new Set());
  const nextDeleteTokenRef = useRef(0);
  const activeDeleteTokenRef = useRef<{
    readonly authEpoch: number;
    readonly targetId: string;
    readonly tenantId: string;
    readonly token: number;
  } | null>(null);

  useEffect(() => {
    const ideaWriteInFlightIds = ideaWriteInFlightIdsRef.current;
    const runInFlightIds = runInFlightIdsRef.current;
    activeScopeRef.current = `${tenantId}\0${authEpoch}`;
    scopeSeqRef.current += 1;
    captureInFlightRef.current = false;
    distillInFlightRef.current = false;
    activeDeleteTokenRef.current = null;
    editTargetIdRef.current = null;
    ideaWriteInFlightIds.clear();
    runInFlightIds.clear();
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
      captureInFlightRef.current = false;
      distillInFlightRef.current = false;
      activeDeleteTokenRef.current = null;
      editTargetIdRef.current = null;
      ideaWriteInFlightIds.clear();
      runInFlightIds.clear();
    };
  }, [authEpoch, tenantId]);

  const [statusView, setStatusView] = useState<IdeasStatusView>("pending");
  const [categoryFilter, setCategoryFilter] =
    useState<IdeaCategoryFilter>("all");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const [captureDraft, setCaptureDraft] = useState<IdeaCaptureDraft>(
    INITIAL_CAPTURE_DRAFT,
  );
  const [editDraft, setEditDraft] = useState<IdeaEditDraft | null>(null);

  // Feedback & busy state
  const [banner, setBanner] = useState<{
    readonly text: string;
    readonly isError?: boolean;
    readonly roomId?: string;
    readonly goalId?: string;
  } | null>(null);
  const [itemErrors, setItemErrors] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [deletingIdea, setDeletingIdea] =
    useState<PendingDeleteIdeaToken | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [runningIdeaIds, setRunningIdeaIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [promotingIdeaIds, setPromotingIdeaIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [updatingIdeaIds, setUpdatingIdeaIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const ideasQuery = usePersonalIdeas(tenantId, "all");
  const createIdea = useCreatePersonalIdea(tenantId);
  const distillIdeas = useDistillPersonalIdeas(tenantId);
  const updateIdea = useUpdatePersonalIdea(tenantId);
  const deleteIdea = useDeletePersonalIdea(tenantId);
  const promoteIdea = usePromoteIdeaToGoal(tenantId);
  const sendToAnotherMe = useSendToAnotherMe(tenantId);

  const allItems = useMemo(
    () => safeIdeas(ideasQuery.data?.items),
    [ideasQuery.data?.items],
  );

  const counts = useMemo(() => {
    const rawCounts = ideasQuery.data?.counts;
    const serverFresh = safeNonNegativeCount(rawCounts?.fresh);
    const serverIncubating = safeNonNegativeCount(rawCounts?.incubating);
    const serverPromoted = safeNonNegativeCount(rawCounts?.promoted);
    const serverDismissed = safeNonNegativeCount(rawCounts?.dismissed);
    const hasServer =
      serverFresh + serverIncubating + serverPromoted + serverDismissed > 0;
    if (hasServer) {
      return {
        dismissed: serverDismissed,
        pending: serverFresh + serverIncubating,
        promoted: serverPromoted,
      };
    }
    let pending = 0;
    let promoted = 0;
    let dismissed = 0;
    for (const item of allItems) {
      if (item.status === "promoted") promoted += 1;
      else if (item.status === "dismissed") dismissed += 1;
      else pending += 1;
    }
    return { dismissed, pending, promoted };
  }, [allItems, ideasQuery.data?.counts]);

  const statusTabs: readonly { id: IdeasStatusView; label: string }[] = useMemo(
    () => [
      {
        id: "pending",
        label: t(v2m.ideasStatusPending, { count: counts.pending }),
      },
      {
        id: "promoted",
        label: t(v2m.ideasStatusPromoted, { count: counts.promoted }),
      },
      {
        id: "dismissed",
        label: t(v2m.ideasStatusDismissed, { count: counts.dismissed }),
      },
    ],
    [counts.dismissed, counts.pending, counts.promoted, t],
  );

  const visibleIdeas = useMemo(() => {
    return allItems.filter((idea) => {
      if (statusView === "pending") {
        if (idea.status !== "fresh" && idea.status !== "incubating") {
          return false;
        }
      } else if (idea.status !== statusView) {
        return false;
      }
      if (categoryFilter === "all") return true;
      return normalizeSuggestionCategory(idea) === categoryFilter;
    });
  }, [allItems, categoryFilter, statusView]);

  function toggleEvidence(ideaId: string) {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(ideaId)) next.delete(ideaId);
      else next.add(ideaId);
      return next;
    });
  }

  function isCurrentScope(reqScope: string, scopeSeq: number): boolean {
    return (
      activeScopeRef.current === reqScope &&
      scopeSeqRef.current === scopeSeq &&
      getPulseAuthEpoch(queryClient, runtime) === authEpoch
    );
  }

  function updateCaptureDraft(patch: Partial<IdeaCaptureDraft>) {
    captureDraftGenRef.current += 1;
    setCaptureDraft((cur) => ({ ...cur, ...patch }));
  }

  function updateEditDraft(patch: Partial<IdeaEditDraft>) {
    editDraftGenRef.current += 1;
    setEditDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  }

  function closeDeleteDialog() {
    activeDeleteTokenRef.current = null;
    setDeletingIdea(null);
    setDeleteError(null);
  }

  function openDeleteDialog(target: PersonalIdea) {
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
    setDeletingIdea({ authEpoch: liveEpoch, idea: target, tenantId, token });
  }

  async function handleCaptureSubmit(event: FormEvent) {
    event.preventDefault();
    if (composingRef.current || captureInFlightRef.current) return;
    const title = truncateCodePoints(captureDraft.title, 140);
    if (!title) return;
    captureInFlightRef.current = true;
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    const submittedGen = captureDraftGenRef.current;
    setBanner(null);
    const parsedTags = parseCommaTags(captureDraft.tags);
    try {
      await createIdea.mutateAsync({
        origin_kind: "manual",
        suggested_first_step:
          truncateCodePoints(captureDraft.firstStep, 320) || undefined,
        suggestion_category: "manual",
        summary: truncateCodePoints(captureDraft.summary, 600) || undefined,
        tags: parsedTags.length > 0 ? parsedTags : undefined,
        title,
        why_now: truncateCodePoints(captureDraft.whyNow, 400) || undefined,
      });
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      if (captureDraftGenRef.current === submittedGen) {
        setCaptureDraft(INITIAL_CAPTURE_DRAFT);
      }
      if (statusView !== "pending") {
        setStatusView("pending");
      }
      setCategoryFilter("all");
    } catch {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      setBanner({ isError: true, text: t(m.captureFailed) });
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        captureInFlightRef.current = false;
      }
    }
  }

  function startEditingIdea(idea: PersonalIdea) {
    const safeTags = safeStringList(idea.tags);
    editDraftGenRef.current += 1;
    editTargetIdRef.current = idea.id;
    setEditDraft({
      firstStep: safeScalarString(idea.suggested_first_step),
      id: idea.id,
      summary: safeScalarString(idea.summary),
      tags: safeTags.join(", "),
      title: safeScalarString(idea.title),
      whyNow: safeScalarString(idea.why_now),
    });
  }

  function clearItemError(ideaId: string) {
    setItemErrors((current) => {
      if (!current.has(ideaId)) return current;
      const next = new Map(current);
      next.delete(ideaId);
      return next;
    });
  }

  function setItemError(ideaId: string, message: string) {
    setItemErrors((current) => {
      const next = new Map(current);
      next.set(ideaId, message);
      return next;
    });
  }

  async function handleSaveIdeaEdit(event: FormEvent, ideaId: string) {
    event.preventDefault();
    if (!editDraft || ideaWriteInFlightIdsRef.current.has(ideaId)) return;
    const cleanedTitle = truncateCodePoints(editDraft.title, 140);
    if (!cleanedTitle) return;
    ideaWriteInFlightIdsRef.current.add(ideaId);
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    const submittedGen = editDraftGenRef.current;
    clearItemError(ideaId);
    const parsedTags = parseCommaTags(editDraft.tags);
    try {
      await updateIdea.mutateAsync({
        body: {
          suggested_first_step: truncateCodePoints(editDraft.firstStep, 320),
          summary: truncateCodePoints(editDraft.summary, 600),
          tags: parsedTags,
          title: cleanedTitle,
          why_now: truncateCodePoints(editDraft.whyNow, 400),
        },
        ideaId,
      });
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      if (
        editDraftGenRef.current === submittedGen &&
        editTargetIdRef.current === ideaId
      ) {
        editTargetIdRef.current = null;
        setEditDraft(null);
      }
      setBanner({ text: t(m.ideaSaveSuccess) });
    } catch {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      setItemError(ideaId, t(m.ideaUpdateFailed));
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        ideaWriteInFlightIdsRef.current.delete(ideaId);
      }
    }
  }

  async function handleDistill() {
    if (distillInFlightRef.current) return;
    distillInFlightRef.current = true;
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    const reqSeq = ++distillSeqRef.current;
    const isStale = () =>
      !isCurrentScope(reqScope, scopeSeq) || distillSeqRef.current !== reqSeq;
    setBanner(null);
    try {
      const res = await distillIdeas.mutateAsync({
        forceRefresh: true,
        locale: language,
      });
      if (isStale()) return;
      const createdCount = res?.created_count ?? 0;
      const updatedCount = res?.updated_count ?? 0;
      let text = t(v2m.ideasDistillNone);
      if (createdCount > 0 && updatedCount > 0) {
        text = t(v2m.ideasDistillCreatedAndUpdated, {
          created: createdCount,
          updated: updatedCount,
        });
      } else if (createdCount > 0) {
        text = t(v2m.ideasDistillCreated, { count: createdCount });
      } else if (updatedCount > 0) {
        text = t(v2m.ideasDistillUpdated, { count: updatedCount });
      }
      setBanner({ text });
      if ((createdCount > 0 || updatedCount > 0) && statusView !== "pending") {
        setStatusView("pending");
      }
    } catch {
      if (isStale()) return;
      setBanner({ isError: true, text: t(m.distillFailed) });
    } finally {
      if (!isStale()) {
        distillInFlightRef.current = false;
      }
    }
  }

  async function handlePromoteOneClick(idea: PersonalIdea) {
    if (ideaWriteInFlightIdsRef.current.has(idea.id)) return;
    ideaWriteInFlightIdsRef.current.add(idea.id);
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    clearItemError(idea.id);
    setPromotingIdeaIds((current) => {
      const next = new Set(current);
      next.add(idea.id);
      return next;
    });
    const checkpoints = idea.suggested_first_step
      ? normalizeGoalCheckpointsInput([
          { kind: "manual", title: idea.suggested_first_step },
        ])
      : [];
    const promoteTitle = truncateCodePoints(safeScalarString(idea.title), 140);
    const promoteOutcome =
      truncateCodePoints(
        safeScalarString(idea.summary) || safeScalarString(idea.why_now),
        800,
      ) || undefined;
    try {
      const res = await promoteIdea.mutateAsync({
        body: {
          cadence: "weekly",
          checkpoints: checkpoints.length > 0 ? checkpoints : undefined,
          contract_locked: false,
          locale: language,
          outcome: promoteOutcome,
          title: promoteTitle || undefined,
        },
        ideaId: idea.id,
      });
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      setBanner({
        goalId: res?.goal?.id,
        text: t(v2m.ideaPromotedNotice),
      });
      showToast({ message: t(v2m.ideaPromotedNotice), tone: "success" });
    } catch {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      const message = t(m.promoteFailed);
      setItemError(idea.id, message);
      showToast({ message, tone: "danger" });
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        ideaWriteInFlightIdsRef.current.delete(idea.id);
        setPromotingIdeaIds((current) => {
          const next = new Set(current);
          next.delete(idea.id);
          return next;
        });
      }
    }
  }

  async function handleRunWithAnotherMe(idea: PersonalIdea) {
    if (runInFlightIdsRef.current.has(idea.id)) return;
    runInFlightIdsRef.current.add(idea.id);
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    clearItemError(idea.id);
    setRunningIdeaIds((current) => {
      const next = new Set(current);
      next.add(idea.id);
      return next;
    });
    const promptText = resolveIdeaRunPrompt(idea, (target) =>
      [
        t(m.ideaRunPromptPrefix),
        t(m.ideaRunPromptTitle, { title: target.title }),
        target.summary
          ? t(m.ideaRunPromptContext, { summary: target.summary })
          : "",
        target.suggested_first_step
          ? t(m.ideaRunPromptFirstStep, { step: target.suggested_first_step })
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    try {
      let roomId: string;
      try {
        ({ roomId } = await sendToAnotherMe.mutateAsync(promptText));
      } catch {
        if (!isCurrentScope(reqScope, scopeSeq)) return;
        const message = t(m.anotherMeUnavailable);
        setItemError(idea.id, message);
        showToast({ message, tone: "danger" });
        return;
      }
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      try {
        await updateIdea.mutateAsync({
          body: { last_run_room_id: roomId },
          ideaId: idea.id,
        });
      } catch {
        // Prompt was already delivered to Another Me; keep link visible.
      }
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      setBanner({ roomId, text: t(v2m.sentToAssistant) });
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        runInFlightIdsRef.current.delete(idea.id);
        setRunningIdeaIds((current) => {
          const next = new Set(current);
          next.delete(idea.id);
          return next;
        });
      }
    }
  }

  async function handleUpdateIdeaStatus(
    idea: PersonalIdea,
    status: PersonalIdeaStatus,
  ) {
    if (ideaWriteInFlightIdsRef.current.has(idea.id)) return;
    ideaWriteInFlightIdsRef.current.add(idea.id);
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    clearItemError(idea.id);
    setUpdatingIdeaIds((current) => {
      const next = new Set(current);
      next.add(idea.id);
      return next;
    });
    try {
      await updateIdea.mutateAsync({
        body: { status },
        ideaId: idea.id,
      });
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      if (status === "dismissed") {
        setBanner({ text: t(v2m.ideaDismissedCooldownNotice) });
      } else if (status === "fresh") {
        setBanner({ text: t(v2m.ideaRestoredNotice) });
      }
    } catch {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      const message = t(m.ideaUpdateFailed);
      setItemError(idea.id, message);
      showToast({ message, tone: "danger" });
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        ideaWriteInFlightIdsRef.current.delete(idea.id);
        setUpdatingIdeaIds((current) => {
          const next = new Set(current);
          next.delete(idea.id);
          return next;
        });
      }
    }
  }

  async function handleConfirmDeleteIdea(capturedToken: number) {
    const liveEpoch = getPulseAuthEpoch(queryClient, runtime);
    if (!deletingIdea) return;
    if (liveEpoch !== authEpoch) {
      closeDeleteDialog();
      return;
    }
    if (ideaWriteInFlightIdsRef.current.has(deletingIdea.idea.id)) {
      return;
    }
    const active = activeDeleteTokenRef.current;
    if (
      !active ||
      active.token !== capturedToken ||
      deletingIdea.token !== capturedToken ||
      active.authEpoch !== liveEpoch ||
      active.authEpoch !== authEpoch ||
      active.tenantId !== tenantId ||
      active.targetId !== deletingIdea.idea.id
    ) {
      closeDeleteDialog();
      return;
    }
    const targetIdeaId = active.targetId;
    const ownedItem = allItems.find((item) => item.id === targetIdeaId);
    if (
      !ownedItem ||
      (ownedItem.tenant_id && ownedItem.tenant_id !== tenantId)
    ) {
      closeDeleteDialog();
      return;
    }
    // Consume the single-use confirmation token synchronously before dispatch.
    activeDeleteTokenRef.current = null;
    ideaWriteInFlightIdsRef.current.add(targetIdeaId);
    const reqScope = `${tenantId}\0${authEpoch}`;
    const scopeSeq = scopeSeqRef.current;
    setDeleteError(null);
    try {
      await deleteIdea.mutateAsync(targetIdeaId);
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      clearItemError(targetIdeaId);
      setDeletingIdea(null);
    } catch {
      if (!isCurrentScope(reqScope, scopeSeq)) return;
      // Mint a fresh single-use token so retry in the same valid session works
      // while any previously captured callback remains permanently dead.
      const retryToken = ++nextDeleteTokenRef.current;
      activeDeleteTokenRef.current = {
        authEpoch,
        targetId: targetIdeaId,
        tenantId,
        token: retryToken,
      };
      setDeletingIdea((current) =>
        current && current.idea.id === targetIdeaId
          ? { ...current, token: retryToken }
          : current,
      );
      setDeleteError(t(m.ideaDeleteFailed));
    } finally {
      if (isCurrentScope(reqScope, scopeSeq)) {
        ideaWriteInFlightIdsRef.current.delete(targetIdeaId);
      }
    }
  }

  function cancelEditDraft() {
    editDraftGenRef.current += 1;
    editTargetIdRef.current = null;
    setEditDraft(null);
  }

  function toggleCaptureExpanded() {
    setCaptureDraft((cur) => ({ ...cur, expanded: !cur.expanded }));
  }

  function setComposing(value: boolean) {
    composingRef.current = value;
  }

  return {
    banner,
    cancelEditDraft,
    captureDraft,
    categoryFilter,
    clearItemError,
    closeDeleteDialog,
    createIdea,
    deleteError,
    deleteIdea,
    deletingIdea,
    distillIdeas,
    editDraft,
    expandedIds,
    handleCaptureSubmit,
    handleConfirmDeleteIdea,
    handleDistill,
    handlePromoteOneClick,
    handleRunWithAnotherMe,
    handleSaveIdeaEdit,
    handleUpdateIdeaStatus,
    ideasQuery,
    itemErrors,
    lifeAlchemyEnabled,
    openDeleteDialog,
    promotingIdeaIds,
    runningIdeaIds,
    setBanner,
    setCategoryFilter,
    setComposing,
    setStatusView,
    startEditingIdea,
    statusTabs,
    statusView,
    toggleCaptureExpanded,
    toggleEvidence,
    updateCaptureDraft,
    updateEditDraft,
    updateIdea,
    updatingIdeaIds,
    visibleIdeas,
  };
}

function IdeasCaptureBar({
  captureDraft,
  isPending,
  onComposingChange,
  onSubmit,
  onToggleExpanded,
  onUpdateDraft,
}: {
  readonly captureDraft: IdeaCaptureDraft;
  readonly isPending: boolean;
  readonly onComposingChange: (value: boolean) => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onToggleExpanded: () => void;
  readonly onUpdateDraft: (patch: Partial<IdeaCaptureDraft>) => void;
}) {
  const { t } = useTranslation();
  return (
    <form
      className="rounded-xl border border-border bg-card p-3 transition-colors focus-within:border-border-hover"
      onSubmit={onSubmit}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 pl-1.5">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Idea01Icon}
            size={16}
          />
          <input
            className="w-full min-w-0 bg-transparent text-sm text-foreground placeholder:text-app-placeholder focus:outline-none"
            data-testid="ideas-capture-input"
            maxLength={140}
            onChange={(event) => onUpdateDraft({ title: event.target.value })}
            onCompositionEnd={() => onComposingChange(false)}
            onCompositionStart={() => onComposingChange(true)}
            placeholder={t(v2m.ideasCapturePlaceholder)}
            type="text"
            value={captureDraft.title}
          />
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <button
            aria-expanded={captureDraft.expanded}
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-app-surface-soft px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-readonly=""
            onClick={onToggleExpanded}
            type="button"
          >
            {t(
              captureDraft.expanded
                ? v2m.ideasCaptureDetailsFold
                : v2m.ideasCaptureDetailsToggle,
            )}
            <Icon
              icon={captureDraft.expanded ? ArrowUp01Icon : ArrowDown01Icon}
              size={12}
            />
          </button>
          <Button
            className="rounded-lg"
            data-testid="ideas-capture-submit"
            data-voice-risk="confirm"
            disabled={!captureDraft.title.trim()}
            loading={isPending}
            size="compact"
            tone="primary"
            type="submit"
          >
            {isPending ? null : <Icon icon={PlusSignIcon} size={13} />}
            {t(v2m.ideasCaptureSubmit)}
          </Button>
        </div>
      </div>

      {captureDraft.expanded ? (
        <div className="mt-3 grid gap-2.5 border-t border-border/70 pt-3 sm:grid-cols-2">
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
            maxLength={600}
            onChange={(event) => onUpdateDraft({ summary: event.target.value })}
            placeholder={t(m.captureSummaryPlaceholder)}
            type="text"
            value={captureDraft.summary}
          />
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
            maxLength={400}
            onChange={(event) => onUpdateDraft({ whyNow: event.target.value })}
            placeholder={t(m.captureWhyNowPlaceholder)}
            type="text"
            value={captureDraft.whyNow}
          />
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
            maxLength={320}
            onChange={(event) =>
              onUpdateDraft({ firstStep: event.target.value })
            }
            placeholder={t(m.captureFirstStepPlaceholder)}
            type="text"
            value={captureDraft.firstStep}
          />
          <input
            className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
            maxLength={120}
            onChange={(event) => onUpdateDraft({ tags: event.target.value })}
            placeholder={t(m.captureTagsPlaceholder)}
            type="text"
            value={captureDraft.tags}
          />
        </div>
      ) : null}
    </form>
  );
}

function IdeaInlineEditForm({
  draft,
  isPending,
  onCancel,
  onSubmit,
  onUpdateDraft,
}: {
  readonly draft: IdeaEditDraft;
  readonly isPending: boolean;
  readonly onCancel: () => void;
  readonly onSubmit: (event: FormEvent) => void;
  readonly onUpdateDraft: (patch: Partial<IdeaEditDraft>) => void;
}) {
  const { t } = useTranslation();
  return (
    <form
      className="flex flex-col gap-2 rounded-lg border border-border bg-app-surface p-3"
      onSubmit={onSubmit}
    >
      <input
        className="ui-field-control w-full text-sm text-foreground"
        maxLength={140}
        onChange={(e) => onUpdateDraft({ title: e.target.value })}
        required
        type="text"
        value={draft.title}
      />
      <textarea
        className="ui-field-control min-h-16 w-full text-xs text-foreground"
        maxLength={600}
        onChange={(e) => onUpdateDraft({ summary: e.target.value })}
        placeholder={t(m.captureSummaryPlaceholder)}
        value={draft.summary}
      />
      <input
        className="ui-field-control w-full text-xs text-foreground"
        maxLength={400}
        onChange={(e) => onUpdateDraft({ whyNow: e.target.value })}
        placeholder={t(m.captureWhyNowPlaceholder)}
        type="text"
        value={draft.whyNow}
      />
      <div className="grid gap-2 sm:grid-cols-2">
        <input
          className="ui-field-control w-full text-xs text-foreground"
          maxLength={320}
          onChange={(e) => onUpdateDraft({ firstStep: e.target.value })}
          placeholder={t(m.captureFirstStepPlaceholder)}
          type="text"
          value={draft.firstStep}
        />
        <input
          className="ui-field-control w-full text-xs text-foreground"
          maxLength={120}
          onChange={(e) => onUpdateDraft({ tags: e.target.value })}
          placeholder={t(m.captureTagsPlaceholder)}
          type="text"
          value={draft.tags}
        />
      </div>
      <div className="flex justify-end gap-1.5 pt-1">
        <Button
          className="rounded-lg"
          disabled={isPending}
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
          disabled={!draft.title.trim()}
          loading={isPending}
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

interface IdeasBannerState {
  readonly text: string;
  readonly isError?: boolean;
  readonly roomId?: string;
  readonly goalId?: string;
}

function IdeasFeedbackBanner({
  banner,
  onDismiss,
  tenantId,
}: {
  readonly banner: IdeasBannerState | null;
  readonly onDismiss: () => void;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  if (!banner) return null;
  return (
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
        {banner.goalId ? (
          <Link
            className="inline-flex items-center gap-1 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(banner.goalId)}`}
          >
            {t(v2m.ideaViewGoalLink)}
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        ) : null}
        {banner.roomId ? (
          <Link
            className="inline-flex items-center gap-1 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(banner.roomId)}/chat`}
          >
            {t(v2m.openAssistantChat)}
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        ) : null}
        <button
          aria-label={t(m.close)}
          className="inline-flex size-6 items-center justify-center rounded-md text-current opacity-70 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close=""
          onClick={onDismiss}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>
    </div>
  );
}

function IdeasEmptyState({
  isDistilling,
  onDistill,
}: {
  readonly isDistilling: boolean;
  readonly onDistill: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-app-surface-soft/50 p-6">
      <p className="text-sm font-medium text-foreground">
        {t(v2m.ideasEmptyTitle)}
      </p>
      <p className="max-w-lg text-sm leading-relaxed text-muted-foreground">
        {t(v2m.ideasEmptyBody)}
      </p>
      <Button
        className="rounded-lg"
        data-voice-risk="confirm"
        loading={isDistilling}
        onClick={onDistill}
        size="compact"
        tone="secondary"
        type="button"
      >
        {isDistilling ? null : <Icon icon={RefreshIcon} size={13} />}
        {t(
          isDistilling
            ? v2m.ideasDistillingButton
            : v2m.ideasEmptyDistillButton,
        )}
      </Button>
    </div>
  );
}

function IdeasPageContent({
  authEpoch,
  tenantId,
}: {
  readonly authEpoch: number;
  readonly tenantId: string;
}) {
  const { t } = useTranslation();
  const {
    banner,
    cancelEditDraft,
    captureDraft,
    categoryFilter,
    clearItemError,
    closeDeleteDialog,
    createIdea,
    deleteError,
    deleteIdea,
    deletingIdea,
    distillIdeas,
    editDraft,
    expandedIds,
    handleCaptureSubmit,
    handleConfirmDeleteIdea,
    handleDistill,
    handlePromoteOneClick,
    handleRunWithAnotherMe,
    handleSaveIdeaEdit,
    handleUpdateIdeaStatus,
    ideasQuery,
    itemErrors,
    lifeAlchemyEnabled,
    openDeleteDialog,
    promotingIdeaIds,
    runningIdeaIds,
    setBanner,
    setCategoryFilter,
    setComposing,
    setStatusView,
    startEditingIdea,
    statusTabs,
    statusView,
    toggleCaptureExpanded,
    toggleEvidence,
    updateCaptureDraft,
    updateEditDraft,
    updateIdea,
    updatingIdeaIds,
    visibleIdeas,
  } = useIdeasPageController(authEpoch, tenantId);

  return (
    <main
      aria-label={t(m.ideasTitle)}
      className={cn(
        "workspace-scrollbar flex min-h-0 flex-1 flex-col",
        "overflow-x-hidden overflow-y-auto bg-app-canvas",
      )}
    >
      <div
        className={cn(
          "mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-5",
          "px-4 py-6 sm:px-8 sm:py-8",
        )}
        data-pulse-shell="ideas"
      >
        <PersonalPulseNav active="ideas" tenantId={tenantId} />

        {/* Header */}
        <header className="flex flex-col gap-4 border-b border-border pb-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-2xl">
            <h1 className="text-2xl font-medium tracking-tight text-foreground">
              {t(m.ideasTitle)}
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              {t(v2m.ideasSubtitle)}
            </p>
          </div>

          <Button
            className="rounded-lg"
            data-testid="ideas-distill-btn"
            data-voice-risk="confirm"
            loading={distillIdeas.isPending}
            onClick={() => void handleDistill()}
            size="default"
            tone="secondary"
            type="button"
          >
            {distillIdeas.isPending ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
            {t(
              distillIdeas.isPending
                ? v2m.ideasDistillingButton
                : v2m.ideasDistillButton,
            )}
          </Button>
        </header>

        <IdeasCaptureBar
          captureDraft={captureDraft}
          isPending={createIdea.isPending}
          onComposingChange={setComposing}
          onSubmit={(event) => void handleCaptureSubmit(event)}
          onToggleExpanded={toggleCaptureExpanded}
          onUpdateDraft={updateCaptureDraft}
        />

        <IdeasFeedbackBanner
          banner={banner}
          onDismiss={() => setBanner(null)}
          tenantId={tenantId}
        />

        {/* Human Category Filter + Status Switcher */}
        <div
          className="flex flex-col gap-3 border-b border-border/70 pb-2 lg:flex-row lg:items-center lg:justify-between"
          style={MONOCHROME_TAB_INDICATOR_STYLE}
        >
          <div
            aria-label={t(v2m.ideasCategoryFilterLabel)}
            className="flex flex-wrap items-center gap-1.5"
            role="group"
          >
            {CATEGORY_FILTER_OPTIONS.map((opt) => {
              const active = categoryFilter === opt.id;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "border-foreground bg-foreground text-background"
                      : "border-border bg-card text-muted-foreground hover:border-border-hover hover:text-foreground",
                  )}
                  data-testid={`idea-category-${opt.id}`}
                  data-voice-readonly=""
                  key={opt.id}
                  onClick={() => setCategoryFilter(opt.id)}
                  type="button"
                >
                  {t(opt.label)}
                </button>
              );
            })}
          </div>

          <UnderlineTabs
            items={statusTabs}
            label={t(m.ideasTitle)}
            onChange={setStatusView}
            value={statusView}
          />
        </div>

        {/* Ideas Grid */}
        {ideasQuery.isError ? (
          <div
            className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5"
            role="alert"
          >
            <p className="text-sm text-destructive">{t(m.loadFailed)}</p>
            <Button
              className="rounded-lg"
              onClick={() => void ideasQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.retry)}
            </Button>
          </div>
        ) : ideasQuery.isPending && !ideasQuery.data ? (
          <div className="grid gap-4 md:grid-cols-2">
            <Skeleton className="h-52 rounded-xl" />
            <Skeleton className="h-52 rounded-xl" />
          </div>
        ) : visibleIdeas.length > 0 ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {visibleIdeas.map((idea) => {
              const isRunning = runningIdeaIds.has(idea.id);
              const isPromoting = promotingIdeaIds.has(idea.id);
              const isUpdating = updatingIdeaIds.has(idea.id);
              const isDeleting =
                deleteIdea.isPending && deletingIdea?.idea.id === idea.id;
              const isCardBusy =
                isRunning || isPromoting || isUpdating || isDeleting;
              const compactTitle = compactAriaTarget(idea.title);
              const dismissAriaLabel = compactTitle
                ? t(uxa.dismissIdeaTarget, { title: compactTitle })
                : t(m.dismissIdea);

              return (
                <IdeaCardV2
                  cardState={{
                    busy: isCardBusy,
                    deleting: isDeleting,
                    editing: editDraft?.id === idea.id,
                    expanded: expandedIds.has(idea.id),
                    lifeAlchemyEnabled,
                    promoting: isPromoting,
                  }}
                  collapseEvidenceLabel={t(m.whyNowHide)}
                  dismissAriaLabel={dismissAriaLabel}
                  editFormSlot={
                    editDraft?.id === idea.id ? (
                      <IdeaInlineEditForm
                        draft={editDraft}
                        isPending={updateIdea.isPending}
                        onCancel={cancelEditDraft}
                        onSubmit={(event) =>
                          void handleSaveIdeaEdit(event, idea.id)
                        }
                        onUpdateDraft={updateEditDraft}
                      />
                    ) : undefined
                  }
                  errorMessage={itemErrors.get(idea.id)}
                  idea={idea}
                  key={idea.id}
                  onDeleteRequest={openDeleteDialog}
                  onDismiss={(target) =>
                    void handleUpdateIdeaStatus(target, "dismissed")
                  }
                  onDismissError={clearItemError}
                  onPromote={(target) => void handlePromoteOneClick(target)}
                  onRestore={(target) =>
                    void handleUpdateIdeaStatus(target, "fresh")
                  }
                  onStartEdit={startEditingIdea}
                  onToggleEvidence={toggleEvidence}
                  renderRunAction={(target) => (
                    <Button
                      aria-label={
                        compactTitle
                          ? t(uxa.runIdeaTarget, { title: compactTitle })
                          : undefined
                      }
                      className="rounded-lg"
                      data-testid="idea-delegate-btn"
                      data-voice-risk="never"
                      disabled={isUpdating || isDeleting || isPromoting}
                      loading={isRunning}
                      onClick={() => void handleRunWithAnotherMe(idea)}
                      size="compact"
                      tone="primary"
                      type="button"
                    >
                      {isRunning ? null : <Icon icon={SentIcon} size={13} />}
                      {t(v2m.ideaDelegateButton)}
                      {target.id ? null : null}
                    </Button>
                  )}
                  tenantId={tenantId}
                />
              );
            })}
          </div>
        ) : (
          <IdeasEmptyState
            isDistilling={distillIdeas.isPending}
            onDistill={() => void handleDistill()}
          />
        )}
      </div>

      {deletingIdea ? (
        <ConfirmDialog
          confirmLabel={t(m.delete)}
          confirmTone="danger"
          description={t(m.ideaDeleteDescription, {
            title: deletingIdea.idea.title,
          })}
          error={deleteError}
          onCancel={closeDeleteDialog}
          onConfirm={() => void handleConfirmDeleteIdea(deletingIdea.token)}
          pending={deleteIdea.isPending}
          title={t(m.ideaDeleteTitle)}
        />
      ) : null}
    </main>
  );
}
