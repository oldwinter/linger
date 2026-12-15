import { lazy, Suspense } from "react";

import type { RoomOpenKitchenDockContext } from "@/features/open-kitchen/room-open-kitchen-dock-slot";

const RoomOpenKitchenDockSlot = lazy(async () => ({
  default: (await import("@/features/open-kitchen/room-open-kitchen-dock-slot"))
    .RoomOpenKitchenDockSlot,
}));

export function LazyRoomOpenKitchenDockSlot({
  dock,
}: {
  readonly dock: RoomOpenKitchenDockContext;
}) {
  const hasDesktopOpenKitchen =
    typeof window !== "undefined" &&
    Boolean(
      (window as { lingerDesktop?: { openKitchen?: unknown } }).lingerDesktop
        ?.openKitchen,
    );
  if (!hasDesktopOpenKitchen) return null;
  return (
    <Suspense fallback={null}>
      <RoomOpenKitchenDockSlot dock={dock} />
    </Suspense>
  );
}
