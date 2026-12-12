import { lazy, Suspense, useEffect } from "react";
import { createPortal } from "react-dom";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { mirrorStyles } from "@/features/rooms/chat/voice-mode/voice-pip";
import { useT } from "@/i18n/use-translation";
import { closeTearOff, useTearOff } from "./tear-off";
import { tearOffMessages as m } from "./tear-off.messages";

const Card = lazy(() => import("./tear-off-card"));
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
  if (!active || active.source.tenantId !== tenantId) return null;
  const source = active.source;
  const content = (
    <Suspense fallback={<p role="status">{t(m.loading)}</p>}>
      <Card
        key={"widgetId" in source ? source.widgetId : source.messageId}
        source={source}
        rooms={rooms}
      />
    </Suspense>
  );
  if (popup && !popup.closed) return createPortal(content, popup.document.body);
  return createPortal(
    <aside
      className="fixed inset-x-2 bottom-2 z-50 mx-auto h-[min(90dvh,42rem)] max-w-md overflow-hidden rounded-2xl border border-border bg-card shadow-lg sm:right-5 sm:left-auto sm:w-96"
      aria-label={t(m.title)}
    >
      {content}
    </aside>,
    document.body,
  );
}
