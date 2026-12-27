import { lazy, Suspense, useEffect, useRef } from "react";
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
import { isImeComposition } from "@/lib/ime";
import { useFloatingLivePanel } from "./live-panel-floating-store";
import { closeTearOff, useTearOff } from "./tear-off";
import { tearOffMessages as m } from "./tear-off-entry.messages";

let failedImports = 0;

type TearOffCardModule = typeof import("./tear-off-card");
let tearOffCardLoaderForTest: (() => Promise<TearOffCardModule>) | null = null;

export function setTearOffCardLoaderForTest(
  loader: (() => Promise<TearOffCardModule>) | null,
): void {
  tearOffCardLoaderForTest = loader;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    tearOffCardLoaderForTest = null;
    failedImports = 0;
  });
}

const LazyLivePanelFloatingHost = lazy(() =>
  import("./live-panel-floating-host").then((module) => ({
    default: module.LivePanelFloatingHost,
  })),
);

async function loadEditor() {
  try {
    const editor = await withLocalPreloadRetry(() => {
      if (import.meta.env.MODE === "test" && tearOffCardLoaderForTest) {
        return tearOffCardLoaderForTest();
      }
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

const TEAR_OFF_FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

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
  const asideRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const isActiveForTenant = Boolean(
    active && active.source.tenantId === tenantId,
  );
  const isPopoutWindow = Boolean(popup && !popup.closed);
  useEffect(() => () => closeTearOff(), [tenantId]);
  useEffect(() => {
    if (!popup || popup.closed) return;
    return mirrorStyles(popup.document);
  }, [popup]);
  useEffect(() => {
    if (!isActiveForTenant) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !isImeComposition(event)
      ) {
        const doc = event.view?.document ?? document;
        if (doc.querySelector('[aria-modal="true"], dialog[open]')) return;
        event.preventDefault();
        closeTearOff();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    if (popup && !popup.closed) {
      popup.addEventListener("keydown", onKeyDown);
    }
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (popup && !popup.closed) {
        popup.removeEventListener("keydown", onKeyDown);
      }
    };
  }, [isActiveForTenant, popup]);
  useEffect(() => {
    if (!isActiveForTenant || isPopoutWindow) return;
    const aside = asideRef.current;
    const currentActive = document.activeElement;
    openerRef.current =
      currentActive instanceof HTMLElement &&
      currentActive !== document.body &&
      currentActive !== document.documentElement &&
      !aside?.contains(currentActive)
        ? currentActive
        : null;
    if (aside) {
      const firstFocusable = aside.querySelector<HTMLElement>(
        TEAR_OFF_FOCUSABLE_SELECTOR,
      );
      (firstFocusable ?? aside).focus();
    }
    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (!opener) return;
      queueMicrotask(() => {
        if (aside?.isConnected) return;
        const activeAfter = document.activeElement;
        if (
          activeAfter !== null &&
          activeAfter !== document.body &&
          activeAfter !== document.documentElement
        ) {
          return;
        }
        if (opener.isConnected && !opener.closest("[inert]")) {
          opener.focus();
        }
      });
    };
  }, [isActiveForTenant, isPopoutWindow]);
  const editor = useQuery({
    queryKey: ["tear-off-editor"],
    queryFn: loadEditor,
    enabled: isActiveForTenant,
    staleTime: Infinity,
    retry: false,
    networkMode: "always",
  });
  if (!active || active.source.tenantId !== tenantId) return null;
  const Card = editor.data;
  const source = active.source;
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
      aria-label={t(m.action)}
      className="fixed inset-x-2 bottom-2 z-50 mx-auto h-[min(90dvh,42rem)] max-w-md overflow-hidden rounded-2xl border border-border bg-card shadow-lg focus:outline-none sm:right-5 sm:left-auto sm:w-96"
      ref={asideRef}
      tabIndex={-1}
    >
      {content}
    </aside>,
    document.body,
  );
}
