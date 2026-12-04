import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Delete02Icon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { connectedAppDisplayName } from "../cards/connected-app-names";

import {
  roomRoutinesQueryKey,
  roomRoutinesQueryOptions,
  tenantAgentsQueryOptions,
} from "../room-queries";
import {
  cadenceLabel,
  dayHeading,
  formatTimeOfDay,
  formatWhen,
  isEditableRoutine,
  isScheduled,
} from "./routine-cadence";
import { laterTodayRunAt } from "./later-today";
import {
  joinedRoutineInstruction,
  routinesInTheSameMinute,
  type SameMinuteRoutines,
} from "./routine-same-minute";
import { deleteRoomRoutine, RoutineDialog } from "./routine-dialog";
import { PanelLoading } from "./panel-loading";
import { routinesMessages as m } from "./routines.messages";

/** Routines in a Room (optionally scoped to one Agent), laid out by next run. */
export function RemindersPanel({
  agentActorId,
  hidden = false,
  includeMessageOnly = false,
  mentionOptions,
  roomId,
  tenantId,
}: {
  /** Lists routines this Agent created or is mentioned by; new ones mention it. */
  agentActorId?: string;
  hidden?: boolean;
  /** In a 1:1 DM with an Agent, keep message-only routines visible too. */
  includeMessageOnly?: boolean;
  mentionOptions: TeamHubActorRef[];
  roomId: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const listQuery = useQuery(
    roomRoutinesQueryOptions(client, tenantId, roomId),
  );
  const [openId, setOpenId] = useState<string | null>(null);
  const routines = (listQuery.data?.items ?? []).filter(
    (item) =>
      !agentActorId ||
      (isScheduled(item) &&
        (item.created_by_actor_id === agentActorId ||
          item.mention_actor_id === agentActorId ||
          (includeMessageOnly && !item.mention_actor_id))),
  );
  const open =
    openId && openId !== "new"
      ? routines
          .filter(isScheduled)
          .find((item) => item.id === openId && isEditableRoutine(item))
      : undefined;

  return (
    <section
      aria-label={t(m.routines)}
      className="workspace-scrollbar flex h-full min-h-0 flex-col overflow-y-auto [scrollbar-gutter:stable_both-edges]"
      data-testid="panel-routines"
      hidden={hidden || undefined}
      inert={hidden || undefined}
    >
      <RoutineAgenda
        agentActorId={agentActorId}
        client={client}
        failed={listQuery.isError}
        loading={listQuery.isPending}
        mentionOptions={mentionOptions}
        onRetry={() => void listQuery.refetch()}
        routines={routines}
        tenantId={tenantId}
        onCreate={() => setOpenId("new")}
        onOpen={setOpenId}
      />
      {openId === "new" || open ? (
        <RoutineDialog
          agentScoped={Boolean(agentActorId)}
          client={client}
          mentionActorId={agentActorId}
          mentionOptions={mentionOptions.filter(
            (actor) => actor.kind === "agent",
          )}
          routine={open}
          roomId={roomId}
          onClose={() => setOpenId(null)}
          onSaved={async () => {
            await queryClient.invalidateQueries({
              queryKey: roomRoutinesQueryKey(tenantId, roomId),
            });
            setOpenId(null);
          }}
        />
      ) : null}
    </section>
  );
}

// A one-shot Routine past its time is done and cannot run again; one paused
// before its time can still be turned back on.
function isDone(routine: TeamHubScheduledRoutine) {
  return (
    !routine.enabled &&
    routine.cadence.kind === "once" &&
    Date.parse(routine.cadence.run_at ?? "") <= Date.now()
  );
}

function runTime(routine: TeamHubScheduledRoutine) {
  return Date.parse(routine.next_run_at ?? routine.cadence.run_at ?? "");
}

function RoutineAgenda({
  agentActorId,
  client,
  failed,
  loading,
  mentionOptions,
  onCreate,
  onOpen,
  onRetry,
  routines,
  tenantId,
}: {
  agentActorId?: string;
  client: TeamHubClient;
  failed: boolean;
  loading: boolean;
  mentionOptions: TeamHubActorRef[];
  onCreate: () => void;
  onOpen: (id: string) => void;
  onRetry: () => void;
  routines: TeamHubRoutine[];
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [showDone, setShowDone] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // The Routine as the last pause or enable left it, offered for undo for a
  // few seconds.
  const [offer, setOffer] = useState<{
    routine: TeamHubRoutine;
    secondsLeft: number;
  } | null>(null);
  const undo = useMutation({
    mutationFn: (routine: TeamHubRoutine) =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: routine.id } },
          body: {
            expected_revision: routine.revision,
            enabled: !routine.enabled,
          },
        }),
      ),
    onSuccess: async (routine) => {
      setOffer(null);
      await queryClient.invalidateQueries({
        queryKey: roomRoutinesQueryKey(tenantId, routine.room_id),
      });
    },
  });
  const [dismissedMergeKeys, setDismissedMergeKeys] = useState<string[]>([]);
  const enabled = routines.filter(
    (routine): routine is TeamHubScheduledRoutine =>
      isScheduled(routine) && routine.enabled && Boolean(routine.next_run_at),
  );
  const mergeCandidate = routinesInTheSameMinute(enabled);
  const mergeCandidateKey = mergeCandidate
    ? `${mergeCandidate.keep.id}:${mergeCandidate.drop.map((routine) => routine.id).join(",")}`
    : null;
  const showMergeNotice =
    mergeCandidate !== undefined &&
    mergeCandidateKey !== null &&
    !dismissedMergeKeys.includes(mergeCandidateKey);
  const mergeRoutines = useMutation({
    mutationFn: async (group: SameMinuteRoutines) => {
      const instruction = joinedRoutineInstruction(group.keep, group.drop);
      if (instruction !== group.keep.instruction.trim()) {
        await teamHubData(
          client.api.PATCH("/v0/routines/{routineId}", {
            params: { path: { routineId: group.keep.id } },
            body: {
              expected_revision: group.keep.revision,
              instruction,
            },
          }),
        );
      }
      for (const extra of group.drop) {
        await teamHubDone(
          client.api.DELETE("/v0/routines/{routineId}", {
            params: {
              path: { routineId: extra.id },
              query: { expected_revision: extra.revision },
            },
          }),
        );
      }
    },
    onMutate: () => setActionError(null),
    onError: (cause) =>
      setActionError(
        cause instanceof Error && cause.message
          ? cause.message
          : t(m.mergeFailed),
      ),
    onSettled: async (_data, _error, group) => {
      await queryClient.invalidateQueries({
        queryKey: roomRoutinesQueryKey(tenantId, group.keep.room_id),
      });
    },
  });
  useEffect(() => {
    // Hold the countdown while an undo is in flight, so its failure shows.
    if (!offer || undo.isPending) return;
    const timer = window.setTimeout(
      () =>
        setOffer((current) =>
          current && current.secondsLeft > 1
            ? { ...current, secondsLeft: current.secondsLeft - 1 }
            : null,
        ),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [offer, undo.isPending]);
  if (loading) {
    return <PanelLoading label={t(m.loading)} />;
  }
  if (failed) {
    return (
      <div
        className="flex items-center justify-between gap-3 px-4 py-6"
        role="alert"
      >
        <p className="text-sm text-destructive">{t(m.loadFailed)}</p>
        <Button onClick={onRetry} size="compact" tone="secondary" type="button">
          {t(commonMessages.retry)}
        </Button>
      </div>
    );
  }
  const onToggled = (routine: TeamHubRoutine) => {
    setActionError(null);
    undo.reset();
    setOffer({ routine, secondsLeft: UNDO_SECONDS });
  };
  const onDeleted = (routineId: string) => {
    setActionError(null);
    setOffer((current) => (current?.routine.id === routineId ? null : current));
  };
  const scheduled = routines.filter(isScheduled);
  const listeners = routines.filter((routine) => !isScheduled(routine));
  const reminders = scheduled.filter(
    (routine) => routine.enabled && routine.cadence.kind === "once",
  );
  const recurring = scheduled
    .filter((routine) => routine.enabled && routine.cadence.kind !== "once")
    .sort(
      (a, b) =>
        Date.parse(a.next_run_at ?? "9999") -
        Date.parse(b.next_run_at ?? "9999"),
    );
  const paused = scheduled.filter(
    (routine) => !routine.enabled && !isDone(routine),
  );
  const done = scheduled.filter(isDone);
  const upcoming = [...reminders].sort((a, b) => runTime(a) - runTime(b));
  const rowProps = {
    agentActorId,
    client,
    mentionOptions,
    onDeleteError: setActionError,
    onDeleted,
    onToggleError: setActionError,
    onToggled,
    tenantId,
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 pb-6 font-(family-name:--app-room-font)">
      {actionError ? (
        <p className="px-1.5 text-sm text-destructive" role="alert">
          {actionError}
        </p>
      ) : null}
      {showMergeNotice && mergeCandidate && mergeCandidateKey ? (
        <div
          className="mx-1.5 flex flex-col gap-2 rounded-xl border border-app-border bg-app-surface-soft px-3 py-2.5 text-xs text-foreground"
          role="status"
        >
          <p className="leading-5">
            {t(m.sameMinuteMergeNotice, {
              count: mergeCandidate.drop.length + 1,
              time: formatTimeOfDay(mergeCandidate.keep.next_run_at ?? ""),
            })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-voice-risk="confirm"
              disabled={mergeRoutines.isPending}
              loading={mergeRoutines.isPending}
              onClick={() => mergeRoutines.mutate(mergeCandidate)}
              size="compact"
              tone="secondary"
              type="button"
            >
              {mergeRoutines.isPending
                ? t(m.mergingRoutines)
                : t(m.mergeRoutines)}
            </Button>
            <Button
              disabled={mergeRoutines.isPending}
              onClick={() =>
                setDismissedMergeKeys((current) =>
                  current.includes(mergeCandidateKey)
                    ? current
                    : [...current, mergeCandidateKey],
                )
              }
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.dismissMergeNotice)}
            </Button>
          </div>
        </div>
      ) : null}
      {scheduled.length === 0 && listeners.length === 0 ? (
        <SettingsGroup ariaLabel={t(m.noRoutines)}>
          <SettingsRow icon={<Icon icon={Clock01Icon} size={16} />}>
            <span className="min-w-0 flex-1 py-1">
              <span className="block text-[14px] font-medium leading-[18px] text-foreground">
                {t(m.emptyTitle)}
              </span>
              <span className="mt-0.5 block text-xs leading-[17px] text-muted-foreground">
                {t(m.emptyBody)}
              </span>
            </span>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
      {listeners.length > 0 ? (
        <SettingsGroup label={t(m.watching)}>
          <ul aria-label={t(m.appListeners)}>
            {listeners.map((routine) => (
              <ListenerRow
                client={client}
                key={routine.id}
                onToggleError={setActionError}
                routine={routine}
                tenantId={tenantId}
                onToggled={onToggled}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {upcoming.length > 0 ? (
        <SettingsGroup label={t(m.upcoming)} meta={upcoming.length}>
          <ul>
            {upcoming.map((routine) => {
              const { day, distance } = dayHeading(
                new Date(runTime(routine)),
                new Date(),
                t,
              );
              const time = formatTimeOfDay(
                new Date(runTime(routine)).toISOString(),
              );
              return (
                <RoutineRow
                  {...rowProps}
                  detail={
                    distance
                      ? t(m.upcomingDetailDistance, { day, time, distance })
                      : t(m.upcomingDetail, { day, time })
                  }
                  key={routine.id}
                  laterAt={
                    routine.cadence.kind === "once"
                      ? laterTodayRunAt(
                          new Date(),
                          routine.next_run_at ?? routine.cadence.run_at ?? "",
                        )
                      : undefined
                  }
                  routine={routine}
                  onOpen={() => onOpen(routine.id)}
                />
              );
            })}
          </ul>
        </SettingsGroup>
      ) : null}
      {recurring.length > 0 ? (
        <SettingsGroup label={t(m.recurring)} meta={recurring.length}>
          <ul>
            {recurring.map((routine) => (
              <RoutineRow
                {...rowProps}
                detail={cadenceLabel(routine.cadence, t)}
                key={routine.id}
                routine={routine}
                onOpen={() => onOpen(routine.id)}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {paused.length > 0 ? (
        <SettingsGroup label={t(m.paused)} meta={paused.length}>
          <ul>
            {paused.map((routine) => (
              <RoutineRow
                {...rowProps}
                detail={
                  routine.cadence.kind === "once"
                    ? formatWhen(routine.cadence.run_at ?? "")
                    : cadenceLabel(routine.cadence, t)
                }
                key={routine.id}
                routine={routine}
                onOpen={() => onOpen(routine.id)}
              />
            ))}
          </ul>
        </SettingsGroup>
      ) : null}
      {done.length > 0 ? (
        <section aria-label={t(m.done)}>
          <div className="px-1.5">
            <button
              aria-expanded={showDone}
              className="flex min-h-7 items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowDone((current) => !current)}
              type="button"
            >
              {t(m.done)}
              <span className="tabular-nums text-muted-foreground/80">
                {done.length}
              </span>
              <Icon
                icon={showDone ? ArrowDown01Icon : ArrowRight01Icon}
                size={12}
              />
            </button>
          </div>
          {showDone ? (
            <SettingsGroup ariaLabel={t(m.doneRoutines)}>
              <ul>
                {done.map((routine) => (
                  <li key={routine.id}>
                    <button
                      className="block w-full text-left transition-colors duration-150 hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                      onClick={() => onOpen(routine.id)}
                      type="button"
                    >
                      <SettingsRow
                        icon={<Icon icon={CheckmarkCircle02Icon} size={16} />}
                      >
                        <SettingsRowText
                          description={formatWhen(routine.cadence.run_at ?? "")}
                          muted
                          title={routine.name}
                        />
                      </SettingsRow>
                    </button>
                  </li>
                ))}
              </ul>
            </SettingsGroup>
          ) : null}
        </section>
      ) : null}
      <SettingsGroup>
        <button
          className="block w-full text-left transition-colors duration-150 hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
          onClick={onCreate}
          type="button"
        >
          <SettingsRow icon={<Icon icon={PlusSignIcon} size={16} />}>
            <span className="flex-1 text-[14px] font-medium text-foreground">
              {t(m.newRoutine)}
            </span>
            <Icon
              className="text-muted-foreground/70"
              icon={ArrowRight01Icon}
              size={14}
            />
          </SettingsRow>
        </button>
      </SettingsGroup>
      {offer ? (
        <div className="sticky bottom-4 mt-auto px-1.5">
          <UndoToast
            failed={undo.isError}
            pending={undo.isPending}
            routine={offer.routine}
            secondsLeft={offer.secondsLeft}
            onUndo={() => undo.mutate(offer.routine)}
          />
        </div>
      ) : null}
    </div>
  );
}

// Matches the 5s of .town-countdown-ring in globals.css.
const UNDO_SECONDS = 5;

interface ToggleProps {
  client: TeamHubClient;
  onToggleError: (message: string | null) => void;
  onToggled: (routine: TeamHubRoutine) => void;
  tenantId: string;
}

function RoutineRow({
  agentActorId,
  detail,
  laterAt,
  mentionOptions,
  onDeleteError,
  onDeleted,
  onOpen,
  routine,
  ...toggle
}: ToggleProps & {
  agentActorId?: string;
  detail: string;
  laterAt?: Date;
  mentionOptions: TeamHubActorRef[];
  onDeleteError: (message: string | null) => void;
  onDeleted: (routineId: string) => void;
  onOpen: () => void;
  routine: TeamHubScheduledRoutine;
}) {
  const t = useT();
  const wakesOther = Boolean(
    routine.mention_actor_id && routine.mention_actor_id !== agentActorId,
  );
  const mentionTarget = wakesOther
    ? mentionOptions.find((actor) => actor.id === routine.mention_actor_id)
    : undefined;
  const agents = useQuery({
    ...tenantAgentsQueryOptions(toggle.client, toggle.tenantId),
    enabled: wakesOther && !mentionTarget,
  });
  const targetName =
    mentionTarget?.display_name ??
    agents.data?.items.find(
      (item) => item.actor.id === routine.mention_actor_id,
    )?.actor.display_name;
  // The Agent whose Info this is goes without saying; say who else wakes.
  const description = !routine.mention_actor_id
    ? t(m.detailMessageOnly, { detail })
    : !wakesOther
      ? detail
      : targetName
        ? t(m.detailWakes, { detail, name: targetName })
        : t(m.detailWakesAgent, { detail });
  if (!isEditableRoutine(routine)) {
    return (
      <li>
        <SettingsRow icon={<Icon icon={Clock01Icon} size={16} />}>
          <SettingsRowText
            description={description}
            muted={!routine.enabled}
            title={routine.name}
          />
          <div className="flex shrink-0 items-center gap-2">
            <RoutineDeleteButton
              client={toggle.client}
              onDeleted={() => onDeleted(routine.id)}
              onError={onDeleteError}
              routine={routine}
              tenantId={toggle.tenantId}
            />
            <RoutineSwitch routine={routine} {...toggle} />
          </div>
        </SettingsRow>
      </li>
    );
  }
  return (
    <li className="group transition-colors duration-150 hover:bg-muted/40">
      <SettingsRow icon={<Icon icon={Clock01Icon} size={16} />}>
        <button
          className="-my-1 flex min-w-0 flex-1 rounded-md py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpen}
          type="button"
        >
          <SettingsRowText
            description={description}
            muted={!routine.enabled}
            title={routine.name}
          />
        </button>
        {laterAt ? (
          <LaterTodayButton laterAt={laterAt} routine={routine} {...toggle} />
        ) : null}
        <RoutineSwitch routine={routine} {...toggle} />
      </SettingsRow>
    </li>
  );
}

function LaterTodayButton({
  client,
  laterAt,
  routine,
  tenantId,
}: Omit<ToggleProps, "onToggleError" | "onToggled"> & {
  laterAt: Date;
  routine: TeamHubScheduledRoutine;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState(false);
  const hold = useMutation({
    mutationFn: () =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: routine.id } },
          body: {
            expected_revision: routine.revision,
            cadence: {
              kind: "once",
              timezone: routine.cadence.timezone,
              run_at: laterAt.toISOString(),
            },
          },
        }),
      ),
    onSuccess: async () => {
      setFailed(false);
      await queryClient.invalidateQueries({
        queryKey: roomRoutinesQueryKey(tenantId, routine.room_id),
      });
    },
    onError: () => setFailed(true),
  });
  return (
    <span className="flex shrink-0 flex-col items-end gap-1">
      <button
        className="rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        disabled={hold.isPending}
        onClick={() => hold.mutate()}
        type="button"
      >
        {hold.isPending ? t(m.holdingReminder) : t(m.laterToday)}
      </button>
      {failed ? (
        <span className="text-xs text-destructive" role="alert">
          {t(m.couldNotHoldReminder)}
        </span>
      ) : null}
    </span>
  );
}

function RoutineDeleteButton({
  client,
  onDeleted,
  onError,
  routine,
  tenantId,
}: {
  client: TeamHubClient;
  onDeleted: () => void;
  onError: (message: string | null) => void;
  routine: TeamHubScheduledRoutine;
  tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [armed, setArmed] = useState(false);
  const remove = useMutation({
    mutationFn: () => deleteRoomRoutine(client, routine),
    onMutate: () => onError(null),
    onSuccess: async () => {
      setArmed(false);
      onDeleted();
      await queryClient.invalidateQueries({
        queryKey: roomRoutinesQueryKey(tenantId, routine.room_id),
      });
    },
    onError: (cause) => {
      setArmed(false);
      onError(cause instanceof Error ? cause.message : t(m.deleteFailed));
    },
  });
  if (armed) {
    return (
      <div
        aria-label={t(m.confirmRoutineDeletion)}
        className="flex shrink-0 items-center gap-1.5"
        role="group"
      >
        <span className="text-xs font-medium text-foreground">
          {t(m.deleteQuestion)}
        </span>
        <Button
          aria-label={t(m.confirmDeleteRoutine)}
          data-voice-risk="never"
          disabled={remove.isPending}
          loading={remove.isPending}
          onClick={() => remove.mutate()}
          size="compact"
          tone="danger"
          type="button"
        >
          {remove.isPending ? t(m.deleting) : t(m.confirmDelete)}
        </Button>
        <Button
          disabled={remove.isPending}
          onClick={() => setArmed(false)}
          size="compact"
          tone="ghost"
          type="button"
        >
          {t(commonMessages.cancel)}
        </Button>
      </div>
    );
  }
  return (
    <button
      data-voice-risk="never"
      aria-label={t(m.deleteRoutine)}
      className="flex size-8 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
      disabled={remove.isPending}
      onClick={() => {
        onError(null);
        setArmed(true);
      }}
      title={t(m.deleteRoutine)}
      type="button"
    >
      <Icon icon={Delete02Icon} size={14} />
    </button>
  );
}

function ListenerRow({
  routine,
  ...toggle
}: ToggleProps & { routine: TeamHubRoutine }) {
  const t = useT();
  const app = connectedAppDisplayName(routine.listener?.app);
  return (
    <li>
      <SettingsRow
        icon={
          <span
            className={`size-2 rounded-full ${routine.enabled ? "bg-[var(--app-status-success-text)]" : "bg-input"}`}
          />
        }
      >
        <SettingsRowText
          description={routine.name}
          muted={!routine.enabled}
          title={t(routine.enabled ? m.watchingApp : m.notWatchingApp, { app })}
        />
        <RoutineSwitch routine={routine} {...toggle} />
      </SettingsRow>
    </li>
  );
}

function RoutineSwitch({
  client,
  onToggleError,
  onToggled,
  routine,
  tenantId,
}: ToggleProps & { routine: TeamHubRoutine }) {
  const t = useT();
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: (enabled: boolean) =>
      teamHubData(
        client.api.PATCH("/v0/routines/{routineId}", {
          params: { path: { routineId: routine.id } },
          body: {
            expected_revision: routine.revision,
            enabled,
          },
        }),
      ),
    onMutate: () => onToggleError(null),
    onSuccess: async (saved) => {
      onToggled(saved);
      await queryClient.invalidateQueries({
        queryKey: roomRoutinesQueryKey(tenantId, routine.room_id),
      });
    },
    onError: (cause) =>
      onToggleError(
        cause instanceof Error && cause.message
          ? cause.message
          : t(m.updateFailed),
      ),
  });
  return (
    <button
      aria-checked={routine.enabled}
      aria-label={t(routine.enabled ? m.pauseRoutine : m.enableRoutine)}
      className={`relative h-4 w-7 shrink-0 rounded-full shadow-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${routine.enabled ? "bg-primary" : "bg-input"}`}
      disabled={toggle.isPending}
      onClick={() => toggle.mutate(!routine.enabled)}
      role="switch"
      type="button"
    >
      <span
        className={`absolute left-0 top-0.5 size-3 rounded-full bg-card shadow-sm transition-transform duration-150 ${routine.enabled ? "translate-x-3.5" : "translate-x-0.5"}`}
      />
    </button>
  );
}

function UndoToast({
  failed,
  onUndo,
  pending,
  routine,
  secondsLeft,
}: {
  failed: boolean;
  onUndo: () => void;
  pending: boolean;
  routine: TeamHubRoutine;
  secondsLeft: number;
}) {
  const t = useT();
  return (
    <div
      className="town-toast-enter flex items-center gap-3 rounded-xl bg-popover px-4 py-2.5 text-sm text-foreground shadow-lg"
      role="status"
    >
      <span className="min-w-0 flex-1 truncate">
        {failed
          ? t(m.undoFailed)
          : t(routine.enabled ? m.enabledRoutine : m.pausedRoutine, {
              name: routine.name,
            })}
      </span>
      {failed ? null : (
        <>
          <span
            aria-hidden="true"
            className="relative grid size-5 shrink-0 place-items-center text-[10px] font-medium tabular-nums text-muted-foreground"
          >
            <svg className="absolute inset-0 -rotate-90" viewBox="0 0 20 20">
              <circle
                className="stroke-border"
                cx="10"
                cy="10"
                fill="none"
                r="8.5"
                strokeWidth="2"
              />
              <circle
                className="town-countdown-ring stroke-foreground"
                cx="10"
                cy="10"
                fill="none"
                key={`${routine.id}:${routine.revision}`}
                pathLength={100}
                r="8.5"
                strokeLinecap="round"
                strokeWidth="2"
              />
            </svg>
            {secondsLeft}
          </span>
          <button
            className="shrink-0 rounded-md px-1.5 py-0.5 font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            disabled={pending}
            onClick={onUndo}
            type="button"
          >
            {t(m.undo)}
          </button>
        </>
      )}
    </div>
  );
}
