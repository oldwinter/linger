import {
  AlarmClockIcon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  BellOffIcon,
  Clock01Icon,
  ComputerTerminal01Icon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useMemo, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouWorkItemEntry,
  TeamHubRoomListItem,
  TeamHubWorkItemExternalLink,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { DecisionCard } from "../cards/decision-card";
import { createRoomCardDecisionController } from "../cards/room-card-decision-controller";
import type { RoomCardDecision } from "../cards/room-message-card-contract";
import { actionCenterMessages as m } from "./action-center.messages";
import {
  needsYouInboxQueryKey,
  type SnoozePresetId,
} from "./use-needs-you-inbox";

const SNOOZE_PRESETS: readonly SnoozePresetId[] = [
  "1h",
  "later_today",
  "tomorrow",
];

function snoozePresetLabel(
  preset: SnoozePresetId,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (preset) {
    case "1h":
      return t(m.snooze1h);
    case "later_today":
      return t(m.snoozeLaterToday);
    case "tomorrow":
      return t(m.snoozeTomorrow);
  }
}

export function SnoozePresetBar({
  disabled,
  onSnooze,
}: {
  disabled?: boolean;
  onSnooze: (preset: SnoozePresetId) => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  if (!open) {
    return (
      <button
        className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-card px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground disabled:opacity-50"
        disabled={disabled}
        onClick={() => setOpen(true)}
        type="button"
      >
        <Icon icon={AlarmClockIcon} size={12} />
        <span>{t(m.snooze)}</span>
      </button>
    );
  }

  return (
    <div
      aria-label={t(m.snooze)}
      className="flex flex-wrap items-center gap-1"
      role="group"
    >
      {SNOOZE_PRESETS.map((preset) => {
        const label = snoozePresetLabel(preset, t);
        return (
          <button
            aria-label={t(m.snoozeFor, { preset: label })}
            className="inline-flex h-7 items-center rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
            data-voice-risk="confirm"
            disabled={disabled}
            key={preset}
            onClick={() => {
              setOpen(false);
              void onSnooze(preset);
            }}
            type="button"
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

export function ExternalLinkChips({
  links,
}: {
  links?: readonly TeamHubWorkItemExternalLink[];
}) {
  const { t } = useTranslation();
  if (!links?.length) return null;

  const kindLabel = (kind: TeamHubWorkItemExternalLink["kind"]) => {
    switch (kind) {
      case "pr":
        return t(m.linkKindPr);
      case "issue":
        return t(m.linkKindIssue);
      case "worktree":
        return t(m.linkKindWorktree);
      case "herdr_terminal":
        return t(m.linkKindTerminal);
      case "url":
        return t(m.linkKindUrl);
    }
  };

  return (
    <ul className="mt-2 flex flex-wrap gap-1.5">
      {links.map((link, index) => {
        const key = `${link.kind}:${link.ref ?? link.url ?? link.label}:${index}`;
        const safeUrl =
          link.url && /^https?:\/\//i.test(link.url) ? link.url : undefined;
        const content = (
          <>
            <span className="font-semibold uppercase text-app-subtle">
              {kindLabel(link.kind)}
            </span>
            <span className="truncate font-medium text-foreground">
              {link.label}
            </span>
            {link.status ? (
              <span className="rounded bg-app-surface-soft px-1 py-0.5 text-[10px] text-app-muted">
                {link.status}
              </span>
            ) : null}
            {safeUrl ? (
              <Icon
                className="shrink-0 text-app-muted"
                icon={ArrowUpRight01Icon}
                size={11}
              />
            ) : null}
          </>
        );
        return (
          <li className="max-w-full" key={key}>
            {safeUrl ? (
              <a
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-2xs transition-colors hover:border-border-hover hover:bg-app-hover"
                href={safeUrl}
                rel="noopener noreferrer"
                target="_blank"
                title={link.summary ?? link.ref ?? link.label}
              >
                {content}
              </a>
            ) : (
              <span
                className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-2xs"
                title={link.summary ?? link.ref ?? link.label}
              >
                {content}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function InboxDecisionCardRow({
  currentActorId,
  item,
  onNavigate,
  onSnooze,
  onUnsnooze,
  pending,
  roomsById,
  tenantId,
}: {
  currentActorId?: string;
  item: TeamHubNeedsYouDecisionItem;
  onNavigate: () => void;
  onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  onUnsnooze?: () => Promise<void>;
  pending?: boolean;
  roomsById?: ReadonlyMap<string, TeamHubRoomListItem>;
  tenantId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);

  const controller = useMemo(() => {
    if (!runtime) return null;
    return createRoomCardDecisionController({
      client: runtime.client,
      onResolved: async () => {
        if (!queryClient) return;
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: needsYouInboxQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "rooms"],
          }),
          queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "work-items"],
          }),
        ]);
      },
      roomId: item.room_id,
      tenantId,
    });
  }, [item.room_id, queryClient, runtime, tenantId]);

  const handleDecision = async (action: RoomCardDecision) => {
    if (!controller) return;
    await controller.decide(action);
  };

  const targetRoom = roomsById?.get(item.room_id);
  const roomMessageHref =
    targetRoom?.kind === "thread" &&
    targetRoom.parent_room_id &&
    targetRoom.root_message_id
      ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(targetRoom.parent_room_id)}/chat?thread=${encodeURIComponent(targetRoom.root_message_id)}&message=${encodeURIComponent(item.message_id)}`
      : `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.room_id)}/chat?message=${encodeURIComponent(item.message_id)}`;

  return (
    <li className="rounded-xl border border-border bg-card p-3 transition-colors hover:border-border-hover">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-semibold text-foreground">
            {item.room_name}
          </span>
          {item.snoozed && item.snoozed_until ? (
            <StatusPill tone="neutral">
              {t(m.snoozedUntil, {
                time: formatDateTime(item.snoozed_until, undefined, locale),
              })}
            </StatusPill>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {item.snoozed && onUnsnooze ? (
            <button
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
              disabled={pending}
              onClick={() => void onUnsnooze()}
              type="button"
            >
              <Icon icon={BellOffIcon} size={12} />
              <span>{t(m.unsnooze)}</span>
            </button>
          ) : onSnooze ? (
            <SnoozePresetBar disabled={pending} onSnooze={onSnooze} />
          ) : null}
          <Link
            aria-label={t(m.openRoomAria, { name: item.room_name })}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNavigate}
            to={roomMessageHref}
          >
            <span>{t(m.openInRoom)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        </div>
      </div>

      <DecisionCard
        card={item.card}
        currentActorId={currentActorId ?? item.card.decision_owner.id}
        messageId={item.message_id}
        onDecision={handleDecision}
        roomId={item.room_id}
        roomMemberDecisionAllowed={item.room_member_decision_allowed}
        tenantId={tenantId}
      />
    </li>
  );
}

export function InboxHerdrTerminalRow({
  item,
  onNavigate,
  onReply,
  onSnooze,
  onUnsnooze,
  pending,
  tenantId,
}: {
  item: TeamHubNeedsYouHerdrTerminalItem;
  onNavigate: () => void;
  onReply: (text: string) => Promise<void>;
  onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  onUnsnooze?: () => Promise<void>;
  pending?: boolean;
  tenantId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const [replyText, setReplyText] = useState("");
  const [replyError, setReplyError] = useState<string | null>(null);

  const displayTitle = item.title || item.name || item.app || item.address;

  const submitReply = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || pending || !item.computer_online) return;
    setReplyError(null);
    try {
      await onReply(trimmed);
      setReplyText("");
    } catch {
      setReplyError(t(m.terminalReplyFailed));
    }
  };

  return (
    <li className="rounded-xl border border-border bg-card p-3 transition-colors hover:border-border-hover">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Icon
              className="shrink-0 text-app-warning"
              icon={ComputerTerminal01Icon}
              size={14}
            />
            <span className="truncate text-sm font-medium text-foreground">
              {displayTitle}
            </span>
            <StatusPill tone={item.computer_online ? "success" : "neutral"}>
              {item.computer_online
                ? t(m.terminalOnline)
                : t(m.terminalOffline)}
            </StatusPill>
            {item.block_kind ? (
              <StatusPill tone="warning">{item.block_kind}</StatusPill>
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-xs text-app-muted">
            {item.computer_name}
            {item.cwd ? ` · ${item.cwd}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {item.snoozed && onUnsnooze ? (
            <button
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
              disabled={pending}
              onClick={() => void onUnsnooze()}
              type="button"
            >
              <Icon icon={BellOffIcon} size={12} />
              <span>{t(m.unsnooze)}</span>
            </button>
          ) : onSnooze ? (
            <SnoozePresetBar disabled={pending} onSnooze={onSnooze} />
          ) : null}
          {item.room_id ? (
            <Link
              aria-label={t(m.openRoomAria, {
                name: item.room_name ?? item.room_id,
              })}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-app-hover"
              onClick={onNavigate}
              to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.room_id)}/chat`}
            >
              <span>{t(m.openRoom)}</span>
              <Icon icon={ArrowRight01Icon} size={12} />
            </Link>
          ) : null}
        </div>
      </div>

      {item.block_reason ? (
        <p className="mt-2 text-xs leading-5 text-foreground">
          {item.block_reason}
        </p>
      ) : null}

      {item.tail ? (
        <pre className="mt-2 max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-app-surface-soft p-2 font-mono text-2xs leading-4 text-app-body">
          {item.tail}
        </pre>
      ) : null}

      {item.snoozed && item.snoozed_until ? (
        <p className="mt-2 text-2xs text-app-muted">
          {t(m.snoozedUntil, {
            time: formatDateTime(item.snoozed_until, undefined, locale),
          })}
        </p>
      ) : (
        <form
          className="mt-2.5 flex items-center gap-2"
          onSubmit={(event) => {
            void submitReply(event);
          }}
        >
          <input
            aria-label={t(m.terminalReplyPlaceholder)}
            className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-app-surface px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus:border-ring focus:outline-none disabled:opacity-50"
            disabled={!item.computer_online || pending}
            onChange={(event) => setReplyText(event.target.value)}
            placeholder={t(m.terminalReplyPlaceholder)}
            type="text"
            value={replyText}
          />
          <button
            className="inline-flex h-8 shrink-0 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            data-voice-risk="never"
            disabled={!item.computer_online || pending || !replyText.trim()}
            type="submit"
          >
            {t(m.terminalSendReply)}
          </button>
        </form>
      )}
      {replyError ? (
        <p className="mt-1.5 text-xs text-app-danger" role="alert">
          {replyError}
        </p>
      ) : null}
    </li>
  );
}

export function InboxWaitingWorkItemRow({
  entry,
  onNavigate,
  onResume,
  onSnooze,
  onUnsnooze,
  pending,
  tenantId,
}: {
  entry: TeamHubNeedsYouWorkItemEntry;
  onNavigate: () => void;
  onResume?: () => Promise<void>;
  onSnooze?: (preset: SnoozePresetId) => Promise<void>;
  onUnsnooze?: () => Promise<void>;
  pending?: boolean;
  tenantId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { work_item: item } = entry;
  const canResume =
    item.state === "waiting" && !item.task_execution && Boolean(onResume);

  return (
    <li className="rounded-xl border border-border bg-card p-3 transition-colors hover:border-border-hover">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-2xs font-medium text-app-muted tabular-nums">
              #{item.number}
            </span>
            <span className="truncate text-sm font-medium text-foreground">
              {item.title}
            </span>
            <StatusPill tone={entry.needs_approval ? "warning" : "info"}>
              {entry.needs_approval
                ? t(m.waitingForApprovalBadge)
                : t(m.waitingBadge)}
            </StatusPill>
          </div>
          {item.wait_reason ? (
            <p className="mt-1 text-xs leading-5 text-app-body">
              {item.wait_reason}
            </p>
          ) : null}
          {item.wake_source ? (
            <p className="mt-0.5 flex items-center gap-1 text-2xs text-app-muted">
              <Icon icon={Clock01Icon} size={11} />
              <span>{t(m.wakeSourceLabel, { source: item.wake_source })}</span>
            </p>
          ) : null}
          {entry.snoozed && item.snoozed_until ? (
            <p className="mt-1 text-2xs text-app-muted">
              {t(m.snoozedUntil, {
                time: formatDateTime(item.snoozed_until, undefined, locale),
              })}
            </p>
          ) : null}
          <ExternalLinkChips links={item.external_links} />
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {canResume ? (
            <button
              className="inline-flex h-7 items-center rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
              disabled={pending}
              onClick={() => void onResume?.()}
              type="button"
            >
              {t(m.resumeWorkItem)}
            </button>
          ) : null}
          {entry.snoozed && onUnsnooze ? (
            <button
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50"
              disabled={pending}
              onClick={() => void onUnsnooze()}
              type="button"
            >
              <Icon icon={BellOffIcon} size={12} />
              <span>{t(m.unsnooze)}</span>
            </button>
          ) : onSnooze ? (
            <SnoozePresetBar disabled={pending} onSnooze={onSnooze} />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {item.origin_room_id ? (
            <Link
              aria-label={t(m.openRoomAria, {
                name: entry.origin_room_name ?? item.origin_room_id,
              })}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground"
              onClick={onNavigate}
              to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.origin_room_id)}/chat`}
            >
              <span>{entry.origin_room_name ?? t(m.openRoom)}</span>
            </Link>
          ) : null}
          <Link
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-app-hover"
            onClick={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(item.id)}`}
          >
            <span>{t(m.openWorkItem)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        </div>
      </div>
    </li>
  );
}
