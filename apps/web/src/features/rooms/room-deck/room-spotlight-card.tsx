import {
  EyeIcon,
  Message01Icon,
  PinIcon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { m as motionElem } from "motion/react";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatUpdatedAt } from "@/lib/date-format";

import { ChannelBrandIcon } from "../channel-icon";
import { ActorAvatar } from "../members/actor-avatar";
import { RoomAvatar } from "../members/room-avatar";
import { shellExtrasMessages } from "../shell-extras.messages";
import { surpriseRoomTitle } from "../surprise-room";
import { roomDeckMessages as dm } from "./room-deck.messages";
import type { RoomDeckStyle } from "./room-deck-preferences";
import {
  cleanRoomMessagePreview,
  resolveRoomPulse,
  roomNatureTint,
  type RoomDeckContextData,
} from "./room-deck-reasons";
import { SplitFlapPerforations } from "./room-deck-visuals";
import { RoomQuickPeek } from "./room-quick-peek";

const TOP_SHEEN_STYLE = {
  background: "linear-gradient(90deg, transparent, currentColor, transparent)",
  opacity: 0.14,
} as const;

export interface RoomSpotlightCardProps {
  /** Footer controls rendered cleanly below the card body. */
  actions?: ReactNode;
  /** Monotonic tick that triggers the Agent figure's smile motion on reveal. */
  cheerTick?: number;
  /** Tenant-level live activity, agents, and availability maps. */
  context: RoomDeckContextData;
  /** Optional eyebrow strip above the room title (e.g. "1 of 8" or reason badge). */
  eyebrow?: ReactNode;
  /** Fallback text when live `room` has no latest_message (e.g. frozen CatchUp preview). */
  fallbackPreview?: string;
  /** Optional header right slot (e.g. Mark Read check indicator or live status override). */
  headerMeta?: ReactNode;
  /** Highlights whether the card is currently mid-spin (softened visual tension). */
  isSpinning?: boolean;
  /** Optional click handler on the card body (e.g. instant fast-forward while spinning). */
  onCardClick?: () => void;
  /** Toggles the expandable Quick Peek drawer. */
  onTogglePeek?: () => void;
  /** Whether the inline Quick Peek drawer is currently expanded. */
  peekOpen?: boolean;
  /** Reason line displayed cleanly below the Room identity row. */
  reasonLine?: ReactNode;
  reducedMotion: boolean;
  /** Monotonic reveal counter that replays the single top specular hairline sweep. */
  revealKey?: number;
  room: TeamHubRoomListItem;
  /** Hides secondary metadata clutter in Simple Mode. */
  simpleMode?: boolean;
  /** Visual aesthetic preset. */
  style: RoomDeckStyle;
  tenantId: string;
}

/**
 * Unified Town x Raycast Room Snapshot Card shared across Surprise me and Catch up.
 * Renders real structured room telemetry, member mosaics, latest message context,
 * optional lazy Quick Peek, and adapts cleanly across all 3 visual themes.
 */
export function RoomSpotlightCard({
  actions,
  cheerTick = 0,
  context,
  eyebrow,
  fallbackPreview,
  headerMeta,
  isSpinning = false,
  onCardClick,
  onTogglePeek,
  peekOpen = false,
  reasonLine,
  reducedMotion,
  revealKey = 0,
  room,
  simpleMode = false,
  style,
  tenantId,
}: RoomSpotlightCardProps) {
  const translation = useTranslation();
  const { t } = translation;
  const rawTitle = surpriseRoomTitle(room);
  const title =
    (typeof rawTitle === "string" && rawTitle.trim()) ||
    (typeof room.name === "string" && room.name.trim()) ||
    room.id;
  const directAgent =
    room.kind === "direct" &&
    room.direct_peer?.kind === "agent" &&
    room.direct_peer.id
      ? context.agentByActorId.get(room.direct_peer.id)
      : undefined;
  const tintHex = roomNatureTint(room, directAgent);
  const pulse = resolveRoomPulse(room, context, t);
  const runningTasks = context.runningTasksByRoom.get(room.id) ?? [];
  const latestTaskSummary = runningTasks.find(
    (task) => task.latest_summary,
  )?.latest_summary;

  const latestMessageText = cleanRoomMessagePreview(
    room.latest_message?.raw_message,
    300,
  );
  const displayPreview =
    latestMessageText ||
    (typeof fallbackPreview === "string" ? fallbackPreview : "") ||
    (typeof room.description === "string" ? room.description : "") ||
    (typeof directAgent?.description === "string"
      ? directAgent.description
      : "") ||
    "";
  const isMessageQuote = Boolean(latestMessageText || fallbackPreview);

  const rawMembers = Array.isArray(room.member_preview)
    ? room.member_preview
    : room.direct_peer
      ? [room.direct_peer]
      : [];
  const memberPreview = rawMembers
    .filter((member): member is NonNullable<typeof member> =>
      Boolean(member?.id),
    )
    .map((member) => ({
      ...member,
      display_name:
        typeof member.display_name === "string" ? member.display_name : "",
      kind: member.kind === "agent" ? ("agent" as const) : ("human" as const),
    }));

  const normalizedChannel =
    typeof room.channel === "string" ? room.channel.trim().toLowerCase() : "";
  const kindLabel = normalizedChannel
    ? normalizedChannel === "wechat"
      ? t(dm.kindChannelWeChat)
      : normalizedChannel === "imessage"
        ? t(dm.kindChannelIMessage)
        : normalizedChannel === "telegram"
          ? t(dm.kindChannelTelegram)
          : normalizedChannel === "discord"
            ? t(dm.kindChannelDiscord)
            : t(dm.kindChannelExternal)
    : room.kind === "direct"
      ? room.direct_peer?.kind === "agent"
        ? t(dm.kindDirect)
        : t(dm.kindDirectHuman)
      : t(dm.kindGroup);

  const isSingleAgentDm =
    room.kind === "direct" && room.direct_peer?.kind === "agent";
  const latestAuthor = room.latest_message?.author ?? undefined;
  const latestAuthorDisplayName =
    typeof latestAuthor?.display_name === "string"
      ? latestAuthor.display_name
      : "";
  const latestAuthorLabel =
    latestAuthorDisplayName.trim() || t(shellExtrasMessages.unknownActor);
  const latestAuthorKind = latestAuthor?.kind === "agent" ? "agent" : "human";
  const latestCreatedAt =
    typeof room.latest_message?.created_at === "string" &&
    room.latest_message.created_at.length > 0
      ? room.latest_message.created_at
      : undefined;

  return (
    <article
      className={cn(
        "relative border bg-card transition-colors duration-150 motion-reduce:transition-none",
        style === "split-flap"
          ? "rounded-xl border-border-hover shadow-md"
          : "rounded-2xl border-border shadow-md",
      )}
      data-deck-card-style={style}
      style={{ overflow: "clip" }}
    >
      {isSpinning && onCardClick ? (
        <button
          aria-label={t(dm.spinFastForwardHint)}
          className="absolute inset-0 z-20 cursor-pointer rounded-2xl bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onCardClick}
          type="button"
        />
      ) : null}

      {/* Top 1px specular sheen hairline */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px"
        style={TOP_SHEEN_STYLE}
      />

      {/* Single subtle specular light sweep on reveal */}
      {!reducedMotion && !isSpinning && revealKey > 0 ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-px"
          style={{ overflow: "clip" }}
        >
          <motionElem.div
            animate={{ opacity: [0, 0.75, 0], x: ["-30%", "130%"] }}
            className="h-px w-1/2"
            initial={{ opacity: 0, x: "-30%" }}
            key={`sweep-${revealKey}`}
            style={{
              background: `linear-gradient(90deg, transparent, ${tintHex}, transparent)`,
            }}
            transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
          />
        </div>
      ) : null}

      {/* Whisper-soft deterministic Town Nature tint wash in upper-left corner */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute rounded-full"
        style={{
          backgroundColor: tintHex,
          filter: "blur(40px)",
          height: 192,
          left: -48,
          opacity: 0.08,
          top: -48,
          width: 192,
        }}
      />

      {/* Split-Flap subtle filmstrip side perforations */}
      {style === "split-flap" ? <SplitFlapPerforations /> : null}

      {/* Orbital Dial subtle precision corner ticks */}
      {style === "orbital-dial" ? (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute border-l border-t border-border-hover"
            style={{ height: 10, left: 10, top: 10, width: 10 }}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute border-r border-t border-border-hover"
            style={{ height: 10, right: 10, top: 10, width: 10 }}
          />
        </>
      ) : null}

      <div
        className={cn(
          "relative z-10 p-5 sm:px-6 sm:py-3",
          style === "split-flap" && "px-6",
        )}
      >
        {/* Eyebrow row: progress / reason tag + live status pill */}
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {eyebrow}
            <span className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-2xs font-medium text-secondary-foreground">
              {normalizedChannel ? (
                <ChannelBrandIcon channel={normalizedChannel} size={12} />
              ) : (
                <Icon
                  className="opacity-75"
                  icon={room.kind === "direct" ? Message01Icon : UserGroupIcon}
                  size={11}
                />
              )}
              <span>{kindLabel}</span>
            </span>
            {room.pinned_at ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-2xs font-medium text-secondary-foreground">
                <Icon className="opacity-75" icon={PinIcon} size={11} />
                <span>{t(dm.badgePinned)}</span>
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {headerMeta}
            <StatusPill tone={pulse.tone}>{pulse.label}</StatusPill>
          </div>
        </div>

        {/* Identity row: Avatar / Mosaic + Title + Reason */}
        <div className="flex items-start gap-3.5 sm:gap-4">
          <div
            className="shrink-0 transition-transform duration-200"
            style={
              isSpinning
                ? { opacity: 0.8, transform: "scale(0.95)" }
                : undefined
            }
          >
            {isSingleAgentDm && room.direct_peer ? (
              <ActorAvatar
                actorId={room.direct_peer.id}
                animate={pulse.kind === "working"}
                avatarKey={directAgent?.avatar_key}
                cheer={cheerTick}
                kind="agent"
                name={
                  typeof room.direct_peer.display_name === "string"
                    ? room.direct_peer.display_name
                    : title
                }
                showTitle={false}
                size="card"
              />
            ) : (
              <RoomAvatar members={memberPreview} size="lg" />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <h2
              className="truncate text-xl font-semibold tracking-tight text-foreground"
              title={title}
            >
              {title}
            </h2>
            {reasonLine ? (
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {reasonLine}
              </p>
            ) : null}
          </div>
        </div>

        {/* Active running task summary strip (Expert mode or waiting approval) */}
        {latestTaskSummary &&
        (!simpleMode || pulse.kind === "waiting_approval") ? (
          <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-border bg-muted px-3 py-2 text-xs text-secondary-foreground">
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                pulse.kind === "waiting_approval"
                  ? "bg-app-warning"
                  : "bg-app-success",
              )}
            />
            <span className="truncate">{latestTaskSummary}</span>
          </div>
        ) : null}

        {/* Latest message quote or Room mission description */}
        <div className="mt-2.5 rounded-xl border border-border bg-app-surface-soft px-4 py-2">
          {displayPreview ? (
            <>
              {isMessageQuote && room.latest_message ? (
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    {latestAuthor ? (
                      <>
                        <ActorAvatar
                          actorId={latestAuthor.id}
                          kind={latestAuthorKind}
                          name={latestAuthorDisplayName}
                          showTitle={false}
                          size="xxs"
                        />
                        <span className="truncate text-xs font-medium text-foreground">
                          {latestAuthorLabel}
                        </span>
                      </>
                    ) : (
                      <span className="truncate text-xs font-medium text-muted-foreground">
                        {t(shellExtrasMessages.unknownActor)}
                      </span>
                    )}
                  </div>
                  {latestCreatedAt ? (
                    <span className="shrink-0 text-2xs text-app-subtle">
                      {formatUpdatedAt(latestCreatedAt, undefined, translation)}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <p className="line-clamp-4 break-words [overflow-wrap:anywhere] text-sm leading-6 text-foreground sm:line-clamp-3">
                {displayPreview}
              </p>
            </>
          ) : (
            <p className="text-sm leading-6 text-muted-foreground">
              {t(dm.noMessagesYet)}
            </p>
          )}
        </div>

        {/* Metadata bar: member mosaic + activity depth + Quick Peek trigger */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-app-muted">
          <div className="flex flex-wrap items-center gap-2.5">
            {!simpleMode && memberPreview.length > 1 ? (
              <span className="inline-flex items-center gap-1.5">
                <span className="flex -space-x-1">
                  {memberPreview.slice(0, 4).map((member) => (
                    <span
                      className="rounded-sm ring-2 ring-card"
                      key={member.id}
                    >
                      <ActorAvatar
                        actorId={member.id}
                        kind={member.kind}
                        name={member.display_name}
                        showTitle={false}
                        size="micro"
                      />
                    </span>
                  ))}
                </span>
                <span className="tabular-nums">
                  {t(dm.memberCount, { count: memberPreview.length })}
                </span>
              </span>
            ) : null}
            {!simpleMode && room.latest_room_seq > 0 ? (
              <span className="tabular-nums">
                {t(dm.messageDepth, { count: room.latest_room_seq })}
              </span>
            ) : null}
            {!simpleMode && directAgent?.runtime?.model ? (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-secondary-foreground">
                {directAgent.runtime.model}
              </span>
            ) : null}
          </div>

          {onTogglePeek && !isSpinning ? (
            <button
              aria-expanded={peekOpen}
              className={cn(
                "inline-flex min-h-10 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-2 sm:py-1",
                peekOpen
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
              data-testid="room-quick-peek-toggle"
              onClick={onTogglePeek}
              type="button"
            >
              <Icon className="shrink-0" icon={EyeIcon} size={13} />
              <span>
                {peekOpen ? t(dm.quickPeekClose) : t(dm.quickPeekOpen)}
              </span>
            </button>
          ) : null}
        </div>

        {/* Expandable inline Quick Peek drawer */}
        <RoomQuickPeek
          open={peekOpen && !isSpinning}
          reducedMotion={reducedMotion}
          roomId={room.id}
          simpleMode={simpleMode}
          tenantId={tenantId}
        />

        {/* Primary & secondary actions footer */}
        {actions ? (
          <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-2.5 border-t border-border pt-3">
            {actions}
          </div>
        ) : null}
      </div>
    </article>
  );
}
