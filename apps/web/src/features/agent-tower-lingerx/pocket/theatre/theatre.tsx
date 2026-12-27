import {
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  HeadphonesIcon,
  Image01Icon,
  VolumeHighIcon,
  VolumeMute01Icon,
} from "@hugeicons/core-free-icons";
import {
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useId,
} from "react";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import type { Season } from "../../environment";
import { cast, openVenue } from "./venue";
import type { Action, Playback, transport } from "./transport";
import { m } from "./theatre.messages";
import poster from "./poster.jpg?url";

interface Props {
  guest: string;
  season: Season;
  reduce: boolean;
  onClose: () => void;
}

const names = [m.guitar, m.beat, m.bellPlayer] as const;
const timbres = [m.strings, m.wood, m.bells] as const;
const keyActions: Record<string, Action> = {
  Digit1: 0,
  Numpad1: 0,
  Digit2: 1,
  Numpad2: 1,
  Digit3: 2,
  Numpad3: 2,
  Space: "toggle",
  Enter: "toggle",
  NumpadEnter: "toggle",
  KeyR: "reset",
  KeyT: "listen",
  ArrowLeft: "back",
  ArrowRight: "forward",
};
const button =
  "inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-full px-2 hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#fff0b7] disabled:opacity-50 @lg:px-3";
const rail =
  "flex items-center rounded-full border border-[#f8dfad]/30 bg-[#0d2528]/95 p-1 text-xs font-medium shadow-lg @lg:text-sm";
const selected = " aria-pressed:bg-[#fbe4b7] aria-pressed:text-[#32210f]";

// Keep the listener's choices within this page session. Opening the theatre
// never starts playback, even when the previous visit ended mid-phrase.
let quiet = false,
  still = false;

export default function PocketTheatre({
  guest,
  season,
  reduce,
  onClose,
}: Props) {
  const t = useT();
  const help = useId();
  const root = useRef<HTMLElement>(null);
  const player = useRef<ReturnType<typeof transport> | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null),
    film = useRef<HTMLVideoElement>(null);
  const [mode, setMode] = useState<"loading" | "live" | "film">("loading");
  const [festival, setFestival] = useState(false);
  const [muted, setMuted] = useState(quiet);
  const [less, setLess] = useState(still);
  const [state, setState] = useState<Playback>({
    playing: false,
    started: false,
    direct: false,
  });
  const reduced = reduce || less;
  const program = festival ? season : undefined;
  const current = useEffectEvent(() => ({ muted, reduced, season: program }));
  useLayoutEffect(() => {
    const surface = canvas.current!,
      clip = film.current!;
    setMode("loading");
    const close = openVenue(
      surface,
      clip,
      guest,
      current,
      (kind, controller) => {
        player.current = controller;
        setMode(kind);
      },
      setState,
    );
    return () => {
      player.current = null;
      close();
    };
  }, [guest]);
  useLayoutEffect(() => {
    player.current?.configure({ muted, reduced, season: program });
  }, [muted, reduced, program]);
  useLayoutEffect(() => {
    if (mode === "live") canvas.current?.focus({ preventScroll: true });
    if (mode === "film")
      film.current?.parentElement?.focus({ preventScroll: true });
  }, [mode]);

  function mute() {
    quiet = !muted;
    setMuted(quiet);
  }
  function act(action: Action, stamp?: number) {
    player.current?.act(action, stamp);
  }
  const key = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey ||
      event.isComposing
    )
      return;
    const code = event.code;
    if (
      (code === "Space" || code === "Enter" || code === "NumpadEnter") &&
      event.target instanceof Element &&
      event.target.closest("button")
    ) {
      if (event.repeat) event.preventDefault();
      return;
    }
    const action = keyActions[code];
    if (action === undefined && code !== "KeyM") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat && action !== "back" && action !== "forward") return;
    if (action !== undefined) act(action, event.timeStamp);
    else mute();
  });
  useLayoutEffect(() => {
    const element = root.current!;
    const handle = (event: KeyboardEvent) => key(event);
    element.addEventListener("keydown", handle);
    return () => element.removeEventListener("keydown", handle);
  }, []);
  const live = mode === "live",
    loading = mode === "loading";
  const name = names[cast.findIndex((id) => id === guest)] ?? m.beat;
  const { playing, notice } = state;
  const go = playing
    ? m.pause
    : state.started
      ? m.resumePlay
      : live
        ? m.play
        : reduced
          ? m.playAudio
          : m.playFilm;
  const sound = muted ? m.unmute : m.mute;
  const canDirect = live && notice && notice !== "quiet" && notice !== "hidden";
  return (
    <section
      aria-label={t(m.title)}
      ref={root}
      className="@container relative isolate h-full min-h-0 w-full overflow-hidden bg-[#19373a] text-[#fff3da] select-none"
    >
      <span id={help} className="sr-only">
        {t(m.guide)}
      </span>
      <canvas
        key={guest}
        ref={canvas}
        hidden={!live && !loading}
        tabIndex={live ? 0 : -1}
        role="button"
        aria-label={t(m.title)}
        aria-describedby={help}
        aria-keyshortcuts="ArrowLeft ArrowRight Space R M T 1 2 3"
        className="absolute inset-0 h-full w-full touch-none outline-none focus-visible:ring-2 focus-visible:ring-[#ffe5a9] focus-visible:ring-inset"
      />
      <button
        type="button"
        hidden={mode !== "film"}
        aria-label={t(m.filmGuide)}
        onClick={() => act("toggle")}
        className="absolute inset-0 w-full py-20 focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-[#ffe5a9]"
      >
        <video
          muted
          ref={film}
          playsInline
          preload="metadata"
          poster={mode === "film" ? poster : undefined}
          aria-hidden="true"
          className="h-full w-full object-contain"
          style={{ visibility: reduced ? "hidden" : "visible" }}
        />
        {mode === "film" && reduced && (
          <img
            src={poster}
            alt=""
            className="absolute inset-0 h-full w-full object-contain py-20"
          />
        )}
      </button>
      {loading && (
        <p role="status" className="absolute inset-0 grid place-items-center">
          {t(m.loading)}
        </p>
      )}
      <header className="pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 bg-gradient-to-b from-black/45 to-transparent p-3 pb-7 @2xl:p-6 @2xl:pb-12">
        <div className="mr-auto text-left drop-shadow-md">
          <h2 className="font-serif text-lg font-semibold tracking-wide @lg:text-2xl">
            {t(m.title)}
          </h2>
          {!loading && (
            <p className="text-xs text-[#ffe3ae] @lg:mt-1">
              {live
                ? t(m.invited, { name: t(name) })
                : t(reduced ? m.still : m.film)}
            </p>
          )}
        </div>
        {live && (
          <div
            role="group"
            aria-label={t(m.program)}
            className={
              rail +
              " pointer-events-auto absolute top-20 left-1/2 -translate-x-1/2 @lg:static @lg:translate-x-0"
            }
          >
            <button
              type="button"
              className={button + selected}
              aria-pressed={!festival}
              onClick={() => setFestival(false)}
            >
              {t(m.classic)}
            </button>
            <button
              type="button"
              className={button + selected}
              aria-pressed={festival}
              onClick={() => setFestival(true)}
            >
              {t(m[season])}
            </button>
          </div>
        )}
        <button
          type="button"
          aria-label={t(m.close)}
          title={t(m.close)}
          className={
            button +
            " pointer-events-auto size-12 border border-[#f8dfad]/30 bg-[#0d2528]/95 shadow-md"
          }
          onClick={() => {
            player.current?.dispose();
            onClose();
          }}
        >
          <Icon icon={Cancel01Icon} size={20} />
        </button>
      </header>
      {!loading && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-2 bg-gradient-to-t from-black/40 to-transparent px-1 pt-5 pb-3 @lg:pb-5">
          {notice && (
            <div
              className={
                rail + " pointer-events-auto max-w-full gap-2 rounded-2xl pl-4"
              }
            >
              <span role="status" className="py-1 pr-2">
                {t(m[notice])}
              </span>
              {canDirect && (
                <button
                  type="button"
                  className={button + " bg-white/10 text-[#ffe3ae]"}
                  onClick={() => act("direct")}
                >
                  {t(m.direct)}
                </button>
              )}
            </div>
          )}
          {live && !playing && !notice && (
            <p className="rounded-full bg-[#0d2528]/80 px-3 py-1 text-xs [@media(max-height:560px)]:hidden">
              {t(m.hint)}
            </p>
          )}
          <div
            className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-2"
            onClickCapture={(event) => {
              // A mouse activation should leave Space on the stage. Preserve native
              // button semantics for keyboard and assistive-technology activation.
              if (event.detail > 0 && live)
                canvas.current?.focus({ preventScroll: true });
            }}
          >
            {live && (
              <div
                role="group"
                aria-label={t(m.solo)}
                className={
                  rail +
                  " [@media(max-height:560px)]:hidden" +
                  (playing || notice ? " invisible pointer-events-none" : "")
                }
              >
                {([0, 1, 2] as const).map((index) => (
                  <button
                    key={index}
                    type="button"
                    className={
                      button + (state.solo === index ? " bg-white/20" : "")
                    }
                    aria-keyshortcuts={String(index + 1)}
                    title={t(names[index])}
                    onClick={(e) => act(index, e.timeStamp)}
                  >
                    <span className="text-[#ffd891] tabular-nums">
                      {index + 1}
                    </span>
                    {t(timbres[index])}
                  </button>
                ))}
              </div>
            )}
            <div
              role="group"
              aria-label={t(m.controls)}
              className={rail + " max-w-full flex-wrap justify-center"}
            >
              <button
                type="button"
                className={
                  button +
                  " min-w-30 bg-[#fbe4b7] font-semibold text-[#32210f] enabled:hover:bg-[#fff1ca] @lg:min-w-38"
                }
                aria-keyshortcuts="Space"
                onClick={() => act("toggle")}
              >
                <Icon icon={playing ? PauseIcon : PlayIcon} />
                {t(go)}
              </button>
              <button
                type="button"
                className={button + " min-w-10"}
                aria-label={t(m.reset)}
                title={t(m.reset)}
                aria-keyshortcuts="R"
                onClick={() => act("reset")}
              >
                <Icon icon={RefreshIcon} />
              </button>
              <button
                type="button"
                className={button + " min-w-10"}
                aria-label={t(sound)}
                title={t(sound)}
                aria-keyshortcuts="M"
                onClick={mute}
              >
                <Icon icon={muted ? VolumeMute01Icon : VolumeHighIcon} />
              </button>
              <button
                type="button"
                className={button + " min-w-10 @lg:min-w-25"}
                title={t(playing || !live ? m.reconnect : m.listen)}
                aria-keyshortcuts="T"
                onClick={() => act("listen")}
              >
                <Icon icon={HeadphonesIcon} className="@lg:hidden" />
                <span className="sr-only @lg:not-sr-only">
                  {t(playing || !live ? m.reconnect : m.listen)}
                </span>
              </button>
              <button
                type="button"
                className={button + selected + " min-w-10"}
                title={t(m.reduced)}
                aria-pressed={reduced}
                disabled={reduce}
                onClick={() => {
                  still = !less;
                  setLess(still);
                }}
              >
                <Icon icon={Image01Icon} className="@lg:hidden" />
                <span className="sr-only @lg:not-sr-only">{t(m.reduced)}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
