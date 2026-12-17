import { useSuspenseQuery } from "@tanstack/react-query";
import { useParams } from "react-router";
import { useOptionalVoiceControl } from "./voice-control/voice-control-context";

export function VoiceTargetProbe() {
  return (
    <p>
      Voice target: {useOptionalVoiceControl()?.targetRoomId ?? "unresolved"}
    </p>
  );
}

export function SuspendingRoomContent({
  loadContent,
}: {
  loadContent: (roomId: string) => Promise<string>;
}) {
  const roomId = useParams().roomId!;
  const { data } = useSuspenseQuery({
    queryFn: () => loadContent(roomId),
    queryKey: ["deferred-room-content", roomId],
  });

  return <p>{data}</p>;
}
