import {
  AlertCircleIcon,
  Archive02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  Flag01Icon,
  Idea01Icon,
  PencilEdit01Icon,
  PlusSignIcon,
  RefreshIcon,
  SentIcon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { Link, useNavigate, useParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";

import { formatMomentTime } from "./moments-time";
import { personalPulseMessages as m } from "./personal-pulse.messages";
import { PersonalPulseNav } from "./personal-pulse-nav";
import {
  useCreatePersonalIdea,
  useDeletePersonalIdea,
  useDistillPersonalIdeas,
  usePersonalIdeas,
  usePromoteIdeaToGoal,
  useSendToAnotherMe,
  useUpdatePersonalIdea,
  type IdeaStatusFilter,
  type PersonalGoalCadence,
  type PersonalIdea,
  type PersonalIdeaOriginKind,
  type PersonalIdeaStatus,
} from "./queries";

function routeForEvidence(
  tenantId: string,
  kind: string,
  ref?: string,
  lifeAlchemyEnabled = false,
): string | null {
  const t = encodeURIComponent(tenantId);
  if (!ref) return null;
  switch (kind) {
    case "work_item":
      return `/t/${t}/dashboard/${encodeURIComponent(ref)}`;
    case "meeting":
      return `/t/${t}/library/meetings?entry=${encodeURIComponent(ref)}`;
    case "pocket_note":
      return `/t/${t}/library/day`;
    case "wiki":
    case "wiki_proposal":
      return `/t/${t}/library/wiki`;
    case "conversation":
    case "automation":
      return `/t/${t}/rooms/${encodeURIComponent(ref)}/chat`;
    case "document":
      return `/t/${t}/library`;
    case "undercurrent":
      return lifeAlchemyEnabled ? `/t/${t}/library/life-alchemy` : null;
    default:
      return null;
  }
}

function localizeScannedSource(
  raw: string | null | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const normalized = typeof raw === "string" ? raw : "";
  switch (normalized) {
    case "work_items":
      return t(m.sourceNameWorkItems);
    case "pocket_notes":
      return t(m.sourceNamePocketNotes);
    case "meetings":
      return t(m.sourceNameMeetings);
    case "life_undercurrents":
      return t(m.sourceNameUndercurrents);
    case "personal_wiki":
      return t(m.sourceNamePersonalWiki);
    case "conversations":
      return t(m.sourceNameConversations);
    case "documents":
      return t(m.sourceNameDocuments);
    case "wiki_proposals":
      return t(m.sourceNameWikiProposals);
    case "automations":
      return t(m.sourceNameAutomations);
    default:
      return normalized.replace(/_/g, " ");
  }
}

function isPersonalGoalCadence(value: string): value is PersonalGoalCadence {
  return (
    value === "daily" ||
    value === "weekly" ||
    value === "on_change" ||
    value === "manual"
  );
}

const MONOCHROME_TAB_INDICATOR_STYLE = {
  "--app-focus": "var(--app-ink)",
} as CSSProperties;

const ORIGIN_DOT_COLORS: Record<PersonalIdeaOriginKind, string> = {
  local_pattern: "bg-rain-500",
  manual: "bg-foreground",
  meeting: "bg-bluebell-500",
  pocket_note: "bg-acorn-500",
  undercurrent: "bg-lavender-500",
  unmet_promise: "bg-sun-500",
  wiki_collision: "bg-lake-500",
};

function originLabel(kind: PersonalIdeaOriginKind | undefined) {
  switch (kind) {
    case "manual":
      return m.originManual;
    case "wiki_collision":
      return m.originWikiCollision;
    case "local_pattern":
      return m.originLocalPattern;
    case "pocket_note":
      return m.originPocketNote;
    case "unmet_promise":
      return m.originUnmetPromise;
    case "undercurrent":
      return m.originUndercurrent;
    case "meeting":
      return m.originMeeting;
    default:
      return m.originManual;
  }
}

interface IdeaStatusCounts {
  readonly dismissed: number;
  readonly fresh: number;
  readonly incubating: number;
  readonly promoted: number;
}

interface IdeaCountBaselineState {
  readonly counts: IdeaStatusCounts;
  readonly tenantId: string;
}

const EMPTY_IDEA_COUNTS: IdeaStatusCounts = {
  dismissed: 0,
  fresh: 0,
  incubating: 0,
  promoted: 0,
};

function safeNonNegativeCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function normalizeIdeaCounts(
  raw: Partial<IdeaStatusCounts> | null | undefined,
): IdeaStatusCounts {
  return {
    dismissed: safeNonNegativeCount(raw?.dismissed),
    fresh: safeNonNegativeCount(raw?.fresh),
    incubating: safeNonNegativeCount(raw?.incubating),
    promoted: safeNonNegativeCount(raw?.promoted),
  };
}

function hasPositiveIdeaCounts(counts: IdeaStatusCounts): boolean {
  return (
    counts.fresh > 0 ||
    counts.incubating > 0 ||
    counts.promoted > 0 ||
    counts.dismissed > 0
  );
}

function ideaCountsEqual(a: IdeaStatusCounts, b: IdeaStatusCounts): boolean {
  return (
    a.fresh === b.fresh &&
    a.incubating === b.incubating &&
    a.promoted === b.promoted &&
    a.dismissed === b.dismissed
  );
}

function isPersonalIdeaRecord(value: unknown): value is PersonalIdea {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { id?: unknown }).id === "string" &&
    (value as { id: string }).id.length > 0
  );
}

function safeIdeaList(
  items: readonly PersonalIdea[] | null | undefined,
): PersonalIdea[] {
  return Array.isArray(items) ? items.filter(isPersonalIdeaRecord) : [];
}

function countIdeasByStatus(items: readonly PersonalIdea[]): IdeaStatusCounts {
  let dismissed = 0;
  let fresh = 0;
  let incubating = 0;
  let promoted = 0;
  for (const item of items) {
    if (!isPersonalIdeaRecord(item)) continue;
    if (item.status === "incubating") incubating += 1;
    else if (item.status === "promoted") promoted += 1;
    else if (item.status === "dismissed") dismissed += 1;
    else fresh += 1;
  }
  return { dismissed, fresh, incubating, promoted };
}

function mergeFilteredIdeaCounts(
  baseline: IdeaStatusCounts,
  statusFilter: IdeaStatusFilter,
  derived: IdeaStatusCounts,
): IdeaStatusCounts {
  if (statusFilter === "all") {
    return derived;
  }
  return {
    dismissed:
      statusFilter === "dismissed"
        ? derived.dismissed
        : Math.max(baseline.dismissed, derived.dismissed),
    fresh:
      statusFilter === "fresh"
        ? derived.fresh
        : Math.max(baseline.fresh, derived.fresh),
    incubating:
      statusFilter === "incubating"
        ? derived.incubating
        : Math.max(baseline.incubating, derived.incubating),
    promoted:
      statusFilter === "promoted"
        ? derived.promoted
        : Math.max(baseline.promoted, derived.promoted),
  };
}

export function IdeasPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <IdeasPageContent key={tenantId} tenantId={tenantId} />;
}

function IdeasPageContent({ tenantId }: { readonly tenantId: string }) {
  const { language, t } = useTranslation();
  const lifeAlchemyEnabled = useExperimentalFeature("life-alchemy");
  const locale = formatLocale(language);
  const navigate = useNavigate();
  const activeScopeRef = useRef(tenantId);
  const scopeSeqRef = useRef(0);
  const distillSeqRef = useRef(0);
  const captureInFlightRef = useRef(false);
  const distillInFlightRef = useRef(false);
  useEffect(() => {
    activeScopeRef.current = tenantId;
    scopeSeqRef.current += 1;
    captureInFlightRef.current = false;
    distillInFlightRef.current = false;
    return () => {
      activeScopeRef.current = "";
      scopeSeqRef.current += 1;
      captureInFlightRef.current = false;
      distillInFlightRef.current = false;
    };
  }, [tenantId]);

  const [statusFilter, setStatusFilter] = useState<IdeaStatusFilter>("fresh");
  const [originFilter, setOriginFilter] = useState<
    "all" | PersonalIdeaOriginKind
  >("all");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Quick Spark Capture Bar state
  const [captureTitle, setCaptureTitle] = useState("");
  const [captureExpanded, setCaptureExpanded] = useState(false);
  const [captureSummary, setCaptureSummary] = useState("");
  const [captureWhyNow, setCaptureWhyNow] = useState("");
  const [captureFirstStep, setCaptureFirstStep] = useState("");
  const [captureTags, setCaptureTags] = useState("");

  // Inline editing state
  const [editingIdeaId, setEditingIdeaId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editWhyNow, setEditWhyNow] = useState("");
  const [editFirstStep, setEditFirstStep] = useState("");
  const [editTags, setEditTags] = useState("");

  // Banner & action state
  const [banner, setBanner] = useState<{
    text: string;
    isError?: boolean;
    roomId?: string;
  } | null>(null);
  const [promotingIdea, setPromotingIdea] = useState<PersonalIdea | null>(null);
  const [deletingIdea, setDeletingIdea] = useState<PersonalIdea | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [runningIdeaIds, setRunningIdeaIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [updatingIdeaIds, setUpdatingIdeaIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const [fallbackBaseline, setFallbackBaseline] =
    useState<IdeaCountBaselineState | null>(null);

  const ideasQuery = usePersonalIdeas(tenantId, statusFilter);
  const createIdea = useCreatePersonalIdea(tenantId);
  const distillIdeas = useDistillPersonalIdeas(tenantId);
  const updateIdea = useUpdatePersonalIdea(tenantId);
  const deleteIdea = useDeletePersonalIdea(tenantId);
  const promoteIdea = usePromoteIdeaToGoal(tenantId);
  const sendToAnotherMe = useSendToAnotherMe(tenantId);

  const activeResponse = ideasQuery.isPlaceholderData
    ? undefined
    : ideasQuery.data;
  const activeItems = useMemo(
    () => safeIdeaList(activeResponse?.items),
    [activeResponse?.items],
  );
  const rawItems = useMemo(
    () => safeIdeaList(ideasQuery.data?.items),
    [ideasQuery.data?.items],
  );
  const serverCounts = useMemo(
    () => normalizeIdeaCounts(activeResponse?.counts),
    [activeResponse?.counts],
  );
  const hasServerCounts =
    Boolean(activeResponse) && hasPositiveIdeaCounts(serverCounts);
  const scopedFallback =
    fallbackBaseline?.tenantId === tenantId ? fallbackBaseline : null;
  const shouldFetchAllBaseline =
    statusFilter !== "all" && Boolean(activeResponse) && !hasServerCounts;
  const allIdeasFallbackQuery = usePersonalIdeas(tenantId, "all", {
    enabled: shouldFetchAllBaseline,
  });
  const allFallbackResponse = allIdeasFallbackQuery.isPlaceholderData
    ? undefined
    : allIdeasFallbackQuery.data;
  const activeUpdatedAt = ideasQuery.isPlaceholderData
    ? 0
    : ideasQuery.dataUpdatedAt;
  const allFallbackUpdatedAt = allIdeasFallbackQuery.isPlaceholderData
    ? 0
    : allIdeasFallbackQuery.dataUpdatedAt;

  useEffect(() => {
    if (!allFallbackResponse) return;
    const allServerCounts = normalizeIdeaCounts(allFallbackResponse.counts);
    const nextCounts = hasPositiveIdeaCounts(allServerCounts)
      ? allServerCounts
      : countIdeasByStatus(safeIdeaList(allFallbackResponse.items));
    setFallbackBaseline((prev) => {
      if (!hasPositiveIdeaCounts(nextCounts)) {
        return prev?.tenantId === tenantId ? null : prev;
      }
      if (
        prev &&
        prev.tenantId === tenantId &&
        ideaCountsEqual(prev.counts, nextCounts)
      ) {
        return prev;
      }
      return {
        counts: nextCounts,
        tenantId,
      };
    });
  }, [allFallbackResponse, allFallbackUpdatedAt, tenantId]);

  useEffect(() => {
    if (!activeResponse) return;
    if (hasServerCounts) {
      setFallbackBaseline((prev) =>
        prev?.tenantId === tenantId ? null : prev,
      );
      return;
    }
    if (statusFilter !== "all" && allFallbackUpdatedAt > activeUpdatedAt) {
      return;
    }
    const derived = countIdeasByStatus(activeItems);
    setFallbackBaseline((prev) => {
      const base =
        prev?.tenantId === tenantId ? prev.counts : EMPTY_IDEA_COUNTS;
      const nextCounts = mergeFilteredIdeaCounts(base, statusFilter, derived);
      if (!hasPositiveIdeaCounts(nextCounts)) {
        return prev?.tenantId === tenantId ? null : prev;
      }
      if (
        prev &&
        prev.tenantId === tenantId &&
        ideaCountsEqual(prev.counts, nextCounts)
      ) {
        return prev;
      }
      return {
        counts: nextCounts,
        tenantId,
      };
    });
  }, [
    activeItems,
    activeResponse,
    activeUpdatedAt,
    allFallbackUpdatedAt,
    hasServerCounts,
    statusFilter,
    tenantId,
  ]);

  const lastActiveSyncRef = useRef<{
    readonly allUpdatedAt: number;
    readonly fetchStatus: typeof ideasQuery.fetchStatus;
    readonly statusFilter: IdeaStatusFilter;
    readonly tenantId: string;
    readonly updatedAt: number;
  } | null>(null);
  const refetchAllFallback = allIdeasFallbackQuery.refetch;
  const allFallbackFetchStatus = allIdeasFallbackQuery.fetchStatus;
  useEffect(() => {
    const prev = lastActiveSyncRef.current;
    const finishedSameTabRefetch =
      prev !== null &&
      prev.tenantId === tenantId &&
      prev.statusFilter === statusFilter &&
      ((prev.fetchStatus === "fetching" && ideasQuery.fetchStatus === "idle") ||
        activeUpdatedAt > prev.updatedAt);
    lastActiveSyncRef.current = {
      allUpdatedAt: allFallbackUpdatedAt,
      fetchStatus: ideasQuery.fetchStatus,
      statusFilter,
      tenantId,
      updatedAt: activeUpdatedAt,
    };
    if (
      finishedSameTabRefetch &&
      Boolean(activeResponse) &&
      !hasServerCounts &&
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
    hasServerCounts,
    ideasQuery.fetchStatus,
    refetchAllFallback,
    statusFilter,
    tenantId,
  ]);

  const counts = useMemo(() => {
    if (hasServerCounts) {
      return serverCounts;
    }
    const base = scopedFallback?.counts ?? EMPTY_IDEA_COUNTS;
    if (!activeResponse) {
      return scopedFallback
        ? base
        : normalizeIdeaCounts(ideasQuery.data?.counts);
    }
    if (statusFilter === "all") {
      return countIdeasByStatus(activeItems);
    }
    if (allFallbackUpdatedAt > activeUpdatedAt) {
      return base;
    }
    const derived = countIdeasByStatus(activeItems);
    return mergeFilteredIdeaCounts(base, statusFilter, derived);
  }, [
    activeItems,
    activeResponse,
    activeUpdatedAt,
    allFallbackUpdatedAt,
    hasServerCounts,
    ideasQuery.data?.counts,
    scopedFallback,
    serverCounts,
    statusFilter,
  ]);

  const totalIdeasCount =
    counts.fresh + counts.incubating + counts.promoted + counts.dismissed;

  const statusTabs: readonly { id: IdeaStatusFilter; label: string }[] =
    useMemo(
      () => [
        { id: "fresh", label: `${t(m.ideasTabFresh)} (${counts.fresh})` },
        {
          id: "incubating",
          label: `${t(m.ideasTabIncubating)} (${counts.incubating})`,
        },
        {
          id: "promoted",
          label: `${t(m.ideasTabPromoted)} (${counts.promoted})`,
        },
        {
          id: "dismissed",
          label: `${t(m.ideasTabDismissed)} (${counts.dismissed})`,
        },
        { id: "all", label: `${t(m.ideasTabAll)} (${totalIdeasCount})` },
      ],
      [
        counts.dismissed,
        counts.fresh,
        counts.incubating,
        counts.promoted,
        t,
        totalIdeasCount,
      ],
    );

  const visibleIdeas = useMemo(() => {
    if (originFilter === "all") return rawItems;
    return rawItems.filter((item) => item.origin_kind === originFilter);
  }, [originFilter, rawItems]);

  function toggleEvidence(ideaId: string) {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(ideaId)) next.delete(ideaId);
      else next.add(ideaId);
      return next;
    });
  }

  async function handleCaptureSubmit(event: FormEvent) {
    event.preventDefault();
    if (captureInFlightRef.current) return;
    const title = captureTitle.trim();
    if (!title) return;
    captureInFlightRef.current = true;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setBanner(null);
    const parsedTags = captureTags
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean)
      .slice(0, 8);
    try {
      await createIdea.mutateAsync({
        origin_kind: "manual",
        suggested_first_step: captureFirstStep.trim() || undefined,
        summary: captureSummary.trim() || undefined,
        tags: parsedTags.length > 0 ? parsedTags : undefined,
        title,
        why_now: captureWhyNow.trim() || undefined,
      });
      if (isScopeStale()) return;
      setCaptureTitle("");
      setCaptureSummary("");
      setCaptureWhyNow("");
      setCaptureFirstStep("");
      setCaptureTags("");
      setCaptureExpanded(false);
      if (statusFilter !== "fresh" && statusFilter !== "all") {
        setStatusFilter("fresh");
      }
    } catch {
      if (isScopeStale()) return;
      setBanner({ isError: true, text: t(m.captureFailed) });
    } finally {
      if (!isScopeStale()) {
        captureInFlightRef.current = false;
      }
    }
  }

  function startEditingIdea(idea: PersonalIdea) {
    const safeTags = Array.isArray(idea.tags) ? idea.tags : [];
    setEditingIdeaId(idea.id);
    setEditTitle(idea.title ?? "");
    setEditSummary(idea.summary ?? "");
    setEditWhyNow(idea.why_now ?? "");
    setEditFirstStep(idea.suggested_first_step ?? "");
    setEditTags(safeTags.join(", "));
  }

  async function handleSaveIdeaEdit(event: FormEvent, ideaId: string) {
    event.preventDefault();
    const cleanedTitle = editTitle.trim();
    if (!cleanedTitle) return;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setBanner(null);
    const parsedTags = editTags
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean)
      .slice(0, 8);
    try {
      await updateIdea.mutateAsync({
        body: {
          suggested_first_step: editFirstStep.trim(),
          summary: editSummary.trim(),
          tags: parsedTags,
          title: cleanedTitle,
          why_now: editWhyNow.trim(),
        },
        ideaId,
      });
      if (isScopeStale()) return;
      setEditingIdeaId(null);
      setBanner({ text: t(m.ideaSaveSuccess) });
    } catch {
      if (isScopeStale()) return;
      setBanner({ isError: true, text: t(m.ideaUpdateFailed) });
    }
  }

  async function handleDistill() {
    if (distillInFlightRef.current) return;
    distillInFlightRef.current = true;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const reqSeq = ++distillSeqRef.current;
    const isStale = () =>
      activeScopeRef.current !== reqScope ||
      scopeSeqRef.current !== scopeSeq ||
      distillSeqRef.current !== reqSeq;
    setBanner(null);
    try {
      const res = await distillIdeas.mutateAsync({
        forceRefresh: true,
        locale: language,
      });
      if (isStale()) return;
      const scannedSources = Array.isArray(res?.scanned_sources)
        ? res.scanned_sources
        : [];
      const sourceText = scannedSources
        .map((src) => localizeScannedSource(src, t))
        .filter(Boolean)
        .join(", ");
      const createdCount = res?.created_count ?? 0;
      const updatedCount = res?.updated_count ?? 0;
      let text = t(m.distillResultNone, { sources: sourceText });
      if (createdCount > 0 && updatedCount > 0) {
        text = t(m.distillResultCreatedAndUpdated, {
          created: createdCount,
          sources: sourceText,
          updated: updatedCount,
        });
      } else if (createdCount > 0) {
        text = t(m.distillResultCreated, {
          count: createdCount,
          sources: sourceText,
        });
      } else if (updatedCount > 0) {
        text = t(m.distillResultUpdated, {
          sources: sourceText,
          updated: updatedCount,
        });
      }
      setBanner({ text });
      if ((createdCount > 0 || updatedCount > 0) && statusFilter !== "fresh") {
        setStatusFilter("fresh");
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

  async function handleCaptureStarter(tpl: {
    readonly firstStep: string;
    readonly origin: PersonalIdeaOriginKind;
    readonly summary: string;
    readonly tags: string[];
    readonly title: string;
    readonly whyNow: string;
  }) {
    if (captureInFlightRef.current) return;
    captureInFlightRef.current = true;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setBanner(null);
    try {
      await createIdea.mutateAsync({
        origin_kind: tpl.origin,
        suggested_first_step: tpl.firstStep,
        summary: tpl.summary,
        tags: tpl.tags,
        title: tpl.title,
        why_now: tpl.whyNow,
      });
    } catch {
      if (isScopeStale()) return;
      setBanner({ isError: true, text: t(m.captureFailed) });
    } finally {
      if (!isScopeStale()) {
        captureInFlightRef.current = false;
      }
    }
  }

  async function handleRunWithAnotherMe(idea: PersonalIdea) {
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setBanner(null);
    setRunningIdeaIds((current) => {
      const next = new Set(current);
      next.add(idea.id);
      return next;
    });
    const promptLines = [
      t(m.ideaRunPromptPrefix),
      t(m.ideaRunPromptTitle, { title: idea.title }),
      idea.summary ? t(m.ideaRunPromptContext, { summary: idea.summary }) : "",
      idea.suggested_first_step
        ? t(m.ideaRunPromptFirstStep, { step: idea.suggested_first_step })
        : "",
    ].filter(Boolean);
    try {
      let roomId: string;
      try {
        ({ roomId } = await sendToAnotherMe.mutateAsync(
          promptLines.join("\n"),
        ));
      } catch {
        if (isScopeStale()) return;
        const message = t(m.anotherMeUnavailable);
        setBanner({ isError: true, text: message });
        showToast({ message, tone: "danger" });
        return;
      }
      if (isScopeStale()) return;
      try {
        await updateIdea.mutateAsync({
          body: { last_run_room_id: roomId },
          ideaId: idea.id,
        });
      } catch {
        // Prompt was already delivered to Another Me; keep link visible.
      }
      if (isScopeStale()) return;
      setBanner({ roomId, text: t(m.sentToAnotherMe) });
    } finally {
      if (!isScopeStale()) {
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
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    setBanner(null);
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
    } catch {
      if (isScopeStale()) return;
      const message = t(m.ideaUpdateFailed);
      setBanner({ isError: true, text: message });
      showToast({ message, tone: "danger" });
    } finally {
      if (!isScopeStale()) {
        setUpdatingIdeaIds((current) => {
          const next = new Set(current);
          next.delete(idea.id);
          return next;
        });
      }
    }
  }

  async function handleConfirmDeleteIdea() {
    if (!deletingIdea) return;
    const reqScope = tenantId;
    const scopeSeq = scopeSeqRef.current;
    const isScopeStale = () =>
      activeScopeRef.current !== reqScope || scopeSeqRef.current !== scopeSeq;
    const targetIdeaId = deletingIdea.id;
    setDeleteError(null);
    try {
      await deleteIdea.mutateAsync(targetIdeaId);
      if (isScopeStale()) return;
      setDeletingIdea(null);
    } catch {
      if (isScopeStale()) return;
      setDeleteError(t(m.ideaDeleteFailed));
    }
  }

  const originFilters: readonly ("all" | PersonalIdeaOriginKind)[] = [
    "all",
    "wiki_collision",
    "local_pattern",
    "unmet_promise",
    "pocket_note",
    "meeting",
    "undercurrent",
    "manual",
  ];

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
          "mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-6",
          "px-4 py-6 sm:px-8 sm:py-8",
        )}
        data-pulse-shell="ideas"
      >
        <PersonalPulseNav active="ideas" tenantId={tenantId} />

        {/* Header */}
        <header className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-2xl">
            <h1 className="text-2xl font-medium tracking-tight text-foreground">
              {t(m.ideasTitle)}
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
              {t(m.ideasSubtitle)}
            </p>
            {ideasQuery.data?.last_distilled_at ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {t(m.ideaLastScanned, {
                  time: formatMomentTime(
                    ideasQuery.data.last_distilled_at,
                    locale,
                  ),
                })}
              </p>
            ) : null}
          </div>

          <Button
            className="rounded-lg"
            loading={distillIdeas.isPending}
            onClick={() => void handleDistill()}
            size="default"
            tone="primary"
            type="button"
          >
            {distillIdeas.isPending ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
            {t(distillIdeas.isPending ? m.distillingButton : m.distillButton)}
          </Button>
        </header>

        {/* Quick Spark Capture Stationery Bar */}
        <form
          className="rounded-xl border border-border bg-card p-3 transition-colors focus-within:border-border-hover"
          onSubmit={(event) => void handleCaptureSubmit(event)}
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
                maxLength={140}
                onChange={(e) => setCaptureTitle(e.target.value)}
                onFocus={() => setCaptureExpanded(true)}
                placeholder={t(m.capturePlaceholder)}
                type="text"
                value={captureTitle}
              />
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2">
              <button
                aria-expanded={captureExpanded}
                className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-border-hover hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setCaptureExpanded((v) => !v)}
                type="button"
              >
                {t(m.captureDetailsToggle)}
                <Icon
                  icon={captureExpanded ? ArrowUp01Icon : ArrowDown01Icon}
                  size={12}
                />
              </button>
              <Button
                className="rounded-lg"
                disabled={!captureTitle.trim()}
                loading={createIdea.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {createIdea.isPending ? null : (
                  <Icon icon={PlusSignIcon} size={13} />
                )}
                {t(m.captureSubmit)}
              </Button>
            </div>
          </div>

          {captureExpanded ? (
            <div className="mt-3 grid gap-2.5 border-t border-border/70 pt-3 sm:grid-cols-2">
              <input
                className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
                maxLength={600}
                onChange={(e) => setCaptureSummary(e.target.value)}
                placeholder={t(m.captureSummaryPlaceholder)}
                type="text"
                value={captureSummary}
              />
              <input
                className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none sm:col-span-2"
                maxLength={400}
                onChange={(e) => setCaptureWhyNow(e.target.value)}
                placeholder={t(m.captureWhyNowPlaceholder)}
                type="text"
                value={captureWhyNow}
              />
              <input
                className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
                maxLength={320}
                onChange={(e) => setCaptureFirstStep(e.target.value)}
                placeholder={t(m.captureFirstStepPlaceholder)}
                type="text"
                value={captureFirstStep}
              />
              <input
                className="rounded-lg border border-border bg-app-surface px-3 py-2 text-xs text-foreground placeholder:text-app-placeholder focus:border-foreground focus:outline-none"
                maxLength={120}
                onChange={(e) => setCaptureTags(e.target.value)}
                placeholder={t(m.captureTagsPlaceholder)}
                type="text"
                value={captureTags}
              />
            </div>
          ) : null}
        </form>

        {/* Feedback Banner */}
        {banner ? (
          <div
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs ${
              banner.isError
                ? "border-destructive/30 bg-destructive/5 text-destructive"
                : "border-border bg-card text-foreground"
            }`}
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
              {banner.roomId ? (
                <Link
                  className="inline-flex items-center gap-1 rounded font-medium underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(banner.roomId)}/chat`}
                >
                  {t(m.openAnotherMeChat)}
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

        {/* Filter Bar */}
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 pb-1"
          style={MONOCHROME_TAB_INDICATOR_STYLE}
        >
          <UnderlineTabs
            items={statusTabs}
            label={t(m.ideasTitle)}
            onChange={setStatusFilter}
            value={statusFilter}
          />
          <Select
            aria-label={t(m.originAll)}
            onValueChange={(value) =>
              setOriginFilter(value as "all" | PersonalIdeaOriginKind)
            }
            value={originFilter}
            variant="pill"
          >
            {originFilters.map((origin) => (
              <SelectItem key={origin} value={origin}>
                {t(origin === "all" ? m.originAll : originLabel(origin))}
              </SelectItem>
            ))}
          </Select>
        </div>

        {/* Ideas Index Card Grid */}
        {ideasQuery.isError ? (
          <div
            className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5"
            role="alert"
          >
            <p className="text-sm text-destructive">{t(m.loadFailed)}</p>
            <Button
              className="rounded-lg"
              onClick={() => {
                void ideasQuery.refetch().then((result) => {
                  if (
                    statusFilter !== "all" &&
                    !hasPositiveIdeaCounts(
                      normalizeIdeaCounts(result.data?.counts),
                    )
                  ) {
                    void refetchAllFallback({ cancelRefetch: false });
                  }
                });
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.retry)}
            </Button>
          </div>
        ) : ideasQuery.isPending && !ideasQuery.data ? (
          <div className="grid gap-4 md:grid-cols-2">
            <Skeleton className="h-56 rounded-xl" />
            <Skeleton className="h-56 rounded-xl" />
          </div>
        ) : visibleIdeas.length > 0 ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {visibleIdeas.map((idea, index) => {
              const evidence = Array.isArray(idea.evidence)
                ? idea.evidence.filter(
                    (ev): ev is NonNullable<typeof ev> =>
                      ev !== null && typeof ev === "object",
                  )
                : [];
              const tags = Array.isArray(idea.tags)
                ? idea.tags.filter(
                    (tag): tag is string =>
                      typeof tag === "string" && tag.trim().length > 0,
                  )
                : [];
              const expanded = expandedIds.has(idea.id);
              const isRunning = runningIdeaIds.has(idea.id);
              const isUpdating = updatingIdeaIds.has(idea.id);
              const isDeleting =
                deleteIdea.isPending && deletingIdea?.id === idea.id;
              const isCardBusy = isRunning || isUpdating || isDeleting;
              const serial = `SPK-${String(index + 1).padStart(2, "0")}`;
              return (
                <article
                  className="flex min-w-0 flex-col justify-between gap-4 overflow-hidden rounded-xl border border-border bg-card p-5 transition-colors hover:border-border-hover"
                  key={idea.id}
                >
                  <div className="flex min-w-0 flex-col gap-3">
                    {/* Card Masthead */}
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground">
                          <span
                            aria-hidden="true"
                            className={`size-1.5 rounded-full ${ORIGIN_DOT_COLORS[idea.origin_kind] ?? ORIGIN_DOT_COLORS.manual}`}
                          />
                          {t(originLabel(idea.origin_kind))}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {serial}
                        </span>
                        {typeof idea.confidence === "number" &&
                        Number.isFinite(idea.confidence) ? (
                          <span className="text-[11px] tabular-nums text-muted-foreground">
                            {t(m.confidenceFit, { score: idea.confidence })}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {idea.status !== "promoted" &&
                        editingIdeaId !== idea.id ? (
                          <button
                            aria-label={
                              compactAriaTarget(idea.title)
                                ? t(uxa.editIdeaTarget, {
                                    title: compactAriaTarget(idea.title),
                                  })
                                : t(m.ideaEditButton)
                            }
                            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                            disabled={isCardBusy}
                            onClick={() => startEditingIdea(idea)}
                            type="button"
                          >
                            <Icon icon={PencilEdit01Icon} size={14} />
                          </button>
                        ) : null}
                        <button
                          aria-label={
                            compactAriaTarget(idea.title)
                              ? t(uxa.deleteIdeaTarget, {
                                  title: compactAriaTarget(idea.title),
                                })
                              : t(m.delete)
                          }
                          className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                          data-voice-risk="never"
                          disabled={isCardBusy}
                          onClick={() => {
                            setDeleteError(null);
                            setDeletingIdea(idea);
                          }}
                          type="button"
                        >
                          <Icon icon={Delete02Icon} size={14} />
                        </button>
                      </div>
                    </div>

                    {/* Title & Summary or Inline Editor */}
                    {editingIdeaId === idea.id ? (
                      <form
                        className="flex flex-col gap-2 rounded-lg border border-border bg-app-surface p-3"
                        onSubmit={(event) =>
                          void handleSaveIdeaEdit(event, idea.id)
                        }
                      >
                        <input
                          className="ui-field-control w-full text-sm text-foreground"
                          maxLength={140}
                          onChange={(e) => setEditTitle(e.target.value)}
                          required
                          type="text"
                          value={editTitle}
                        />
                        <textarea
                          className="ui-field-control min-h-16 w-full text-xs text-foreground"
                          maxLength={600}
                          onChange={(e) => setEditSummary(e.target.value)}
                          placeholder={t(m.captureSummaryPlaceholder)}
                          value={editSummary}
                        />
                        <input
                          className="ui-field-control w-full text-xs text-foreground"
                          maxLength={400}
                          onChange={(e) => setEditWhyNow(e.target.value)}
                          placeholder={t(m.captureWhyNowPlaceholder)}
                          type="text"
                          value={editWhyNow}
                        />
                        <div className="grid gap-2 sm:grid-cols-2">
                          <input
                            className="ui-field-control w-full text-xs text-foreground"
                            maxLength={320}
                            onChange={(e) => setEditFirstStep(e.target.value)}
                            placeholder={t(m.captureFirstStepPlaceholder)}
                            type="text"
                            value={editFirstStep}
                          />
                          <input
                            className="ui-field-control w-full text-xs text-foreground"
                            maxLength={120}
                            onChange={(e) => setEditTags(e.target.value)}
                            placeholder={t(m.captureTagsPlaceholder)}
                            type="text"
                            value={editTags}
                          />
                        </div>
                        <div className="flex justify-end gap-1.5 pt-1">
                          <Button
                            className="rounded-lg"
                            disabled={updateIdea.isPending}
                            onClick={() => setEditingIdeaId(null)}
                            size="compact"
                            tone="secondary"
                            type="button"
                          >
                            {t(m.cancel)}
                          </Button>
                          <Button
                            className="rounded-lg"
                            disabled={!editTitle.trim()}
                            loading={updateIdea.isPending}
                            size="compact"
                            tone="primary"
                            type="submit"
                          >
                            {t(m.save)}
                          </Button>
                        </div>
                      </form>
                    ) : (
                      <div className="min-w-0">
                        <h2 className="text-base font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                          {idea.title}
                        </h2>
                        {idea.summary ? (
                          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                            {idea.summary}
                          </p>
                        ) : null}
                      </div>
                    )}

                    {/* Expandable Evidence & Suggested First Step Drawer */}
                    {idea.why_now ||
                    idea.suggested_first_step ||
                    evidence.length > 0 ? (
                      <div className="min-w-0 rounded-lg border border-border/80 bg-muted/45 px-3.5 py-2.5">
                        <button
                          aria-expanded={expanded}
                          aria-label={
                            compactAriaTarget(idea.title)
                              ? t(
                                  expanded
                                    ? uxa.collapseIdeaEvidenceTarget
                                    : uxa.expandIdeaEvidenceTarget,
                                  { title: compactAriaTarget(idea.title) },
                                )
                              : undefined
                          }
                          className="flex w-full items-center justify-between gap-2 rounded-md text-left text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => toggleEvidence(idea.id)}
                          type="button"
                        >
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {t(expanded ? m.whyNowHide : m.whyNowToggle)}
                          </span>
                          <Icon
                            className="shrink-0"
                            icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
                            size={13}
                          />
                        </button>
                        {expanded ? (
                          <div className="mt-2.5 flex min-w-0 flex-col gap-2.5 border-t border-border/70 pt-2.5 text-xs">
                            {idea.why_now ? (
                              <p className="leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                                {idea.why_now}
                              </p>
                            ) : null}
                            {idea.suggested_first_step ? (
                              <div className="min-w-0 rounded-md bg-card px-2.5 py-2">
                                <p className="text-[11px] font-medium text-muted-foreground">
                                  {t(m.suggestedFirstStepLabel)}
                                </p>
                                <p className="mt-0.5 text-foreground [overflow-wrap:anywhere]">
                                  {idea.suggested_first_step}
                                </p>
                              </div>
                            ) : null}
                            {evidence.length > 0 ? (
                              <div className="flex min-w-0 flex-col gap-1">
                                <p className="text-[11px] font-medium text-muted-foreground">
                                  {t(m.localEvidenceLabel)}
                                </p>
                                <div className="flex min-w-0 flex-wrap gap-1.5">
                                  {evidence.map((ev, evIdx) => {
                                    const href = routeForEvidence(
                                      tenantId,
                                      ev.kind,
                                      ev.ref,
                                      lifeAlchemyEnabled,
                                    );
                                    const label = `${ev.label ?? ""}${ev.date ? ` · ${ev.date}` : ""}`;
                                    return href ? (
                                      <Link
                                        className="inline-flex max-w-full items-center gap-1 rounded bg-card px-2 py-0.5 text-[11px] font-medium text-foreground underline-offset-2 hover:underline [overflow-wrap:anywhere]"
                                        key={`${ev.kind}-${evIdx}`}
                                        to={href}
                                      >
                                        {label}
                                        <Icon
                                          className="shrink-0"
                                          icon={ArrowRight01Icon}
                                          size={10}
                                        />
                                      </Link>
                                    ) : (
                                      <span
                                        className="max-w-full rounded bg-card px-2 py-0.5 text-[11px] text-foreground [overflow-wrap:anywhere]"
                                        key={`${ev.kind}-${evIdx}`}
                                      >
                                        {label}
                                      </span>
                                    );
                                  })}
                                </div>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Tags & Last Run Room link */}
                    {tags.length > 0 || idea.last_run_room_id ? (
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {tags.map((tag, tagIdx) => (
                          <span
                            className="max-w-full rounded-md bg-muted px-2 py-0.5 text-[11px] text-muted-foreground [overflow-wrap:anywhere]"
                            key={`${tag}-${tagIdx}`}
                          >
                            #{tag}
                          </span>
                        ))}
                        {idea.last_run_room_id ? (
                          <Link
                            className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/80 px-2 py-0.5 text-[11px] font-medium text-foreground hover:underline"
                            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(idea.last_run_room_id)}/chat`}
                          >
                            {t(m.ideaContinueChat)}
                            <Icon
                              className="shrink-0"
                              icon={ArrowRight01Icon}
                              size={10}
                            />
                          </Link>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {/* Action Footer */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3.5">
                    {idea.status === "promoted" && idea.promoted_goal_id ? (
                      <div className="flex w-full items-center justify-between gap-2">
                        <StatusPill tone="success">
                          {t(m.ideasTabPromoted)}
                        </StatusPill>
                        <Link
                          className={buttonClassName({
                            className: "rounded-lg",
                            size: "compact",
                            tone: "primary",
                          })}
                          to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(idea.promoted_goal_id)}`}
                        >
                          <Icon icon={Flag01Icon} size={13} />
                          {t(m.viewPromotedGoal)}
                          <Icon icon={ArrowRight01Icon} size={12} />
                        </Link>
                      </div>
                    ) : (
                      <>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            aria-label={
                              compactAriaTarget(idea.title)
                                ? t(uxa.promoteIdeaTarget, {
                                    title: compactAriaTarget(idea.title),
                                  })
                                : undefined
                            }
                            className="rounded-lg"
                            disabled={isCardBusy}
                            onClick={() => setPromotingIdea(idea)}
                            size="compact"
                            tone="primary"
                            type="button"
                          >
                            <Icon icon={Flag01Icon} size={13} />
                            {t(m.promoteToGoal)}
                          </Button>
                          <Button
                            aria-label={
                              compactAriaTarget(idea.title)
                                ? t(uxa.runIdeaTarget, {
                                    title: compactAriaTarget(idea.title),
                                  })
                                : undefined
                            }
                            className="rounded-lg"
                            data-voice-risk="never"
                            disabled={isUpdating || isDeleting}
                            loading={isRunning}
                            onClick={() => void handleRunWithAnotherMe(idea)}
                            size="compact"
                            tone="secondary"
                            type="button"
                          >
                            {isRunning ? null : (
                              <Icon icon={SentIcon} size={13} />
                            )}
                            {t(m.runWithAnotherMe)}
                          </Button>
                        </div>

                        <div className="flex items-center gap-1">
                          {idea.status === "fresh" ? (
                            <button
                              aria-label={
                                compactAriaTarget(idea.title)
                                  ? t(uxa.incubateIdeaTarget, {
                                      title: compactAriaTarget(idea.title),
                                    })
                                  : undefined
                              }
                              className="rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                              disabled={isCardBusy}
                              onClick={() =>
                                void handleUpdateIdeaStatus(idea, "incubating")
                              }
                              type="button"
                            >
                              {t(m.incubate)}
                            </button>
                          ) : (
                            <button
                              aria-label={
                                compactAriaTarget(idea.title)
                                  ? t(uxa.moveIdeaFreshTarget, {
                                      title: compactAriaTarget(idea.title),
                                    })
                                  : undefined
                              }
                              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                              disabled={isCardBusy}
                              onClick={() =>
                                void handleUpdateIdeaStatus(idea, "fresh")
                              }
                              type="button"
                            >
                              <Icon icon={RefreshIcon} size={12} />
                              {t(m.moveToFresh)}
                            </button>
                          )}
                          {idea.status !== "dismissed" ? (
                            <button
                              aria-label={
                                compactAriaTarget(idea.title)
                                  ? t(uxa.dismissIdeaTarget, {
                                      title: compactAriaTarget(idea.title),
                                    })
                                  : t(m.dismissIdea)
                              }
                              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                              data-voice-risk="never"
                              disabled={isCardBusy}
                              onClick={() =>
                                void handleUpdateIdeaStatus(idea, "dismissed")
                              }
                              type="button"
                            >
                              <Icon icon={Archive02Icon} size={12} />
                              {t(m.dismissIdea)}
                            </button>
                          ) : null}
                        </div>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            <div className="flex flex-col items-start gap-3 rounded-xl border border-border bg-muted/25 p-6">
              <p className="text-sm font-medium text-foreground">
                {t(m.ideasEmptyTitle)}
              </p>
              <p className="max-w-lg text-sm leading-relaxed text-muted-foreground">
                {t(m.ideasEmptyBody)}
              </p>
              <Button
                className="rounded-lg"
                loading={distillIdeas.isPending}
                onClick={() => void handleDistill()}
                size="compact"
                tone="secondary"
                type="button"
              >
                {distillIdeas.isPending ? null : (
                  <Icon icon={RefreshIcon} size={13} />
                )}
                {t(
                  distillIdeas.isPending ? m.distillingButton : m.distillButton,
                )}
              </Button>
            </div>

            {statusFilter === "fresh" && originFilter === "all" ? (
              <section className="flex flex-col gap-3">
                <h2 className="text-xs font-medium text-muted-foreground">
                  {t(m.ideaStarterSectionTitle)}
                </h2>
                <div className="grid gap-3 md:grid-cols-3">
                  {[
                    {
                      firstStep: t(m.ideaStarterWikiFirstStep),
                      origin: "wiki_collision" as const,
                      summary: t(m.ideaStarterWikiSummary),
                      tags: t(m.ideaStarterWikiTags)
                        .split(",")
                        .map((tag) => tag.trim())
                        .filter(Boolean),
                      title: t(m.ideaStarterWikiTitle),
                      whyNow: t(m.ideaStarterWikiWhyNow),
                    },
                    {
                      firstStep: t(m.ideaStarterFollowupsFirstStep),
                      origin: "unmet_promise" as const,
                      summary: t(m.ideaStarterFollowupsSummary),
                      tags: t(m.ideaStarterFollowupsTags)
                        .split(",")
                        .map((tag) => tag.trim())
                        .filter(Boolean),
                      title: t(m.ideaStarterFollowupsTitle),
                      whyNow: t(m.ideaStarterFollowupsWhyNow),
                    },
                    {
                      firstStep: t(m.ideaStarterDeepWorkFirstStep),
                      origin: "local_pattern" as const,
                      summary: t(m.ideaStarterDeepWorkSummary),
                      tags: t(m.ideaStarterDeepWorkTags)
                        .split(",")
                        .map((tag) => tag.trim())
                        .filter(Boolean),
                      title: t(m.ideaStarterDeepWorkTitle),
                      whyNow: t(m.ideaStarterDeepWorkWhyNow),
                    },
                  ].map((tpl, idx) => (
                    <div
                      className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4"
                      key={tpl.title}
                    >
                      <div className="min-w-0">
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          0{idx + 1}
                        </span>
                        <p className="mt-1 text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                          {tpl.title}
                        </p>
                        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                          {tpl.summary}
                        </p>
                      </div>
                      <Button
                        className="self-start rounded-lg"
                        disabled={createIdea.isPending}
                        onClick={() => void handleCaptureStarter(tpl)}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        <Icon icon={PlusSignIcon} size={12} />
                        {t(m.ideaStarterCaptureButton)}
                      </Button>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
          </div>
        )}
      </div>

      {/* Promote Spark to Goal Modal */}
      {promotingIdea ? (
        <PromoteIdeaModal
          idea={promotingIdea}
          isSubmitting={promoteIdea.isPending}
          key={`${tenantId}\0${promotingIdea.id}`}
          onClose={() => setPromotingIdea(null)}
          onConfirm={async (payload) => {
            const reqScope = tenantId;
            const scopeSeq = scopeSeqRef.current;
            const targetIdeaId = promotingIdea.id;
            const isScopeStale = () =>
              activeScopeRef.current !== reqScope ||
              scopeSeqRef.current !== scopeSeq;
            try {
              const res = await promoteIdea.mutateAsync({
                body: payload,
                ideaId: targetIdeaId,
              });
              if (isScopeStale()) return;
              setPromotingIdea(null);
              if (res?.goal?.id) {
                void navigate(
                  `/t/${encodeURIComponent(reqScope)}/goals?goal=${encodeURIComponent(res.goal.id)}`,
                );
              }
            } catch {
              if (isScopeStale()) return;
              const message = t(m.promoteFailed);
              setBanner({ isError: true, text: message });
              showToast({ message, tone: "danger" });
            }
          }}
        />
      ) : null}

      {deletingIdea ? (
        <ConfirmDialog
          confirmLabel={t(m.delete)}
          confirmTone="danger"
          description={t(m.ideaDeleteDescription, {
            title: deletingIdea.title,
          })}
          error={deleteError}
          onCancel={() => {
            setDeletingIdea(null);
            setDeleteError(null);
          }}
          onConfirm={() => void handleConfirmDeleteIdea()}
          pending={deleteIdea.isPending}
          title={t(m.ideaDeleteTitle)}
        />
      ) : null}
    </main>
  );
}

function PromoteIdeaModal({
  idea,
  isSubmitting,
  onClose,
  onConfirm,
}: {
  readonly idea: PersonalIdea;
  readonly isSubmitting: boolean;
  readonly onClose: () => void;
  readonly onConfirm: (body: {
    title: string;
    outcome: string;
    cadence: PersonalGoalCadence;
    target_date?: string;
    contract_locked: boolean;
    checkpoints: { title: string; kind: "work_item" | "local_evidence" }[];
    boundaries: {
      write_policy: string;
      quiet_hours: string;
      budget_cap?: string;
      notes?: string;
    };
  }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(idea.title ?? "");
  const [outcome, setOutcome] = useState(idea.summary || idea.why_now || "");
  const [cadence, setCadence] = useState<PersonalGoalCadence>("weekly");
  const [targetDate, setTargetDate] = useState("");
  const [checkpointsText, setCheckpointsText] = useState(() =>
    [
      idea.suggested_first_step || t(m.promoteDefaultFirstCheckpoint),
      t(m.promoteDefaultFinalCheckpoint),
    ].join("\n"),
  );
  const [writePolicy, setWritePolicy] = useState(
    t(m.boundaryWritePolicyDefault),
  );
  const [quietHours, setQuietHours] = useState(t(m.boundaryQuietHoursDefault));
  const [budgetCap, setBudgetCap] = useState("");
  const [notes, setNotes] = useState("");
  const [lockContract, setLockContract] = useState(true);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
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
    await onConfirm({
      boundaries: {
        budget_cap: budgetCap.trim() || undefined,
        notes: notes.trim() || undefined,
        quiet_hours: quietHours.trim(),
        write_policy: writePolicy.trim(),
      },
      cadence,
      checkpoints,
      contract_locked: lockContract,
      outcome: outcome.trim(),
      target_date: targetDate.trim() || undefined,
      title: title.trim() || idea.title,
    });
  }

  return (
    <ModalDialog
      closeOnBackdrop={!isSubmitting}
      description={t(m.promoteDialogSubtitle)}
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
            form="promote-idea-form"
            loading={isSubmitting}
            size="compact"
            tone="primary"
            type="submit"
          >
            {isSubmitting ? null : <Icon icon={Flag01Icon} size={13} />}
            {t(m.promoteConfirm)}
          </Button>
        </>
      }
      onClose={() => {
        if (!isSubmitting) onClose();
      }}
      size="lg"
      title={t(m.promoteDialogTitle)}
    >
      <form
        className="flex flex-col gap-4 px-5 pt-1 pb-2"
        id="promote-idea-form"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
          {t(m.fieldTitleLabel)}
          <input
            className="ui-field-control w-full text-sm text-foreground"
            maxLength={140}
            onChange={(e) => setTitle(e.target.value)}
            required
            type="text"
            value={title}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
          {t(m.fieldOutcomeLabel)}
          <textarea
            className="ui-field-control min-h-20 w-full text-sm text-foreground"
            maxLength={800}
            onChange={(e) => setOutcome(e.target.value)}
            value={outcome}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
          {t(m.fieldCheckpointsLabel)}
          <textarea
            className="ui-field-control min-h-20 w-full text-xs leading-relaxed text-foreground"
            onChange={(e) => setCheckpointsText(e.target.value)}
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
          <input
            className="ui-field-control w-full text-xs text-foreground placeholder:text-app-placeholder"
            maxLength={400}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={t(m.fieldNotesPlaceholder)}
            type="text"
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
