import "@/app/library-surface.css";
import { Message01Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import { ActorAvatar } from "./actor-avatar";

/**
 * Non-overlapping Town mosaic cell positions by slot count:
 * - 1 member: full single tile (`solo`)
 * - 2 members: clean 2-column vertical split (`left`, `right`)
 * - 3 members: left column spanning both rows + 2 stacked right cells
 * - 4+ members: 2x2 grid (`tl`, `tr`, `bl`, `br`; `br` holds `+N` overflow)
 */
const ROOM_AVATAR_LAYOUTS: Record<number, readonly string[]> = {
  1: ["solo"],
  2: ["left", "right"],
  3: ["left", "tr", "br"],
  4: ["tl", "tr", "bl", "br"],
};

/**
 * Town Group Room avatar mosaic: non-overlapping member tiles clipped inside a
 * rounded-square frame with a 1px hairline gap on `bg-app-surface`, up to four
 * cells. From five members on, the bottom-right cell counts the remaining ones.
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
  const overflow = members.length > 4 ? members.length - 3 : 0;
  const faces = members.slice(0, overflow ? 3 : 4);
  const slotCount = overflow ? 4 : faces.length;
  const positions = ROOM_AVATAR_LAYOUTS[slotCount]!;
  const mosaic = slotCount === 1 ? "solo" : slotCount === 2 ? "split" : "grid";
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
        "room-avatar grid! overflow-hidden rounded-[20%] bg-app-surface",
        slotCount === 1
          ? "grid-cols-1 grid-rows-1"
          : slotCount === 2
            ? "grid-cols-2 grid-rows-1 gap-px"
            : "grid-cols-2 grid-rows-2 gap-px",
      )}
      data-mosaic={mosaic}
      data-size={size}
    >
      {faces.map((member, index) => {
        const position = positions[index]!;
        const spansLeftColumn = slotCount === 3 && position === "left";
        return (
          <span
            className={cn(
              "room-avatar-tile static! inset-auto! z-auto! block h-full! w-full! min-h-0 min-w-0 overflow-hidden rounded-none! bg-transparent! shadow-none!",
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
