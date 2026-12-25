import { MinusSignIcon, PlusSignIcon } from "@hugeicons/core-free-icons";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { desktopPreviewMessages as m } from "../../desktop-preview-window.messages";
import { clampZoom, zoomMessage, zoomStep } from "./gestures";

function ZoomControls({
  factor,
  set,
}: {
  factor: number;
  set: (value: number) => void;
}) {
  const t = useT();
  const button =
    "grid size-7 place-items-center rounded-full hover:bg-accent focus-visible:outline-2 disabled:opacity-40";
  return (
    <div
      role="toolbar"
      data-preview-zoom=""
      aria-label={t(m.zoom)}
      className="inline-flex shrink-0 items-center rounded-full border border-border bg-card/95 px-0.5 text-foreground shadow-sm motion-reduce:transition-none"
    >
      <button
        className={button}
        type="button"
        disabled={factor <= 0.5}
        onClick={() => set(factor - 0.1)}
        aria-label={t(m.zoomOut)}
      >
        <Icon size={14} icon={MinusSignIcon} />
      </button>
      <button
        className="h-7 min-w-11 rounded-full text-xs font-medium tabular-nums hover:bg-accent"
        type="button"
        title={t(m.reset)}
        aria-label={t(m.reset)}
        data-voice-risk="confirm"
        onClick={() => set(1)}
      >
        {Math.round(factor * 100)}%
      </button>
      <button
        className={button}
        type="button"
        disabled={factor >= 3}
        onClick={() => set(factor + 0.1)}
        aria-label={t(m.zoomIn)}
      >
        <Icon size={14} icon={PlusSignIcon} />
      </button>
    </div>
  );
}

export function NativeZoom({ id, factor }: { id: string; factor: number }) {
  const setZoom = (
    window as {
      lingerDesktop?: {
        previewSetZoom?: (id: string, factor: number) => Promise<void>;
      };
    }
  ).lingerDesktop?.previewSetZoom;
  if (!setZoom) return null;
  return (
    <ZoomControls
      factor={factor}
      set={(value) => void setZoom(id, clampZoom(value)).catch(() => undefined)}
    />
  );
}

export function PreviewZoom({
  children,
  fragmentHeight,
  fragmentWidth,
}: {
  children: ReactNode;
  fragmentHeight?: number;
  fragmentWidth?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [factor, setFactor] = useState(1);
  const fragment = fragmentHeight !== undefined;
  const update = useEffectEvent(
    (change: { key?: string; delta?: number; ratio?: number }) => {
      const step = zoomStep(change.key ?? "");
      if (step !== undefined)
        setFactor((value) => (step === 0 ? 1 : clampZoom(value + step)));
      else if (
        typeof change.delta === "number" &&
        Number.isFinite(change.delta)
      )
        setFactor((value) =>
          clampZoom(value * Math.exp(-change.delta! * 0.01)),
        );
      else if (
        typeof change.ratio === "number" &&
        Number.isFinite(change.ratio) &&
        change.ratio > 0
      )
        setFactor((value) => clampZoom(value * change.ratio!));
    },
  );

  useEffect(() => {
    const root = host.current!;
    const controller = new AbortController();
    const { signal } = controller;
    root.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        update({ delta: e.deltaY });
      },
      { passive: false, signal },
    );
    let scale = 1;
    root.addEventListener(
      "gesturestart",
      (e) => {
        e.preventDefault();
        scale = 1;
      },
      { signal },
    );
    root.addEventListener(
      "gesturechange",
      (e) => {
        e.preventDefault();
        const next = (e as Event & { scale: number }).scale;
        update({ ratio: next / scale });
        scale = next;
      },
      { signal },
    );
    window.addEventListener(
      "keydown",
      (e) => {
        if (
          e.defaultPrevented ||
          !(e.ctrlKey || e.metaKey) ||
          e.altKey ||
          zoomStep(e.key) === undefined
        )
          return;
        if (!root.matches(":hover") && !root.contains(document.activeElement))
          return;
        e.preventDefault();
        update({ key: e.key });
      },
      { signal },
    );
    if (fragment)
      window.addEventListener(
        "message",
        (e) => {
          if (
            e.data?.type !== zoomMessage ||
            !e.source ||
            e.source !== root.querySelector("iframe")?.contentWindow
          )
            return;
          update(e.data);
        },
        { signal },
      );
    return () => controller.abort();
  }, [fragment]);

  return (
    <div
      ref={host}
      // Paint the card on the clipping box itself. Only the scaled document
      // belongs inside the clip, so its shadow and corners stay at CSS size.
      className={`group/zoom relative min-h-0 overflow-clip ${fragment ? "card-surface card-wide" : "h-full w-full"}`}
      style={
        fragment
          ? { width: "100%", height: fragmentHeight * factor }
          : undefined
      }
    >
      <div
        className="origin-top-left"
        style={{
          width:
            factor === 1 && fragmentWidth ? fragmentWidth : `${100 / factor}%`,
          maxWidth: factor === 1 ? "100%" : undefined,
          height: `${100 / factor}%`,
          transform: `scale(${factor})`,
        }}
      >
        {children}
      </div>
      <div
        className={`absolute bottom-2 right-2 z-10 flex ${fragment && factor === 1 ? "opacity-0 group-hover/zoom:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100" : ""}`}
      >
        <ZoomControls
          factor={factor}
          set={(value) => setFactor(clampZoom(value))}
        />
      </div>
    </div>
  );
}
