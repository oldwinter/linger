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
  TeamHubRoutineWatchPrRequest,
  TeamHubScheduledRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { modeMessages } from "../interface-mode/mode.messages";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import {
  type AutomationEditorMode,
  browserTimeZone,
  cadenceFromDraft,
  cadenceLabel,
  describeCronExpression,
  draftFromRoutine,
  type EditableWaitEventSource,
  emptyRoutineDraft,
  formatHour,
  formatWhen,
  localDateTime,
  normalizeGitHubPrReference,
  normalizeGitHubWorkflowRunKey,
  type RoutineDraft,
  validateCronExpressionClient,
  validateOrchestrationModes,
  type WaitDeadlinePreset,
  type WatchPrDurationPreset,
  WEEKDAYS,
  weekdayName,
  WORKFLOW_CONCLUSIONS,
  type WorkflowConclusion,
} from "./routine-cadence";
import { deleteRoomRoutine } from "./routine-mutations";
import { RoutineTimeField } from "./routine-time-field";
import { routinesMessages as m } from "./routines.messages";

export interface RoutineDialogProps {
  meetingRoom?: string;
  agentScoped?: boolean;
  client: TeamHubClient;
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

type RecurringWhen =
  | "daily"
  | "weekdays"
  | "weekly"
  | "hours"
  | "minutes"
  | "cron";
type OnceMode = "today" | "tomorrow" | "date";

const RECURRING_WHENS: readonly (readonly [RecurringWhen, Message<string>])[] =
  [
    ["daily", m.whenDaily],
    ["weekdays", m.whenWeekdays],
    ["weekly", m.whenWeekly],
    ["hours", m.whenHours],
    ["minutes", m.whenMinutes],
    ["cron", m.whenCron],
  ];

const ONCE_WHENS: readonly (readonly [OnceMode, Message<string>])[] = [
  ["today", m.today],
  ["tomorrow", m.whenTomorrow],
  ["date", m.whenDate],
];

const MON_FRI = WEEKDAYS.slice(0, 5);
const QUICK_HOURS = [8, 9, 12, 18];
const HOUR_INTERVALS = [1, 2, 3, 4, 6, 12];
const MINUTE_INTERVALS = [10, 20, 30, 60, 120, 240];
const CRON_PRESETS: readonly (readonly [string, string])[] = [
  ["0 9 * * 1-5", "0 9 * * 1-5"],
  ["*/30 * * * *", "*/30 * * * *"],
  ["0 9 1 * *", "0 9 1 * *"],
];
const GITHUB_EVENT_KIND_PRESETS = [
  "workflow_finished",
  "checks_completed",
  "pr_opened",
  "merged",
  "review_submitted",
] as const;
const LINEAR_EVENT_KIND_PRESETS = ["issue_updated", "comment_created"] as const;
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

const FIELD =
  "rounded-md border border-input bg-card px-3 text-sm font-normal text-foreground transition-colors duration-150 placeholder:text-app-placeholder hover:border-border-hover focus:border-foreground focus:outline-none focus:ring-2 focus:ring-ring";

const SMALL_FIELD =
  "rounded-md border border-input bg-card px-2.5 text-xs font-normal text-foreground transition-colors duration-150 placeholder:text-app-placeholder hover:border-border-hover focus:border-foreground focus:outline-none focus:ring-2 focus:ring-ring";

const NONE_OPTION = "__none__";
const CUSTOM_TZ_OPTION = "__custom__";

function localDay(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function recurringWhenOf(draft: RoutineDraft): RecurringWhen {
  if (draft.kind === "every_n_hours") return "hours";
  if (draft.kind === "every_n_minutes") return "minutes";
  if (draft.kind === "cron") return "cron";
  if (draft.kind === "daily") return "daily";
  return draft.weekdays.length === 5 &&
    MON_FRI.every((day) => draft.weekdays.includes(day))
    ? "weekdays"
    : "weekly";
}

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

function countConfiguredAdvanced(draft: RoutineDraft): number {
  let count = 0;
  if (draft.timezone && draft.timezone !== browserTimeZone()) count += 1;
  if (draft.modelOverride.trim()) count += 1;
  if (draft.reasoningEffortOverride) count += 1;
  if (draft.precheckCommand.trim()) count += 1;
  if (draft.missedRunGraceMinutes.trim()) count += 1;
  if (draft.runsInMode !== "room") count += 1;
  if (draft.resultsToMode !== "room") count += 1;
  if (draft.workItemId.trim()) count += 1;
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
      : initialDraft(routine),
  );
  const [draft, setDraft] = useState<RoutineDraft>(() => initial);
  const [name, setName] = useState(
    routine?.name ?? (meetingRoom ? t(modeMessages.routineName) : ""),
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
  const [workItemSearch, setWorkItemSearch] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const formId = useId();
  const runNowHintId = useId();
  const advancedSectionId = useId();

  const fail = (fallback: Message<string>) => (cause: unknown) =>
    setError(cause instanceof Error ? cause.message : translate(fallback));

  const effectiveHasMention = Boolean(mention.trim());
  const isEditingWatchPr = Boolean(routine?.watch_pr);
  const advancedCount = countConfiguredAdvanced(draft);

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

      const trimmedModel = draft.modelOverride.trim();
      const trimmedPrecheck = draft.precheckCommand.trim();
      const trimmedWorkItem = draft.workItemId.trim();
      const trimmedTimezone = draft.timezone.trim() || browserTimeZone();

      const advancedPatch = routine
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
            ...(trimmedPrecheck !== (routine.precheck_command ?? "")
              ? { precheck_command: trimmedPrecheck || null }
              : {}),
            ...(graceMinutes !== (routine.missed_run_grace_minutes ?? null)
              ? { missed_run_grace_minutes: graceMinutes }
              : {}),
            ...(draft.runsInMode !== (routine.runs_in_mode ?? "room")
              ? { runs_in_mode: draft.runsInMode }
              : {}),
            ...(draft.resultsToMode !== (routine.results_to_mode ?? "room")
              ? { results_to_mode: draft.resultsToMode }
              : {}),
            ...(trimmedWorkItem !==
            (routine.work_item_id ?? routine.watch_pr?.work_item_id ?? "")
              ? { work_item_id: trimmedWorkItem || null }
              : {}),
          }
        : {};

      if (draft.mode === "watch_pr") {
        const normalizedPr = normalizeGitHubPrReference(draft.watchPr);
        if (!normalizedPr) {
          throw new Error(t(m.watchPrInvalid));
        }

        const watchPrUnchangedCore =
          Boolean(routine?.watch_pr) &&
          routine?.watch_pr?.pr_subject === normalizedPr &&
          routine?.watch_pr?.max_attempts === draft.watchPrMaxAttempts;

        // If editing an existing watch-pr without changing PR or max_attempts,
        // PATCH directly so revision concurrency & all orchestration fields update atomically.
        if (routine && watchPrUnchangedCore) {
          const deadlineIso = resolveWatchPrDeadlineIso(
            draft.watchPrDurationPreset,
            draft.runAt,
          );
          return teamHubData(
            client.api.PATCH("/v0/routines/{routineId}", {
              params: { path: { routineId: routine.id } },
              body: {
                expected_revision: routine.revision,
                name: name.trim() || routine.name,
                ...(draft.instruction.trim() &&
                draft.instruction.trim() !== routine.instruction.trim()
                  ? { instruction: draft.instruction.trim() }
                  : {}),
                cadence: {
                  ...routine.cadence,
                  kind: "once_wait",
                  timezone: trimmedTimezone,
                  run_at: deadlineIso,
                  wait_event_source: "github",
                  wait_event_key: normalizedPr,
                },
                mention_actor_id: mention || null,
                ...advancedPatch,
                enabled: routine.enabled,
              },
            }),
          );
        }

        const watchBody: TeamHubRoutineWatchPrRequest = {
          pr: draft.watchPr.trim(),
          max_attempts: draft.watchPrMaxAttempts,
          timezone: trimmedTimezone,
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
            ? { by: resolveWatchPrDeadlineIso("custom", draft.runAt) }
            : { for_duration: draft.watchPrDurationPreset }),
        };

        const upserted = await teamHubData(
          client.api.POST("/v0/rooms/{roomId}/routines/watch-pr", {
            params: { path: { roomId } },
            body: watchBody,
          }),
        );

        const needsFollowupPatch =
          trimmedPrecheck !== (upserted.precheck_command ?? "") ||
          graceMinutes !== (upserted.missed_run_grace_minutes ?? null) ||
          draft.runsInMode !== (upserted.runs_in_mode ?? "room") ||
          draft.resultsToMode !== (upserted.results_to_mode ?? "room");

        if (needsFollowupPatch) {
          return teamHubData(
            client.api.PATCH("/v0/routines/{routineId}", {
              params: { path: { routineId: upserted.id } },
              body: {
                expected_revision: upserted.revision,
                precheck_command: trimmedPrecheck || null,
                missed_run_grace_minutes: graceMinutes,
                runs_in_mode: draft.runsInMode,
                results_to_mode: draft.resultsToMode,
              },
            }),
          );
        }
        return upserted;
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

      if (routine) {
        return teamHubData(
          client.api.PATCH("/v0/routines/{routineId}", {
            params: { path: { routineId: routine.id } },
            body: {
              expected_revision: routine.revision,
              name: nextName,
              instruction: draft.instruction.trim(),
              cadence,
              mention_actor_id: mention || null,
              ...advancedPatch,
              enabled: routine.enabled,
            },
          }),
        );
      }
      return teamHubData(
        client.api.POST("/v0/rooms/{roomId}/routines", {
          params: { path: { roomId } },
          body: {
            name: nextName,
            instruction: draft.instruction.trim(),
            cadence,
            ...(mention ? { mention_actor_id: mention } : {}),
            ...(trimmedModel ? { model_override: trimmedModel } : {}),
            ...(draft.reasoningEffortOverride
              ? { reasoning_effort_override: draft.reasoningEffortOverride }
              : {}),
            ...(trimmedPrecheck ? { precheck_command: trimmedPrecheck } : {}),
            ...(graceMinutes !== null
              ? { missed_run_grace_minutes: graceMinutes }
              : {}),
            ...(draft.runsInMode !== "room"
              ? { runs_in_mode: draft.runsInMode }
              : {}),
            ...(draft.resultsToMode !== "room"
              ? { results_to_mode: draft.resultsToMode }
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
    if (busy) return;
    setConfirmingDelete(false);
    setError(null);
    setMention(nextMention);
    setDraft((current) =>
      applyMentionGuardrails(current, Boolean(nextMention.trim())),
    );
  }

  function handleRunsInChange(nextRunsIn: TeamHubRoutineRunsInMode) {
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

  const modeTabs: readonly SegmentedTab<AutomationEditorMode>[] = useMemo(
    () => [
      { id: "recurring", label: t(m.modeRecurring) },
      { id: "once", label: t(m.modeOnce) },
      { id: "once_wait", label: t(m.modeEventWait) },
      { id: "watch_pr", label: t(m.modeWatchPr) },
    ],
    [t],
  );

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
          {meetingRoom && (
            <p className="rounded-lg bg-muted p-3 text-xs text-muted-foreground">
              {t(modeMessages.scope, { room: meetingRoom })}
            </p>
          )}

          {/* Mode selector */}
          <div className="flex flex-col gap-1.5">
            <SegmentedTabs
              className="w-full"
              disabled={busy || isEditingWatchPr}
              items={modeTabs}
              label={t(m.modeLabel)}
              layout="responsive"
              onChange={handleModeChange}
              value={draft.mode}
            />
          </div>

          {/* Mode-specific trigger / schedule section */}
          <div>
            {draft.mode === "recurring" ? (
              <RecurringEditor
                cronPreview={cronPreview}
                cronValidationError={cronValidationError}
                disabled={busy}
                draft={draft}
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
            ) : (
              <WatchPrEditor
                disabled={busy}
                draft={draft}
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
                disabled={busy || (!routine && Boolean(mentionActorId))}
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
                        onChange={(event) =>
                          update({ timezone: event.target.value })
                        }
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

                {/* Precheck command */}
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
                        update({ missedRunGraceMinutes: event.target.value })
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
                      onValueChange={(value) =>
                        handleRunsInChange(value as TeamHubRoutineRunsInMode)
                      }
                      value={draft.runsInMode}
                    >
                      <SelectItem value="room">{t(m.runsInRoom)}</SelectItem>
                      <SelectItem value="new_thread">
                        {t(m.runsInNewThread)}
                      </SelectItem>
                      <SelectItem
                        disabled={!effectiveHasMention}
                        value="fresh_session"
                      >
                        {t(m.runsInFreshSession)}
                      </SelectItem>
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
                          resultsToMode: value as TeamHubRoutineResultsToMode,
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
    const parsed = new Date(runAt);
    if (!runAt || Number.isNaN(parsed.getTime()) || parsed.getTime() <= nowMs) {
      throw new Error(translate(m.waitTimeoutPastError));
    }
    return parsed.toISOString();
  }
  return new Date(nowMs + hoursByPreset[preset] * 60 * 60 * 1000).toISOString();
}

function RecurringEditor({
  cronPreview,
  cronValidationError,
  disabled,
  draft,
  update,
}: {
  cronPreview: string | null;
  cronValidationError: string | null;
  disabled: boolean;
  draft: RoutineDraft;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const when = recurringWhenOf(draft);

  function choose(next: RecurringWhen) {
    if (next === "daily") {
      update({ kind: "daily" });
    } else if (next === "weekdays") {
      update({ kind: "weekly", weekdays: [...MON_FRI] });
    } else if (next === "weekly") {
      update({
        kind: "weekly",
        weekdays:
          when === "weekly"
            ? draft.weekdays
            : [WEEKDAYS[(new Date().getDay() + 6) % 7]!],
      });
    } else if (next === "hours") {
      update({
        kind: "every_n_hours",
        intervalHours: Math.max(draft.intervalHours, 2),
      });
    } else if (next === "minutes") {
      const snapped = Math.max(
        10,
        Math.min(10_080, Math.round(draft.intervalMinutes / 10) * 10 || 30),
      );
      update({ kind: "every_n_minutes", intervalMinutes: snapped });
    } else {
      update({
        kind: "cron",
        cronExpression: draft.cronExpression.trim() || "0 9 * * 1-5",
      });
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      <span className="block text-xs font-medium text-foreground">
        {t(m.when)}
      </span>
      <Select
        aria-label={t(m.when)}
        className="w-full font-normal"
        disabled={disabled}
        onValueChange={(value) => {
          if (!disabled) choose(value as RecurringWhen);
        }}
        value={when}
      >
        {RECURRING_WHENS.map(([value, label]) => (
          <SelectItem key={value} value={value}>
            {t(label)}
          </SelectItem>
        ))}
      </Select>

      {draft.kind === "weekly" ? (
        <fieldset className="flex flex-wrap gap-1.5">
          <legend className="sr-only">{t(m.weekdays)}</legend>
          {WEEKDAYS.map((weekday) => (
            <label className="cursor-pointer" key={weekday}>
              <input
                aria-label={weekdayName(weekday, "long")}
                checked={draft.weekdays.includes(weekday)}
                className="sr-only"
                onChange={(event) =>
                  update({
                    weekdays: event.target.checked
                      ? [...draft.weekdays, weekday]
                      : draft.weekdays.filter(
                          (selected) => selected !== weekday,
                        ),
                  })
                }
                type="checkbox"
              />
              <span className="select-pill w-11 justify-center px-0">
                {weekdayName(weekday, "short")}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}

      {draft.kind === "every_n_hours" ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-muted-foreground">
            {t(m.every)}
          </span>
          {[...new Set([...HOUR_INTERVALS, draft.intervalHours])]
            .sort((left, right) => left - right)
            .map((hours) => (
              <button
                aria-pressed={draft.intervalHours === hours}
                className="select-pill"
                key={hours}
                onClick={() => update({ intervalHours: hours })}
                type="button"
              >
                {t(m.hoursShort, { count: hours })}
              </button>
            ))}
        </div>
      ) : draft.kind === "every_n_minutes" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-muted-foreground">
              {t(m.every)}
            </span>
            {MINUTE_INTERVALS.map((mins) => (
              <button
                aria-pressed={draft.intervalMinutes === mins}
                className="select-pill"
                key={mins}
                onClick={() => update({ intervalMinutes: mins })}
                type="button"
              >
                {mins >= 60 && mins % 60 === 0
                  ? t(m.hoursShort, { count: mins / 60 })
                  : t(m.minutesShort, { count: mins })}
              </button>
            ))}
          </div>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.intervalMinutesLabel)}
            </span>
            <input
              aria-label={t(m.intervalMinutesLabel)}
              className={`${SMALL_FIELD} h-8 w-40 tabular-nums`}
              max={10080}
              min={10}
              onChange={(event) => {
                const parsed = Number.parseInt(event.target.value, 10);
                if (Number.isFinite(parsed)) {
                  update({ intervalMinutes: parsed });
                }
              }}
              step={10}
              type="number"
              value={draft.intervalMinutes}
            />
            <span className="text-[11px] font-normal text-muted-foreground">
              {t(m.intervalMinutesHint)}
            </span>
          </label>
        </div>
      ) : draft.kind === "cron" ? (
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.cronExpressionLabel)}
            </span>
            <input
              aria-invalid={cronValidationError ? true : undefined}
              className={cn(
                FIELD,
                "h-9 w-full font-mono text-xs",
                cronValidationError && "border-destructive",
              )}
              maxLength={120}
              onChange={(event) =>
                update({ cronExpression: event.target.value })
              }
              placeholder={t(m.cronExpressionPlaceholder)}
              type="text"
              value={draft.cronExpression}
            />
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            {CRON_PRESETS.map(([expr, label]) => (
              <button
                aria-pressed={draft.cronExpression.trim() === expr}
                className="select-pill font-mono text-[11px]"
                key={expr}
                onClick={() => update({ cronExpression: expr })}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
          {cronValidationError ? (
            <p className="text-xs text-destructive" role="alert">
              {cronValidationError}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {cronPreview
                ? t(m.cronPreviewLabel, { summary: cronPreview })
                : t(m.cronCustomPreview)}
            </p>
          )}
          <p className="text-[11px] text-muted-foreground">
            {t(m.cronMinIntervalHint)}
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="w-32 [&>div]:mt-0">
            <RoutineTimeField
              onChange={(time) => update({ time })}
              value={draft.time}
            />
          </div>
          {QUICK_HOURS.map((hour) => {
            const time = `${String(hour).padStart(2, "0")}:00`;
            return (
              <button
                aria-pressed={draft.time === time}
                className="select-pill"
                key={time}
                onClick={() => update({ time })}
                type="button"
              >
                {formatHour(hour)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function OnceEditor({
  disabled,
  draft,
  onOnceMode,
  onceMode,
  pastTimeHint,
  update,
}: {
  disabled: boolean;
  draft: RoutineDraft;
  onOnceMode: (onceMode: OnceMode) => void;
  onceMode: OnceMode;
  pastTimeHint: string | null;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const day = draft.runAt.slice(0, 10) || localDay(0);

  function setTime(time: string) {
    update({ time, runAt: `${day}T${time}` });
  }

  function applyRelativeDate(target: Date) {
    const formatted = localDateTime(target);
    const targetDay = formatted.slice(0, 10);
    const targetTime = formatted.slice(11, 16);
    onOnceMode(
      targetDay === localDay(0)
        ? "today"
        : targetDay === localDay(1)
          ? "tomorrow"
          : "date",
    );
    update({ kind: "once", runAt: formatted, time: targetTime });
  }

  function applyQuick(preset: "15m" | "1h" | "tonight" | "tomorrow9") {
    const now = new Date();
    if (preset === "15m") {
      applyRelativeDate(new Date(now.getTime() + 15 * 60 * 1000));
      return;
    }
    if (preset === "1h") {
      applyRelativeDate(new Date(now.getTime() + 60 * 60 * 1000));
      return;
    }
    if (preset === "tonight") {
      const tonight = new Date(now);
      if (now.getHours() < 20) {
        tonight.setHours(20, 0, 0, 0);
      } else {
        tonight.setTime(now.getTime() + 2 * 60 * 60 * 1000);
      }
      applyRelativeDate(tonight);
      return;
    }
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(9, 0, 0, 0);
    applyRelativeDate(tomorrow);
  }

  function chooseOnceMode(next: OnceMode) {
    onOnceMode(next);
    const nextDay =
      next === "today"
        ? localDay(0)
        : next === "tomorrow"
          ? localDay(1)
          : onceMode === "date"
            ? day
            : localDay(0);
    update({
      kind: "once",
      runAt: `${nextDay}T${draft.time}`,
    });
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          className="select-pill"
          onClick={() => applyQuick("15m")}
          type="button"
        >
          {t(m.quickIn15Min)}
        </button>
        <button
          className="select-pill"
          onClick={() => applyQuick("1h")}
          type="button"
        >
          {t(m.quickIn1Hour)}
        </button>
        <button
          className="select-pill"
          onClick={() => applyQuick("tonight")}
          type="button"
        >
          {t(m.quickTonight)}
        </button>
        <button
          className="select-pill"
          onClick={() => applyQuick("tomorrow9")}
          type="button"
        >
          {t(m.quickTomorrow9am)}
        </button>
      </div>

      <span className="block text-xs font-medium text-foreground">
        {t(m.when)}
      </span>
      <Select
        aria-label={t(m.when)}
        className="w-full font-normal"
        disabled={disabled}
        onValueChange={(value) => {
          if (!disabled) chooseOnceMode(value as OnceMode);
        }}
        value={onceMode}
      >
        {ONCE_WHENS.map(([value, label]) => (
          <SelectItem key={value} value={value}>
            {t(label)}
          </SelectItem>
        ))}
      </Select>

      {onceMode === "date" ? (
        <input
          aria-label={t(m.date)}
          className="ui-field-control h-9 w-44 text-sm text-foreground"
          min={localDay()}
          onChange={(event) =>
            event.target.value &&
            update({ runAt: `${event.target.value}T${draft.time}` })
          }
          required
          type="date"
          value={day}
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        <div className="w-32 [&>div]:mt-0">
          <RoutineTimeField onChange={setTime} value={draft.time} />
        </div>
        {QUICK_HOURS.map((hour) => {
          const time = `${String(hour).padStart(2, "0")}:00`;
          return (
            <button
              aria-pressed={draft.time === time}
              className="select-pill"
              key={time}
              onClick={() => setTime(time)}
              type="button"
            >
              {formatHour(hour)}
            </button>
          );
        })}
      </div>

      {pastTimeHint ? (
        <p className="text-xs text-app-warning">{pastTimeHint}</p>
      ) : null}
    </div>
  );
}

function EventWaitEditor({
  disabled,
  draft,
  normalizedRunKeyHint,
  update,
}: {
  disabled: boolean;
  draft: RoutineDraft;
  normalizedRunKeyHint: string | null;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const activeKinds = draft.waitEventKindsText
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const showConclusionFilter =
    draft.waitEventSource === "github" &&
    (activeKinds.includes("workflow_finished") ||
      Boolean(normalizedRunKeyHint) ||
      Boolean(draft.waitWorkflowConclusion));

  const kindPresets =
    draft.waitEventSource === "github"
      ? GITHUB_EVENT_KIND_PRESETS
      : draft.waitEventSource === "linear"
        ? LINEAR_EVENT_KIND_PRESETS
        : [];

  function toggleKindPreset(kind: string) {
    const exists = activeKinds.includes(kind);
    const next = exists
      ? activeKinds.filter((item) => item !== kind)
      : [...activeKinds, kind];
    update({
      waitEventKindsText: next.join(", "),
      ...(kind === "workflow_finished" && exists
        ? { waitWorkflowConclusion: "" }
        : {}),
    });
  }

  const keyPlaceholder =
    draft.waitEventSource === "github"
      ? t(m.waitEventKeyPlaceholderGithub)
      : draft.waitEventSource === "linear"
        ? t(m.waitEventKeyPlaceholderLinear)
        : t(m.waitEventKeyPlaceholderWebhook);

  const deadlinePresets: readonly (readonly [
    WaitDeadlinePreset,
    Message<string>,
  ])[] = [
    ["default", m.waitTimeoutDefault],
    ["2h", m.waitTimeout2h],
    ["24h", m.waitTimeout24h],
    ["7d", m.waitTimeout7d],
    ["custom", m.waitTimeoutCustom],
  ];

  const conclusionLabels: Record<WorkflowConclusion, Message<string>> = {
    failure: m.conclusionFailure,
    success: m.conclusionSuccess,
    cancelled: m.conclusionCancelled,
    timed_out: m.conclusionTimedOut,
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 text-xs">
        <span className="font-medium text-foreground">
          {t(m.waitEventSourceLabel)}
        </span>
        <Select
          aria-label={t(m.waitEventSourceLabel)}
          className="w-full font-normal"
          disabled={disabled}
          onValueChange={(value) =>
            update({
              waitEventSource: value as EditableWaitEventSource,
              ...(value !== "github" ? { waitWorkflowConclusion: "" } : {}),
            })
          }
          value={draft.waitEventSource}
        >
          <SelectItem value="github">{t(m.eventSourceGithub)}</SelectItem>
          <SelectItem value="linear">{t(m.eventSourceLinear)}</SelectItem>
          <SelectItem value="webhook">{t(m.eventSourceWebhook)}</SelectItem>
        </Select>
      </div>

      <label className="flex flex-col gap-1 text-xs">
        <span className="font-medium text-foreground">
          {t(m.waitEventKeyLabel)}
        </span>
        <input
          className={`${FIELD} h-9 w-full font-mono text-xs`}
          maxLength={512}
          onChange={(event) => {
            const nextKey = event.target.value;
            const detectedRun =
              draft.waitEventSource === "github" &&
              Boolean(normalizeGitHubWorkflowRunKey(nextKey));
            update({
              waitEventKey: nextKey,
              ...(detectedRun && !activeKinds.includes("workflow_finished")
                ? {
                    waitEventKindsText: [
                      ...activeKinds,
                      "workflow_finished",
                    ].join(", "),
                  }
                : {}),
            });
          }}
          placeholder={keyPlaceholder}
          required
          type="text"
          value={draft.waitEventKey}
        />
        {normalizedRunKeyHint ? (
          <span className="font-mono text-[11px] font-normal text-muted-foreground">
            {t(m.waitEventKeyNormalizedHint, { key: normalizedRunKeyHint })}
          </span>
        ) : null}
      </label>

      <div className="flex flex-col gap-1.5 text-xs">
        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">
            {t(m.waitEventKindsLabel)}
          </span>
          <input
            className={`${SMALL_FIELD} h-8 w-full font-mono`}
            onChange={(event) =>
              update({ waitEventKindsText: event.target.value })
            }
            placeholder={t(m.waitEventKindsPlaceholder)}
            type="text"
            value={draft.waitEventKindsText}
          />
        </label>
        {kindPresets.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {kindPresets.map((kind) => (
              <button
                aria-pressed={activeKinds.includes(kind)}
                className="select-pill font-mono text-[11px]"
                key={kind}
                onClick={() => toggleKindPreset(kind)}
                type="button"
              >
                {kind}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {showConclusionFilter ? (
        <div className="flex flex-col gap-1.5 text-xs">
          <span className="font-medium text-foreground">
            {t(m.waitWorkflowConclusionLabel)}
          </span>
          <div className="flex flex-wrap gap-1.5">
            <button
              aria-pressed={draft.waitWorkflowConclusion === ""}
              className="select-pill"
              onClick={() => update({ waitWorkflowConclusion: "" })}
              type="button"
            >
              {t(m.conclusionAny)}
            </button>
            {WORKFLOW_CONCLUSIONS.map((conclusion) => (
              <button
                aria-pressed={draft.waitWorkflowConclusion === conclusion}
                className="select-pill"
                key={conclusion}
                onClick={() => update({ waitWorkflowConclusion: conclusion })}
                type="button"
              >
                {t(conclusionLabels[conclusion])}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5 text-xs">
        <span className="font-medium text-foreground">
          {t(m.waitTimeoutLabel)}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {deadlinePresets.map(([preset, label]) => (
            <button
              aria-pressed={draft.waitDeadlinePreset === preset}
              className="select-pill"
              key={preset}
              onClick={() =>
                update({
                  waitDeadlinePreset: preset,
                  ...(preset === "custom" && !draft.runAt
                    ? {
                        runAt: localDateTime(
                          new Date(Date.now() + 24 * 60 * 60 * 1000),
                        ),
                      }
                    : {}),
                })
              }
              type="button"
            >
              {t(label)}
            </button>
          ))}
        </div>
        {draft.waitDeadlinePreset === "custom" ? (
          <input
            aria-label={t(m.waitTimeoutLabel)}
            className="ui-field-control h-9 w-56 text-xs text-foreground"
            onChange={(event) => update({ runAt: event.target.value })}
            required
            type="datetime-local"
            value={draft.runAt}
          />
        ) : null}
      </div>
    </div>
  );
}

function WatchPrEditor({
  disabled,
  draft,
  normalizedPrPreview,
  update,
}: {
  disabled: boolean;
  draft: RoutineDraft;
  normalizedPrPreview: string | null;
  update: (patch: Partial<RoutineDraft>) => void;
}) {
  const t = useT();
  const durationPresets: readonly (readonly [
    WatchPrDurationPreset,
    Message<string>,
  ])[] = [
    ["2h", m.waitTimeout2h],
    ["6h", m.waitTimeout6h],
    ["24h", m.waitTimeout24h],
    ["7d", m.waitTimeout7d],
    ["custom", m.waitTimeoutCustom],
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1 text-xs">
        <label className="flex flex-col gap-1">
          <span className="font-medium text-foreground">
            {t(m.watchPrLabel)}
          </span>
          <input
            className={`${FIELD} h-9 w-full font-mono text-xs`}
            disabled={disabled}
            maxLength={512}
            onChange={(event) => update({ watchPr: event.target.value })}
            placeholder={t(m.watchPrPlaceholder)}
            required
            type="text"
            value={draft.watchPr}
          />
        </label>
        {normalizedPrPreview ? (
          <span className="font-mono text-[11px] font-normal text-muted-foreground">
            {t(m.waitEventKeyNormalizedHint, { key: normalizedPrPreview })}
          </span>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5 text-xs">
        <span className="font-medium text-foreground">
          {t(m.watchPrTimeoutLabel)}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {durationPresets.map(([preset, label]) => (
            <button
              aria-pressed={draft.watchPrDurationPreset === preset}
              className="select-pill"
              key={preset}
              onClick={() =>
                update({
                  watchPrDurationPreset: preset,
                  ...(preset === "custom" && !draft.runAt
                    ? {
                        runAt: localDateTime(
                          new Date(Date.now() + 24 * 60 * 60 * 1000),
                        ),
                      }
                    : {}),
                })
              }
              type="button"
            >
              {t(label)}
            </button>
          ))}
        </div>
        {draft.watchPrDurationPreset === "custom" ? (
          <input
            aria-label={t(m.watchPrTimeoutLabel)}
            className="ui-field-control h-9 w-56 text-xs text-foreground"
            onChange={(event) => update({ runAt: event.target.value })}
            required
            type="datetime-local"
            value={draft.runAt}
          />
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5 text-xs">
        <span className="font-medium text-foreground">
          {t(m.watchPrMaxAttemptsLabel)}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {([1, 2, 3] as const).map((count) => (
            <button
              aria-pressed={draft.watchPrMaxAttempts === count}
              className="select-pill tabular-nums"
              key={count}
              onClick={() => update({ watchPrMaxAttempts: count })}
              type="button"
            >
              {t(m.watchPrAttemptsCount, { count })}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
