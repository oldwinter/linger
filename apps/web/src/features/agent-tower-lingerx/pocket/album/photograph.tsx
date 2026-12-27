import {
  FocusIcon,
  Target01Icon,
  ZoomInIcon,
  ZoomOutIcon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type PointerEvent,
} from "react";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { AlbumButton } from "./album-button";
import { m, players } from "./album.messages";
import cover from "./cover.webp";
import full from "./full.webp";
import {
  cast,
  fit,
  frame,
  height,
  magnify,
  maxZoom,
  step,
  width,
  type Seat,
} from "./seating";

const Silhouettes = memo(function Silhouettes({
  selected,
}: {
  selected: number;
}) {
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      className="absolute inset-0 size-full"
      fillRule="evenodd"
    >
      {cast.map(({ id, path }, i) => (
        <path
          key={id}
          data-seat={i}
          d={path}
          fill="transparent"
          vectorEffect="non-scaling-stroke"
          strokeLinejoin="round"
          className="cursor-pointer hover:fill-amber-100/15 hover:stroke-amber-100"
          strokeWidth={i === selected ? 2 : 1.2}
          stroke={i === selected ? "#ffdf88" : "transparent"}
          style={
            i === selected
              ? { filter: "drop-shadow(0 0 12px #ffad32)" }
              : undefined
          }
        />
      ))}
    </svg>
  );
});

interface Point {
  x: number;
  y: number;
}
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export interface PhotographHandle {
  locate: (seat: Seat, zoom?: number) => void;
}

export function Photograph({
  ref,
  index,
  onSelect,
  onFind,
}: {
  ref: Ref<PhotographHandle>;
  index: number;
  onSelect: (index: number, zoom?: number) => void;
  onFind?: () => void;
}) {
  const t = useT();
  const hint = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>()).current;
  const tap = useRef<{ start: Point; index: number } | null>(null);
  const [view, setView] = useState(fit);
  const [highRes, setHighRes] = useState(false);
  const seat = cast[index]!;
  useImperativeHandle(
    ref,
    () => ({
      locate(target, zoom) {
        setView((v) =>
          frame(target.x / width, target.y / height, zoom ?? v.zoom),
        );
      },
    }),
    [],
  );

  useEffect(() => {
    const el = viewport.current!;
    function wheel(e: WheelEvent) {
      if (e.ctrlKey || e.metaKey || !e.deltaY) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      const delta = e.deltaMode ? Math.sign(e.deltaY) * 100 : e.deltaY;
      setView((v) =>
        magnify(
          v,
          Math.exp(-delta / 450),
          (e.clientX - rect.left) / rect.width - 0.5,
          (e.clientY - rect.top) / rect.height - 0.5,
        ),
      );
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  function zoom(factor: number) {
    setView((v) => {
      const scale = Math.min(maxZoom, Math.max(1, v.zoom * factor));
      return v.zoom === 1
        ? frame(seat.x / width, seat.y / height, scale)
        : frame(v.x, v.y, scale);
    });
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || pointers.size >= 2) return;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    el.focus({ preventScroll: true });
    const start = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, start);
    tap.current = null;
    if (pointers.size !== 1) return;
    const direct = (e.target as Element).getAttribute("data-seat");
    if (direct !== null) {
      tap.current = { start, index: Number(direct) };
      return;
    }
    // A forgiving touch radius on the small print. A true silhouette hit
    // always wins, even between two overlapping rows.
    if (e.pointerType === "mouse") return;
    const rect = el.getBoundingClientRect();
    let radius = 19;
    cast.forEach((s, i) => {
      const x =
        rect.left + rect.width * (0.5 + (s.x / width - view.x) * view.zoom);
      const y =
        rect.top + rect.height * (0.5 + (s.y / height - view.y) * view.zoom);
      const d = distance(start, { x, y });
      if (d < radius) {
        tap.current = { start, index: i };
        radius = d;
      }
    });
  }

  function move(e: PointerEvent<HTMLDivElement>) {
    const previous = pointers.get(e.pointerId);
    if (!previous) return;
    const current = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, current);
    if (tap.current && distance(current, tap.current.start) > 5)
      tap.current = null;
    const rect = e.currentTarget.getBoundingClientRect();
    const other = Array.from(pointers.values()).find((p) => p !== current);
    const ratio = other
      ? distance(current, other) / Math.max(1, distance(previous, other))
      : 1;
    const dx = (current.x - previous.x) / (other ? 2 : 1) / rect.width;
    const dy = (current.y - previous.y) / (other ? 2 : 1) / rect.height;
    setView((v) => {
      const next = other
        ? magnify(
            v,
            ratio,
            ((previous.x + other.x) / 2 - rect.left) / rect.width - 0.5,
            ((previous.y + other.y) / 2 - rect.top) / rect.height - 0.5,
          )
        : v;
      return frame(next.x - dx / next.zoom, next.y - dy / next.zoom, next.zoom);
    });
  }

  function release(e: PointerEvent<HTMLDivElement>) {
    if (!pointers.delete(e.pointerId)) return;
    if (e.type === "pointerup" && tap.current) {
      const assist =
        e.currentTarget.clientWidth < 550 && e.pointerType !== "mouse";
      onSelect(
        tap.current.index,
        assist ? Math.max(2.6, view.zoom) : undefined,
      );
    }
    tap.current = null;
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2">
      <div className="grid min-h-0 flex-1 place-items-center [container-type:size]">
        <div
          ref={viewport}
          role="slider"
          tabIndex={0}
          aria-label={t(m.photo)}
          aria-valuemin={1}
          aria-valuemax={cast.length}
          aria-valuenow={index + 1}
          aria-valuetext={t(players[seat.id])}
          aria-describedby={hint}
          className="relative aspect-8/5 w-[min(100cqw,160cqh)] touch-none overflow-hidden rounded-xs select-none"
          style={{
            cursor: view.zoom > 1 ? "grab" : "default",
            backgroundColor: "#102c2d",
            boxShadow:
              "0 8px 24px #00171766, 0 0 0 2px #e9c993, 0 0 0 5px #123b3a, 0 0 0 6px #b69055",
          }}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={release}
          onPointerCancel={release}
          onLostPointerCapture={release}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return;
            const next = step(index, e.key);
            if (next !== undefined) onSelect(next);
            else if (e.key === "+" || e.key === "=") zoom(1.6);
            else if (e.key === "-") zoom(1 / 1.6);
            else if (e.key === "0") setView(fit);
            else return;
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <div
            className="absolute"
            style={{
              left: (0.5 - view.x * view.zoom) * 100 + "%",
              top: (0.5 - view.y * view.zoom) * 100 + "%",
              width: view.zoom * 100 + "%",
              height: view.zoom * 100 + "%",
            }}
          >
            <img
              src={cover}
              alt=""
              draggable={false}
              className="pointer-events-none absolute size-full"
            />
            {(view.zoom > 1.6 || highRes) && (
              <img
                src={full}
                alt=""
                draggable={false}
                decoding="async"
                onLoad={() => setHighRes(true)}
                className="pointer-events-none absolute size-full"
                style={{ opacity: highRes ? 1 : 0 }}
              />
            )}
            <Silhouettes selected={index} />
          </div>
        </div>
      </div>
      <div
        className="flex shrink-0 items-center justify-center gap-1 text-xs"
        style={{ color: "#f9ebcf" }}
      >
        <span id={hint} className="sr-only">
          {t(m.keys)}
        </span>
        <span
          className="mr-auto hidden @[920px]:block"
          style={{ color: "#f4dfb8" }}
        >
          {t(m.hint)}
        </span>
        {onFind && (
          <button
            type="button"
            onClick={onFind}
            className="mr-auto inline-flex min-h-10 items-center gap-1.5 rounded-full px-2 hover:bg-white/10 @[920px]:mr-2"
          >
            <Icon icon={Target01Icon} />
            {t(m.find)}
          </button>
        )}
        <AlbumButton
          icon={ZoomOutIcon}
          label={t(m.zoomOut)}
          disabled={view.zoom === 1}
          onClick={() => zoom(1 / 1.6)}
        />
        <span className="w-10 text-center tabular-nums">
          {Math.round(view.zoom * 100)}%
        </span>
        <AlbumButton
          icon={ZoomInIcon}
          label={t(m.zoomIn)}
          disabled={view.zoom === maxZoom}
          onClick={() => zoom(1.6)}
        />
        <AlbumButton
          icon={FocusIcon}
          label={t(m.fit)}
          onClick={() => setView(fit)}
        />
      </div>
    </div>
  );
}
