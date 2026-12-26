import "@/app/library-surface.css";
import { Message01Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import { ActorAvatar } from "./actor-avatar";

/**
 * Non-overlapping Town mosaic cell positions by slot count (DESIGN.md 5.5):
 * - 1 member: full single tile (`solo`)
 * - 2 members: diagonal square mini-tile pair (`tl`, `br`) on a soft warm backing square
 * - 3 members: left column spanning both rows + 2 stacked right cells
 * - 4+ members: 2x2 grid (`tl`, `tr`, `bl`, `br`; `br` holds `+N` overflow)
 */
const ROOM_AVATAR_LAYOUTS: Record<number, readonly string[]> = {
  1: ["solo"],
  2: ["tl", "br"],
  3: ["left", "tr", "br"],
  4: ["tl", "tr", "bl", "br"],
};

function compareRoomAvatarMembers(
  left: Pick<TeamHubActorRef, "display_name" | "id">,
  right: Pick<TeamHubActorRef, "display_name" | "id">,
): number {
  if (left.id !== right.id) {
    return left.id < right.id ? -1 : 1;
  }
  if (left.display_name !== right.display_name) {
    return left.display_name < right.display_name ? -1 : 1;
  }
  return 0;
}

/**
 * Town Group Room avatar mosaic: non-overlapping member tiles clipped inside a
 * rounded-square frame, up to four cells. Two-member rooms render a diagonal
 * pair of rounded-square mini-tiles on a soft backing square; from five members
 * on, the bottom-right cell counts the remaining ones.
 */
export function RoomAvatar({
  members,
  size = "nav",
}: {
  /** Only identity and display fields are drawn, so stored snapshots qualify. */
  members: Array<Pick<TeamHubActorRef, "display_name" | "id" | "kind">>;
  size?: "header" | "lg" | "nav";
}) {
  if (members.length === 0) {
    return (
      <span
        aria-hidden="true"
        className="room-avatar room-avatar-empty rounded-[20%]!"
        data-size={size}
      >
        <Icon icon={Message01Icon} size={size === "lg" ? 24 : 16} />
      </span>
    );
  }
  const orderedMembers = [...members].sort(compareRoomAvatarMembers);
  const overflow = orderedMembers.length > 4 ? orderedMembers.length - 3 : 0;
  const faces = orderedMembers.slice(0, overflow ? 3 : 4);
  const slotCount = overflow ? 4 : faces.length;
  const positions = ROOM_AVATAR_LAYOUTS[slotCount]!;
  const isDiagonal = slotCount === 2;
  const mosaic = slotCount === 1 ? "solo" : isDiagonal ? "diagonal" : "grid";
  const tileAvatarSize =
    slotCount === 1
      ? size === "lg"
        ? "lg"
        : size === "header"
          ? "nav"
          : "md"
      : size === "lg"
        ? "xs"
        : "micro";
  return (
    <span
      aria-hidden="true"
      className={cn(
        "room-avatar grid! overflow-hidden rounded-[22%]",
        slotCount === 1
          ? "grid-cols-1 grid-rows-1 bg-app-surface"
          : isDiagonal
            ? "grid-cols-2 grid-rows-2 gap-0.5 bg-app-surface-soft p-0.5"
            : "grid-cols-2 grid-rows-2 gap-px bg-app-surface",
      )}
      data-mosaic={mosaic}
      data-size={size}
    >
      {faces.map((member, index) => {
        const position = positions[index]!;
        const spansLeftColumn = slotCount === 3 && position === "left";
        const diagonalCell =
          isDiagonal && position === "tl"
            ? "col-start-1 row-start-1 rounded-[22%]!"
            : isDiagonal && position === "br"
              ? "col-start-2 row-start-2 rounded-[22%]!"
              : "rounded-none!";
        return (
          <span
            className={cn(
              "room-avatar-tile static! inset-auto! z-auto! block h-full! w-full! min-h-0 min-w-0 overflow-hidden bg-transparent! shadow-none!",
              diagonalCell,
              spansLeftColumn && "row-span-2",
            )}
            data-position={position}
            key={member.id}
          >
            <ActorAvatar
              actorId={member.id}
              kind={member.kind}
              name={member.display_name}
              size={tileAvatarSize}
            />
          </span>
        );
      })}
      {overflow ? (
        <span
          className="room-avatar-more static! inset-auto! z-auto! h-full! w-full! min-h-0 min-w-0 rounded-none! shadow-none!"
          data-position="br"
        >
          +{overflow}
        </span>
      ) : null}
    </span>
  );
}
