import {
  Activity01Icon,
  AlarmClockIcon,
  AlertCircleIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { ActorAvatar } from "../members/actor-avatar";
import { RoomAvatar } from "../members/room-avatar";
import { spokenRoomFace } from "../members/room-spoken-face";
import { requestPocketNoteClose } from "../pocket-notes/pocket-note-hold";
import { useWorkingClock, workingDuration } from "../working-duration";
import {
  InboxDecisionCardRow,
  InboxHerdrTerminalRow,
  InboxWaitingWorkItemRow,
} from "./action-center-items";
import { actionCenterMessages as m } from "./action-center.messages";
import { type SnoozePresetId, useNeedsYouInbox } from "./use-needs-you-inbox";

export type ActionCenterTab = "needs-you" | "waiting" | "running" | "snoozed";

export interface ActionCenterDrawerProps {
  currentActorId?: string;
  failedRoomIds: readonly string[];
  initialTab?: ActionCenterTab;
  onClose: () => void;
  onNavigate?: () => void;
  rooms: readonly TeamHubRoomListItem[];
  runningRoomIds: readonly string[];
  tenantId: string;
}

/**
 * Global orchestration inbox drawer aggregating pending decisions, blocked
 * herdr-core terminals, waiting Work Items, snoozed items, active Agent runs,
 * and Rooms needing attention across the current workspace.
 */
export function ActionCenterDrawer({
  currentActorId,
  failedRoomIds,
  initialTab = "needs-you",
  onClose,
  onNavigate,
  rooms,
  runningRoomIds,
  tenantId,
}: ActionCenterDrawerProps) {
  const t = useT();
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [activeTab, setActiveTab] = useState<ActionCenterTab>(initialTab);
  const [actionError, setActionError] = useState<string | null>(null);
  const workingClock = useWorkingClock(runningRoomIds);
  const inbox = useNeedsYouInbox(tenantId, true);

  useEffect(() => {
    requestPocketNoteClose();
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const { activeRooms, attentionRooms } = useMemo(() => {
    const runningSet = new Set(runningRoomIds);
    const failedSet = new Set(failedRoomIds);
    const topLevelRooms = rooms.filter((room) => room.kind !== "thread");

    const active = topLevelRooms.filter((room) => runningSet.has(room.id));
    const attention = topLevelRooms
      .filter((room) => failedSet.has(room.id) || room.unread_mention_count > 0)
      .map((room) => ({
        failed: failedSet.has(room.id),
        mentions: room.unread_mention_count,
        room,
      }))
      .sort((left, right) => {
        if (left.failed !== right.failed) return left.failed ? -1 : 1;
        if (left.mentions !== right.mentions) {
          return right.mentions - left.mentions;
        }
        return (
          Date.parse(
            right.room.latest_message?.created_at ?? right.room.updated_at,
          ) -
          Date.parse(
            left.room.latest_message?.created_at ?? left.room.updated_at,
          )
        );
      });

    return { activeRooms: active, attentionRooms: attention };
  }, [failedRoomIds, rooms, runningRoomIds]);

  const {
    activeDecisions,
    activeTerminals,
    activeWaitingItems,
    snoozedDecisions,
    snoozedTerminals,
    snoozedWaitingItems,
  } = useMemo(
    () => ({
      activeDecisions: inbox.data.decisions.filter((item) => !item.snoozed),
      activeTerminals: inbox.data.herdr_terminals.filter(
        (item) => !item.snoozed,
      ),
      activeWaitingItems: inbox.data.waiting_work_items.filter(
        (item) => !item.snoozed,
      ),
      snoozedDecisions: inbox.data.decisions.filter((item) => item.snoozed),
      snoozedTerminals: inbox.data.herdr_terminals.filter(
        (item) => item.snoozed,
      ),
      snoozedWaitingItems: inbox.data.waiting_work_items.filter(
        (item) => item.snoozed,
      ),
    }),
    [inbox.data],
  );

  const needsYouCount =
    activeDecisions.length + activeTerminals.length + attentionRooms.length;
  const waitingCount = activeWaitingItems.length;
  const runningCount = activeRooms.length;
  const snoozedCount =
    snoozedDecisions.length +
    snoozedWaitingItems.length +
    snoozedTerminals.length;

  const isCompletelyEmpty =
    needsYouCount === 0 &&
    waitingCount === 0 &&
    runningCount === 0 &&
    snoozedCount === 0;

  const handleRoomJump = () => {
    onClose();
    onNavigate?.();
  };

  const runInboxAction = async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
    } catch {
      setActionError(t(m.actionFailed));
    }
  };

  const handleSnooze =
    (itemKind: "decision" | "work_item" | "herdr_terminal", itemId: string) =>
    async (preset: SnoozePresetId) => {
      await runInboxAction(() => inbox.snoozeItem(itemKind, itemId, preset));
    };

  const handleUnsnooze =
    (itemKind: "decision" | "work_item" | "herdr_terminal", itemId: string) =>
    async () => {
      await runInboxAction(() => inbox.unsnoozeItem(itemKind, itemId));
    };

  const tabs: ReadonlyArray<{
    count: number;
    id: ActionCenterTab;
    label: string;
  }> = [
    { count: needsYouCount, id: "needs-you", label: t(m.tabNeedsYou) },
    { count: waitingCount, id: "waiting", label: t(m.tabWaiting) },
    { count: runningCount, id: "running", label: t(m.tabRunning) },
    { count: snoozedCount, id: "snoozed", label: t(m.tabSnoozed) },
  ];

  const activeRunsSection =
    activeRooms.length > 0 ? (
      <section aria-label={t(m.activeRunsTitle)}>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-app-info motion-safe:animate-pulse"
            />
            {t(m.activeRunsTitle)}
          </h3>
          <span className="text-2xs font-medium text-app-subtle tabular-nums">
            {activeRooms.length}
          </span>
        </div>
        <ul className="space-y-2">
          {activeRooms.map((room) => {
            const name = roomDisplayName(room);
            const duration = workingDuration(
              workingClock.since[room.id],
              workingClock.now,
            );
            const preview = room.latest_message
              ? markdownPlainText(room.latest_message.raw_message)
              : t(m.noLatestMessage);
            return (
              <li
                className="rounded-xl border border-border bg-app-surface-soft/50 p-2.5 transition-colors hover:border-border-hover"
                key={room.id}
              >
                <div className="flex items-start gap-2.5">
                  <DrawerRoomAvatar room={room} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {name}
                      </span>
                      <StatusPill tone="info">
                        {duration
                          ? t(m.workingFor, {
                              duration: duration.short,
                            })
                          : t(m.workingNow)}
                      </StatusPill>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {preview}
                    </p>
                  </div>
                  <Link
                    aria-label={t(m.openRoomAria, { name })}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={handleRoomJump}
                    to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.id)}/chat`}
                  >
                    <span>{t(m.openRoom)}</span>
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </Link>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    ) : null;

  const drawer = (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      data-testid="action-center-backdrop"
    >
      <div
        aria-hidden="true"
        className="fixed inset-0 bg-foreground/20 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <section
        aria-labelledby={titleId}
        aria-modal="true"
        className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-border bg-card shadow-xl"
        data-testid="action-center-drawer"
        role="dialog"
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Icon
                className="shrink-0 text-app-ink"
                icon={Activity01Icon}
                size={16}
              />
              <h2
                className="truncate text-sm font-semibold text-foreground"
                id={titleId}
              >
                {t(m.title)}
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-app-muted">
              {isCompletelyEmpty
                ? t(m.subtitle)
                : inbox.isAvailable
                  ? t(m.inboxSummaryCounts, {
                      needsYou: needsYouCount,
                      running: runningCount,
                      waiting: waitingCount,
                    })
                  : t(m.summaryCounts, {
                      attention: attentionRooms.length,
                      running: runningCount,
                    })}
            </p>
          </div>
          <button
            aria-label={t(m.closeDrawer)}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-voice-close
            onClick={onClose}
            ref={closeButtonRef}
            title={t(m.closeDrawer)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={16} />
          </button>
        </header>

        <div
          aria-label={t(m.tabsLabel)}
          className="flex items-center gap-1 border-b border-border bg-app-surface-soft/40 px-3 py-2"
          role="tablist"
        >
          {tabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                aria-selected={selected}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selected
                    ? "bg-card text-foreground shadow-xs ring-1 ring-border"
                    : "text-app-muted hover:bg-app-hover hover:text-foreground"
                }`}
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                role="tab"
                type="button"
              >
                <span>{tab.label}</span>
                {tab.count > 0 ? (
                  <span
                    className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums ${
                      tab.id === "needs-you" && selected
                        ? "bg-(--app-unread) text-(--app-unread-foreground)"
                        : "bg-app-surface-soft text-app-muted"
                    }`}
                  >
                    {tab.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {inbox.error || actionError ? (
            <div
              className="mb-3 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {actionError ?? t(m.loadFailed)}
            </div>
          ) : null}

          {activeTab === "needs-you" ? (
            needsYouCount === 0 && runningCount === 0 ? (
              <CalmEmptyState
                description={t(m.emptyDescription)}
                title={t(m.emptyTitle)}
              />
            ) : (
              <div className="space-y-5">
                {activeDecisions.length > 0 ? (
                  <section aria-label={t(m.decisionsTitle)}>
                    <SectionHeading
                      count={activeDecisions.length}
                      icon={
                        <Icon
                          className="text-app-warning"
                          icon={AlertCircleIcon}
                          size={13}
                        />
                      }
                      title={t(m.decisionsTitle)}
                    />
                    <ul className="space-y-3">
                      {activeDecisions.map((item) => (
                        <InboxDecisionCardRow
                          currentActorId={currentActorId}
                          item={item}
                          key={item.decision_id}
                          onNavigate={handleRoomJump}
                          onSnooze={
                            inbox.isAvailable
                              ? handleSnooze("decision", item.decision_id)
                              : undefined
                          }
                          pending={inbox.pendingKeys.has(
                            `snooze:decision:${item.decision_id}`,
                          )}
                          tenantId={tenantId}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {activeTerminals.length > 0 ? (
                  <section aria-label={t(m.blockedTerminalsTitle)}>
                    <SectionHeading
                      count={activeTerminals.length}
                      icon={
                        <Icon
                          className="text-app-warning"
                          icon={ComputerTerminal01Icon}
                          size={13}
                        />
                      }
                      title={t(m.blockedTerminalsTitle)}
                    />
                    <ul className="space-y-2.5">
                      {activeTerminals.map((item) => (
                        <InboxHerdrTerminalRow
                          item={item}
                          key={item.id}
                          onNavigate={handleRoomJump}
                          onReply={(text) =>
                            inbox.sendTerminalReply({
                              address: item.address,
                              computerId: item.computer_id,
                              text,
                              turn: item.turn,
                            })
                          }
                          onSnooze={
                            inbox.isAvailable
                              ? handleSnooze("herdr_terminal", item.id)
                              : undefined
                          }
                          pending={
                            inbox.pendingKeys.has(`terminal:${item.id}`) ||
                            inbox.pendingKeys.has(
                              `snooze:herdr_terminal:${item.id}`,
                            )
                          }
                          tenantId={tenantId}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {activeRunsSection}

                {attentionRooms.length > 0 ? (
                  <section aria-label={t(m.needsAttentionTitle)}>
                    <SectionHeading
                      count={attentionRooms.length}
                      icon={
                        <Icon
                          className="text-app-danger"
                          icon={AlertCircleIcon}
                          size={13}
                        />
                      }
                      title={t(m.needsAttentionTitle)}
                    />
                    <ul className="space-y-2">
                      {attentionRooms.map(({ failed, mentions, room }) => {
                        const name = roomDisplayName(room);
                        const preview = room.latest_message
                          ? markdownPlainText(room.latest_message.raw_message)
                          : t(m.noLatestMessage);
                        return (
                          <li
                            className="rounded-xl border border-border bg-card p-2.5 transition-colors hover:border-border-hover"
                            key={room.id}
                          >
                            <div className="flex items-start gap-2.5">
                              <DrawerRoomAvatar room={room} />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-sm font-medium text-foreground">
                                    {name}
                                  </span>
                                  {failed ? (
                                    <StatusPill tone="danger">
                                      {t(m.runFailed)}
                                    </StatusPill>
                                  ) : null}
                                  {mentions > 0 ? (
                                    <StatusPill tone="warning">
                                      {t(m.unreadMentions, { count: mentions })}
                                    </StatusPill>
                                  ) : null}
                                </div>
                                <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                  {preview}
                                </p>
                              </div>
                              <Link
                                aria-label={t(m.openRoomAria, { name })}
                                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={handleRoomJump}
                                to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.id)}/chat`}
                              >
                                <span>{t(m.openRoom)}</span>
                                <Icon icon={ArrowRight01Icon} size={12} />
                              </Link>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ) : null}
              </div>
            )
          ) : null}

          {activeTab === "waiting" ? (
            activeWaitingItems.length === 0 ? (
              <CalmEmptyState
                description={t(m.emptyWaitingDescription)}
                title={t(m.emptyWaitingTitle)}
              />
            ) : (
              <section aria-label={t(m.waitingWorkItemsTitle)}>
                <SectionHeading
                  count={activeWaitingItems.length}
                  icon={
                    <Icon
                      className="text-app-info"
                      icon={Clock01Icon}
                      size={13}
                    />
                  }
                  title={t(m.waitingWorkItemsTitle)}
                />
                <ul className="space-y-2.5">
                  {activeWaitingItems.map((entry) => (
                    <InboxWaitingWorkItemRow
                      entry={entry}
                      key={entry.work_item.id}
                      onNavigate={handleRoomJump}
                      onResume={
                        inbox.isAvailable
                          ? () =>
                              runInboxAction(() =>
                                inbox.resumeWorkItem(
                                  entry.work_item.id,
                                  entry.work_item.version,
                                ),
                              )
                          : undefined
                      }
                      onSnooze={
                        inbox.isAvailable
                          ? handleSnooze("work_item", entry.work_item.id)
                          : undefined
                      }
                      pending={
                        inbox.pendingKeys.has(`resume:${entry.work_item.id}`) ||
                        inbox.pendingKeys.has(
                          `snooze:work_item:${entry.work_item.id}`,
                        )
                      }
                      tenantId={tenantId}
                    />
                  ))}
                </ul>
              </section>
            )
          ) : null}

          {activeTab === "running"
            ? (activeRunsSection ?? (
                <CalmEmptyState
                  description={t(m.emptyRunningDescription)}
                  title={t(m.emptyRunningTitle)}
                />
              ))
            : null}

          {activeTab === "snoozed" ? (
            snoozedCount === 0 ? (
              <CalmEmptyState
                description={t(m.emptySnoozedDescription)}
                title={t(m.emptySnoozedTitle)}
              />
            ) : (
              <section aria-label={t(m.snoozedItemsTitle)}>
                <SectionHeading
                  count={snoozedCount}
                  icon={
                    <Icon
                      className="text-app-muted"
                      icon={AlarmClockIcon}
                      size={13}
                    />
                  }
                  title={t(m.snoozedItemsTitle)}
                />
                <ul className="space-y-2.5">
                  {snoozedDecisions.map((item) => (
                    <InboxDecisionCardRow
                      currentActorId={currentActorId}
                      item={item}
                      key={item.decision_id}
                      onNavigate={handleRoomJump}
                      onUnsnooze={handleUnsnooze("decision", item.decision_id)}
                      pending={inbox.pendingKeys.has(
                        `unsnooze:decision:${item.decision_id}`,
                      )}
                      tenantId={tenantId}
                    />
                  ))}
                  {snoozedTerminals.map((item) => (
                    <InboxHerdrTerminalRow
                      item={item}
                      key={item.id}
                      onNavigate={handleRoomJump}
                      onReply={(text) =>
                        inbox.sendTerminalReply({
                          address: item.address,
                          computerId: item.computer_id,
                          text,
                          turn: item.turn,
                        })
                      }
                      onUnsnooze={handleUnsnooze("herdr_terminal", item.id)}
                      pending={inbox.pendingKeys.has(
                        `unsnooze:herdr_terminal:${item.id}`,
                      )}
                      tenantId={tenantId}
                    />
                  ))}
                  {snoozedWaitingItems.map((entry) => (
                    <InboxWaitingWorkItemRow
                      entry={entry}
                      key={entry.work_item.id}
                      onNavigate={handleRoomJump}
                      onUnsnooze={handleUnsnooze(
                        "work_item",
                        entry.work_item.id,
                      )}
                      pending={inbox.pendingKeys.has(
                        `unsnooze:work_item:${entry.work_item.id}`,
                      )}
                      tenantId={tenantId}
                    />
                  ))}
                </ul>
              </section>
            )
          ) : null}
        </div>
      </section>
    </div>
  );

  return createPortal(drawer, document.body);
}

function SectionHeading({
  count,
  icon,
  title,
}: {
  count: number;
  icon: React.ReactNode;
  title: string;
}) {
  return (
    <div className="mb-2 flex items-center justify-between">
      <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {icon}
        {title}
      </h3>
      <span className="text-2xs font-medium text-app-subtle tabular-nums">
        {count}
      </span>
    </div>
  );
}

function CalmEmptyState({
  description,
  title,
}: {
  description: string;
  title: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-app-border bg-app-surface-soft/40 px-5 py-10 text-center">
      <span className="flex size-9 items-center justify-center rounded-full bg-app-status-success-surface text-app-status-success-text">
        <Icon icon={Tick02Icon} size={18} />
      </span>
      <p className="mt-3 text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1 max-w-xs text-xs leading-5 text-app-muted">
        {description}
      </p>
    </div>
  );
}

function DrawerRoomAvatar({ room }: { room: TeamHubRoomListItem }) {
  if (room.kind === "direct" && room.direct_peer) {
    return (
      <ActorAvatar
        actorId={room.direct_peer.id}
        kind={room.direct_peer.kind}
        name={room.direct_peer.display_name}
        size="nav"
      />
    );
  }
  return (
    <RoomAvatar
      members={spokenRoomFace(
        room.member_preview ?? [],
        room.latest_message?.author,
      )}
    />
  );
}

function roomDisplayName(room: TeamHubRoomListItem): string {
  return room.kind === "direct" && room.direct_peer
    ? room.direct_peer.display_name
    : room.name;
}
