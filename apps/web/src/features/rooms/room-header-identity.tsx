import { ArrowDown01Icon } from "@hugeicons/core-free-icons";

import { ActionMenu, type MenuSection } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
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
import { cn } from "@/lib/cn";

import { AgentHostTag } from "./agent-computer-badge";
import type { AgentComputerIdentity } from "./agent-computer-identity";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import { ActorAvatar } from "./members/actor-avatar";
import { AgentStatusDot } from "./members/agent-status";
import { RoomAvatar } from "./members/room-avatar";
import { roomSurfaceMessages } from "./room-surface.messages";

type DirectAgentAvailability =
  TeamHubTenantAgentAvailabilitySnapshot["availability"];

/**
 * Room or Direct Agent header identity pill: avatar button (with optional
 * AgentStatusDot) + title + quiet `<AgentHostTag />` when multi-computer, plus
 * an integrated Agent entity menu chevron (`▾`) for Direct Agent Rooms and an
 * optional clickable `<HelperPurposeBadge />` when the helper has a purpose.
 */
export function RoomHeaderIdentityPill({
  agentMenuSections,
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
  agentMenuSections?: MenuSection[];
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
  const interfaceMode = useInterfaceMode();
  const hasAgentMenu = Boolean(
    headerPeer &&
    agentMenuSections &&
    agentMenuSections.some((section) => section.items.length > 0),
  );
  // In Everyday Mode, omit healthy personal-machine host badges so the header
  // stays calm and the Agent name never competes with redundant device pills.
  const showHostTag = Boolean(
    headerPeer &&
    directAgentComputer &&
    (!interfaceMode?.simple ||
      !directAgentComputer.computer.online ||
      directAgentComputer.computer.isRemoteTeammate ||
      directAgentAvailability?.status === "offline"),
  );
  return (
    <div className="flex min-w-[min(110px,100%)] max-w-full items-center gap-1.5">
      <div
        className="flex h-8 min-w-[min(110px,100%)] max-w-full items-center overflow-hidden rounded-full bg-app-surface shadow-outline"
        data-testid="room-header-identity-capsule"
        title={roomName}
      >
        <div
          className={cn(
            "relative flex h-full min-w-0 max-w-full items-center gap-2 overflow-hidden pl-1 transition-colors duration-150 hover:bg-app-hover",
            hasAgentMenu ? "pr-2" : "pr-3",
          )}
        >
          <button
            aria-expanded={detailsOpen}
            aria-label={t(
              detailsOpen
                ? roomSurfaceMessages.closeDetails
                : roomSurfaceMessages.openDetails,
              { name: roomName },
            )}
            className="flex shrink-0 items-center justify-center rounded-full after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-app-focus"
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
          {showHostTag && directAgentComputer ? (
            <AgentHostTag
              className="pointer-events-none"
              hideBelowSm
              identity={directAgentComputer}
            />
          ) : null}
        </div>
        {hasAgentMenu ? (
          <>
            <span
              aria-hidden="true"
              className="h-4 w-px shrink-0 bg-border/60"
            />
            <ActionMenu
              buttonClassName="flex size-8 shrink-0 items-center justify-center rounded-r-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink aria-expanded:bg-app-hover aria-expanded:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-app-focus"
              label={t(roomSurfaceMessages.agentActionsMenu, {
                name: roomName,
              })}
              menuClassName="app-popover-card fixed z-[100] w-[280px] p-1"
              placement="bottom-start"
              sections={agentMenuSections}
              trigger={<Icon icon={ArrowDown01Icon} size={14} />}
              triggerTestId="room-header-identity-menu-trigger"
            />
          </>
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
