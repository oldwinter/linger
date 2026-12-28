import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubActorRef,
  TeamHubCurrentIdentity,
  TeamHubRoutine,
  TeamHubRoutineReasoningEffort,
  TeamHubRoutineResultsToMode,
  TeamHubRoutineRunsInMode,
  TeamHubRoutineUpdateRequest,
  TeamHubScheduledRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { RoutineBacktest } from "./routine-backtest";
import {
  type LocalRoutineDraft,
  discardRoutineDraft,
  readRoutineDraft,
  routineDraftKey,
  saveRoutineDraft,
} from "./routine-local-draft";
import { useRoutinePreflight } from "./routine-preflight";
import { RoutinePreflightPanel } from "./routine-preflight-panel";
import { RoutinePrecheckField, validRoutinePrecheck } from "./routine-precheck";
import { precheckMessages } from "./routine-precheck.messages";
import { modeMessages } from "../interface-mode/mode.messages";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import {
  type AutomationEditorMode,
  browserTimeZone,
  cadenceFromDraft,
  cadenceLabel,
  describeCronExpression,
  formatWhen,
  hasCadenceDraftChanged,
  KNOWN_RESULTS_TO_MODES,
  normalizeGitHubPrReference,
  normalizeGitHubWorkflowRunKey,
  type RoutineDraft,
  type RunsInModeValue,
  validateCronExpressionClient,
  validateOrchestrationModes,
  waitEventSourceLabel,
} from "./routine-cadence";
import {
  DIALOG_FIELD_CLASS as FIELD,
  DIALOG_SMALL_FIELD_CLASS as SMALL_FIELD,
  EventWaitEditor,
  localDay,
  OnceEditor,
  type OnceMode,
  RecurringEditor,
  RoutineWorkItemSelector,
  WatchPrEditor,
} from "./routine-dialog-editors";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
} from "../room-queries";
import {
  applyMentionGuardrails,
  buildInitialRoutineDraft,
  buildWatchPrCreateRequest,
  buildWatchPrEditPatch,
  buildWebhookProvisioningToast,
  COMMON_TIMEZONES,
  countConfiguredAdvanced,
  CUSTOM_TZ_OPTION,
  deriveRoutineName,
  GRACE_PRESETS,
  NONE_OPTION,
  parseOptionalGraceMinutes,
  type PrimaryModeTab,
  type RoutineDialogPrefill,
  sanitizeProvisioningHint,
} from "./routine-dialog-helpers";
import { RoutineEventListenerEditor } from "./routine-event-listener-editor";
import {
  defaultEventRuleForSource,
  hasRedactedEventRules,
  normalizeExternalResultsTarget,
} from "./routine-event-rules";
import { RoutineExternalDeliveryField } from "./routine-external-delivery-field";
import { deleteRoomRoutine } from "./routine-mutations";
import { routineP2Messages as pm } from "./routine-p2.messages";
import {
  type ActiveRoutineProvisioningScope,
  captureRoutineProvisioningScope,
  isActiveRoutineProvisioningScope,
  recordRoutineProvisioningNotice,
  showScopedRoutineProvisioningToast,
} from "./routine-provisioning-store";
import { RoutineQuietAndUpgradeSection } from "./routine-quiet-contract-fields";
import { routinesGuardrailsMessages as gm } from "../../routines/routines-guardrails.messages";
import { RRULE_PRESET_EXPRESSIONS, stripRRulePrefix } from "./routine-rrule";
import { RoutineRRuleEditor } from "./routine-rrule-editor";
import { routinesMessages as m } from "./routines.messages";

export type { RoutineDialogPrefill } from "./routine-dialog-helpers";

export interface RoutineDialogProps {
  accountId?: string;
  meetingRoom?: string;
  agentScoped?: boolean;
  client: TeamHubClient;
  /** Distinct key incremented per create session so new-form state is always fresh. */
  createSessionKey?: string | number;
  /** Optional prefill for creating a new Automation from a guided Skill. */
  initialPrefill?: RoutineDialogPrefill;
  /** The Agent a new Automation wakes; an existing one keeps its own. */
  mentionActorId?: string;
  mentionOptions: TeamHubActorRef[];
  onClose: () => void;
  onSaved: (saved?: TeamHubRoutine) => Promise<void>;
  /** Optional header strip identifying the target Agent or Room when opened globally. */
  roomContext?: ReactNode;
  roomId: string;
  routine?: TeamHubScheduledRoutine;
  tenantId?: string;
}

export default function RoutineDialogContent(props: RoutineDialogProps) {
  const identity = useQuery({
    ...teamHubIdentityQueryOptions(props.client),
    enabled: !props.accountId,
    staleTime: Infinity,
  });
  if (!props.accountId && identity.isPending) return null;
  const account = props.accountId ?? identity.data?.account.id;
  const draftKey = routineDraftKey(
    account,
    props.tenantId,
    props.roomId,
    props.routine?.id,
    props.mentionActorId,
  );
  const sessionKey = JSON.stringify([
    account,
    props.tenantId,
    props.roomId,
    props.routine?.id,
    props.createSessionKey,
    props.mentionActorId,
  ]);
  return <RoutineDialogForm key={sessionKey} {...props} draftKey={draftKey} />;
}

function RoutineDialogForm({
  accountId,
  agentScoped = false,
  meetingRoom,
  client,
  draftKey,
  initialPrefill,
  mentionActorId,
  mentionOptions,
  onClose,
  onSaved,
  roomContext,
  roomId,
  routine,
  tenantId,
}: RoutineDialogProps & { draftKey: string | null }) {
  const t = useT();
  const queryClient = useQueryClient();
  const completed = useInterfaceMode()?.completed;
  // Freeze the full baseline routine snapshot captured when this dialog session
  // opens so background `routine.changed` refreshes never silently change the
  // diff base or overwrite a newer server revision.
  const [baselineRoutine] = useState<TeamHubScheduledRoutine | undefined>(
    () => routine,
  );
  const [initial] = useState<RoutineDraft>(() =>
    buildInitialRoutineDraft(baselineRoutine, meetingRoom, initialPrefill, t),
  );
  const [local, setLocal] = useState(() => readRoutineDraft(draftKey));
  const [resumed, setResumed] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [draft, setDraft] = useState<RoutineDraft>(() => initial);
  const [name, setName] = useState(
    baselineRoutine?.name ??
      initialPrefill?.name ??
      (meetingRoom ? t(modeMessages.routineName) : ""),
  );
  const [mention, setMention] = useState(
    baselineRoutine
      ? (baselineRoutine.mention_actor_id ?? "")
      : (mentionActorId ?? ""),
  );
  const [onceMode, setOnceMode] = useState<OnceMode>(() => {
    if (!baselineRoutine || baselineRoutine.cadence.kind !== "once") {
      return "tomorrow";
    }
    const day = initial.runAt.slice(0, 10);
    if (day === localDay(0)) return "today";
    if (day === localDay(1)) return "tomorrow";
    return "date";
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customTimezoneMode, setCustomTimezoneMode] = useState(false);
  const [timezoneEdited, setTimezoneEdited] = useState(false);
  const [workItemSearch, setWorkItemSearch] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [rruleDraftError, setRruleDraftError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const formId = useId();
  const runNowHintId = useId();
  const advancedSectionId = useId();

  const fail = (fallback: Message<string>) => (cause: unknown) => {
    if (
      cause instanceof TeamHubError &&
      (cause.status === 409 || cause.code === "CONFLICT")
    ) {
      setError(cause.message.trim() || t(pm.routineRevisionConflictError));
      return;
    }
    setError(cause instanceof Error ? cause.message : translate(fallback));
  };

  const hasExternalUpdate = Boolean(
    baselineRoutine &&
    routine &&
    routine.id === baselineRoutine.id &&
    routine.revision > baselineRoutine.revision,
  );

  const effectiveHasMention = Boolean(mention.trim());
  const isEditingEventListener = Boolean(
    baselineRoutine && baselineRoutine.cadence.kind === "event_listener",
  );
  const initialEventRulesRedacted = Boolean(
    isEditingEventListener &&
    hasRedactedEventRules(baselineRoutine?.cadence.event_rules),
  );
  const isEditingRrule = Boolean(
    baselineRoutine && baselineRoutine.cadence.kind === "rrule",
  );
  const isEditingWatchPr = Boolean(
    baselineRoutine &&
    baselineRoutine.cadence.kind === "once_wait" &&
    baselineRoutine.watch_pr,
  );
  const isEventListenerMode =
    isEditingEventListener || draft.mode === "event_listener";
  const isCreatingWatchPr = !baselineRoutine && draft.mode === "watch_pr";
  const advancedCount = countConfiguredAdvanced(draft, {
    isCreatingWatchPr,
    isEventListener: isEventListenerMode,
  });

  const workItemsQuery = useQuery({
    enabled: Boolean(tenantId) && (advancedOpen || Boolean(draft.workItemId)),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/work-items", {
          params: {
            path: { tenantId: tenantId! },
            query: { limit: 100 },
          },
        }),
      ),
    queryKey: ["teamhub", tenantId ?? "", "work-items", "routine-picker"],
    retry: false,
    staleTime: 30_000,
  });

  const workItems = useMemo<readonly TeamHubWorkItem[]>(() => {
    const items = Array.isArray(workItemsQuery.data?.items)
      ? workItemsQuery.data.items.filter(
          (item): item is TeamHubWorkItem =>
            item != null && !item.archived_at && item.state !== "resolved",
        )
      : [];
    const q = workItemSearch.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        `#${item.number}`.includes(q) ||
        item.id.toLowerCase().includes(q),
    );
  }, [workItemSearch, workItemsQuery.data?.items]);

  const timezoneOptions = useMemo(() => {
    const set = new Set<string>([browserTimeZone(), ...COMMON_TIMEZONES]);
    if (draft.timezone.trim()) set.add(draft.timezone.trim());
    return [...set];
  }, [draft.timezone]);

  const pastOnceTime =
    draft.mode === "once" &&
    draft.kind === "once" &&
    Boolean(draft.runAt) &&
    !Number.isNaN(new Date(draft.runAt).getTime()) &&
    new Date(draft.runAt).getTime() <= Date.now();
  const pastTimeHint = pastOnceTime
    ? draft.runAt.slice(0, 10) === localDay(0)
      ? t(m.pastTimeToday)
      : t(m.pastDateTime)
    : null;

  const cronValidationError =
    draft.mode === "recurring" && draft.kind === "cron"
      ? validateCronExpressionClient(draft.cronExpression, t)
      : null;
  const cronPreview =
    draft.mode === "recurring" && draft.kind === "cron" && !cronValidationError
      ? describeCronExpression(draft.cronExpression, t)
      : null;

  const normalizedRunKeyHint =
    draft.mode === "once_wait" && draft.waitEventSource === "github"
      ? normalizeGitHubWorkflowRunKey(draft.waitEventKey)
      : null;
  const normalizedWatchPrPreview =
    draft.mode === "watch_pr"
      ? normalizeGitHubPrReference(draft.watchPr)
      : null;

  const mutatingRef = useRef(false);
  const preflight = useRoutinePreflight(
    client,
    tenantId ?? "",
    mention,
    draft,
    isEditingWatchPr,
  );
  const { copy } = preflight;
  const draftConflict =
    local && local.revision !== (baselineRoutine?.revision ?? null);
  const saveBlocked =
    preflight.blocked || preflight.checking || Boolean(local && !resumed);

  function saveLocal() {
    if (mutatingRef.current || (local && !resumed)) return;
    const value: LocalRoutineDraft = {
      enabled: false,
      revision: baselineRoutine?.revision ?? null,
      name,
      mention,
      draft,
    };
    if (!saveRoutineDraft(draftKey, value)) {
      setLocalError(copy.failed);
      return;
    }
    onClose();
  }

  function resumeLocal(value: LocalRoutineDraft) {
    setError(null);
    setLocalError(null);
    setRruleDraftError(null);
    setConfirmingDelete(false);
    setDraft(value.draft);
    setName(value.name);
    setMention(value.mention);
    if (value.draft.kind === "once") setOnceMode("date");
    setTimezoneEdited(value.draft.timezone !== initial.timezone);
    setResumed(true);
  }

  function discardLocal() {
    if (!local || mutatingRef.current) return;
    if (!discardRoutineDraft(draftKey, local)) {
      setLocalError(copy.clearFailed);
      return;
    }
    setLocal(null);
    setLocalError(null);
    if (resumed) onClose();
  }

  const captureDialogProvisioningScope =
    (): ActiveRoutineProvisioningScope | null => {
      const resolvedAccountId =
        accountId?.trim() ||
        queryClient
          .getQueryData<TeamHubCurrentIdentity>(teamHubIdentityQueryKey)
          ?.account?.id?.trim() ||
        "";
      const resolvedTenantId = tenantId?.trim() || "";
      if (!resolvedAccountId || !resolvedTenantId) return null;
      return captureRoutineProvisioningScope({
        accountId: resolvedAccountId,
        tenantId: resolvedTenantId,
      });
    };

  const save = useMutation({
    onMutate: () => captureDialogProvisioningScope(),
    mutationFn: async () => {
      if ((await preflight.recheck()).blocked) return null;
      const trimmedModel = draft.modelOverride.trim();
      const trimmedPrecheck = draft.precheckCommand.trim();
      const trimmedWorkItem = draft.workItemId.trim();
      const trimmedTimezone = draft.timezone.trim() || browserTimeZone();

      // Creating a new GitHub PR watch uses POST /watch-pr directly in a single
      // atomic request with only the fields natively supported by that endpoint.
      if (!baselineRoutine && draft.mode === "watch_pr") {
        const normalizedPr = normalizeGitHubPrReference(draft.watchPr);
        if (!normalizedPr) {
          throw new Error(t(m.watchPrInvalid));
        }
        return teamHubData(
          client.api.POST("/v0/rooms/{roomId}/routines/watch-pr", {
            params: { path: { roomId } },
            body: buildWatchPrCreateRequest(
              draft,
              name,
              mention,
              trimmedTimezone,
              Date.now(),
            ),
          }),
        );
      }

      if (draft.kind === "rrule" && rruleDraftError) {
        throw new Error(rruleDraftError);
      }

      if (
        !isEventListenerMode &&
        trimmedPrecheck !== (baselineRoutine?.precheck_command ?? "") &&
        !validRoutinePrecheck(draft.precheckCommand)
      ) {
        throw new Error(t(precheckMessages.invalid));
      }
      const graceMinutes = isEventListenerMode
        ? null
        : parseOptionalGraceMinutes(draft.missedRunGraceMinutes);
      const orchestrationError = validateOrchestrationModes(
        draft.runsInMode,
        draft.resultsToMode,
        effectiveHasMention,
        t,
      );
      if (orchestrationError) {
        throw new Error(orchestrationError);
      }

      const initialRunsIn = baselineRoutine?.runs_in_mode?.trim() || "room";
      const initialResultsTo =
        baselineRoutine?.results_to_mode?.trim() ||
        (initialRunsIn === "new_thread" ? "thread" : "room");
      const isExternalResultsTo =
        draft.resultsToMode === "external_channel" ||
        draft.resultsToMode === "linear_issue";
      const resultsToModeChanged = draft.resultsToMode !== initialResultsTo;
      const resultsToTargetChanged =
        draft.resultsToTarget.trim() !==
        (baselineRoutine?.results_to_target ?? "").trim();
      const shouldValidateExternalTarget =
        isExternalResultsTo &&
        (!baselineRoutine || resultsToModeChanged || resultsToTargetChanged);
      const normalizedExternalTarget = shouldValidateExternalTarget
        ? normalizeExternalResultsTarget(
            draft.resultsToMode,
            draft.resultsToTarget,
          )
        : null;
      if (shouldValidateExternalTarget && !normalizedExternalTarget) {
        throw new Error(
          t(
            draft.resultsToMode === "linear_issue"
              ? pm.externalTargetLinearInvalid
              : pm.externalTargetChannelInvalid,
          ),
        );
      }

      const advancedPatch: Partial<TeamHubRoutineUpdateRequest> =
        baselineRoutine
          ? {
              ...(resumed ? { enabled: true } : {}),
              ...(trimmedModel !== (baselineRoutine.model_override ?? "")
                ? { model_override: trimmedModel || null }
                : {}),
              ...((draft.reasoningEffortOverride || null) !==
              (baselineRoutine.reasoning_effort_override ?? null)
                ? {
                    reasoning_effort_override:
                      draft.reasoningEffortOverride || null,
                  }
                : {}),
              ...(!isEventListenerMode &&
              trimmedPrecheck !== (baselineRoutine.precheck_command ?? "")
                ? { precheck_command: trimmedPrecheck || null }
                : {}),
              ...(!isEventListenerMode &&
              graceMinutes !==
                (baselineRoutine.missed_run_grace_minutes ?? null)
                ? { missed_run_grace_minutes: graceMinutes }
                : {}),
              ...(draft.runsInMode !== initialRunsIn
                ? {
                    runs_in_mode: draft.runsInMode as TeamHubRoutineRunsInMode,
                  }
                : {}),
              ...(resultsToModeChanged
                ? {
                    results_to_mode:
                      draft.resultsToMode as TeamHubRoutineResultsToMode,
                    ...(KNOWN_RESULTS_TO_MODES.has(draft.resultsToMode) &&
                    baselineRoutine.results_to_target
                      ? { results_to_target: null }
                      : {}),
                  }
                : {}),
              ...(normalizedExternalTarget
                ? { results_to_target: normalizedExternalTarget.canonical }
                : {}),
              ...(trimmedWorkItem !==
              (baselineRoutine.work_item_id ??
                (isEditingWatchPr
                  ? baselineRoutine.watch_pr?.work_item_id
                  : "") ??
                "")
                ? { work_item_id: trimmedWorkItem || null }
                : {}),
              ...(draft.quietWhenUnchanged !==
              (baselineRoutine.quiet_when_unchanged ?? true)
                ? { quiet_when_unchanged: draft.quietWhenUnchanged }
                : {}),
              ...(draft.failLoudOnMissingSource !==
              (baselineRoutine.fail_loud_on_missing_source ?? true)
                ? { fail_loud_on_missing_source: draft.failLoudOnMissingSource }
                : {}),
            }
          : {};

      const cadenceChanged = baselineRoutine
        ? hasCadenceDraftChanged(initial, draft)
        : true;

      // Editing an existing watch-pr ALWAYS goes through atomic PATCH with
      // original ID + baseline expected_revision (PR target, max_attempts, and
      // target Agent are locked so state-machine fields are never reset).
      if (baselineRoutine && isEditingWatchPr) {
        return teamHubData(
          client.api.PATCH("/v0/routines/{routineId}", {
            params: { path: { routineId: baselineRoutine.id } },
            body: buildWatchPrEditPatch(
              baselineRoutine,
              draft,
              name,
              trimmedTimezone,
              cadenceChanged,
              advancedPatch,
              Date.now(),
            ),
          }),
        );
      }

      if (baselineRoutine) {
        const trimmedInstruction = draft.instruction.trim();
        if (!trimmedInstruction) {
          throw new Error(translate(m.instructionRequired));
        }
        const nextName = name.trim() || deriveRoutineName(draft);
        // If baseline event rules carried any TeamHub redaction placeholder
        // ([REDACTED] or [redacted-path]), keep rules locked for the entire
        // edit session and omit cadence on metadata-only edits.
        if (
          isEditingEventListener &&
          !initialEventRulesRedacted &&
          cadenceChanged &&
          hasRedactedEventRules(draft.eventRules)
        ) {
          throw new Error(translate(pm.eventListenerValidationRedacted));
        }
        const canEditEventRules =
          isEditingEventListener &&
          !initialEventRulesRedacted &&
          !hasRedactedEventRules(draft.eventRules);
        const nextCadence =
          !isEditingEventListener && cadenceChanged
            ? cadenceFromDraft(draft)
            : canEditEventRules && cadenceChanged
              ? cadenceFromDraft(draft)
              : undefined;
        if (
          nextCadence &&
          nextCadence.kind === "once" &&
          Date.parse(nextCadence.run_at ?? "") <= Date.now()
        ) {
          throw new Error(pastTimeHint ?? translate(m.chooseFutureTime));
        }
        const patchBody: TeamHubRoutineUpdateRequest = {
          expected_revision: baselineRoutine.revision,
          ...(!agentScoped
            ? { name: nextName, mention_actor_id: mention || null }
            : {}),
          instruction: trimmedInstruction,
          ...(nextCadence ? { cadence: nextCadence } : {}),
          ...advancedPatch,
        };
        return teamHubData(
          client.api.PATCH("/v0/routines/{routineId}", {
            params: { path: { routineId: baselineRoutine.id } },
            body: patchBody,
          }),
        );
      }

      const cadence = cadenceFromDraft(draft);
      if (
        cadence.kind === "once" &&
        Date.parse(cadence.run_at ?? "") <= Date.now()
      ) {
        throw new Error(pastTimeHint ?? translate(m.chooseFutureTime));
      }
      if (!draft.instruction.trim()) {
        throw new Error(translate(m.instructionRequired));
      }
      const nextName = name.trim() || deriveRoutineName(draft);

      return teamHubData(
        client.api.POST("/v0/rooms/{roomId}/routines", {
          params: { path: { roomId } },
          body: {
            name: nextName,
            instruction: draft.instruction.trim(),
            cadence,
            quiet_when_unchanged: draft.quietWhenUnchanged,
            fail_loud_on_missing_source: draft.failLoudOnMissingSource,
            ...(mention ? { mention_actor_id: mention } : {}),
            ...(trimmedModel ? { model_override: trimmedModel } : {}),
            ...(draft.reasoningEffortOverride
              ? { reasoning_effort_override: draft.reasoningEffortOverride }
              : {}),
            ...(!isEventListenerMode && trimmedPrecheck
              ? { precheck_command: trimmedPrecheck }
              : {}),
            ...(graceMinutes !== null
              ? { missed_run_grace_minutes: graceMinutes }
              : {}),
            ...(draft.runsInMode !== "room"
              ? { runs_in_mode: draft.runsInMode as TeamHubRoutineRunsInMode }
              : {}),
            ...(draft.resultsToMode !== "room"
              ? {
                  results_to_mode:
                    draft.resultsToMode as TeamHubRoutineResultsToMode,
                }
              : {}),
            ...(normalizedExternalTarget
              ? { results_to_target: normalizedExternalTarget.canonical }
              : {}),
            ...(trimmedWorkItem ? { work_item_id: trimmedWorkItem } : {}),
          },
        }),
      );
    },
    onSuccess: (saved, _variables, saveScope) => {
      if (!saved) return;
      if (resumed && local && !discardRoutineDraft(draftKey, local)) {
        showToast({ message: copy.clearFailed, tone: "danger" });
      }
      if (!baselineRoutine || isDirty) {
        completed?.("routines", saved.id + ":" + saved.revision);
      }
      const provisioningNotice = recordRoutineProvisioningNotice(
        saved,
        saveScope ?? null,
        sanitizeProvisioningHint,
      );
      if (
        !provisioningNotice &&
        isActiveRoutineProvisioningScope(saveScope ?? null)
      ) {
        const provisionToast = buildWebhookProvisioningToast(saved, t);
        if (provisionToast) {
          showScopedRoutineProvisioningToast(provisionToast, saveScope ?? null);
        }
      }
      return onSaved(saved);
    },
    onError: fail(m.saveFailed),
    onSettled: () => {
      mutatingRef.current = false;
    },
  });

  const remove = useMutation({
    mutationFn: async (
      deleteScope: ActiveRoutineProvisioningScope | null = captureDialogProvisioningScope(),
    ) => {
      if (!baselineRoutine) return;
      await deleteRoomRoutine(client, baselineRoutine, deleteScope);
    },
    onSuccess: () => {
      if (baselineRoutine) {
        completed?.("routines", "delete:" + baselineRoutine.id);
      }
      return onSaved();
    },
    onError: (cause) => {
      setConfirmingDelete(false);
      fail(m.deleteFailed)(cause);
    },
    onSettled: () => {
      mutatingRef.current = false;
    },
  });

  const runNow = useMutation({
    mutationFn: async () => {
      if (!baselineRoutine) return;
      await teamHubData(
        client.api.POST("/v0/routines/{routineId}/run", {
          params: { path: { routineId: baselineRoutine.id } },
        }),
      );
    },
    onSuccess: () => onSaved(),
    onError: fail(m.runFailed),
    onSettled: () => {
      mutatingRef.current = false;
    },
  });

  const busy = save.isPending || remove.isPending || runNow.isPending;

  function update(patch: Partial<RoutineDraft>) {
    if (!busy) {
      setConfirmingDelete(false);
      setError(null);
      if (
        (patch.kind !== undefined && patch.kind !== "rrule") ||
        (patch.mode !== undefined &&
          patch.mode !== "rrule" &&
          patch.kind === undefined)
      ) {
        setRruleDraftError(null);
      }
      setDraft((current) => ({ ...current, ...patch }));
    }
  }

  function handleModeChange(nextMode: AutomationEditorMode) {
    if (busy || nextMode === draft.mode) return;
    // Existing routines cannot convert between regular automations, watch-pr, event listeners, or RRULE.
    if (isEditingWatchPr || isEditingEventListener || isEditingRrule) return;
    if (
      baselineRoutine &&
      (nextMode === "watch_pr" ||
        nextMode === "event_listener" ||
        nextMode === "rrule")
    ) {
      return;
    }
    setConfirmingDelete(false);
    setRruleDraftError(null);
    setError(null);
    if (nextMode === "recurring") {
      update({
        mode: "recurring",
        kind:
          draft.kind === "once" ||
          draft.kind === "once_wait" ||
          draft.kind === "event_listener" ||
          draft.kind === "rrule"
            ? "daily"
            : draft.kind,
      });
      return;
    }
    if (nextMode === "rrule") {
      update({
        mode: "rrule",
        kind: "rrule",
        rruleExpression:
          draft.rruleExpression.trim() ||
          RRULE_PRESET_EXPRESSIONS.every_weekday,
      });
      return;
    }
    if (nextMode === "once") {
      const nextRunAt =
        draft.runAt ||
        `${localDay(onceMode === "tomorrow" ? 1 : 0)}T${draft.time}`;
      update({
        mode: "once",
        kind: "once",
        runAt: nextRunAt,
        time: nextRunAt.slice(11, 16) || draft.time,
      });
      return;
    }
    if (nextMode === "once_wait") {
      update({
        mode: "once_wait",
        kind: "once_wait",
      });
      return;
    }
    if (nextMode === "event_listener") {
      update({
        mode: "event_listener",
        kind: "event_listener",
        eventRules:
          draft.eventRules.length > 0
            ? draft.eventRules
            : [defaultEventRuleForSource("slack")],
      });
      return;
    }
    update({
      mode: "watch_pr",
      kind: "once_wait",
    });
  }

  function handleMentionChange(nextMention: string) {
    if (busy || isEditingWatchPr) return;
    setConfirmingDelete(false);
    setError(null);
    setMention(nextMention);
    setDraft((current) =>
      applyMentionGuardrails(current, Boolean(nextMention.trim())),
    );
  }

  function handleRunsInChange(nextRunsIn: RunsInModeValue) {
    if (busy) return;
    if (nextRunsIn === "new_thread") {
      update({
        runsInMode: nextRunsIn,
        resultsToMode: "thread",
        resultsToTarget: "",
      });
      return;
    }
    if (nextRunsIn === "fresh_session") {
      update({
        runsInMode: nextRunsIn,
        resultsToMode:
          draft.resultsToMode === "thread" ? "room" : draft.resultsToMode,
      });
      return;
    }
    update({ runsInMode: nextRunsIn });
  }

  function requestClose() {
    if (busy || mutatingRef.current) return;
    onClose();
  }

  const cadence = (() => {
    if (draft.mode === "watch_pr") return null;
    try {
      return cadenceFromDraft(draft);
    } catch {
      return null;
    }
  })();

  const isDirty = Boolean(
    baselineRoutine &&
    (JSON.stringify(initial) !== JSON.stringify(draft) ||
      name !== baselineRoutine.name ||
      mention !== (baselineRoutine.mention_actor_id ?? "")),
  );
  const scheduleUnchanged =
    baselineRoutine && !hasCadenceDraftChanged(initial, draft);
  const nextRun =
    scheduleUnchanged && baselineRoutine.enabled && baselineRoutine.next_run_at
      ? formatWhen(baselineRoutine.next_run_at)
      : "";
  const schedule =
    draft.mode === "watch_pr"
      ? normalizedWatchPrPreview
        ? t(m.watchPrSummary, { pr: normalizedWatchPrPreview })
        : t(m.modeWatchPr)
      : cadence
        ? cadenceLabel(cadence, t)
        : draft.mode === "once_wait"
          ? t(m.waitEventPreviewHint, {
              source: waitEventSourceLabel(draft.waitEventSource, t),
            })
          : t(m.chooseTime);

  const modeTabs: readonly SegmentedTab<PrimaryModeTab>[] = useMemo(
    () => [
      { id: "recurring", label: t(m.modeRecurring) },
      { id: "once", label: t(m.modeOnce) },
      { id: "once_wait", label: t(m.modeEventWait) },
    ],
    [t],
  );
  const activePrimaryModeTab: PrimaryModeTab =
    draft.mode === "watch_pr" || draft.mode === "event_listener"
      ? "once_wait"
      : draft.mode === "rrule"
        ? "recurring"
        : draft.mode;

  return (
    <ModalDialog
      closeOnBackdrop
      footer={
        <>
          {baselineRoutine && !resumed ? (
            confirmingDelete ? (
              <div
                aria-label={t(m.confirmRoutineDeletion)}
                className="mr-auto flex items-center gap-1.5"
                role="group"
              >
                <span className="text-xs font-medium text-foreground">
                  {t(m.deleteQuestion)}
                </span>
                <Button
                  aria-label={t(m.confirmDeleteRoutine)}
                  data-voice-risk="never"
                  disabled={busy}
                  loading={remove.isPending}
                  onClick={() => {
                    if (mutatingRef.current || busy) return;
                    mutatingRef.current = true;
                    setError(null);
                    remove.mutate(captureDialogProvisioningScope());
                  }}
                  size="compact"
                  tone="danger"
                  type="button"
                >
                  {remove.isPending ? t(m.deleting) : t(m.confirmDelete)}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => setConfirmingDelete(false)}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(commonMessages.cancel)}
                </Button>
              </div>
            ) : (
              <Button
                className="mr-auto text-destructive hover:text-destructive"
                data-voice-risk="never"
                disabled={busy}
                onClick={() => {
                  if (busy) return;
                  setError(null);
                  setConfirmingDelete(true);
                }}
                tone="ghost"
                type="button"
              >
                {t(commonMessages.delete)}
              </Button>
            )
          ) : null}
          {resumed && (
            <Button
              disabled={busy}
              tone="ghost"
              type="button"
              onClick={requestClose}
            >
              {t(commonMessages.cancel)}
            </Button>
          )}
          {baselineRoutine && !resumed ? (
            <Button
              aria-describedby={isDirty ? runNowHintId : undefined}
              disabled={busy || isDirty}
              loading={runNow.isPending}
              onClick={() => {
                if (mutatingRef.current || busy || isDirty) return;
                mutatingRef.current = true;
                setError(null);
                runNow.mutate();
              }}
              title={isDirty ? t(m.saveChangesBeforeRunningNow) : undefined}
              type="button"
            >
              {runNow.isPending ? t(m.running) : t(m.runNow)}
            </Button>
          ) : null}
          <Button
            disabled={busy || saveBlocked}
            form={formId}
            loading={save.isPending}
            tone="primary"
            type="submit"
          >
            {save.isPending
              ? baselineRoutine
                ? t(m.saving)
                : t(m.creating)
              : resumed
                ? copy.enable
                : baselineRoutine
                  ? t(commonMessages.save)
                  : t(m.create)}
          </Button>
        </>
      }
      onClose={requestClose}
      size="md"
      title={baselineRoutine ? t(m.editRoutine) : t(m.newRoutine)}
    >
      <form
        aria-busy={busy || undefined}
        className="px-5 py-4"
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (mutatingRef.current || busy || saveBlocked) return;
          mutatingRef.current = true;
          setError(null);
          save.mutate();
        }}
      >
        <fieldset className="flex min-w-0 flex-col gap-4" disabled={busy}>
          {roomContext ? (
            <div className="rounded-lg border border-border bg-app-surface-soft px-3 py-2">
              {roomContext}
            </div>
          ) : null}
          {local && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs">
              <strong className="font-semibold">{copy.disabled}</strong>
              <div className="flex flex-wrap gap-1">
                {!resumed && (
                  <Button
                    disabled={Boolean(draftConflict)}
                    size="compact"
                    tone="secondary"
                    type="button"
                    onClick={() => resumeLocal(local)}
                  >
                    {copy.resume}
                  </Button>
                )}
                <Button
                  tone="ghost"
                  size="compact"
                  type="button"
                  onClick={discardLocal}
                >
                  {copy.discard}
                </Button>
              </div>
              {draftConflict && <p role="alert">{copy.conflict}</p>}
            </div>
          )}
          {(!local || resumed) && (
            <RoutinePreflightPanel
              status={preflight}
              tenantId={tenantId}
              onSave={saveLocal}
              resumed={resumed}
              error={localError}
            />
          )}
          {local && !resumed && localError && <p role="alert">{localError}</p>}
          {!resumed && !baselineRoutine && initialPrefill?.banner ? (
            <div
              className="rounded-lg border border-(--app-status-success-text)/30 bg-(--app-status-success-surface) px-3 py-2 text-xs text-foreground"
              data-testid="routine-teach-task-prefill-banner"
            >
              {initialPrefill.banner}
            </div>
          ) : null}
          {hasExternalUpdate ? (
            <p
              className="rounded-lg border border-(--app-status-warning-text)/30 bg-(--app-status-warning-surface) px-3 py-2 text-xs leading-4 text-foreground"
              data-testid="routine-external-update-banner"
              role="status"
            >
              {t(pm.routineUpdatedElsewhereBanner)}
            </p>
          ) : null}
          {meetingRoom && (
            <p className="rounded-lg bg-muted p-3 text-xs text-muted-foreground">
              {t(modeMessages.scope, { room: meetingRoom })}
            </p>
          )}

          {/* Mode selector */}
          <div className="flex flex-col gap-1.5">
            {isEditingWatchPr ? (
              <div
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs"
                data-testid="routine-watch-pr-mode-locked"
              >
                <span className="font-medium text-foreground">
                  {t(m.modeWatchPr)}
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {baselineRoutine?.watch_pr?.pr_subject}
                </span>
              </div>
            ) : isEditingEventListener ? (
              <div
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs"
                data-testid="routine-event-listener-mode-locked"
              >
                <span className="font-medium text-foreground">
                  {t(m.modeEventListener)}
                </span>
                <span className="tabular-nums text-[11px] text-muted-foreground">
                  {t(m.eventListenerRulesCount, {
                    count: draft.eventRules.length,
                  })}
                </span>
              </div>
            ) : isEditingRrule ? (
              <div
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-app-surface-soft px-3 py-2 text-xs"
                data-testid="routine-rrule-mode-locked"
              >
                <span className="font-medium text-foreground">
                  {t(m.badgeRrule)}
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {draft.timezone}
                </span>
              </div>
            ) : (
              <SegmentedTabs
                className="w-full"
                disabled={busy}
                items={modeTabs}
                label={t(m.modeLabel)}
                layout="responsive"
                onChange={(nextTab) => handleModeChange(nextTab)}
                value={activePrimaryModeTab}
              />
            )}
          </div>

          {/* Mode-specific trigger / schedule section */}
          <div>
            {!baselineRoutine &&
            (draft.mode === "once_wait" ||
              draft.mode === "event_listener" ||
              draft.mode === "watch_pr") ? (
              <div className="mb-3 flex flex-col gap-1.5">
                <div
                  aria-label={t(m.modeEventWait)}
                  className="flex flex-wrap items-center gap-1.5"
                  role="group"
                >
                  <button
                    aria-pressed={draft.mode === "once_wait"}
                    className="select-pill"
                    data-testid="routine-wait-type-single"
                    onClick={() => handleModeChange("once_wait")}
                    type="button"
                  >
                    {t(m.waitModeSingleEvent)}
                  </button>
                  <button
                    aria-pressed={draft.mode === "event_listener"}
                    className="select-pill"
                    data-testid="routine-wait-type-event-listener"
                    onClick={() => handleModeChange("event_listener")}
                    type="button"
                  >
                    {t(pm.waitModeContinuousListener)}
                  </button>
                  <button
                    aria-pressed={draft.mode === "watch_pr"}
                    className="select-pill"
                    data-testid="routine-wait-type-watch-pr"
                    onClick={() => handleModeChange("watch_pr")}
                    type="button"
                  >
                    {t(m.waitModeTrackPr)}
                  </button>
                </div>
                {draft.mode === "watch_pr" ? (
                  <p className="text-[11px] leading-4 text-muted-foreground">
                    {t(m.waitModeTrackPrHint)}
                  </p>
                ) : draft.mode === "event_listener" ? (
                  <p className="text-[11px] leading-4 text-muted-foreground">
                    {t(pm.waitModeContinuousListenerHint)}
                  </p>
                ) : null}
              </div>
            ) : null}

            {draft.mode === "recurring" ||
            (!baselineRoutine && draft.mode === "rrule") ? (
              <RecurringEditor
                allowRruleSelection={!baselineRoutine}
                cronPreview={cronPreview}
                cronValidationError={cronValidationError}
                disabled={busy}
                draft={draft}
                rruleSlot={
                  <RoutineRRuleEditor
                    disabled={busy}
                    expression={draft.rruleExpression}
                    isUntouchedExisting={false}
                    onChange={(rruleExpression) => update({ rruleExpression })}
                    onDraftErrorChange={setRruleDraftError}
                  />
                }
                timezoneEdited={timezoneEdited}
                update={update}
              />
            ) : draft.mode === "once" ? (
              <OnceEditor
                disabled={busy}
                draft={draft}
                onOnceMode={setOnceMode}
                onceMode={onceMode}
                pastTimeHint={pastTimeHint}
                update={update}
              />
            ) : draft.mode === "once_wait" ? (
              <EventWaitEditor
                disabled={busy}
                draft={draft}
                normalizedRunKeyHint={normalizedRunKeyHint}
                update={update}
              />
            ) : draft.mode === "event_listener" ? (
              <RoutineEventListenerEditor
                key={String(resumed)}
                connections={preflight.connections}
                disabled={busy}
                initialRedactedLocked={initialEventRulesRedacted}
                isEditing={isEditingEventListener}
                onChange={(eventRules) => update({ eventRules })}
                provisioning={baselineRoutine?.webhook_provisioning}
                rules={draft.eventRules}
                rulesChanged={
                  !isEditingEventListener ||
                  hasCadenceDraftChanged(initial, draft)
                }
                webhooks={preflight.webhooks}
              />
            ) : draft.mode === "rrule" ? (
              <RoutineRRuleEditor
                disabled={busy}
                expression={draft.rruleExpression}
                isUntouchedExisting={
                  isEditingRrule &&
                  stripRRulePrefix(initial.rruleExpression).toUpperCase() ===
                    stripRRulePrefix(draft.rruleExpression).toUpperCase()
                }
                onChange={(rruleExpression) => update({ rruleExpression })}
                onDraftErrorChange={setRruleDraftError}
              />
            ) : (
              <WatchPrEditor
                disabled={busy}
                draft={draft}
                isEditing={isEditingWatchPr}
                normalizedPrPreview={normalizedWatchPrPreview}
                update={update}
              />
            )}

            <p className="mt-2 truncate text-xs tabular-nums text-muted-foreground">
              {nextRun
                ? t(m.summaryWithNext, { cadence: schedule, when: nextRun })
                : schedule}
            </p>
          </div>

          {!isEditingWatchPr && !initialEventRulesRedacted ? (
            <RoutineBacktest
              key={JSON.stringify([accountId, tenantId])}
              client={client}
              routine={baselineRoutine}
              mode={draft.mode}
              draft={rruleDraftError ? null : cadence}
              instruction={draft.instruction}
              disabled={busy}
            />
          ) : null}

          {/* Instruction */}
          <label className="block text-xs font-medium text-foreground">
            {draft.mode === "watch_pr"
              ? t(m.watchPrInstructionOptional)
              : t(m.instruction)}
            <textarea
              className={`${FIELD} mt-1 min-h-24 w-full py-2 leading-relaxed`}
              onChange={(event) => update({ instruction: event.target.value })}
              placeholder={
                draft.mode === "watch_pr"
                  ? t(m.watchPrInstructionPlaceholder)
                  : t(m.instructionPlaceholder)
              }
              required={draft.mode !== "watch_pr"}
              value={draft.instruction}
            />
          </label>

          {/* Optional name & target Agent */}
          {!agentScoped ? (
            <label className="block text-xs font-medium text-foreground">
              {t(m.nameOptional)}
              <input
                className={`${FIELD} mt-1 h-9 w-full`}
                maxLength={120}
                onChange={(event) => {
                  setConfirmingDelete(false);
                  setName(event.target.value);
                }}
                value={name}
              />
            </label>
          ) : null}

          {!agentScoped && (mentionOptions.length > 0 || mention) ? (
            <div className="block text-xs font-medium text-foreground">
              {t(m.mention)}
              <Select
                aria-label={t(m.mention)}
                className="mt-1 w-full font-normal"
                disabled={
                  busy ||
                  isEditingWatchPr ||
                  (!baselineRoutine && Boolean(mentionActorId))
                }
                onValueChange={handleMentionChange}
                value={mention}
              >
                <SelectItem value="">{t(m.mentionNone)}</SelectItem>
                {mentionOptions.map((agent) => (
                  <SelectItem key={agent.id} value={agent.id}>
                    {agent.display_name}
                  </SelectItem>
                ))}
                {mention &&
                !mentionOptions.some((agent) => agent.id === mention) ? (
                  <SelectItem value={mention}>{t(m.currentAgent)}</SelectItem>
                ) : null}
              </Select>
            </div>
          ) : null}

          <RoutineQuietAndUpgradeSection
            client={client}
            disabled={busy}
            failLoudOnMissingSource={draft.failLoudOnMissingSource}
            onChangeFailLoud={(next) =>
              update({ failLoudOnMissingSource: next })
            }
            onChangeQuiet={(next) => update({ quietWhenUnchanged: next })}
            onSaved={(saved) => void onSaved(saved)}
            quietWhenUnchanged={draft.quietWhenUnchanged}
            routine={baselineRoutine}
            tenantId={tenantId}
          />

          {!isEventListenerMode ? (
            <p
              className="rounded-lg border border-border/70 bg-app-surface-soft/60 px-3 py-2 text-[11px] leading-4 text-muted-foreground"
              data-testid="routine-quota-guard-note"
            >
              {t(gm.quotaGuardDialogNote)}
            </p>
          ) : null}

          {/* Collapsible Advanced options disclosure */}
          <div className="rounded-lg border border-border/80 bg-app-surface-soft/50">
            <button
              aria-controls={advancedSectionId}
              aria-expanded={advancedOpen}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="routine-advanced-toggle"
              onClick={() => setAdvancedOpen((open) => !open)}
              type="button"
            >
              <span className="inline-flex items-center gap-1.5">
                <Icon
                  className="text-muted-foreground"
                  icon={advancedOpen ? ArrowDown01Icon : ArrowRight01Icon}
                  size={13}
                />
                <span>{t(m.advancedOptions)}</span>
              </span>
              {advancedCount > 0 ? (
                <span className="rounded-full bg-card px-2 py-0.5 text-[11px] font-normal tabular-nums text-muted-foreground ring-1 ring-border">
                  {t(m.advancedConfiguredCount, { count: advancedCount })}
                </span>
              ) : null}
            </button>

            {advancedOpen ? (
              <div
                className="flex flex-col gap-3 border-t border-border/70 px-3 py-3"
                data-testid="routine-advanced-section"
                id={advancedSectionId}
              >
                {!isEventListenerMode ? (
                  <div className="flex flex-col gap-1.5 text-xs">
                    <span className="font-medium text-foreground">
                      {t(m.timezoneLabel)}
                    </span>
                    {customTimezoneMode ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          aria-label={t(m.timezoneLabel)}
                          className={`${SMALL_FIELD} h-8 flex-1 font-mono`}
                          onChange={(event) => {
                            setTimezoneEdited(true);
                            update({ timezone: event.target.value });
                          }}
                          placeholder={t(m.timezoneCustomPlaceholder)}
                          type="text"
                          value={draft.timezone}
                        />
                        <Button
                          onClick={() => setCustomTimezoneMode(false)}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(commonMessages.cancel)}
                        </Button>
                      </div>
                    ) : (
                      <Select
                        aria-label={t(m.timezoneLabel)}
                        className="h-8 w-full text-xs font-normal"
                        disabled={busy}
                        onValueChange={(value) => {
                          if (value === CUSTOM_TZ_OPTION) {
                            setCustomTimezoneMode(true);
                            return;
                          }
                          setTimezoneEdited(true);
                          update({ timezone: value });
                        }}
                        value={draft.timezone || browserTimeZone()}
                      >
                        {timezoneOptions.map((tz) => (
                          <SelectItem key={tz} value={tz}>
                            {tz === browserTimeZone()
                              ? t(m.timezoneLocal, { tz })
                              : tz}
                          </SelectItem>
                        ))}
                        <SelectItem value={CUSTOM_TZ_OPTION}>
                          {t(m.timezoneCustomPlaceholder)}
                        </SelectItem>
                      </Select>
                    )}
                  </div>
                ) : null}

                {/* Model override & Thinking effort */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="font-medium text-foreground">
                      {t(m.modelOverrideLabel)}
                    </span>
                    <input
                      className={`${SMALL_FIELD} h-8 w-full font-mono`}
                      maxLength={128}
                      onChange={(event) =>
                        update({ modelOverride: event.target.value })
                      }
                      placeholder={t(m.modelOverridePlaceholder)}
                      type="text"
                      value={draft.modelOverride}
                    />
                  </label>

                  <div className="flex flex-col gap-1 text-xs">
                    <span className="font-medium text-foreground">
                      {t(m.reasoningEffortLabel)}
                    </span>
                    <Select
                      aria-label={t(m.reasoningEffortLabel)}
                      className="h-8 w-full text-xs font-normal"
                      disabled={busy}
                      onValueChange={(value) =>
                        update({
                          reasoningEffortOverride:
                            value === NONE_OPTION
                              ? ""
                              : (value as TeamHubRoutineReasoningEffort),
                        })
                      }
                      value={draft.reasoningEffortOverride || NONE_OPTION}
                    >
                      <SelectItem value={NONE_OPTION}>
                        {t(m.effortDefault)}
                      </SelectItem>
                      <SelectItem value="low">{t(m.effortLow)}</SelectItem>
                      <SelectItem value="medium">
                        {t(m.effortMedium)}
                      </SelectItem>
                      <SelectItem value="high">{t(m.effortHigh)}</SelectItem>
                      <SelectItem value="xhigh">{t(m.effortXhigh)}</SelectItem>
                    </Select>
                  </div>
                </div>

                {isCreatingWatchPr ? (
                  <p className="text-[11px] leading-4 text-muted-foreground">
                    {t(m.watchPrCreateAdvancedHint)}
                  </p>
                ) : (
                  <>
                    {!isEventListenerMode ? (
                      <>
                        <RoutinePrecheckField
                          fieldClass={`${SMALL_FIELD} h-8 w-full font-mono`}
                          value={draft.precheckCommand}
                          onChange={(precheckCommand) =>
                            update({ precheckCommand })
                          }
                        />
                        {/* Missed-run grace window */}
                        <div className="flex flex-col gap-1.5 text-xs">
                          <label
                            className="font-medium text-foreground"
                            htmlFor={`${formId}-grace`}
                          >
                            {t(m.missedRunGraceLabel)}
                          </label>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              className={`${SMALL_FIELD} h-8 w-36 tabular-nums`}
                              id={`${formId}-grace`}
                              max={10080}
                              min={1}
                              onChange={(event) =>
                                update({
                                  missedRunGraceMinutes: event.target.value,
                                })
                              }
                              placeholder={t(m.missedRunGracePlaceholder)}
                              type="number"
                              value={draft.missedRunGraceMinutes}
                            />
                            {GRACE_PRESETS.map((preset) => (
                              <button
                                aria-pressed={
                                  draft.missedRunGraceMinutes === preset.value
                                }
                                className="select-pill"
                                key={preset.value || "none"}
                                onClick={() =>
                                  update({
                                    missedRunGraceMinutes: preset.value,
                                  })
                                }
                                type="button"
                              >
                                {preset.label && preset.count !== undefined
                                  ? t(preset.label, { count: preset.count })
                                  : t(m.missedRunGraceNone)}
                              </button>
                            ))}
                          </div>
                        </div>
                      </>
                    ) : null}
                    {/* Orchestration modes: runs_in_mode + results_to_mode + external delivery */}
                    <RoutineExternalDeliveryField
                      busy={busy}
                      client={client}
                      effectiveHasMention={effectiveHasMention}
                      mentionActorId={mention}
                      onResultsToModeChange={(resultsToMode) =>
                        update({
                          resultsToMode,
                          ...(resultsToMode !== "external_channel" &&
                          resultsToMode !== "linear_issue"
                            ? { resultsToTarget: "" }
                            : {}),
                        })
                      }
                      onResultsToTargetChange={(resultsToTarget) =>
                        update({ resultsToTarget })
                      }
                      onRunsInChange={handleRunsInChange}
                      resultsToMode={draft.resultsToMode}
                      resultsToTarget={draft.resultsToTarget}
                      runsInMode={draft.runsInMode}
                      tenantId={tenantId}
                    />
                  </>
                )}

                {/* Linked Work Item */}
                <RoutineWorkItemSelector
                  busy={busy}
                  noneOption={NONE_OPTION}
                  onSearchChange={setWorkItemSearch}
                  onSelectWorkItem={(workItemId) => update({ workItemId })}
                  tenantId={tenantId}
                  workItemId={draft.workItemId}
                  workItemSearch={workItemSearch}
                  workItems={workItems}
                />
              </div>
            ) : null}
          </div>

          {isDirty ? (
            <p className="text-xs text-muted-foreground" id={runNowHintId}>
              {t(m.saveChangesBeforeRunningNowHint)}
            </p>
          ) : null}
          {error ? (
            <p
              className="text-xs text-destructive"
              data-testid="routine-save-error"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </fieldset>
      </form>
    </ModalDialog>
  );
}
