import type { HelperPurpose } from "@/features/helpers/profile";
import { HelperPurposeBadge } from "@/features/helpers/helper-purpose-badge";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import type {
  TeamHubActorRef,
  TeamHubRoomMember,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { AgentHostTag } from "./agent-computer-badge";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { ActorAvatar } from "./members/actor-avatar";
import { AgentStatusDot } from "./members/agent-status";
import { RoomAvatar } from "./members/room-avatar";
import { roomSurfaceMessages } from "./room-surface.messages";

type DirectAgentAvailability =
  TeamHubTenantAgentAvailabilitySnapshot["availability"];

/**
 * Room or Direct Agent header identity pill: avatar button (with optional
 * AgentStatusDot) + title + quiet `<AgentHostTag />` when multi-computer, plus
 * optional clickable `<HelperPurposeBadge />` when the helper has a purpose.
 */
export function RoomHeaderIdentityPill({
  detailsOpen,
  directAgent,
  directAgentAvailability,
  directAgentComputer,
  headerPeer,
  helperPurpose,
  members,
  onEditHelper,
  onOpenAgent,
  onOpenSettings,
  onTogglePanel,
  roomName,
}: {
  detailsOpen: boolean;
  directAgent?: TeamHubTenantAgent;
  directAgentAvailability?: DirectAgentAvailability;
  directAgentComputer?: AgentComputerIdentity;
  headerPeer?: TeamHubActorRef;
  helperPurpose?: HelperPurpose;
  members: readonly TeamHubRoomMember[];
  onEditHelper?: () => void;
  onOpenAgent: (actorId: string) => void;
  onOpenSettings: () => void;
  onTogglePanel: () => void;
  roomName: string;
}) {
  const t = useT();
  return (
    <div className="flex min-w-0 max-w-full items-center gap-1.5">
      <div
        className="relative flex h-8 min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-full bg-app-surface pl-1 pr-3 shadow-outline transition-colors duration-150 hover:bg-app-hover"
        title={roomName}
      >
        <button
          aria-expanded={detailsOpen}
          aria-label={t(
            detailsOpen
              ? roomSurfaceMessages.closeDetails
              : roomSurfaceMessages.openDetails,
            { name: roomName },
          )}
          className="flex shrink-0 items-center justify-center rounded-full after:absolute after:inset-0 after:rounded-full after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-app-focus"
          data-voice-close={detailsOpen || undefined}
          onClick={() => {
            if (detailsOpen) onTogglePanel();
            else if (headerPeer) onOpenAgent(headerPeer.id);
            else onOpenSettings();
          }}
          type="button"
        >
          {headerPeer ? (
            <span className="relative block">
              <ActorAvatar
                actorId={headerPeer.id}
                kind="agent"
                name={roomName}
                size="xs"
              />
              {directAgent && directAgentAvailability ? (
                <AgentStatusDot
                  availability={directAgentAvailability}
                  className="absolute -right-0.5 -bottom-0.5"
                />
              ) : null}
            </span>
          ) : (
            <RoomAvatar
              members={members.map((member) => member.actor)}
              size="header"
            />
          )}
        </button>
        <h1
          aria-label={roomName}
          className="pointer-events-none min-w-0 max-w-80 truncate text-sm leading-[18px] font-medium text-foreground [[data-desktop-shell]_&]:max-w-56"
        >
          {roomName}
        </h1>
        {headerPeer && directAgentComputer ? (
          <AgentHostTag
            className="pointer-events-none hidden sm:inline-flex"
            identity={directAgentComputer}
          />
        ) : null}
      </div>
      {headerPeer && helperPurpose ? (
        onEditHelper ? (
          <button
            aria-label={t(helperUiMsg.editPurposeAria, { name: roomName })}
            className="hidden shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
            data-desktop-no-drag=""
            data-testid="room-header-helper-purpose"
            onClick={onEditHelper}
            type="button"
          >
            <HelperPurposeBadge purpose={helperPurpose} />
          </button>
        ) : (
          <HelperPurposeBadge
            className="hidden shrink-0 sm:inline-flex"
            purpose={helperPurpose}
          />
        )
      ) : null}
    </div>
  );
}
