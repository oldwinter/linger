import { Button } from "@/components/ui/button";
import { navigationMessages } from "@/features/rooms/room-navigation.messages";
import { useT } from "@/i18n/use-translation";
import { openTerminal } from "./terminal-navigation";

export function TaskTerminalButton({
  item,
}: {
  item: {
    id: string;
    work_room_id?: string | null;
    origin_room_id?: string | null;
  };
}) {
  const t = useT();
  return (
    <Button
      tone="secondary"
      size="compact"
      onClick={() =>
        openTerminal({
          workItemId: item.id,
          roomId: item.work_room_id ?? item.origin_room_id ?? undefined,
        })
      }
    >
      {t(navigationMessages.taskTerminal)}
    </Button>
  );
}
