import { lazy, Suspense, useEffect } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { desktopPinnedCards } from "@/app/desktop-shell";
import { withLocalPreloadRetry } from "@/app/vite-preload-recovery";
import { Button } from "@/components/ui/button";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { commonMessages } from "@/i18n/common.messages";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { mirrorStyles } from "@/features/rooms/chat/voice-mode/voice-pip";
import { useT } from "@/i18n/use-translation";
import { useFloatingLivePanel } from "./live-panel-floating-store";
import { closeTearOff, useTearOff } from "./tear-off";
import { tearOffMessages as m } from "./tear-off-entry.messages";

let failedImports = 0;

const LazyLivePanelFloatingHost = lazy(() =>
  import("./live-panel-floating-host").then((module) => ({
    default: module.LivePanelFloatingHost,
  })),
);

async function loadEditor() {
  try {
    const editor = await withLocalPreloadRetry(() => {
      // Rejected imports can be cached for the lifetime of the document.
      // On retry use only the build's own hashed entry, with a fresh URL.
      const file = document.head.querySelector<HTMLMetaElement>(
        'meta[name="linger-commute-editor"]',
      )?.content;
      if (!failedImports || !file) return import("./tear-off-card");
      if (!/^assets\/tear-off-card-[\w-]+\.js$/.test(file))
        throw new Error("Invalid editor asset");
      const url = new URL("/" + file, location.origin);
      url.searchParams.set("retry", String(failedImports));
      return import(/* @vite-ignore */ url.href) as Promise<
        typeof import("./tear-off-card")
      >;
    });
    return editor.default;
  } catch (error) {
    failedImports++;
    throw error;
  }
}

export function TearOffHost({
  tenantId,
  rooms,
}: {
  tenantId: string;
  rooms: TeamHubRoomListItem[];
}) {
  const enabled = useExperimentalFeature("tear-off-pinned-cards");
  const floatingLivePanel = useFloatingLivePanel();
  const shouldMountLivePanelHost = Boolean(
    desktopPinnedCards() || floatingLivePanel?.tenantId === tenantId,
  );
  useEffect(() => {
    if (!enabled) closeTearOff();
  }, [enabled]);
  return (
    <>
      {enabled ? <TearOffHostActive tenantId={tenantId} rooms={rooms} /> : null}
      {shouldMountLivePanelHost ? (
        <Suspense fallback={null}>
          <LazyLivePanelFloatingHost rooms={rooms} tenantId={tenantId} />
        </Suspense>
      ) : null}
    </>
  );
}

function TearOffHostActive({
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
    queryFn: loadEditor,
    enabled: active?.source.tenantId === tenantId,
    staleTime: Infinity,
    retry: false,
    networkMode: "always",
  });
  if (!active || active.source.tenantId !== tenantId) return null;
  const Card = editor.data;
  const source = active.source;
  const isPopoutWindow = Boolean(popup && !popup.closed);
  const content = Card ? (
    <Card
      isPopoutWindow={isPopoutWindow}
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
      <Button tone="ghost" data-voice-close onClick={closeTearOff}>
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
