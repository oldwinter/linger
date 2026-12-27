import {
  MaximizeScreenIcon,
  MinimizeScreenIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  ListViewIcon,
  PlayIcon,
} from "@hugeicons/core-free-icons";
import { useRef, useState, useLayoutEffect, type KeyboardEvent } from "react";
import { useTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";
import { AlbumButton } from "./album-button";
import { family, m, players } from "./album.messages";
import PocketMini from "./mini";
import { Photograph, type PhotographHandle } from "./photograph";
import { Portrait } from "./portrait";
import { Roster } from "./roster";
import { cast, leads, step, type Player } from "./seating";

interface AlbumProps {
  figure?: string;
  guest: string;
  onPlay: (id: string) => void;
  onClose: () => void;
}

function number(index: number) {
  return String(index + 1).padStart(2, "0");
}

function portraitPaper(dark: boolean) {
  return {
    "--album-focus": dark ? undefined : "#9e4c11",
    backgroundImage: dark
      ? "linear-gradient(to bottom right in oklab, #364b49, #233d3c, #172a29)"
      : "linear-gradient(to bottom right in oklab, #fffbed, #f7ecd2, #e8d3aa)",
    color: dark ? "#fdefcf" : "#183836",
    boxShadow: dark
      ? "var(--town-shadow-lg)"
      : "0 7px 18px #031d1d66, inset 0 0 0 5px #fffaec44",
    outline: dark ? "1px solid #edce8f88" : "1px solid #a37e3f80",
    outlineOffset: -6,
  };
}

function RecordLabel() {
  return (
    <div
      aria-hidden="true"
      className="hidden size-12 shrink-0 place-items-center rounded-full @[490px]:grid"
      style={{
        backgroundImage:
          "repeating-radial-gradient(#243437 0 1px, #10191f 1px 3px)",
        boxShadow: "0 0 0 1px #d7b579, 0 3px 5px #03121288",
      }}
    >
      <span
        className="size-5 rounded-full border"
        style={{
          borderColor: "#ffc382",
          backgroundImage:
            "radial-gradient(circle, #102c2d 0 2px, #dd824a 2px 6px, #efac5e 6px)",
        }}
      />
    </div>
  );
}

function GoldRule() {
  return (
    <div
      aria-hidden="true"
      className="mx-5 hidden flex-1 items-center justify-center gap-2 @[700px]:flex"
      style={{ color: "#e3bb7d" }}
    >
      <span
        className="h-px flex-1"
        style={{
          backgroundImage:
            "linear-gradient(to right in oklab, transparent, currentColor)",
        }}
      />
      {[4, 8, 4].map((size, i) => (
        <span
          key={i}
          className="rotate-45 bg-current"
          style={{ width: size, height: size }}
        />
      ))}
      <span
        className="h-px flex-1"
        style={{
          backgroundImage:
            "linear-gradient(to left in oklab, transparent, currentColor)",
        }}
      />
    </div>
  );
}

function GuestSelector({
  lead,
  hidden,
  short,
  onSelect,
  onPlay,
}: {
  lead: Player;
  hidden: boolean;
  short: boolean;
  onSelect: (id: Player) => void;
  onPlay: AlbumProps["onPlay"];
}) {
  const t = useT();
  return (
    <footer
      hidden={hidden}
      inert={hidden}
      className={
        "grid shrink-0 gap-2 border-t pt-2 " +
        (short
          ? "grid-cols-[auto_1fr_auto] items-center"
          : "grid-cols-1 @[700px]:grid-cols-[auto_1fr_auto] @[700px]:items-center @[700px]:gap-3 @[700px]:pt-4")
      }
      style={{ borderColor: "#e8c3836e" }}
    >
      <div
        className={
          short
            ? "block"
            : "flex items-baseline justify-between gap-2 @[700px]:block"
        }
      >
        <h3 className="font-serif text-base @[950px]:text-xl">{t(m.invite)}</h3>
        <p
          className="text-[11px] tracking-wide @[950px]:text-xs"
          style={{ color: "#f4d9ab" }}
        >
          {t(m.once)}
        </p>
      </div>
      <div
        role="group"
        aria-label={t(m.invite)}
        className="grid grid-cols-3 items-stretch justify-center gap-1.5 @[700px]:mx-auto @[700px]:w-full @[700px]:max-w-xl @[950px]:gap-4"
      >
        {leads.map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={lead === id}
            className={
              "flex min-h-11 items-center justify-center gap-1 rounded-lg border border-transparent px-1 py-1 text-xs leading-tight text-balance hover:bg-white/8 " +
              (short
                ? "flex-row @max-[740px]:gap-0.5 @max-[740px]:px-0.5 @max-[740px]:text-[11px]"
                : "flex-col @[1050px]:flex-row @[1050px]:gap-2 @[1050px]:rounded-full @[1050px]:py-2")
            }
            style={
              lead === id
                ? {
                    borderColor: "#f4d295",
                    backgroundColor: "rgb(255 232 189 / 12%)",
                  }
                : undefined
            }
            onClick={() => onSelect(id)}
          >
            <PocketMini
              figure={id}
              color={lead === id ? "#f9cf85" : "#d6e1ce"}
            />
            {t(players[id])}
          </button>
        ))}
      </div>
      <button
        type="button"
        className={
          "inline-flex min-h-11 items-center justify-center gap-2 rounded-full border px-4 text-sm font-semibold hover:brightness-110 active:translate-y-px @[950px]:px-6" +
          (short
            ? " @max-[740px]:w-40 @max-[740px]:px-2 @max-[740px]:leading-tight @max-[740px]:text-balance"
            : "")
        }
        style={{
          borderColor: "#ffe5ad",
          backgroundImage:
            "linear-gradient(to bottom in oklab, #ffe6ab, #dfaf66)",
          color: "#183533",
          boxShadow: "0 3px 0 #a9793d, 0 5px 8px #061d1e66",
        }}
        onClick={() => onPlay(lead)}
      >
        <Icon icon={PlayIcon} className={short ? "shrink-0" : undefined} />
        {t(m.play, { name: t(players[lead]) })}
      </button>
    </footer>
  );
}

export default function PocketAlbum({
  figure,
  guest,
  onPlay,
  onClose,
}: AlbumProps) {
  const t = useT();
  const dark = useTheme().resolved === "dark";
  const sleeve = useRef<HTMLElement>(null);
  const [layout, setLayout] = useState<"wide" | "tall" | "short">("wide");
  const short = layout === "short";
  useLayoutEffect(() => {
    const el = sleeve.current!;
    function measure() {
      const width = el.clientWidth;
      setLayout(
        width >= 610 && el.clientHeight < 570
          ? "short"
          : width < 700
            ? "tall"
            : "wide",
      );
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  const photo = useRef<PhotographHandle>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [roster, setRoster] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const owner = cast.findIndex((s) => s.id === figure);
  const [lead, setLead] = useState<Player>(
    () => leads.find((id) => id === guest) ?? "beat_12",
  );
  const [index, setIndex] = useState(() =>
    owner >= 0 ? owner : cast.findIndex((s) => s.id === lead),
  );
  const seat = cast[index]!;
  const caption = (
    <>
      <span>
        {number(index)} / {cast.length}
      </span>
      {owner === index && <span>{t(m.mine)}</span>}
    </>
  );

  function closeRoster() {
    setRoster(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function rosterKey(e: KeyboardEvent) {
    if (!roster || e.key === "Tab") return;
    e.stopPropagation();
    if (e.key === "Escape" && !isImeComposition(e)) {
      e.preventDefault();
      closeRoster();
    }
  }
  function select(next: number, zoom?: number) {
    setIndex(next);
    photo.current?.locate(cast[next]!, zoom);
  }

  const sleeveStyle = {
    "--album-focus": "#ffbd51",
    backgroundColor: dark ? "#082727" : "#103b39",
    color: "#fff0cd",
  };
  return (
    <section
      ref={sleeve}
      aria-label={t(m.title)}
      className="@container relative size-full min-h-0 overflow-auto overscroll-contain [&_:focus-visible]:outline-3 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-(color:--album-focus)"
      style={sleeveStyle}
    >
      <div
        data-roster={roster}
        className={
          "relative flex h-full data-[roster=true]:min-h-60 flex-col " +
          (short
            ? "min-h-[320px] gap-2 px-5 py-3"
            : "min-h-[616px] gap-3 px-5 py-4 @[700px]:min-h-[448px] @[700px]:gap-5 @[700px]:px-7 @[950px]:px-10 @[950px]:py-6")
        }
        style={{
          backgroundImage:
            "radial-gradient(ellipse at 35% 0%, #42867d7a, transparent 75%), repeating-linear-gradient(117deg, #e0dac306 0 1px, transparent 1px 4px)",
          boxShadow: "inset 0 0 0 1px #e7c98eaa",
        }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-1.5 border"
          style={{ borderColor: "#dfbd7f80" }}
        />
        <header className="flex shrink-0 items-center gap-2 @[700px]:gap-4">
          <RecordLabel />
          <div className="mr-auto">
            <h2 className="font-serif text-xl leading-tight font-medium tracking-tight @[700px]:text-3xl @[1050px]:text-4xl">
              {t(m.title)}
            </h2>
            <p
              className="mt-0.5 text-[11px] tracking-wide @[700px]:text-xs"
              style={{ color: "#f2d6a5" }}
            >
              {t(m.edition)}
            </p>
          </div>
          <GoldRule />
          <button
            ref={trigger}
            onKeyDown={rosterKey}
            type="button"
            aria-expanded={roster}
            onClick={() => (roster ? closeRoster() : setRoster(true))}
            className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border px-2 text-xs hover:bg-white/10 @[700px]:px-4"
            style={{ borderColor: "#f7d79770" }}
          >
            <Icon icon={roster ? ArrowLeft01Icon : ListViewIcon} />
            {t(roster ? m.return : m.roster)}
          </button>
          <AlbumButton
            icon={Cancel01Icon}
            label={t(m.close)}
            data-voice-close=""
            onKeyDown={rosterKey}
            onClick={onClose}
          />
        </header>
        {roster && (
          <Roster
            onKeyDown={rosterKey}
            initialIndex={index}
            onSelect={(i) => {
              select(i);
              closeRoster();
            }}
          />
        )}
        <div
          hidden={roster}
          inert={roster}
          className={
            expanded
              ? "flex min-h-0 flex-1"
              : short
                ? "grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(18rem,45%)] gap-4"
                : "grid min-h-0 flex-1 grid-rows-[minmax(212px,1.55fr)_minmax(144px,1fr)] gap-2 @[700px]:grid-cols-[minmax(0,1fr)_minmax(222px,25%)] @[700px]:grid-rows-1 @[700px]:gap-6 @[1000px]:gap-9"
          }
        >
          <div className={expanded ? "hidden" : "contents"}>
            <Photograph
              ref={photo}
              index={index}
              onSelect={select}
              onFind={owner >= 0 ? () => select(owner, 2.8) : undefined}
            />
          </div>
          <div
            className={
              (expanded
                ? "grid-rows-[minmax(0,1fr)_auto] @[610px]:grid-cols-[minmax(0,1fr)_32%] @[610px]:grid-rows-1"
                : short
                  ? "grid-cols-[minmax(0,1fr)_minmax(10rem,57%)]"
                  : "grid-cols-[43%_1fr] @[700px]:grid-cols-1 @[700px]:grid-rows-[auto_minmax(0,1fr)_auto]") +
              " relative grid w-full min-h-0 items-center gap-1 rounded-xs p-3 @[700px]:gap-2 @[700px]:p-5"
            }
            style={portraitPaper(dark)}
          >
            <div
              className={
                "absolute top-1.5 left-1.5 z-10" +
                (short && !expanded
                  ? ""
                  : " @[700px]:right-2 @[700px]:left-auto")
              }
            >
              <AlbumButton
                label={t(expanded ? m.shrink : m.enlarge)}
                icon={expanded ? MinimizeScreenIcon : MaximizeScreenIcon}
                onClick={() => setExpanded(!expanded)}
              />
            </div>
            {layout === "wide" && (
              <div
                className={
                  (expanded ? "absolute top-5 left-5 " : "pr-8 ") +
                  "flex items-center gap-3 text-xs font-medium tabular-nums"
                }
              >
                {caption}
                <span
                  className="h-px flex-1"
                  style={{ backgroundColor: "#b99353aa" }}
                />
              </div>
            )}
            <Portrait seat={seat} dark={dark} />
            <div className="min-w-0 text-center">
              <div aria-live="polite" aria-atomic="true">
                {layout !== "wide" && (
                  <div className="flex items-center justify-center gap-2 text-[11px] tabular-nums">
                    {caption}
                  </div>
                )}
                <h3 className="my-1 font-serif text-xl leading-tight font-medium text-balance @[900px]:text-2xl @[1150px]:text-3xl">
                  {t(players[seat.id])}
                </h3>
                <p className="text-xs">
                  {t(m.seat, { row: seat.row, seat: seat.seat })}
                </p>
              </div>
              <div className="mt-1 flex items-center justify-center gap-1 @[700px]:mt-3">
                <AlbumButton
                  icon={ArrowLeft01Icon}
                  label={t(m.previous)}
                  onClick={() => select(step(index, "ArrowLeft")!)}
                />
                <span className="text-[11px] tracking-wide">
                  {t(family(seat.id))}
                </span>
                <AlbumButton
                  icon={ArrowRight01Icon}
                  label={t(m.next)}
                  onClick={() => select(step(index, "ArrowRight")!)}
                />
              </div>
            </div>
          </div>
        </div>
        <GuestSelector
          lead={lead}
          hidden={roster}
          short={short}
          onSelect={(id) => {
            setLead(id);
            select(cast.findIndex((s) => s.id === id));
          }}
          onPlay={onPlay}
        />
      </div>
    </section>
  );
}
