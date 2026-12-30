import { useQueryClient } from "@tanstack/react-query";
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { tenantRoomsQueryKey } from "../bootstrap-queries";
import { desktopPreviewMessages as m } from "../desktop-preview-window.messages";
import { videoHoverPreviewCoordinator as coordinator } from "../files/video-hover-preview-lingerx/hover-preview-coordinator";
import { roomDisplayName } from "../room-display-name";

interface Glance {
  label: string;
  title: string;
  detail?: string;
  image?: string;
}

type Preview = (anchor: HTMLElement, show: (value: Glance) => void) => void;

function useGlance(target: string | undefined, preview: Preview) {
  const id = useId();
  const cancel = useRef<(() => void) | null>(null);
  const [active, setActive] = useState<{
    anchor: HTMLElement;
    value: Glance;
  } | null>(null);
  useLayoutEffect(() => () => cancel.current?.(), [target]);

  function enter(event: PointerEvent<HTMLElement>) {
    if (!target || event.pointerType === "touch" || event.buttons) return;
    const anchor = event.currentTarget;
    cancel.current?.();
    const listeners = new AbortController();
    const { signal } = listeners;
    const timer = window.setTimeout(() => {
      preview(anchor, (value) => {
        if (!signal.aborted && anchor.isConnected) setActive({ anchor, value });
      });
    }, 350);
    function stop() {
      window.clearTimeout(timer);
      listeners.abort();
      cancel.current = null;
      coordinator.release(id);
      setActive(null);
    }
    cancel.current = stop;
    coordinator.claim({ id, stop });
    for (const name of [
      "scroll",
      "wheel",
      "pointerdown",
      "contextmenu",
      "resize",
    ]) {
      window.addEventListener(name, stop, {
        capture: true,
        passive: true,
        signal,
      });
    }
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") stop();
      },
      { capture: true, signal },
    );
  }

  return {
    events: target
      ? {
          onPointerEnter: enter,
          onPointerLeave: () => cancel.current?.(),
          onPointerCancel: () => cancel.current?.(),
        }
      : {},
    card:
      active &&
      createPortal(
        <GlanceCard {...active} />,
        active.anchor.closest("dialog[open]") ?? document.body,
      ),
  };
}

function GlanceCard({ anchor, value }: { anchor: HTMLElement; value: Glance }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const card = ref.current!;
    const bounds = anchor.getBoundingClientRect();
    const { width, height } = card.getBoundingClientRect();
    const below = bounds.bottom + 8;
    card.style.left =
      Math.max(8, Math.min(bounds.left, innerWidth - width - 8)) + "px";
    card.style.top =
      Math.max(
        8,
        below + height <= innerHeight - 8 ? below : bounds.top - height - 8,
      ) + "px";
  }, [anchor, value]);

  return (
    <div
      ref={ref}
      data-glance-preview=""
      role="tooltip"
      className="pointer-events-none fixed z-[100] flex w-72 max-w-[calc(100vw-16px)] flex-col gap-1 rounded-xl border border-border bg-card p-3 text-left text-foreground shadow-lg motion-reduce:transition-none"
    >
      <span className="text-xs text-muted-foreground">{value.label}</span>
      <span
        className="line-clamp-2 text-sm font-medium [overflow-wrap:anywhere]"
        dir="auto"
      >
        {value.title}
      </span>
      {value.image && (
        <img
          alt={value.title}
          className="mt-1 h-44 max-h-[40vh] rounded-lg object-contain"
          src={value.image}
        />
      )}
      {value.detail && (
        <span
          className="line-clamp-3 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]"
          dir="auto"
        >
          {value.detail}
        </span>
      )}
    </div>
  );
}

interface ImageBridge {
  previewLocalImage?: (
    path: string,
  ) => Promise<{ ok: true; dataUrl: string } | { ok: false }>;
}

function imagePath(href: string) {
  try {
    const path = decodeURIComponent(href.split(/[?#]/)[0] ?? "")
      .replace(/^file:\/\/\/(?=[a-z]:\/)/i, "")
      .replace(/^file:\/\/(?=\/)/i, "");
    return /\.(?:png|jpe?g|gif|webp)$/i.test(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function linkHost(href: string) {
  if (!/^https?:\/\//i.test(href)) return;
  try {
    const url = new URL(href);
    if (!url.username && !url.password) return url.host;
  } catch {
    return;
  }
}

export function GlanceLink({
  href,
  children,
  local = false,
}: {
  href: string;
  children: ReactNode;
  local?: boolean;
}) {
  const t = useT();
  const file = local ? imagePath(href) : undefined;
  const host = local ? undefined : linkHost(href);
  const { events, card } = useGlance(
    file ?? (host ? href : undefined),
    (anchor, show) => {
      if (host) {
        const text = anchor.textContent?.trim();
        show({
          label: t(m.chatLink),
          title: text && !/^https?:\/\//i.test(text) ? text : host,
          detail: host,
        });
      } else if (file) {
        const title = file.split(/[\\/]/).pop()!;
        const read = (window as { lingerDesktop?: ImageBridge }).lingerDesktop
          ?.previewLocalImage;
        const unavailable = () =>
          show({ label: t(m.image), title, detail: t(m.unavailable) });
        if (!read) return unavailable();
        show({ label: t(m.image), title, detail: t(m.loading) });
        void read(file)
          .then((result) => {
            if (
              result.ok &&
              result.dataUrl.startsWith("data:image/png;base64,")
            )
              show({ label: t(m.image), title, image: result.dataUrl });
            else unavailable();
          })
          .catch(unavailable);
      }
    },
  );
  if (!file && !host) return local ? <span>{children}</span> : children;
  return (
    <span {...events}>
      {children}
      {card}
    </span>
  );
}

export function usePinnedGlance(tenantId?: string, roomId?: string) {
  const queryClient = useQueryClient();
  const t = useT();
  return useGlance(
    tenantId && roomId ? `${tenantId}:${roomId}` : undefined,
    (_, show) => {
      if (!tenantId || !roomId) return;
      const rooms = queryClient.getQueryData<{ items: TeamHubRoomListItem[] }>(
        tenantRoomsQueryKey(tenantId),
      );
      const room = rooms?.items.find((item) => item.id === roomId);
      if (!room?.pinned_at) return;
      show({
        label: t(m.pinned),
        title: roomDisplayName(room, t),
        detail: room.latest_message
          ? markdownPlainText(room.latest_message.raw_message)
          : t(m.empty),
      });
    },
  );
}
