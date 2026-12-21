import { ArrowRight01Icon, Settings01Icon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ChannelBrandIcon } from "../../channel-icon";
import { ActorAvatar } from "../../members/actor-avatar";
import { roomChatPath } from "../../room-routes";
import { anotherMeChannelsMessages as m } from "./another-me-channels.messages";
import {
  channelDisplayName,
  channelSettingsHref,
  normalizeChannelProvider,
} from "./channel-registry";
import {
  useChannelRuntimeStatusMap,
  type ChannelVisualStatus,
} from "./use-channel-runtime-status";

export interface ChannelBannerPresentation {
  readonly actionLabel: string;
  readonly description: string;
  readonly title: string;
  readonly tone: "neutral" | "warning" | "danger";
}

/**
 * Resolves plain-language banner copy for degraded or disconnected channels.
 * Returns `null` when healthy/unknown so the caller shows the calm view-only
 * default message.
 */
export function resolveChannelBannerPresentation({
  channelLabel,
  status,
  t,
}: {
  readonly channelLabel: string;
  readonly status?: ChannelVisualStatus;
  readonly t: Translate;
}): ChannelBannerPresentation | null {
  if (!status) return null;
  switch (status.reason) {
    case "airgap_paused":
      return {
        actionLabel: t(m.manageChannelAction),
        description: t(m.bannerAirgapDescription, { channel: channelLabel }),
        title: t(m.bannerAirgapTitle),
        tone: "warning",
      };
    case "auth_expired":
    case "signed_out":
      return {
        actionLabel: t(m.fixChannelAction),
        description: t(m.bannerAuthExpiredDescription, {
          channel: channelLabel,
        }),
        title: t(m.bannerAuthExpiredTitle, { channel: channelLabel }),
        tone: "danger",
      };
    case "conflict":
      return {
        actionLabel: t(m.fixChannelAction),
        description: t(m.bannerConflictDescription, { channel: channelLabel }),
        title: t(m.bannerConflictTitle, { channel: channelLabel }),
        tone: "danger",
      };
    case "waiting_pairing":
    case "pairing_expired":
    case "pairing_locked":
    case "needs_setup":
      return {
        actionLabel: t(m.fixChannelAction),
        description: t(m.bannerPairingDescription, { channel: channelLabel }),
        title: t(m.bannerPairingTitle, { channel: channelLabel }),
        tone: status.health === "danger" ? "danger" : "warning",
      };
    case "cooldown":
      return {
        actionLabel: t(m.manageChannelAction),
        description: t(m.bannerCooldownDescription, { channel: channelLabel }),
        title: t(m.bannerCooldownTitle, { channel: channelLabel }),
        tone: "warning",
      };
    case "error":
      return {
        actionLabel: t(m.fixChannelAction),
        description: t(m.bannerErrorDescription, { channel: channelLabel }),
        title: t(m.bannerErrorTitle, { channel: channelLabel }),
        tone: "danger",
      };
    case "disconnected_history":
      return {
        actionLabel: t(m.manageChannelAction),
        description: t(m.bannerDisconnectedDescription, {
          channel: channelLabel,
        }),
        title: t(m.bannerDisconnectedTitle, { channel: channelLabel }),
        tone: "neutral",
      };
    case "connected":
    case "starting":
    case "unknown":
      return null;
  }
}

function HeaderStatusPill({
  status,
}: {
  readonly status: ChannelVisualStatus;
}) {
  const t = useT();
  if (!status.labelMessage || status.health === "unknown") return null;
  const label = t(status.labelMessage);

  if (status.health === "connected") {
    return (
      <span
        className="hidden shrink-0 items-center gap-1.5 rounded-full bg-muted/70 px-2 py-0.5 text-2xs font-medium text-muted-foreground sm:inline-flex"
        data-channel-header-status="connected"
        data-testid="channel-header-status-pill"
        role="status"
      >
        <span
          aria-hidden="true"
          className="size-1.5 shrink-0 rounded-full bg-app-success"
        />
        <span>{label}</span>
      </span>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-2xs font-medium",
        status.tone === "warning"
          ? "bg-[var(--app-status-warning-surface)] text-app-warning"
          : status.tone === "danger"
            ? "bg-[var(--app-status-danger-surface)] text-app-danger"
            : "bg-muted text-muted-foreground",
      )}
      data-channel-header-status={status.health}
      data-testid="channel-header-status-pill"
      role="status"
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          status.tone === "warning"
            ? "bg-app-warning"
            : status.tone === "danger"
              ? "bg-destructive"
              : "bg-muted-foreground/60",
        )}
      />
      <span>{label}</span>
    </span>
  );
}

/**
 * Replaces the previously empty RoomHeader identity slot for external IM
 * channel Rooms: shows `Another Me › [Brand Icon] Channel Name · Status` with
 * one-click return to Another Me main chat and a direct deep-link to Channel
 * settings.
 */
export function ChannelRoomHeaderBreadcrumb({
  anotherMeActor,
  anotherMeRoomId,
  channel,
  compact = false,
  roomName,
  tenantId,
}: {
  readonly anotherMeActor?: TeamHubActorRef;
  readonly anotherMeRoomId?: string;
  readonly channel: string;
  readonly compact?: boolean;
  readonly roomName: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const provider = normalizeChannelProvider(channel);
  const { byProvider } = useChannelRuntimeStatusMap({
    enabled: Boolean(provider),
    hasIMessageRoom: provider === "imessage",
  });
  const status = provider ? byProvider.get(provider) : undefined;
  const displayName = channelDisplayName(channel, t, roomName);
  const anotherMeName =
    (typeof anotherMeActor?.display_name === "string" &&
      anotherMeActor.display_name.trim()) ||
    "Another Me";
  const settingsHref = channelSettingsHref(tenantId, channel);

  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-1.5"
      data-testid="channel-room-header-breadcrumb"
    >
      {anotherMeRoomId ? (
        <>
          <Link
            aria-label={t(m.backToMainChat, { name: anotherMeName })}
            className="inline-flex min-w-0 max-w-36 shrink-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-sm font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="channel-header-parent-link"
            title={t(m.backToMainChat, { name: anotherMeName })}
            to={roomChatPath(tenantId, anotherMeRoomId)}
          >
            {anotherMeActor ? (
              <ActorAvatar
                actorId={anotherMeActor.id}
                kind="agent"
                name={anotherMeName}
                size="xxs"
              />
            ) : null}
            <span className={cn("truncate", compact && "hidden sm:inline")}>
              {anotherMeName}
            </span>
          </Link>
          <Icon
            aria-hidden="true"
            className="shrink-0 text-app-muted/60"
            icon={ArrowRight01Icon}
            size={12}
          />
        </>
      ) : null}

      <div className="flex min-w-0 items-center gap-2">
        <ChannelBrandIcon
          channel={channel}
          className={cn(
            "rounded-[5px]",
            status?.isHistoricalDisconnected && "opacity-60",
          )}
          size={18}
        />
        <span
          className="min-w-0 truncate text-sm font-medium text-foreground"
          data-testid="channel-header-name"
        >
          {displayName}
        </span>
      </div>

      {status ? <HeaderStatusPill status={status} /> : null}

      <Link
        aria-label={t(m.channelSettingsButton)}
        className="ml-auto inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="channel-header-settings-link"
        title={t(m.channelSettingsButton)}
        to={settingsHref}
      >
        <Icon icon={Settings01Icon} size={13} />
        {!compact ? (
          <span className="hidden md:inline">{t(m.channelSettingsButton)}</span>
        ) : null}
      </Link>
    </div>
  );
}
