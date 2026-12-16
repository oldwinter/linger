import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Dispatch, SetStateAction } from "react";

import type { useT } from "@/i18n/use-translation";

import { markCrewDiagnosisTerminalHandled } from "./crew-diagnosis-store";
import {
  formatEffectiveImpactScope,
  formatEffectiveSummary,
  formatEffectiveTargetTitle,
} from "./crew-effective-copy";
import type { EffectiveCrewPlan } from "./crew-effective-plan";
import {
  buildDryRunSignature,
  createInitialCrewDraft,
  type collectSelectedOperations,
  type CrewActionError,
  type CrewDraftAction,
  type CrewDraftState,
  type CrewFeedbackOutcome,
  type CrewHelperSummary,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewProposedOperation,
  type CrewRevisionSummary,
  type CrewSuggestion,
  type CrewTemplateLens,
} from "./crew-model";
import {
  applySuggestionActionToOverviewCache,
  crewOverviewQueryKey,
  crewRevisionReviewQueryKey,
  invalidateCrewAndWorkspaceQueries,
  type CrewScopeToken,
} from "./crew-queries";
import {
  classifyCrewError,
  createCrewIdempotencyKey,
  type CrewApiAdapter,
} from "./crew-transport";

const DEFAULT_SNOOZE_HOURS = 168;

export interface CrewAppliedSnapshot {
  readonly customized: boolean;
  readonly items: readonly {
    readonly afterSummary: string;
    readonly id: string;
    readonly impactScope: string;
    readonly targetLabel: string;
  }[];
  readonly partial: boolean;
  readonly revisionId: string;
  readonly scopeKey: string;
}

export interface CrewDryRunErrorState {
  readonly error: CrewActionError;
  readonly scopeKey: string;
  readonly suggestionId: string;
}

export interface UseCrewOrganizerMutationsOptions {
  readonly accountId: string | undefined;
  readonly activeDryRunFocusAreas: readonly CrewLifeWheelArea[] | undefined;
  readonly activeSuggestion: CrewSuggestion | undefined;
  readonly adapter: CrewApiAdapter;
  readonly diagnoseForCurrentSelection: (focusPrompt?: string) => void;
  readonly dispatch: Dispatch<CrewDraftAction>;
  readonly draft: CrewDraftState;
  readonly effectivePlan: EffectiveCrewPlan;
  readonly helpersById: ReadonlyMap<string, CrewHelperSummary> | undefined;
  readonly isScopeCurrent: (
    captured: CrewScopeToken | undefined,
  ) => captured is CrewScopeToken;
  readonly operations: readonly CrewProposedOperation[];
  readonly overview: CrewOverview | undefined;
  readonly readScopedAction: (channel: string) => CrewScopeToken;
  readonly reducedMotion: boolean;
  readonly selectionBundle: ReturnType<typeof collectSelectedOperations>;
  readonly setActiveRevisionId: Dispatch<SetStateAction<string | undefined>>;
  readonly setAppliedSnapshot: Dispatch<
    SetStateAction<CrewAppliedSnapshot | null>
  >;
  readonly setCheerCount: Dispatch<SetStateAction<number>>;
  readonly setDryRunErrorState: Dispatch<
    SetStateAction<CrewDryRunErrorState | null>
  >;
  readonly setLastAppliedRevision: Dispatch<
    SetStateAction<{
      readonly revision: CrewRevisionSummary;
      readonly scopeKey: string;
    } | null>
  >;
  readonly setPausedSuggestionRef: Dispatch<
    SetStateAction<{
      readonly scopeKey: string;
      readonly suggestionId: string;
    } | null>
  >;
  readonly startScopedAction: (
    channel: string,
    invalidates?: readonly string[],
  ) => CrewScopeToken;
  readonly t: ReturnType<typeof useT>;
  readonly tenantId: string;
  readonly triggerDiagnosis: (input: {
    readonly focusAreas?: readonly CrewLifeWheelArea[];
    readonly focusPrompt?: string;
    readonly reopenSuggestionId?: string;
    readonly templateLens?: CrewTemplateLens;
  }) => void;
}

export function useCrewOrganizerMutations(
  opts: UseCrewOrganizerMutationsOptions,
) {
  const {
    accountId,
    activeDryRunFocusAreas,
    activeSuggestion,
    adapter,
    diagnoseForCurrentSelection,
    dispatch,
    draft,
    effectivePlan,
    helpersById,
    isScopeCurrent,
    operations,
    overview,
    readScopedAction,
    reducedMotion,
    selectionBundle,
    setActiveRevisionId,
    setAppliedSnapshot,
    setCheerCount,
    setDryRunErrorState,
    setLastAppliedRevision,
    setPausedSuggestionRef,
    startScopedAction,
    t,
    tenantId,
    triggerDiagnosis,
  } = opts;
  const queryClient = useQueryClient();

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
      const targetSuggestionId = activeSuggestion.id;
      const res = await adapter.applySuggestion(
        tenantId,
        targetSuggestionId,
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
        targetSuggestionId,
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
      targetSuggestionId,
    }) => {
      if (!isScopeCurrent(captured)) return;
      markCrewDiagnosisTerminalHandled(captured.scopeKey, targetSuggestionId);
      setPausedSuggestionRef(null);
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
                active_suggestion:
                  current.active_suggestion?.id === targetSuggestionId
                    ? {
                        ...current.active_suggestion,
                        applied_revision_id: res.revision.id,
                        status: "applied",
                      }
                    : current.active_suggestion,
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
      const targetSuggestionId = activeSuggestion.id;
      const res = await adapter.actOnSuggestion(
        tenantId,
        targetSuggestionId,
        action.kind === "snooze"
          ? { action: "snooze", snooze_hours: DEFAULT_SNOOZE_HOURS }
          : action.kind === "opt_out"
            ? { action: "dismiss", suppress_scope: "all_proactive" }
            : { action: "reopen" },
      );
      return { action, captured, res, targetSuggestionId };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured, targetSuggestionId: activeSuggestion?.id ?? "" };
    },
    onSuccess: ({ action, captured, res, targetSuggestionId }) => {
      if (!isScopeCurrent(captured)) return;
      markCrewDiagnosisTerminalHandled(captured.scopeKey, targetSuggestionId);

      const overviewKey = crewOverviewQueryKey(tenantId, accountId);
      const cachedBeforeUpdate =
        queryClient.getQueryData<CrewOverview>(overviewKey);
      const cacheActiveId = cachedBeforeUpdate?.active_suggestion?.id;
      const uiActiveId = activeSuggestion?.id ?? draft.suggestionId;
      const isStillTargetingActive =
        (cacheActiveId === undefined || cacheActiveId === targetSuggestionId) &&
        (uiActiveId === "" || uiActiveId === targetSuggestionId);

      queryClient.setQueryData<CrewOverview | undefined>(
        overviewKey,
        (current) =>
          applySuggestionActionToOverviewCache(current, {
            action: action.kind === "opt_out" ? "dismiss" : action.kind,
            preferences: res.preferences,
            suggestion: res.suggestion,
            targetSuggestionId,
          }),
      );

      // Invariant (P2-4): if a newer suggestion S2 replaced S1 while this
      // snooze/dismiss/reopen was in flight, never switch the dialog back to
      // paused/opted_out or tamper with S2's draft.
      if (!isStillTargetingActive) return;

      if (action.kind === "snooze") {
        setPausedSuggestionRef({
          scopeKey: captured.scopeKey,
          suggestionId: res.suggestion.id,
        });
        dispatch({ step: "paused", type: "set_step" });
      } else if (action.kind === "opt_out") {
        setPausedSuggestionRef(null);
        dispatch({ step: "opted_out", type: "set_step" });
      } else {
        setPausedSuggestionRef(null);
        dispatch({ step: "preview", type: "set_step" });
      }
    },
    onError: (error, _action, context) => {
      if (!isScopeCurrent(context?.captured)) return;
      const overviewKey = crewOverviewQueryKey(tenantId, accountId);
      const cacheActiveId =
        queryClient.getQueryData<CrewOverview>(overviewKey)?.active_suggestion
          ?.id;
      if (
        context.targetSuggestionId &&
        cacheActiveId &&
        cacheActiveId !== context.targetSuggestionId
      ) {
        return;
      }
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
      triggerDiagnosis({ templateLens: "auto" });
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
      return {
        captured,
        res,
        targetSuggestionId:
          revision.suggestion_id ?? res.revision.suggestion_id,
      };
    },
    onMutate: () => {
      const captured = startScopedAction("dialog", ["dryRun"]);
      dispatch({ error: null, type: "set_error" });
      return { captured };
    },
    onSuccess: async ({ captured, res, targetSuggestionId }) => {
      if (!isScopeCurrent(captured)) return;
      markCrewDiagnosisTerminalHandled(captured.scopeKey, targetSuggestionId);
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

  return {
    applyMutation,
    dryRunMutation,
    reenableProactiveMutation,
    reviewFeedbackMutation,
    suggestionActionMutation,
    undoMutation,
  };
}
