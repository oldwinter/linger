import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { commonMessages } from "@/i18n/common.messages";
import { createPortal } from "react-dom";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { mirrorStyles } from "@/features/rooms/chat/voice-mode/voice-pip";
import { useT } from "@/i18n/use-translation";
import { closeTearOff, useTearOff } from "./tear-off";
import { tearOffMessages as m } from "./tear-off-entry.messages";

export function TearOffHost({
  tenantId,
  rooms,
}: {
  tenantId: string;
  rooms: TeamHubRoomListItem[];
}) {
  const active = useTearOff();
  const t = useT();
  const popup = active?.popup;
  useEffect(() => () => closeTearOff(), [tenantId]);
  useEffect(() => {
    if (!popup || popup.closed) return;
    return mirrorStyles(popup.document);
  }, [popup]);
  const editor = useQuery({
    queryKey: ["tear-off-editor"],
    queryFn: async () => (await import("./tear-off-card")).default,
    enabled: active?.source.tenantId === tenantId,
    staleTime: Infinity,
    retry: false,
    networkMode: "always",
  });
  if (!active || active.source.tenantId !== tenantId) return null;
  const Card = editor.data;
  const source = active.source;
  const content = Card ? (
    <Card
      key={"widgetId" in source ? source.widgetId : source.messageId}
      source={source}
      rooms={rooms}
    />
  ) : editor.isError ? (
    <div role="alert" className="space-y-2 p-3">
      <p>{t(commonMessages.unavailableBody)}</p>
      <Button onClick={() => void editor.refetch()}>
        {t(commonMessages.retry)}
      </Button>
      <Button tone="ghost" onClick={closeTearOff}>
        {t(commonMessages.close)}
      </Button>
    </div>
  ) : (
    <p role="status">{t(commonMessages.loading)}</p>
  );
  if (popup && !popup.closed) return createPortal(content, popup.document.body);
  return createPortal(
    <aside
      className="fixed inset-x-2 bottom-2 z-50 mx-auto h-[min(90dvh,42rem)] max-w-md overflow-hidden rounded-2xl border border-border bg-card shadow-lg sm:right-5 sm:left-auto sm:w-96"
      aria-label={t(m.action)}
    >
      {content}
    </aside>,
    document.body,
  );
}
