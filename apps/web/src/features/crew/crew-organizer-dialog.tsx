import { RefreshIcon, SquareLock02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useReducer, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";

import { CrewAppliedReviewView } from "./crew-applied-review-view";
import { CrewColdStartView } from "./crew-cold-start-view";
import { CrewConfirmStep } from "./crew-confirm-step";
import { CrewCurrentArrangementSection } from "./crew-current-arrangement";
import { CrewDataScopeNotice } from "./crew-data-scope-notice";
import {
  isCrewSuggestionStale,
  resolveCrewActionErrorText,
  resolveCrewHeroContent,
  resolveCrewStaleBannerText,
  resolveCrewStatusNoticeText,
} from "./crew-dialog-presentation";
import { CrewDiffList } from "./crew-diff-list";
import { CrewDryRunPanel } from "./crew-dry-run-panel";
import {
  formatEffectiveImpactScope,
  formatEffectiveSummary,
  formatEffectiveTargetTitle,
} from "./crew-effective-copy";
import { evaluateEffectiveCrewPlan } from "./crew-effective-plan";
import { CrewHeroHeader } from "./crew-hero-header";
import { CrewLifeWheel } from "./crew-life-wheel";
import {
  CrewDialogLoadError,
  CrewDialogLoadingState,
  CrewDialogPausedFooter,
  CrewPreDiagnosePanel,
} from "./crew-pre-diagnose-panel";
import {
  filterOperationsByFocusAreas,
  findSmallLifeWheelAdjustment,
  resolveLifeAreaEvidenceMap,
  resolveOrderedLifeAreas,
} from "./crew-life-wheel-model";
import {
  buildDryRunSignature,
  collectSelectedOperations,
  createInitialCrewDraft,
  crewDraftReducer,
  crewScopeKey,
  findLatestActiveRevision,
  findPendingReviewRevision,
  isDraftSelectionStaleForSuggestion,
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDialogStep,
  type CrewFeedbackOutcome,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewRevisionSummary,
  type CrewTemplateKind,
  type CrewTemplateLens,
} from "./crew-model";
import {
  crewOverviewQueryKey,
  crewOverviewQueryOptions,
  crewRevisionReviewQueryKey,
  crewRevisionReviewQueryOptions,
  invalidateCrewAndWorkspaceQueries,
  useActiveCrewScope,
  useCrewAdapter,
} from "./crew-queries";
import { CrewTemplateBar } from "./crew-template-bar";
import {
  classifyCrewError,
  createCrewIdempotencyKey,
  type CrewApiAdapter,
} from "./crew-transport";
import {
  CREW_JADE_NOTICE_STYLE,
  CREW_WARNING_BANNER_CLASS,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";
import { usePrefersReducedMotion } from "./use-reduced-motion";

export interface CrewOrganizerIntent {
  readonly entry: "manual" | "proactive";
  readonly initialStep?: CrewDialogStep;
  readonly revisionId?: string;
  readonly suggestionId?: string;
}

const DEFAULT_SNOOZE_HOURS = 168;

export function CrewOrganizerDialog({
  accountId,
  adapter: providedAdapter,
  anotherMeActorId,
  anotherMeName = "Another Me",
  intent,
  onClose,
  tenantId,
}: {
  readonly accountId: string | undefined;
  readonly adapter?: CrewApiAdapter;
  readonly anotherMeActorId?: string;
  readonly anotherMeName?: string;
  readonly intent: CrewOrganizerIntent;
  readonly onClose: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const reducedMotion = usePrefersReducedMotion();
  const adapter = useCrewAdapter(providedAdapter);
  const scopeKey = crewScopeKey(accountId, tenantId);
  const { isScopeCurrent, readScopedAction, startScopedAction } =
    useActiveCrewScope(scopeKey);

  const [cheerCount, setCheerCount] = useState(0);
  const [appliedSnapshot, setAppliedSnapshot] = useState<{
    readonly customized: boolean;
    readonly items: readonly {
      readonly id: string;
      readonly targetLabel: string;
      readonly afterSummary: string;
      readonly impactScope: string;
    }[];
    readonly partial: boolean;
    readonly revisionId: string;
    readonly scopeKey: string;
  } | null>(null);
  const [activeRevisionId, setActiveRevisionId] = useState<string | undefined>(
    intent.revisionId,
  );
  const [lastAppliedRevision, setLastAppliedRevision] = useState<{
    readonly revision: CrewRevisionSummary;
    readonly scopeKey: string;
  } | null>(null);
  const [dryRunErrorState, setDryRunErrorState] = useState<{
    readonly error: CrewActionError;
    readonly scopeKey: string;
    readonly suggestionId: string;
  } | null>(null);

  const overviewQuery = useQuery({
    ...crewOverviewQueryOptions(adapter, tenantId, accountId),
    staleTime: 0,
  });

  const overview = overviewQuery.data;
  const helpers = useMemo(() => overview?.helpers ?? [], [overview?.helpers]);
  const existingGroups = useMemo(
    () => overview?.groups ?? [],
    [overview?.groups],
  );
  const existingScenarios = useMemo(
    () => overview?.scenarios ?? [],
    [overview?.scenarios],
  );
  const helpersLoaded = overview !== undefined;
  const helpersById = useMemo(
    () =>
      helpersLoaded
        ? new Map(helpers.map((helper) => [helper.actor_id, helper]))
        : undefined,
    [helpers, helpersLoaded],
  );

  const activeSuggestion = overview?.active_suggestion;
  const recentRevisions = useMemo(
    () => overview?.recent_revisions ?? [],
    [overview?.recent_revisions],
  );

  const selectedRevision: CrewRevisionSummary | undefined = useMemo(() => {
    if (activeRevisionId) {
      const fromOverview = recentRevisions.find(
        (rev) => rev.id === activeRevisionId,
      );
      if (fromOverview) return fromOverview;
      if (
        lastAppliedRevision?.scopeKey === scopeKey &&
        lastAppliedRevision.revision.id === activeRevisionId
      ) {
        return lastAppliedRevision.revision;
      }
      return undefined;
    }
    if (intent.initialStep === "review") {
      return findPendingReviewRevision(recentRevisions) ?? recentRevisions[0];
    }
    return undefined;
  }, [
    activeRevisionId,
    intent.initialStep,
    lastAppliedRevision,
    recentRevisions,
    scopeKey,
  ]);

  const [draft, dispatch] = useReducer(crewDraftReducer, undefined, () =>
    createInitialCrewDraft({
      crewStateVersion: overview?.crew_state_version ?? 0,
      existingGroups,
      existingScenarios,
      helpersById,
      initialStep: intent.initialStep,
      scopeKey,
      suggestion: activeSuggestion,
    }),
  );

  const diagnoseMutation = useMutation({
    mutationFn: async (input: {
      readonly focusAreas?: readonly CrewLifeWheelArea[];
      readonly focusPrompt?: string;
      readonly reopenSuggestionId?: string;
      readonly templateLens?: CrewTemplateLens;
    }) => {
      const captured = readScopedAction("dialog");
      const lens: CrewTemplateLens = input.templateLens ?? "auto";
      const normalizedAreas =
        lens === "life_wheel"
          ? normalizeSelectedLifeAreas(input.focusAreas)
          : [];
      const res = await adapter.diagnose(tenantId, {
        ...(normalizedAreas.length > 0
          ? { focus_areas: [...normalizedAreas] }
          : {}),
        ...(input.focusPrompt ? { focus_prompt: input.focusPrompt } : {}),
        ...(input.reopenSuggestionId
          ? { reopen_suggestion_id: input.reopenSuggestionId }
          : {}),
        template_lens: lens,
      });
      return { captured, lens, normalizedAreas, res };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured };
    },
    onSuccess: ({ captured, lens, normalizedAreas, res }) => {
      if (!isScopeCurrent(captured)) return;
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                active_suggestion: res.suggestion,
                crew_state_version: res.crew_state_version,
              }
            : current,
      );
      setActiveRevisionId(undefined);
      const explicitChoice = lens !== "auto";
      const preservedAreas =
        lens === "life_wheel"
          ? normalizeSelectedLifeAreas(
              res.suggestion.focus_areas ?? normalizedAreas,
            )
          : [];
      dispatch({
        draft: createInitialCrewDraft({
          crewStateVersion: res.crew_state_version,
          existingGroups,
          existingScenarios,
          helpersById,
          initialStep: "preview",
          preserveSelection: explicitChoice
            ? {
                activeTemplateKind: lens,
                explicitTemplateSelected: true,
                selectedLifeAreas: preservedAreas,
              }
            : undefined,
          scopeKey: captured.scopeKey,
          suggestion: res.suggestion,
        }),
        type: "reset",
      });
    },
    onError: (error, _input, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      dispatch({ error: classifyCrewError(error), type: "set_error" });
    },
  });

  // Reset draft whenever account/tenant scope, suggestion ID, or crew state version changes.
  useEffect(() => {
    if (!overview) return;
    const nextSuggestionId = activeSuggestion?.id ?? "";
    const nextVersion = overview.crew_state_version;
    if (
      draft.scopeKey !== scopeKey ||
      draft.suggestionId !== nextSuggestionId ||
      draft.crewStateVersion !== nextVersion
    ) {
      const keepAppliedOrReview =
        draft.scopeKey === scopeKey &&
        (draft.step === "applied" || draft.step === "review") &&
        Boolean(selectedRevision);
      const nextDraft = createInitialCrewDraft({
        crewStateVersion: nextVersion,
        existingGroups,
        existingScenarios,
        helpersById,
        initialStep: keepAppliedOrReview
          ? draft.step
          : draft.scopeKey === scopeKey
            ? undefined
            : intent.initialStep,
        scopeKey,
        suggestion: activeSuggestion,
      });
      const preserveNotice =
        draft.scopeKey === scopeKey &&
        (keepAppliedOrReview || draft.statusNotice === "undone");
      dispatch({
        draft: preserveNotice
          ? { ...nextDraft, statusNotice: draft.statusNotice }
          : nextDraft,
        type: "reset",
      });
    }
  }, [
    activeSuggestion,
    draft.crewStateVersion,
    draft.scopeKey,
    draft.statusNotice,
    draft.step,
    draft.suggestionId,
    existingGroups,
    existingScenarios,
    helpersById,
    intent.initialStep,
    overview,
    scopeKey,
    selectedRevision,
  ]);

  const liveReviewQuery = useQuery({
    ...crewRevisionReviewQueryOptions(
      adapter,
      tenantId,
      accountId,
      selectedRevision?.id ?? "",
    ),
    enabled: Boolean(
      selectedRevision && (draft.step === "review" || draft.step === "applied"),
    ),
  });

  const rawOperations = useMemo(
    () => activeSuggestion?.operations ?? [],
    [activeSuggestion?.operations],
  );

  const isSelectionStaleForPreview = isDraftSelectionStaleForSuggestion(
    draft,
    activeSuggestion,
  );

  const operations = useMemo(() => {
    if (
      draft.activeTemplateKind === "life_wheel" &&
      !isSelectionStaleForPreview
    ) {
      return filterOperationsByFocusAreas(
        rawOperations,
        draft.selectedLifeAreas,
      );
    }
    return rawOperations;
  }, [
    draft.activeTemplateKind,
    draft.selectedLifeAreas,
    isSelectionStaleForPreview,
    rawOperations,
  ]);

  const selectionBundle = useMemo(
    () =>
      collectSelectedOperations({
        existingGroups,
        existingScenarios,
        helpersById,
        operations,
        overridesByOperationId: draft.overridesByOperationId,
        selectedIds: draft.selectedIds,
      }),
    [
      draft.overridesByOperationId,
      draft.selectedIds,
      existingGroups,
      existingScenarios,
      helpersById,
      operations,
    ],
  );

  const activeDryRunFocusAreas =
    draft.activeTemplateKind === "life_wheel" &&
    draft.selectedLifeAreas.length > 0
      ? draft.selectedLifeAreas
      : undefined;

  const effectivePlan = useMemo(
    () =>
      evaluateEffectiveCrewPlan({
        activeFocusAreas: activeDryRunFocusAreas,
        existingGroups,
        existingScenarios,
        helpers,
        helpersLoaded,
        operations,
        overridesByOperationId: draft.overridesByOperationId,
        selectedIds: draft.selectedIds,
      }),
    [
      activeDryRunFocusAreas,
      draft.overridesByOperationId,
      draft.selectedIds,
      existingGroups,
      existingScenarios,
      helpers,
      helpersLoaded,
      operations,
    ],
  );

  const dryRunMutation = useMutation({
    mutationFn: async () => {
      if (effectivePlan.hasBlockingSelectedIssues) {
        throw new Error("Resolve blocking selection issues before dry-run");
      }
      const captured = readScopedAction("dryRun");
      const prompt = draft.dryRunPrompt.trim();
      const signature = buildDryRunSignature(
        draft.selectedIds,
        draft.overridesByOperationId,
        prompt,
        activeDryRunFocusAreas,
      );
      const result = await adapter.dryRun(tenantId, {
        ...(activeDryRunFocusAreas
          ? { focus_areas: [...activeDryRunFocusAreas] }
          : {}),
        operation_overrides:
          selectionBundle.overrides.length > 0
            ? selectionBundle.overrides
            : undefined,
        sample_request: prompt,
        selected_operation_ids: selectionBundle.selectedOperationIds,
        suggestion_id: activeSuggestion?.id,
      });
      return { captured, result, signature };
    },
    onMutate: () => {
      setDryRunErrorState(null);
      return {
        captured: startScopedAction("dryRun"),
        suggestionId: activeSuggestion?.id ?? "",
      };
    },
    onSuccess: ({ captured, result, signature }) => {
      if (!isScopeCurrent(captured)) return;
      setDryRunErrorState(null);
      dispatch({ result, signature, type: "set_dry_run_result" });
    },
    onError: (error, _variables, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      setDryRunErrorState({
        error: classifyCrewError(error),
        scopeKey: context.captured.scopeKey,
        suggestionId: context.suggestionId,
      });
    },
  });

  const applyMutation = useMutation({
    mutationFn: async () => {
      if (!overview || !activeSuggestion) {
        throw new Error("No suggestion loaded");
      }
      if (effectivePlan.hasBlockingSelectedIssues) {
        throw new Error("Resolve blocking selection issues before applying");
      }
      const captured = readScopedAction("dialog");
      const summarySnapshot = effectivePlan.selectedItems.map((item) => ({
        afterSummary: formatEffectiveSummary(item, t),
        id: item.operation.operation_id,
        impactScope: formatEffectiveImpactScope(item, t),
        targetLabel: formatEffectiveTargetTitle(item, t),
      }));
      const appliedCustomized =
        selectionBundle.overrides.length > 0 ||
        effectivePlan.selectedItems.some((item) => item.customized);
      const appliedPartial =
        operations.length > 0 &&
        effectivePlan.selectedItems.length < operations.length;
      const res = await adapter.applySuggestion(
        tenantId,
        activeSuggestion.id,
        {
          expected_crew_version: overview.crew_state_version,
          operation_overrides:
            selectionBundle.overrides.length > 0
              ? selectionBundle.overrides
              : undefined,
          selected_operation_ids: selectionBundle.selectedOperationIds,
        },
        createCrewIdempotencyKey("crew_apply"),
      );
      return {
        appliedCustomized,
        appliedPartial,
        captured,
        res,
        summarySnapshot,
      };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured };
    },
    onSuccess: async ({
      appliedCustomized,
      appliedPartial,
      captured,
      res,
      summarySnapshot,
    }) => {
      if (!isScopeCurrent(captured)) return;
      setAppliedSnapshot({
        customized: appliedCustomized,
        items: summarySnapshot,
        partial: appliedPartial,
        revisionId: res.revision.id,
        scopeKey: captured.scopeKey,
      });
      setActiveRevisionId(res.revision.id);
      setLastAppliedRevision({
        revision: res.revision,
        scopeKey: captured.scopeKey,
      });
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                active_suggestion: current.active_suggestion
                  ? {
                      ...current.active_suggestion,
                      applied_revision_id: res.revision.id,
                      status: "applied",
                    }
                  : undefined,
                crew_state_version: res.crew_state_version,
                groups: res.groups,
                recent_revisions: [
                  res.revision,
                  ...current.recent_revisions.filter(
                    (rev) => rev.id !== res.revision.id,
                  ),
                ],
                scenarios: res.scenarios,
              }
            : current,
      );
      dispatch({
        draft: createInitialCrewDraft({
          crewStateVersion: res.crew_state_version,
          existingGroups: res.groups,
          existingScenarios: res.scenarios,
          helpersById,
          initialStep: "applied",
          scopeKey: captured.scopeKey,
          suggestion: activeSuggestion,
        }),
        type: "reset",
      });
      if (!reducedMotion) setCheerCount((c) => c + 1);
      await invalidateCrewAndWorkspaceQueries(queryClient, tenantId, accountId);
    },
    onError: (error, _variables, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      dispatch({ error: classifyCrewError(error), type: "set_error" });
    },
  });

  const suggestionActionMutation = useMutation({
    mutationFn: async (
      action:
        | { readonly kind: "snooze" }
        | { readonly kind: "opt_out" }
        | { readonly kind: "reopen" },
    ) => {
      if (!activeSuggestion) throw new Error("No suggestion loaded");
      const captured = readScopedAction("dialog");
      const res = await adapter.actOnSuggestion(
        tenantId,
        activeSuggestion.id,
        action.kind === "snooze"
          ? { action: "snooze", snooze_hours: DEFAULT_SNOOZE_HOURS }
          : action.kind === "opt_out"
            ? { action: "dismiss", suppress_scope: "all_proactive" }
            : { action: "reopen" },
      );
      return { action, captured, res };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured };
    },
    onSuccess: ({ action, captured, res }) => {
      if (!isScopeCurrent(captured)) return;
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                active_suggestion: res.suggestion,
                preferences: res.preferences,
              }
            : current,
      );
      if (action.kind === "snooze") {
        dispatch({ step: "paused", type: "set_step" });
      } else if (action.kind === "opt_out") {
        dispatch({ step: "opted_out", type: "set_step" });
      } else {
        dispatch({ step: "preview", type: "set_step" });
      }
    },
    onError: (error, _action, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      dispatch({ error: classifyCrewError(error), type: "set_error" });
    },
  });

  const reenableProactiveMutation = useMutation({
    mutationFn: async () => {
      const captured = readScopedAction("dialog");
      const preferences = await adapter.updatePreferences(tenantId, {
        proactive_enabled: true,
      });
      return { captured, preferences };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured };
    },
    onSuccess: ({ captured, preferences }) => {
      if (!isScopeCurrent(captured)) return;
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) => (current ? { ...current, preferences } : current),
      );
      diagnoseMutation.mutate({ templateLens: "auto" });
    },
    onError: (error, _variables, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      dispatch({ error: classifyCrewError(error), type: "set_error" });
    },
  });

  const undoMutation = useMutation({
    mutationFn: async (revision: CrewRevisionSummary) => {
      if (!overview) throw new Error("Overview unavailable");
      const captured = readScopedAction("dialog");
      const res = await adapter.undoRevision(
        tenantId,
        revision.id,
        { expected_crew_version: overview.crew_state_version },
        createCrewIdempotencyKey("crew_undo"),
      );
      return { captured, res };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured };
    },
    onSuccess: async ({ captured, res }) => {
      if (!isScopeCurrent(captured)) return;
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                crew_state_version: res.crew_state_version,
                groups: res.groups,
                recent_revisions: current.recent_revisions.map((rev) =>
                  rev.id === res.revision.id ? res.revision : rev,
                ),
                scenarios: res.scenarios,
              }
            : current,
      );
      setActiveRevisionId(undefined);
      setLastAppliedRevision(null);
      const nextDraft = createInitialCrewDraft({
        crewStateVersion: res.crew_state_version,
        existingGroups: res.groups,
        existingScenarios: res.scenarios,
        helpersById,
        initialStep: "preview",
        scopeKey: captured.scopeKey,
        suggestion: activeSuggestion,
      });
      dispatch({
        draft: {
          ...nextDraft,
          selectedIds: new Set<string>(),
          statusNotice: "undone",
        },
        type: "reset",
      });
      await invalidateCrewAndWorkspaceQueries(queryClient, tenantId, accountId);
    },
    onError: (error, _revision, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      const classified = classifyCrewError(error);
      dispatch({ error: classified, type: "set_error" });
      if (
        classified.kind === "already_undone" ||
        classified.kind === "undo_conflict" ||
        classified.kind === "conflict" ||
        classified.kind === "stale_revision"
      ) {
        void queryClient.invalidateQueries({
          queryKey: crewOverviewQueryKey(tenantId, accountId),
        });
      }
    },
  });

  const reviewFeedbackMutation = useMutation({
    mutationFn: async ({
      outcome,
      revision,
    }: {
      readonly outcome: CrewFeedbackOutcome;
      readonly revision: CrewRevisionSummary;
    }) => {
      const captured = readScopedAction("dialog");
      const res = await adapter.submitRevisionFeedback(tenantId, revision.id, {
        outcome,
      });
      let undoRes = null as null | {
        readonly crewStateVersion?: number;
        readonly ok: boolean;
      };
      if (
        isScopeCurrent(captured) &&
        outcome === "revert_preferred" &&
        revision.undoable &&
        overview
      ) {
        try {
          const undone = await adapter.undoRevision(
            tenantId,
            revision.id,
            { expected_crew_version: overview.crew_state_version },
            createCrewIdempotencyKey("crew_review_revert"),
          );
          if (isScopeCurrent(captured)) {
            queryClient.setQueryData<CrewOverview | undefined>(
              crewOverviewQueryKey(tenantId, accountId),
              (current) =>
                current
                  ? {
                      ...current,
                      crew_state_version: undone.crew_state_version,
                      groups: undone.groups,
                      recent_revisions: current.recent_revisions.map((rev) =>
                        rev.id === undone.revision.id ? undone.revision : rev,
                      ),
                      scenarios: undone.scenarios,
                    }
                  : current,
            );
          }
          undoRes = {
            crewStateVersion: undone.crew_state_version,
            ok: true,
          };
        } catch {
          undoRes = { ok: false };
        }
      }
      return { captured, outcome, res, revision, undoRes };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured };
    },
    onSuccess: async ({ captured, outcome, res, revision, undoRes }) => {
      if (!isScopeCurrent(captured)) return;
      queryClient.setQueryData(
        crewRevisionReviewQueryKey(tenantId, accountId, revision.id),
        res.review,
      );
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                preferences: res.preferences,
                recent_revisions: current.recent_revisions.map((rev) =>
                  rev.id === revision.id ? { ...rev, review: res.review } : rev,
                ),
              }
            : current,
      );
      if (undoRes?.crewStateVersion !== undefined) {
        dispatch({
          crewStateVersion: undoRes.crewStateVersion,
          type: "sync_version",
        });
      }
      if (outcome === "keep_helpful") {
        if (!reducedMotion) setCheerCount((c) => c + 1);
        dispatch({ notice: "kept", type: "set_notice" });
      } else if (outcome === "tweak_needed") {
        dispatch({ notice: "adjusted", type: "set_notice" });
        diagnoseForCurrentSelection();
      } else {
        dispatch({
          notice: undoRes?.ok ? "restored" : "restored_without_undo",
          type: "set_notice",
        });
        await invalidateCrewAndWorkspaceQueries(
          queryClient,
          tenantId,
          accountId,
        );
      }
    },
    onError: (error, _input, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      dispatch({ error: classifyCrewError(error), type: "set_error" });
    },
  });

  function diagnoseForCurrentSelection(focusPrompt?: string) {
    const lens: CrewTemplateLens = draft.explicitTemplateSelected
      ? draft.activeTemplateKind
      : "auto";
    diagnoseMutation.mutate({
      ...(lens === "life_wheel" && draft.selectedLifeAreas.length > 0
        ? { focusAreas: draft.selectedLifeAreas }
        : {}),
      ...(focusPrompt ? { focusPrompt } : {}),
      templateLens: lens,
    });
  }

  function handleSelectTemplate(templateKind: CrewTemplateKind) {
    if (
      templateKind === draft.activeTemplateKind &&
      draft.explicitTemplateSelected
    ) {
      return;
    }
    dispatch({ templateKind, type: "set_template" });
    // On the pre-diagnosis landing screen (no active suggestion yet), let the
    // user review the data-scope notice and click Start diagnosis explicitly.
    if (!activeSuggestion) return;
    // Let users pick life_wheel areas first and generate once; when on cold
    // start (needs_input), let them combine their chosen template with a goal.
    if (templateKind === "life_wheel") return;
    if (activeSuggestion.verdict === "needs_input") return;
    // Switching away from life_wheel never passes focus_areas.
    diagnoseMutation.mutate({ templateLens: templateKind });
  }

  async function handleRefresh() {
    const captured = startScopedAction("dialog", ["dryRun"]);
    dispatch({ error: null, type: "set_error" });
    await overviewQuery.refetch();
    if (!isScopeCurrent(captured)) return;
    diagnoseForCurrentSelection();
  }

  const isLoadingOverview = overviewQuery.isPending && !overview;
  const isOverviewError = overviewQuery.isError && !overview;
  const isDiagnosingFirst =
    diagnoseMutation.isPending && !activeSuggestion && !selectedRevision;

  const availabilityStatus = overview?.availability.status ?? "ready";
  const isUnavailable = availabilityStatus !== "ready";

  const isAppliedOrReview =
    (draft.step === "applied" || draft.step === "review") &&
    Boolean(selectedRevision);
  const isPaused = draft.step === "paused";
  const isOptedOut = draft.step === "opted_out";
  const isColdStart =
    !isAppliedOrReview && activeSuggestion?.verdict === "needs_input";
  const isNoChangeNeeded =
    !isAppliedOrReview && activeSuggestion?.verdict === "no_change_needed";
  const isStaleSuggestion = isCrewSuggestionStale(activeSuggestion, overview);
  const staleBannerText = resolveCrewStaleBannerText(
    activeSuggestion,
    isStaleSuggestion,
    t,
  );
  const statusNoticeText = resolveCrewStatusNoticeText(draft.statusNotice, t);

  const currentDryRunSignature = buildDryRunSignature(
    draft.selectedIds,
    draft.overridesByOperationId,
    draft.dryRunPrompt,
    activeDryRunFocusAreas,
  );
  const dryRunResultStale = Boolean(
    draft.dryRunResult &&
    (draft.dryRunSignature !== currentDryRunSignature ||
      isSelectionStaleForPreview),
  );
  const orderedLifeAreas = useMemo(
    () => resolveOrderedLifeAreas(overview),
    [overview],
  );
  const lifeAreaEvidenceMap = useMemo(
    () =>
      resolveLifeAreaEvidenceMap(
        isSelectionStaleForPreview ? undefined : activeSuggestion,
      ),
    [activeSuggestion, isSelectionStaleForPreview],
  );
  const smallLifeWheelAdjustment = useMemo(
    () =>
      isSelectionStaleForPreview
        ? undefined
        : findSmallLifeWheelAdjustment(
            activeSuggestion,
            draft.selectedLifeAreas,
          ),
    [activeSuggestion, draft.selectedLifeAreas, isSelectionStaleForPreview],
  );

  const matchingAppliedSnapshot =
    selectedRevision &&
    appliedSnapshot &&
    appliedSnapshot.revisionId === selectedRevision.id &&
    appliedSnapshot.scopeKey === scopeKey
      ? appliedSnapshot
      : null;
  const selectableOperationsCount = effectivePlan.items.filter(
    (item) => item.selectable,
  ).length;
  const hasSelectionOverrides =
    selectionBundle.overrides.length > 0 ||
    effectivePlan.selectedItems.some((item) => item.customized);

  const heroContent = resolveCrewHeroContent({
    activeSuggestion,
    appliedCustomized: matchingAppliedSnapshot?.customized,
    appliedPartial: matchingAppliedSnapshot?.partial,
    availabilityStatus,
    hasSelectionOverrides,
    isAppliedOrReview,
    isColdStart,
    isNoChangeNeeded,
    isOptedOut,
    isPaused,
    isStaleSuggestion,
    isUnavailable,
    operationsCount: operations.length,
    selectableOperationsCount,
    selectedItems: effectivePlan.selectedItems,
    selectedRevision,
    step: draft.step,
    t,
  });

  const pendingReviewCandidate = findPendingReviewRevision(recentRevisions);
  const latestActiveRevision = findLatestActiveRevision(recentRevisions);
  const selectedCount = effectivePlan.selectedItems.length;
  const hasBlockingPlanIssues = effectivePlan.hasBlockingSelectedIssues;

  function renderPerspectiveControls(options?: {
    readonly showLifeWheelGenerate?: boolean;
  }) {
    return (
      <>
        <CrewTemplateBar
          activeTemplateKind={draft.activeTemplateKind}
          caption={
            diagnoseMutation.isPending ? t(m.templateSwitching) : undefined
          }
          disabled={diagnoseMutation.isPending}
          onSelectTemplate={handleSelectTemplate}
          recommendedTemplate={activeSuggestion?.recommended_template}
          showMixedBadge={activeSuggestion?.recommended_template === "mixed"}
        />
        {draft.activeTemplateKind === "life_wheel" ? (
          <CrewLifeWheel
            disabled={
              diagnoseMutation.isPending || suggestionActionMutation.isPending
            }
            evidenceByArea={lifeAreaEvidenceMap}
            generating={diagnoseMutation.isPending}
            onClearAreas={() => dispatch({ type: "clear_life_areas" })}
            onGenerate={() => diagnoseForCurrentSelection()}
            onToggleArea={(areaId) =>
              dispatch({ areaId, type: "toggle_life_area" })
            }
            orderedAreas={orderedLifeAreas}
            selectedAreas={draft.selectedLifeAreas}
            showGenerateButton={options?.showLifeWheelGenerate ?? true}
            smallAdjustment={smallLifeWheelAdjustment}
            smallAdjustmentView={
              smallLifeWheelAdjustment
                ? effectivePlan.itemsById.get(
                    smallLifeWheelAdjustment.operation_id,
                  )
                : undefined
            }
          />
        ) : null}
      </>
    );
  }

  return (
    <ModalDialog
      description={t(m.dialogSubtitle)}
      onCancel={
        draft.step === "confirm"
          ? () => dispatch({ step: "preview", type: "set_step" })
          : undefined
      }
      onClose={onClose}
      size="lg"
      title={t(m.dialogTitle)}
    >
      <div
        className="space-y-4 px-5 pt-2 pb-5"
        data-crew-scope={scopeKey}
        data-testid="crew-organizer-dialog"
      >
        {isLoadingOverview || isDiagnosingFirst ? (
          <CrewDialogLoadingState />
        ) : isOverviewError ? (
          <CrewDialogLoadError
            onClose={onClose}
            onRetry={() => void overviewQuery.refetch()}
          />
        ) : (
          <>
            {heroContent ? (
              <CrewHeroHeader
                anotherMeActorId={anotherMeActorId}
                anotherMeName={anotherMeName}
                cheerCount={cheerCount}
                description={heroContent.description}
                evidenceExpanded={draft.evidenceExpanded}
                facts={
                  !isPaused && !isOptedOut && !isAppliedOrReview
                    ? activeSuggestion?.facts
                    : undefined
                }
                onToggleEvidence={() => dispatch({ type: "toggle_evidence" })}
                reducedMotion={reducedMotion}
                stampLabel={heroContent.stamp}
                title={heroContent.title}
                tone={heroContent.tone}
                uncertaintyNote={
                  !isPaused && !isOptedOut && !isAppliedOrReview
                    ? activeSuggestion?.uncertainty_note
                    : undefined
                }
              />
            ) : null}

            {statusNoticeText && !isAppliedOrReview ? (
              <div
                className="rounded-lg border-l-2 bg-muted/40 px-3 py-2 text-xs text-foreground"
                data-testid="crew-status-notice"
                role="status"
                style={CREW_JADE_NOTICE_STYLE}
              >
                {statusNoticeText}
              </div>
            ) : null}

            {staleBannerText &&
            !isAppliedOrReview &&
            !isPaused &&
            !isOptedOut ? (
              <div
                className={CREW_WARNING_BANNER_CLASS}
                data-testid="crew-stale-banner"
                role="alert"
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {staleBannerText}
                </span>
                <Button
                  loading={diagnoseMutation.isPending}
                  onClick={() => void handleRefresh()}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={RefreshIcon} size={13} />
                  <span>{t(m.refreshLatest)}</span>
                </Button>
              </div>
            ) : null}

            {isUnavailable && !activeSuggestion && !isAppliedOrReview ? (
              <div className="flex justify-end gap-2">
                <Button
                  onClick={() => void overviewQuery.refetch()}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={RefreshIcon} size={13} />
                  <span>{t(m.retryDiagnose)}</span>
                </Button>
                <Button onClick={onClose} size="compact" tone="primary">
                  {t(m.doneCloseAction)}
                </Button>
              </div>
            ) : isColdStart && activeSuggestion ? (
              <>
                <CrewDataScopeNotice variant="diagnose" />
                {renderPerspectiveControls({
                  showLifeWheelGenerate: draft.selectedLifeAreas.length > 0,
                })}
                <CrewColdStartView
                  error={diagnoseMutation.isError}
                  onSubmitGoal={(goal) => diagnoseForCurrentSelection(goal)}
                  submitting={diagnoseMutation.isPending}
                  suggestedPrompts={activeSuggestion.suggested_focus_prompts}
                />
              </>
            ) : isNoChangeNeeded ? (
              <>
                <CrewDataScopeNotice variant="diagnose" />
                {renderPerspectiveControls()}
                {draft.actionError ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs text-(--app-status-danger-text)"
                    data-testid="crew-no-change-error"
                    role="alert"
                  >
                    <span className="[overflow-wrap:anywhere]">
                      {draft.actionError.message?.trim() ||
                        t(m.loadFailedDescription)}
                    </span>
                    <Button
                      onClick={() => void handleRefresh()}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.retryDiagnose)}
                    </Button>
                  </div>
                ) : null}
                <div
                  className="flex flex-wrap items-center justify-between gap-2 pt-1"
                  data-testid="crew-no-change-footer"
                >
                  <span className="text-xs text-muted-foreground">
                    {t(m.noChangeSummary)}
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      loading={diagnoseMutation.isPending}
                      onClick={() => void handleRefresh()}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.recheckAction)}
                    </Button>
                    <Button onClick={onClose} size="compact" tone="primary">
                      {t(m.doneCloseAction)}
                    </Button>
                  </div>
                </div>
              </>
            ) : isPaused || isOptedOut ? (
              <CrewDialogPausedFooter
                canReopen={Boolean(
                  isPaused && activeSuggestion && !isStaleSuggestion,
                )}
                diagnosing={diagnoseMutation.isPending}
                isOptedOut={isOptedOut}
                isPaused={isPaused}
                onClose={onClose}
                onReenable={() => reenableProactiveMutation.mutate()}
                onRefresh={() => void handleRefresh()}
                onReopen={() =>
                  suggestionActionMutation.mutate({ kind: "reopen" })
                }
                reenabling={reenableProactiveMutation.isPending}
                reopening={suggestionActionMutation.isPending}
              />
            ) : isAppliedOrReview && selectedRevision ? (
              <CrewAppliedReviewView
                actionError={draft.actionError}
                appliedSummaryItems={matchingAppliedSnapshot?.items ?? []}
                feedbackPending={reviewFeedbackMutation.isPending}
                feedbackSavedText={statusNoticeText}
                isReviewStep={draft.step === "review"}
                liveReview={liveReviewQuery.data}
                onBackToOverview={
                  activeSuggestion
                    ? () => {
                        setActiveRevisionId(undefined);
                        dispatch({ step: "preview", type: "set_step" });
                      }
                    : undefined
                }
                onClose={onClose}
                onFeedback={(outcome) =>
                  reviewFeedbackMutation.mutate({
                    outcome,
                    revision: selectedRevision,
                  })
                }
                onUndo={() => undoMutation.mutate(selectedRevision)}
                revision={selectedRevision}
                undoing={undoMutation.isPending}
              />
            ) : draft.step === "confirm" && activeSuggestion ? (
              <CrewConfirmStep
                actionError={draft.actionError}
                applying={applyMutation.isPending}
                existingGroups={existingGroups}
                existingScenarios={existingScenarios}
                guarantees={activeSuggestion.unchanged_guarantees}
                helpers={helpers}
                helpersLoaded={helpersLoaded}
                isStaleSuggestion={isStaleSuggestion}
                onApply={() => applyMutation.mutate()}
                onBack={() => dispatch({ step: "preview", type: "set_step" })}
                onRefresh={() => void handleRefresh()}
                outOfScopeFollowups={activeSuggestion.out_of_scope_followups}
                overridesByOperationId={draft.overridesByOperationId}
                plan={effectivePlan}
                selectedOperations={selectionBundle.selectedOperations}
              />
            ) : activeSuggestion ? (
              <>
                <CrewDataScopeNotice variant="diagnose" />
                {renderPerspectiveControls()}

                {isSelectionStaleForPreview ? (
                  <div
                    className={CREW_WARNING_BANNER_CLASS}
                    data-testid="crew-selection-stale-banner"
                    role="status"
                  >
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      {t(m.selectionStaleBanner)}
                    </span>
                    <Button
                      data-testid="crew-selection-stale-refresh"
                      disabled={
                        draft.activeTemplateKind === "life_wheel" &&
                        draft.selectedLifeAreas.length === 0
                      }
                      loading={diagnoseMutation.isPending}
                      onClick={() => diagnoseForCurrentSelection()}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={RefreshIcon} size={13} />
                      <span>{t(m.selectionStaleAction)}</span>
                    </Button>
                  </div>
                ) : null}

                <CrewDiffList
                  disabled={
                    isSelectionStaleForPreview ||
                    diagnoseMutation.isPending ||
                    suggestionActionMutation.isPending
                  }
                  editingOperationId={draft.editingOperationId}
                  existingGroups={existingGroups}
                  existingScenarios={existingScenarios}
                  helpers={helpers}
                  helpersLoaded={helpersLoaded}
                  onSetEditingOperation={(operationId) =>
                    dispatch({ operationId, type: "set_editing_operation" })
                  }
                  onSetOverride={(operationId, override, options) =>
                    dispatch({
                      autoSelect: options?.autoSelect,
                      operationId,
                      override,
                      type: "set_override",
                    })
                  }
                  onToggleOperation={(operationId) =>
                    dispatch({ operationId, type: "toggle_operation" })
                  }
                  operations={operations}
                  overridesByOperationId={draft.overridesByOperationId}
                  plan={effectivePlan}
                  selectedIds={draft.selectedIds}
                />

                {hasBlockingPlanIssues ? (
                  <div
                    className={CREW_WARNING_BANNER_CLASS}
                    data-testid="crew-plan-blocking-guard"
                    role="alert"
                  >
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      {t(m.planBlockingGuardBanner, {
                        count: effectivePlan.selectedBlockingIssues.length,
                      })}
                    </span>
                  </div>
                ) : null}

                <CrewDryRunPanel
                  disabled={
                    isSelectionStaleForPreview ||
                    isStaleSuggestion ||
                    hasBlockingPlanIssues
                  }
                  error={Boolean(
                    dryRunErrorState &&
                    dryRunErrorState.scopeKey === scopeKey &&
                    dryRunErrorState.suggestionId ===
                      (activeSuggestion?.id ?? ""),
                  )}
                  errorInfo={
                    dryRunErrorState &&
                    dryRunErrorState.scopeKey === scopeKey &&
                    dryRunErrorState.suggestionId ===
                      (activeSuggestion?.id ?? "")
                      ? dryRunErrorState.error
                      : null
                  }
                  example={activeSuggestion.dry_run_example}
                  expanded={draft.dryRunExpanded}
                  hasSelection={selectedCount > 0}
                  onPromptChange={(prompt) =>
                    dispatch({ prompt, type: "set_dry_run_prompt" })
                  }
                  onRefresh={() => void handleRefresh()}
                  onRun={() => dryRunMutation.mutate()}
                  onToggle={() => dispatch({ type: "toggle_dry_run" })}
                  prompt={draft.dryRunPrompt}
                  result={draft.dryRunResult}
                  resultStale={dryRunResultStale}
                  roster={effectivePlan.roster}
                  running={dryRunMutation.isPending}
                  selectedOperationIds={draft.selectedIds}
                />

                {draft.actionError ? (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs text-(--app-status-danger-text)"
                    data-testid="crew-preview-error"
                    role="alert"
                  >
                    <span className="[overflow-wrap:anywhere]">
                      {resolveCrewActionErrorText(
                        draft.actionError,
                        t(m.applyFailedDescription),
                        t,
                      )}
                    </span>
                    <Button
                      onClick={() => void handleRefresh()}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.refreshLatest)}
                    </Button>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <span
                    className="text-xs text-muted-foreground tabular-nums"
                    data-testid="crew-selection-summary"
                  >
                    {t(m.selectedSummary, {
                      selected: selectedCount,
                      total: operations.length,
                    })}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      data-testid="crew-dialog-snooze"
                      disabled={suggestionActionMutation.isPending}
                      onClick={() =>
                        suggestionActionMutation.mutate({ kind: "snooze" })
                      }
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.notNowAction)}
                    </Button>
                    <Button
                      data-testid="crew-dialog-optout"
                      disabled={suggestionActionMutation.isPending}
                      onClick={() =>
                        suggestionActionMutation.mutate({ kind: "opt_out" })
                      }
                      size="compact"
                      tone="ghost"
                    >
                      {t(m.dontSuggestAgainAction)}
                    </Button>
                    <Button
                      data-testid="crew-review-selected-button"
                      disabled={
                        selectedCount === 0 ||
                        isStaleSuggestion ||
                        isSelectionStaleForPreview ||
                        hasBlockingPlanIssues ||
                        suggestionActionMutation.isPending ||
                        diagnoseMutation.isPending
                      }
                      onClick={() =>
                        dispatch({ step: "confirm", type: "set_step" })
                      }
                      tone="primary"
                    >
                      {selectedCount > 0
                        ? t(m.reviewSelectedAction, { count: selectedCount })
                        : t(m.selectAtLeastOne)}
                    </Button>
                  </div>
                </div>
              </>
            ) : (
              <CrewPreDiagnosePanel
                actionError={draft.actionError}
                diagnosing={diagnoseMutation.isPending}
                onClose={onClose}
                onRetry={() => void handleRefresh()}
                onStartDiagnose={() => diagnoseForCurrentSelection()}
                perspectiveControls={renderPerspectiveControls()}
                showStartButton={draft.activeTemplateKind !== "life_wheel"}
              />
            )}

            {overview &&
            (overview.groups.length > 0 || overview.scenarios.length > 0) &&
            !isAppliedOrReview ? (
              <CrewCurrentArrangementSection
                latestActiveRevision={latestActiveRevision}
                onOpenRevision={(revisionId) => {
                  setActiveRevisionId(revisionId);
                  dispatch({ step: "review", type: "set_step" });
                }}
                overview={overview}
                pendingReviewCandidate={pendingReviewCandidate}
              />
            ) : null}

            <p className="flex items-start gap-1.5 border-t border-border/70 pt-3 text-xs leading-relaxed text-app-subtle">
              <Icon
                className="mt-0.5 shrink-0"
                icon={SquareLock02Icon}
                size={12}
              />
              <span>{t(m.boundaryFootNote)}</span>
            </p>
          </>
        )}
      </div>
    </ModalDialog>
  );
}
