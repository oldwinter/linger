import {
  AlarmClockIcon,
  ArrowRight01Icon,
  BellOffIcon,
  Clock01Icon,
  ComputerTerminal01Icon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouWorkItemEntry,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { WorkItemSpecialistBadge } from "@/features/work-items/work-item-delegated-specialist";
import {
  ExternalLinkChips,
  formatWakeSource,
} from "@/features/work-items/work-item-external-links";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { DecisionCard } from "../cards/decision-card";
import { createRoomCardDecisionController } from "../cards/room-card-decision-controller";
import type { RoomCardDecision } from "../cards/room-message-card-contract";
import { SourceJumpLink } from "../source-jump-link";
import type { TenantRunningTask } from "../use-room-activity";
import { formatTaskElapsed } from "../working-now";
import { actionCenterMessages as m } from "./action-center.messages";
import { liveCenterLayoutMessages as lm } from "./live-center-layout.messages";
import {
  needsYouInboxQueryKey,
  type SnoozePresetId,
} from "./use-needs-you-inbox";

export { ExternalLinkChips };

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

const ROW_ACTION_HEIGHT =
  "min-h-8 [@media(pointer:coarse)]:min-h-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function humanizeToken(raw: string): string {
  const cleaned = raw
    .trim()
    .replaceAll(/[_-]+/gu, " ")
    .replaceAll(/\s+/gu, " ");
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/** Localizes structured herdr-core blocked sub-kinds (`permission`, `question`, `auth`). */
function formatTerminalBlockKind(
  blockKind: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (blockKind.trim().toLowerCase()) {
    case "permission":
      return t(m.blockKindPermission);
    case "question":
      return t(m.blockKindQuestion);
    case "auth":
      return t(m.blockKindAuth);
    default:
      return humanizeToken(blockKind);
  }
}

export function decisionSnoozeTarget(item: TeamHubNeedsYouDecisionItem) {
  const title = item.card?.title?.trim();
  const room =
    item.room_name?.trim() || item.card?.requester?.display_name?.trim();
  if (title && room && title !== room) return `${title} · ${room}`;
  return title || room || item.decision_id;
}

export function SnoozePresetBar({
  disabled,
  onSnooze,
  targetLabel,
}: {
  disabled?: boolean;
  onSnooze: (preset: SnoozePresetId) => Promise<void> | void;
  targetLabel?: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstPresetRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  const dismiss = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus;
    setOpen(false);
  }, []);

  useEffect(() => {
    if (open) {
      firstPresetRef.current?.focus();
      return;
    }
    if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(target)
      ) {
        const clickedInteractive =
          target instanceof Element &&
          Boolean(
            target.closest(
              'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
            ),
          );
        dismiss(!clickedInteractive);
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [dismiss, open]);

  if (!open) {
    return (
      <button
        aria-expanded={false}
        aria-label={
          targetLabel
            ? t(lm.rowAction, { action: t(m.snooze), target: targetLabel })
            : t(m.snooze)
        }
        className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground disabled:opacity-50`}
        data-voice-readonly=""
        disabled={disabled}
        onClick={() => setOpen(true)}
        ref={triggerRef}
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
      data-snooze-preset-open="true"
      ref={containerRef}
      role="group"
    >
      {SNOOZE_PRESETS.map((preset, index) => {
        const label = snoozePresetLabel(preset, t);
        return (
          <button
            aria-label={t(m.snoozeFor, { preset: label })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} items-center rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
            data-voice-risk="confirm"
            disabled={disabled}
            key={preset}
            onClick={() => {
              dismiss(false);
              void onSnooze(preset);
            }}
            ref={index === 0 ? firstPresetRef : undefined}
            type="button"
          >
            {label}
          </button>
        );
      })}
      <button
        className={`inline-flex ${ROW_ACTION_HEIGHT} items-center rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground disabled:opacity-50`}
        disabled={disabled}
        onClick={() => dismiss(true)}
        type="button"
      >
        {t(commonMessages.cancel)}
      </button>
    </div>
  );
}

export function InboxDecisionCardRow({
  currentActorId,
  item,
  onDecisionSubmitted,
  onNavigate,
  onSnooze,
  onUnsnooze,
  pending,
  roomsById,
  tenantId,
}: {
  currentActorId?: string;
  item: TeamHubNeedsYouDecisionItem;
  onDecisionSubmitted?: () => void;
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
    onDecisionSubmitted?.();
  };

  const targetRoom = roomsById?.get(item.room_id);
  const snoozeTarget = decisionSnoozeTarget(item);
  const roomMessageHref =
    targetRoom?.kind === "thread" &&
    targetRoom.parent_room_id &&
    targetRoom.root_message_id
      ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(targetRoom.parent_room_id)}/chat?thread=${encodeURIComponent(targetRoom.root_message_id)}&message=${encodeURIComponent(item.message_id)}`
      : `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.room_id)}/chat?message=${encodeURIComponent(item.message_id)}`;

  return (
    <li className="rounded-xl border border-border bg-card p-3.5 transition-colors hover:border-border-hover">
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
              aria-label={t(lm.rowAction, {
                action: t(m.unsnooze),
                target: snoozeTarget,
              })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
              disabled={pending}
              onClick={() => void onUnsnooze()}
              type="button"
            >
              <Icon icon={BellOffIcon} size={12} />
              <span>{t(m.unsnooze)}</span>
            </button>
          ) : onSnooze ? (
            <SnoozePresetBar
              disabled={pending}
              onSnooze={onSnooze}
              targetLabel={snoozeTarget}
            />
          ) : null}
          <SourceJumpLink
            aria-label={t(m.openRoomAria, { name: item.room_name })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover`}
            onNavigate={onNavigate}
            to={roomMessageHref}
          >
            <span>{t(m.openInRoom)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </SourceJumpLink>
        </div>
      </div>

      {item.card ? (
        <DecisionCard
          card={item.card}
          currentActorId={currentActorId ?? item.card.decision_owner?.id ?? ""}
          messageId={item.message_id}
          onDecision={handleDecision}
          roomId={item.room_id}
          roomMemberDecisionAllowed={item.room_member_decision_allowed}
          tenantId={tenantId}
        />
      ) : null}
    </li>
  );
}

export function InboxHerdrTerminalRow({
  item,
  onNavigate,
  onOpenRoomTerminals,
  onOpenTerminal,
  onReply,
  onSnooze,
  onUnsnooze,
  pending,
  tenantId,
}: {
  item: TeamHubNeedsYouHerdrTerminalItem;
  onNavigate: () => void;
  onOpenRoomTerminals?: () => void;
  onOpenTerminal?: () => void;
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
  const snoozeTarget =
    displayTitle?.trim() || item.computer_name?.trim() || item.id;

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
    <li className="rounded-xl border border-border bg-card p-3.5 transition-colors hover:border-border-hover">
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
              <StatusPill tone="warning">
                {formatTerminalBlockKind(item.block_kind, t)}
              </StatusPill>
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
              aria-label={t(lm.rowAction, {
                action: t(m.unsnooze),
                target: snoozeTarget,
              })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
              disabled={pending}
              onClick={() => void onUnsnooze()}
              type="button"
            >
              <Icon icon={BellOffIcon} size={12} />
              <span>{t(m.unsnooze)}</span>
            </button>
          ) : onSnooze ? (
            <SnoozePresetBar
              disabled={pending}
              onSnooze={onSnooze}
              targetLabel={snoozeTarget}
            />
          ) : null}
          {onOpenTerminal ? (
            <button
              aria-label={t(m.openTerminalAria, { name: displayTitle })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
              disabled={pending}
              onClick={onOpenTerminal}
              type="button"
            >
              <Icon icon={ComputerTerminal01Icon} size={12} />
              <span>{t(m.openTerminal)}</span>
            </button>
          ) : null}
          {item.room_id ? (
            <SourceJumpLink
              aria-label={t(m.openRoomAria, {
                name: item.room_name ?? item.room_id,
              })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover`}
              onNavigate={() => {
                onOpenRoomTerminals?.();
                onNavigate();
              }}
              to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.room_id)}/chat?panel=terminals`}
            >
              <span>{onOpenTerminal ? t(m.openRoom) : t(m.openTerminal)}</span>
              <Icon icon={ArrowRight01Icon} size={12} />
            </SourceJumpLink>
          ) : (
            <SourceJumpLink
              aria-label={t(m.openComputerAria, { name: item.computer_name })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover`}
              onNavigate={onNavigate}
              to={`/t/${encodeURIComponent(tenantId)}/settings/computers?computer=${encodeURIComponent(item.computer_id)}&terminals=open`}
            >
              <span>
                {onOpenTerminal ? t(m.openComputer) : t(m.openTerminal)}
              </span>
              <Icon icon={ArrowRight01Icon} size={12} />
            </SourceJumpLink>
          )}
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
            className="min-h-8 min-w-0 flex-1 rounded-lg border border-border bg-app-surface px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus:border-ring focus:outline-none disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
            disabled={!item.computer_online || pending}
            onChange={(event) => setReplyText(event.target.value)}
            placeholder={t(m.terminalReplyPlaceholder)}
            type="text"
            value={replyText}
          />
          <button
            className="inline-flex min-h-8 shrink-0 items-center rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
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
  const title = item.title?.trim();
  const snoozeTarget = title ? `#${item.number} · ${title}` : `#${item.number}`;
  const canResume =
    item.state === "waiting" && !item.task_execution && Boolean(onResume);

  return (
    <li className="rounded-xl border border-border bg-card p-3.5 transition-colors hover:border-border-hover">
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
            <WorkItemSpecialistBadge item={item} />
          </div>
          {item.wait_reason ? (
            <p className="mt-1 text-xs leading-5 text-app-body">
              {item.wait_reason}
            </p>
          ) : null}
          {item.wake_source ? (
            <p className="mt-0.5 flex items-center gap-1 text-2xs text-app-muted">
              <Icon icon={Clock01Icon} size={11} />
              <span>
                {t(m.wakeSourceLabel, {
                  source: formatWakeSource(item.wake_source, t),
                })}
              </span>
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
              className={`inline-flex ${ROW_ACTION_HEIGHT} items-center rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
              disabled={pending}
              onClick={() => void onResume?.()}
              type="button"
            >
              {t(m.resumeWorkItem)}
            </button>
          ) : null}
          {entry.snoozed && onUnsnooze ? (
            <button
              aria-label={t(lm.rowAction, {
                action: t(m.unsnooze),
                target: snoozeTarget,
              })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover disabled:opacity-50`}
              disabled={pending}
              onClick={() => void onUnsnooze()}
              type="button"
            >
              <Icon icon={BellOffIcon} size={12} />
              <span>{t(m.unsnooze)}</span>
            </button>
          ) : onSnooze ? (
            <SnoozePresetBar
              disabled={pending}
              onSnooze={onSnooze}
              targetLabel={snoozeTarget}
            />
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {item.origin_room_id ? (
            <SourceJumpLink
              aria-label={t(m.openRoomAria, {
                name: entry.origin_room_name ?? item.origin_room_id,
              })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} min-w-0 max-w-40 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground sm:max-w-52`}
              onNavigate={onNavigate}
              title={entry.origin_room_name ?? t(m.openRoom)}
              to={
                item.origin_message_id
                  ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.origin_room_id)}/chat?message=${encodeURIComponent(item.origin_message_id)}`
                  : `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(item.origin_room_id)}/chat`
              }
            >
              <span className="truncate">
                {entry.origin_room_name ?? t(m.openRoom)}
              </span>
            </SourceJumpLink>
          ) : null}
          <SourceJumpLink
            className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover`}
            onNavigate={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(item.id)}`}
          >
            <span>{t(m.openWorkItem)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </SourceJumpLink>
        </div>
      </div>
    </li>
  );
}

export function ActionCenterRunningTaskRow({
  now,
  onNavigate,
  onStop,
  originRoomName,
  stopping,
  task,
  tenantId,
}: {
  now: number;
  onNavigate: () => void;
  onStop?: () => Promise<void> | void;
  originRoomName?: string;
  stopping?: boolean;
  task: TenantRunningTask;
  tenantId: string;
}) {
  const { t } = useTranslation();
  const elapsed = formatTaskElapsed(task.started_at, now);
  const waitingApproval = task.status === "waiting_for_approval";

  return (
    <li className="rounded-xl border border-border bg-app-surface-soft/50 p-3.5 transition-colors hover:border-border-hover">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">
              {task.title}
            </span>
            {task.assignee_name ? (
              <StatusPill tone="neutral">{task.assignee_name}</StatusPill>
            ) : null}
            <StatusPill tone={waitingApproval ? "warning" : "success"}>
              {waitingApproval
                ? t(m.waitingForApprovalBadge)
                : elapsed
                  ? t(m.runningFor, { duration: elapsed })
                  : t(m.runningTaskBadge)}
            </StatusPill>
            {waitingApproval && elapsed ? (
              <span className="text-2xs text-app-muted tabular-nums">
                {elapsed}
              </span>
            ) : null}
          </div>
          {originRoomName ? (
            <p className="mt-1 truncate text-xs text-app-muted">
              {t(m.originRoomLabel, { name: originRoomName })}
            </p>
          ) : null}
          {task.latest_summary ? (
            <p className="mt-1 line-clamp-2 text-xs leading-5 text-app-body">
              {task.latest_summary}
            </p>
          ) : null}
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {onStop ? (
            <button
              aria-label={t(m.stopTaskAria, { title: task.title })}
              className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-(--app-status-danger-border) hover:bg-(--app-status-danger-surface) hover:text-(--app-status-danger-text) disabled:opacity-50`}
              data-voice-risk="confirm"
              disabled={stopping}
              onClick={() => void onStop()}
              type="button"
            >
              <Icon icon={StopIcon} size={12} />
              <span>{stopping ? t(m.stoppingRun) : t(m.stopRun)}</span>
            </button>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <SourceJumpLink
            aria-label={t(m.openRoomAria, {
              name: originRoomName ?? task.origin_room_id,
            })}
            className={`inline-flex ${ROW_ACTION_HEIGHT} min-w-0 max-w-40 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground sm:max-w-52`}
            onNavigate={onNavigate}
            title={originRoomName ?? t(m.openOriginRoom)}
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(task.origin_room_id)}/chat`}
          >
            <span className="truncate">
              {originRoomName ?? t(m.openOriginRoom)}
            </span>
          </SourceJumpLink>
          <SourceJumpLink
            className={`inline-flex ${ROW_ACTION_HEIGHT} shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover`}
            onNavigate={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(task.work_item_id)}`}
          >
            <span>{t(m.openTaskDetails)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </SourceJumpLink>
        </div>
      </div>
    </li>
  );
}
