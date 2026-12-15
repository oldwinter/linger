import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CommandLineIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type ReactNode, useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
  TeamHubRoutineReasoningEffort,
  TeamHubRoutineResultsToMode,
  TeamHubRoutineRunsInMode,
  TeamHubRoutineUpdateRequest,
  TeamHubRoutineWatchPrRequest,
  TeamHubScheduledRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { modeMessages } from "../interface-mode/mode.messages";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import {
  type AutomationEditorMode,
  browserTimeZone,
  cadenceFromDraft,
  cadenceLabel,
  describeCronExpression,
  draftFromRoutine,
  emptyRoutineDraft,
  formatEventRuleChip,
  formatWhen,
  hasCadenceDraftChanged,
  KNOWN_RESULTS_TO_MODES,
  KNOWN_RUNS_IN_MODES,
  normalizeGitHubPrReference,
  normalizeGitHubWorkflowRunKey,
  type RoutineDraft,
  type RunsInModeValue,
  validateCronExpressionClient,
  validateOrchestrationModes,
  type WatchPrDurationPreset,
} from "./routine-cadence";
import {
  DIALOG_FIELD_CLASS as FIELD,
  DIALOG_SMALL_FIELD_CLASS as SMALL_FIELD,
  EventWaitEditor,
  localDay,
  OnceEditor,
  type OnceMode,
  RecurringEditor,
  WatchPrEditor,
} from "./routine-dialog-editors";
import {
  EventUpgradeAdvisorCard,
  EventUpgradeRollbackStrip,
} from "@/features/routines/event-upgrade-advisor-card";
import { deleteRoomRoutine } from "./routine-mutations";
import { RoutineQuietContractFields } from "./routine-quiet-contract-fields";
import { routinesMessages as m } from "./routines.messages";

export interface RoutineDialogPrefill {
  readonly name?: string;
  readonly instruction?: string;
  readonly mode?: AutomationEditorMode;
  readonly banner?: ReactNode;
}

export interface RoutineDialogProps {
  meetingRoom?: string;
  agentScoped?: boolean;
  client: TeamHubClient;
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

const GRACE_PRESETS: readonly (readonly [string, string])[] = [
  ["", ""],
  ["15", "15m"],
  ["60", "1h"],
  ["360", "6h"],
];
const COMMON_TIMEZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "Asia/Seoul",
  "Asia/Kolkata",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Australia/Sydney",
  "Pacific/Auckland",
];

const NONE_OPTION = "__none__";
const CUSTOM_TZ_OPTION = "__custom__";

function initialDraft(routine?: TeamHubScheduledRoutine): RoutineDraft {
  return routine ? draftFromRoutine(routine) : emptyRoutineDraft();
}

function routineName(draft: RoutineDraft) {
  if (draft.mode === "watch_pr") {
    const normalized =
      normalizeGitHubPrReference(draft.watchPr) ?? draft.watchPr.trim();
    return normalized ? `Watch PR ${normalized}`.slice(0, 120) : "";
  }
  return draft.instruction.trim().split("\n")[0]!.slice(0, 60).trim();
}

type PrimaryModeTab = "recurring" | "once" | "once_wait";

function countConfiguredAdvanced(
  draft: RoutineDraft,
  options: {
    readonly isCreatingWatchPr: boolean;
    readonly isEventListener: boolean;
  },
): number {
  let count = 0;
  if (draft.timezone && draft.timezone !== browserTimeZone()) count += 1;
  if (draft.modelOverride.trim()) count += 1;
  if (draft.reasoningEffortOverride) count += 1;
  if (draft.workItemId.trim()) count += 1;
  if (!options.isCreatingWatchPr) {
    if (!options.isEventListener && draft.precheckCommand.trim()) count += 1;
    if (draft.missedRunGraceMinutes.trim()) count += 1;
    if (draft.runsInMode !== "room") count += 1;
    if (draft.resultsToMode !== "room") count += 1;
  }
  return count;
}

function parseOptionalGraceMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(translate(m.missedRunGraceInvalid));
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > 10_080) {
    throw new Error(translate(m.missedRunGraceInvalid));
  }
  return value;
}

function applyMentionGuardrails(
  draft: RoutineDraft,
  hasMention: boolean,
): RoutineDraft {
  if (hasMention) return draft;
  let next = draft;
  if (next.runsInMode === "fresh_session") {
    next = { ...next, runsInMode: "room" };
  }
  if (next.resultsToMode === "none") {
    next = {
      ...next,
      resultsToMode: next.runsInMode === "new_thread" ? "thread" : "room",
    };
  }
  return next;
}

export default function RoutineDialogContent({
  agentScoped = false,
  meetingRoom,
  client,
  initialPrefill,
  mentionActorId,
  mentionOptions,
  onClose,
  onSaved,
  roomContext,
  roomId,
  routine,
  tenantId,
}: RoutineDialogProps) {
  const t = useT();
  const completed = useInterfaceMode()?.completed;
  const [initial] = useState<RoutineDraft>(() =>
    meetingRoom && !routine
      ? {
          ...emptyRoutineDraft(),
          mode: "recurring",
          instruction: t(modeMessages.instruction),
          kind: "weekly",
          weekdays: ["friday"],
          time: "17:00",
        }
      : !routine && initialPrefill
        ? {
            ...emptyRoutineDraft(),
            ...(initialPrefill.mode ? { mode: initialPrefill.mode } : {}),
            ...(initialPrefill.instruction
              ? { instruction: initialPrefill.instruction }
              : {}),
          }
        : initialDraft(routine),
  );
  const [draft, setDraft] = useState<RoutineDraft>(() => initial);
  const [name, setName] = useState(
    routine?.name ??
      initialPrefill?.name ??
      (meetingRoom ? t(modeMessages.routineName) : ""),
  );
  const [mention, setMention] = useState(
    routine ? (routine.mention_actor_id ?? "") : (mentionActorId ?? ""),
  );
  const [onceMode, setOnceMode] = useState<OnceMode>(() => {
    if (!routine || routine.cadence.kind !== "once") return "tomorrow";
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
  const [error, setError] = useState<string | null>(null);

  const formId = useId();
  const runNowHintId = useId();
  const advancedSectionId = useId();

  const fail = (fallback: Message<string>) => (cause: unknown) =>
    setError(cause instanceof Error ? cause.message : translate(fallback));

  const effectiveHasMention = Boolean(mention.trim());
  const isEditingEventListener = Boolean(
    routine && routine.cadence.kind === "event_listener",
  );
  const isEditingWatchPr = Boolean(
    routine && routine.cadence.kind === "once_wait" && routine.watch_pr,
  );
  const isEventListenerMode =
    isEditingEventListener || draft.mode === "event_listener";
  const isCreatingWatchPr = !routine && draft.mode === "watch_pr";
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

  const save = useMutation({
    mutationFn: async () => {
      const trimmedModel = draft.modelOverride.trim();
      const trimmedPrecheck = draft.precheckCommand.trim();
      const trimmedWorkItem = draft.workItemId.trim();
      const trimmedTimezone = draft.timezone.trim() || browserTimeZone();

      // Creating a new GitHub PR watch uses POST /watch-pr directly in a single
      // atomic request with only the fields natively supported by that endpoint.
      if (!routine && draft.mode === "watch_pr") {
        const normalizedPr = normalizeGitHubPrReference(draft.watchPr);
        if (!normalizedPr) {
          throw new Error(t(m.watchPrInvalid));
        }
        const watchBody: TeamHubRoutineWatchPrRequest = {
          pr: draft.watchPr.trim(),
          max_attempts: draft.watchPrMaxAttempts,
          timezone: trimmedTimezone,
          quiet_when_unchanged: draft.quietWhenUnchanged,
          fail_loud_on_missing_source: draft.failLoudOnMissingSource,
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(draft.instruction.trim()
            ? { instruction: draft.instruction.trim() }
            : {}),
          ...(mention ? { mention_actor_id: mention } : {}),
          ...(trimmedModel ? { model_override: trimmedModel } : {}),
          ...(draft.reasoningEffortOverride
            ? { reasoning_effort_override: draft.reasoningEffortOverride }
            : {}),
          ...(trimmedWorkItem ? { work_item_id: trimmedWorkItem } : {}),
          ...(draft.watchPrDurationPreset === "custom"
            ? {
                by: resolveWatchPrDeadlineIso(
                  "custom",
                  draft.runAt,
                  Date.now(),
                  {
                    sourceRunAtIso: draft.sourceRunAtIso,
                    sourceRunAtLocal: draft.sourceRunAtLocal,
                  },
                ),
              }
            : { for_duration: draft.watchPrDurationPreset }),
        };

        return teamHubData(
          client.api.POST("/v0/rooms/{roomId}/routines/watch-pr", {
            params: { path: { roomId } },
            body: watchBody,
          }),
        );
      }

      const graceMinutes = parseOptionalGraceMinutes(
        draft.missedRunGraceMinutes,
      );
      const orchestrationError = validateOrchestrationModes(
        draft.runsInMode,
        draft.resultsToMode,
        effectiveHasMention,
        t,
      );
      if (orchestrationError) {
        throw new Error(orchestrationError);
      }

      const initialRunsIn = routine?.runs_in_mode?.trim() || "room";
      const initialResultsTo =
        routine?.results_to_mode?.trim() ||
        (initialRunsIn === "new_thread" ? "thread" : "room");

      const advancedPatch: Partial<TeamHubRoutineUpdateRequest> = routine
        ? {
            ...(trimmedModel !== (routine.model_override ?? "")
              ? { model_override: trimmedModel || null }
              : {}),
            ...((draft.reasoningEffortOverride || null) !==
            (routine.reasoning_effort_override ?? null)
              ? {
                  reasoning_effort_override:
                    draft.reasoningEffortOverride || null,
                }
              : {}),
            ...(!isEventListenerMode &&
            trimmedPrecheck !== (routine.precheck_command ?? "")
              ? { precheck_command: trimmedPrecheck || null }
              : {}),
            ...(graceMinutes !== (routine.missed_run_grace_minutes ?? null)
              ? { missed_run_grace_minutes: graceMinutes }
              : {}),
            ...(draft.runsInMode !== initialRunsIn
              ? {
                  runs_in_mode: draft.runsInMode as TeamHubRoutineRunsInMode,
                }
              : {}),
            ...(draft.resultsToMode !== initialResultsTo
              ? {
                  results_to_mode:
                    draft.resultsToMode as TeamHubRoutineResultsToMode,
                }
              : {}),
            ...(trimmedWorkItem !==
            (routine.work_item_id ??
              (isEditingWatchPr ? routine.watch_pr?.work_item_id : "") ??
              "")
              ? { work_item_id: trimmedWorkItem || null }
              : {}),
            ...(draft.quietWhenUnchanged !==
            (routine.quiet_when_unchanged ?? true)
              ? { quiet_when_unchanged: draft.quietWhenUnchanged }
              : {}),
            ...(draft.failLoudOnMissingSource !==
            (routine.fail_loud_on_missing_source ?? true)
              ? { fail_loud_on_missing_source: draft.failLoudOnMissingSource }
              : {}),
          }
        : {};

      const cadenceChanged = routine
        ? hasCadenceDraftChanged(initial, draft)
        : true;

      // Editing an existing watch-pr ALWAYS goes through atomic PATCH with
      // original ID + expected_revision (PR target, max_attempts, and target
      // Agent are locked so state-machine fields are never reset or overwritten).
      if (routine && isEditingWatchPr) {
        const trimmedInstruction = draft.instruction.trim();
        const nextName = name.trim() || routine.name;
        const patchBody: TeamHubRoutineUpdateRequest = {
          expected_revision: routine.revision,
          ...(nextName !== routine.name ? { name: nextName } : {}),
          ...(trimmedInstruction !== routine.instruction.trim()
            ? trimmedInstruction
              ? { instruction: trimmedInstruction }
              : (() => {
                  throw new Error(translate(m.instructionRequired));
                })()
            : {}),
          ...(cadenceChanged
            ? {
                cadence: {
                  ...routine.cadence,
                  kind: "once_wait",
                  timezone: trimmedTimezone,
                  run_at: resolveWatchPrDeadlineIso(
                    draft.watchPrDurationPreset,
                    draft.runAt,
                    Date.now(),
                    {
                      sourceRunAtIso: draft.sourceRunAtIso,
                      sourceRunAtLocal: draft.sourceRunAtLocal,
                    },
                  ),
                  wait_event_source: "github",
                  wait_event_key:
                    routine.cadence.wait_event_key ??
                    routine.watch_pr!.pr_subject,
                },
              }
            : {}),
          ...advancedPatch,
        };
        return teamHubData(
          client.api.PATCH("/v0/routines/{routineId}", {
            params: { path: { routineId: routine.id } },
            body: patchBody,
          }),
        );
      }

      if (routine) {
        const trimmedInstruction = draft.instruction.trim();
        if (!trimmedInstruction) {
          throw new Error(translate(m.instructionRequired));
        }
        const nextName = name.trim() || routineName(draft);
        const nextCadence = cadenceChanged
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
          expected_revision: routine.revision,
          ...(nextName !== routine.name ? { name: nextName } : {}),
          ...(trimmedInstruction !== routine.instruction.trim()
            ? { instruction: trimmedInstruction }
            : {}),
          ...(nextCadence ? { cadence: nextCadence } : {}),
          ...(mention !== (routine.mention_actor_id ?? "")
            ? { mention_actor_id: mention || null }
            : {}),
          ...advancedPatch,
        };
        return teamHubData(
          client.api.PATCH("/v0/routines/{routineId}", {
            params: { path: { routineId: routine.id } },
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
      const nextName = name.trim() || routineName(draft);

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
            ...(trimmedWorkItem ? { work_item_id: trimmedWorkItem } : {}),
          },
        }),
      );
    },
    onSuccess: (saved) => {
      if (!routine || isDirty) {
        completed?.("routines", saved.id + ":" + saved.revision);
      }
      return onSaved(saved);
    },
    onError: fail(m.saveFailed),
  });

  const remove = useMutation({
    mutationFn: async () => {
      if (!routine) return;
      await deleteRoomRoutine(client, routine);
    },
    onSuccess: () => {
      if (routine) completed?.("routines", "delete:" + routine.id);
      return onSaved();
    },
    onError: (cause) => {
      setConfirmingDelete(false);
      fail(m.deleteFailed)(cause);
    },
  });

  const runNow = useMutation({
    mutationFn: async () => {
      if (!routine) return;
      await teamHubData(
        client.api.POST("/v0/routines/{routineId}/run", {
          params: { path: { routineId: routine.id } },
        }),
      );
    },
    onSuccess: () => onSaved(),
    onError: fail(m.runFailed),
  });

  const busy = save.isPending || remove.isPending || runNow.isPending;

  function update(patch: Partial<RoutineDraft>) {
    if (!busy) {
      setConfirmingDelete(false);
      setError(null);
      setDraft((current) => ({ ...current, ...patch }));
    }
  }

  function handleModeChange(nextMode: AutomationEditorMode) {
    if (busy || nextMode === draft.mode) return;
    // Existing routines cannot convert between regular automations, watch-pr, or event listeners.
    if (isEditingWatchPr || isEditingEventListener) return;
    if (routine && (nextMode === "watch_pr" || nextMode === "event_listener")) {
      return;
    }
    setConfirmingDelete(false);
    setError(null);
    if (nextMode === "recurring") {
      update({
        mode: "recurring",
        kind:
          draft.kind === "once" || draft.kind === "once_wait"
            ? "daily"
            : draft.kind,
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
      update({ runsInMode: nextRunsIn, resultsToMode: "thread" });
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
    if (!busy) onClose();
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
    routine &&
    (JSON.stringify(initial) !== JSON.stringify(draft) ||
      name !== routine.name ||
      mention !== (routine.mention_actor_id ?? "")),
  );
  const unchanged = Boolean(routine && !isDirty);
  const nextRun =
    unchanged && routine?.enabled && routine.next_run_at
      ? formatWhen(routine.next_run_at)
      : "";
  const schedule =
    draft.mode === "watch_pr"
      ? normalizedWatchPrPreview
        ? t(m.watchPrSummary, { pr: normalizedWatchPrPreview })
        : t(m.modeWatchPr)
      : cadence
        ? cadenceLabel(cadence, t)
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
      : draft.mode;

  return (
    <ModalDialog
      closeOnBackdrop
      footer={
        <>
          {routine ? (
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
                    if (busy) return;
                    setError(null);
                    remove.mutate();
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
          {routine ? (
            <Button
              aria-describedby={isDirty ? runNowHintId : undefined}
              disabled={busy || isDirty}
              loading={runNow.isPending}
              onClick={() => {
                if (busy || isDirty) return;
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
            disabled={busy}
            form={formId}
            loading={save.isPending}
            tone="primary"
            type="submit"
          >
            {save.isPending
              ? routine
                ? t(m.saving)
                : t(m.creating)
              : routine
                ? t(commonMessages.save)
                : t(m.create)}
          </Button>
        </>
      }
      onClose={requestClose}
      size="md"
      title={routine ? t(m.editRoutine) : t(m.newRoutine)}
    >
      <form
        aria-busy={busy || undefined}
        className="px-5 py-4"
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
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
          {!routine && initialPrefill?.banner ? (
            <div
              className="rounded-lg border border-(--app-status-success-text)/30 bg-(--app-status-success-surface) px-3 py-2 text-xs text-foreground"
              data-testid="routine-teach-task-prefill-banner"
            >
              {initialPrefill.banner}
            </div>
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
                  {routine?.watch_pr?.pr_subject}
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
            {!routine &&
            (draft.mode === "once_wait" || draft.mode === "watch_pr") ? (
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
                ) : null}
              </div>
            ) : null}

            {draft.mode === "recurring" ? (
              <RecurringEditor
                cronPreview={cronPreview}
                cronValidationError={cronValidationError}
                disabled={busy}
                draft={draft}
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
              <div
                className="flex flex-col gap-2 rounded-lg border border-border bg-app-surface-soft/60 p-3"
                data-testid="routine-event-listener-rules-readonly"
              >
                <div className="flex flex-wrap gap-1.5">
                  {draft.eventRules.map((rule, index) => (
                    <code
                      className="inline-flex max-w-full items-center break-all rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-foreground"
                      key={`${rule.source}.${rule.event}-${index}`}
                    >
                      {formatEventRuleChip(rule)}
                    </code>
                  ))}
                </div>
                <p className="text-[11px] leading-4 text-muted-foreground">
                  {t(m.eventListenerEditHint)}
                </p>
              </div>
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
                  (!routine && Boolean(mentionActorId))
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

          <RoutineQuietContractFields
            disabled={busy}
            failLoudOnMissingSource={draft.failLoudOnMissingSource}
            lastQuietRunAt={routine?.last_quiet_run_at}
            onChangeFailLoud={(next) =>
              update({ failLoudOnMissingSource: next })
            }
            onChangeQuiet={(next) => update({ quietWhenUnchanged: next })}
            quietWhenUnchanged={draft.quietWhenUnchanged}
          />

          {routine && tenantId && routine.event_upgrade_suggestion ? (
            <EventUpgradeAdvisorCard
              client={client}
              compact
              onMutated={(saved) => void onSaved(saved)}
              routine={routine}
              tenantId={tenantId}
            />
          ) : null}

          {routine && tenantId && routine.event_upgrade_rollback_available ? (
            <EventUpgradeRollbackStrip
              client={client}
              onMutated={(saved) => void onSaved(saved)}
              routine={routine}
              tenantId={tenantId}
            />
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
                {/* Timezone */}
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
                    {/* Precheck command */}
                    {!isEventListenerMode ? (
                      <label className="flex flex-col gap-1 text-xs">
                        <span className="inline-flex items-center gap-1 font-medium text-foreground">
                          <Icon
                            className="text-muted-foreground"
                            icon={CommandLineIcon}
                            size={12}
                          />
                          <span>{t(m.precheckCommandLabel)}</span>
                        </span>
                        <input
                          className={`${SMALL_FIELD} h-8 w-full font-mono`}
                          maxLength={1000}
                          onChange={(event) =>
                            update({ precheckCommand: event.target.value })
                          }
                          placeholder={t(m.precheckCommandPlaceholder)}
                          type="text"
                          value={draft.precheckCommand}
                        />
                        <span className="text-[11px] font-normal leading-4 text-muted-foreground">
                          {t(m.precheckSecurityHint)}
                        </span>
                      </label>
                    ) : null}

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
                        {GRACE_PRESETS.map(([presetValue, label]) => (
                          <button
                            aria-pressed={
                              draft.missedRunGraceMinutes === presetValue
                            }
                            className="select-pill"
                            key={presetValue || "none"}
                            onClick={() =>
                              update({ missedRunGraceMinutes: presetValue })
                            }
                            type="button"
                          >
                            {label || t(m.missedRunGraceNone)}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Orchestration modes: runs_in_mode + results_to_mode */}
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-foreground">
                          {t(m.runsInModeLabel)}
                        </span>
                        <Select
                          aria-label={t(m.runsInModeLabel)}
                          className="h-8 w-full text-xs font-normal"
                          disabled={busy}
                          onValueChange={(value) => handleRunsInChange(value)}
                          value={draft.runsInMode}
                        >
                          <SelectItem value="room">
                            {t(m.runsInRoom)}
                          </SelectItem>
                          <SelectItem value="new_thread">
                            {t(m.runsInNewThread)}
                          </SelectItem>
                          <SelectItem
                            disabled={!effectiveHasMention}
                            value="fresh_session"
                          >
                            {t(m.runsInFreshSession)}
                          </SelectItem>
                          {draft.runsInMode &&
                          !KNOWN_RUNS_IN_MODES.has(draft.runsInMode) ? (
                            <SelectItem value={draft.runsInMode}>
                              {draft.runsInMode}
                            </SelectItem>
                          ) : null}
                        </Select>
                      </div>

                      <div className="flex flex-col gap-1 text-xs">
                        <span className="font-medium text-foreground">
                          {t(m.resultsToModeLabel)}
                        </span>
                        <Select
                          aria-label={t(m.resultsToModeLabel)}
                          className="h-8 w-full text-xs font-normal"
                          disabled={busy || draft.runsInMode === "new_thread"}
                          onValueChange={(value) =>
                            update({
                              resultsToMode: value,
                            })
                          }
                          value={draft.resultsToMode}
                        >
                          <SelectItem
                            disabled={draft.runsInMode === "new_thread"}
                            value="room"
                          >
                            {t(m.resultsToRoom)}
                          </SelectItem>
                          <SelectItem
                            disabled={draft.runsInMode === "fresh_session"}
                            value="thread"
                          >
                            {t(m.resultsToThread)}
                          </SelectItem>
                          <SelectItem
                            disabled={
                              draft.runsInMode === "new_thread" ||
                              !effectiveHasMention
                            }
                            value="none"
                          >
                            {t(m.resultsToNone)}
                          </SelectItem>
                          {draft.resultsToMode &&
                          !KNOWN_RESULTS_TO_MODES.has(draft.resultsToMode) ? (
                            <SelectItem value={draft.resultsToMode}>
                              {draft.resultsToMode}
                            </SelectItem>
                          ) : null}
                        </Select>
                      </div>
                    </div>

                    {draft.runsInMode === "new_thread" ? (
                      <p className="text-[11px] leading-4 text-muted-foreground">
                        {t(m.resultsToNewThreadLockedHint)}
                      </p>
                    ) : !effectiveHasMention ? (
                      <p className="text-[11px] leading-4 text-muted-foreground">
                        {t(m.orchestrationRequiresAgentHint)}
                      </p>
                    ) : null}
                  </>
                )}

                {/* Linked Work Item */}
                {tenantId || draft.workItemId ? (
                  <div className="flex flex-col gap-1.5 text-xs">
                    <span className="font-medium text-foreground">
                      {t(m.workItemLabel)}
                    </span>
                    {tenantId ? (
                      <input
                        aria-label={t(m.workItemSearchPlaceholder)}
                        className={`${SMALL_FIELD} h-8 w-full`}
                        onChange={(event) =>
                          setWorkItemSearch(event.target.value)
                        }
                        placeholder={t(m.workItemSearchPlaceholder)}
                        type="search"
                        value={workItemSearch}
                      />
                    ) : null}
                    <Select
                      aria-label={t(m.workItemLabel)}
                      className="h-8 w-full text-xs font-normal"
                      disabled={busy}
                      onValueChange={(value) =>
                        update({
                          workItemId: value === NONE_OPTION ? "" : value,
                        })
                      }
                      value={draft.workItemId || NONE_OPTION}
                    >
                      <SelectItem value={NONE_OPTION}>
                        {t(m.workItemNone)}
                      </SelectItem>
                      {workItems.map((item) => (
                        <SelectItem key={item.id} value={item.id}>
                          #{item.number} {item.title}
                        </SelectItem>
                      ))}
                      {draft.workItemId &&
                      !workItems.some(
                        (item) => item.id === draft.workItemId,
                      ) ? (
                        <SelectItem value={draft.workItemId}>
                          {t(m.workItemCurrentFallback, {
                            id: draft.workItemId,
                          })}
                        </SelectItem>
                      ) : null}
                    </Select>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {isDirty ? (
            <p className="text-xs text-muted-foreground" id={runNowHintId}>
              {t(m.saveChangesBeforeRunningNowHint)}
            </p>
          ) : null}
          {error ? (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          ) : null}
        </fieldset>
      </form>
    </ModalDialog>
  );
}

function resolveWatchPrDeadlineIso(
  preset: WatchPrDurationPreset,
  runAt: string,
  nowMs = Date.now(),
  preserved?: { sourceRunAtIso?: string; sourceRunAtLocal?: string },
): string {
  const hoursByPreset: Record<
    Exclude<WatchPrDurationPreset, "custom">,
    number
  > = {
    "2h": 2,
    "6h": 6,
    "24h": 24,
    "7d": 24 * 7,
  };
  if (preset === "custom") {
    if (
      preserved?.sourceRunAtIso &&
      preserved.sourceRunAtLocal &&
      runAt === preserved.sourceRunAtLocal
    ) {
      const parsedPreserved = Date.parse(preserved.sourceRunAtIso);
      if (!Number.isNaN(parsedPreserved) && parsedPreserved > nowMs) {
        return preserved.sourceRunAtIso;
      }
    }
    const parsed = new Date(runAt);
    if (!runAt || Number.isNaN(parsed.getTime()) || parsed.getTime() <= nowMs) {
      throw new Error(translate(m.waitTimeoutPastError));
    }
    return parsed.toISOString();
  }
  return new Date(nowMs + hoursByPreset[preset] * 60 * 60 * 1000).toISOString();
}
