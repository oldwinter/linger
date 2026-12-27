import {
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useId,
  useSyncExternalStore,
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
const control =
  "inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-full hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-current disabled:opacity-50 @lg:px-3";
const button = control + " px-2";
const textButton = control + " min-w-10 px-1";
const rail =
  "flex items-center rounded-full border p-1 text-xs font-medium @lg:text-sm";
// Keep the brass and enamel finishes local to the lazy theatre chunk.
const enamel = {
  backgroundColor: "rgba(13,37,40,.95)",
  borderColor: "rgba(248,223,173,.3)",
  boxShadow: "0 6px 14px -4px rgba(0,0,0,.22)",
};
const brass = {
  backgroundColor: "#fbe4b7",
  color: "#32210f",
  outlineColor: "#fff3da",
};
const gold = { color: "#ffe3ae" };
const canopy = {
  spring: "#43132a",
  summer: "#063742",
  autumn: "#241d3a",
  winter: "#082a51",
};
const touchQuery = "(pointer: coarse), (hover: none)";
function watchPointer(update: () => void) {
  const media = window.matchMedia(touchQuery);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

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
  const touch = useSyncExternalStore(
    watchPointer,
    () => window.matchMedia(touchQuery).matches,
    () => false,
  );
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
  // A layout effect can grab the canvas before Strict Mode's passive cleanup
  // and leave the second mount holding a deliberately lost WebGL context.
  useEffect(() => {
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
    // Pointer activations return Space to the stage. Preserve native button
    // semantics for keyboard and assistive technology.
    const focus = (event: MouseEvent) => {
      if (event.detail === 0 && event.target === canvas.current)
        player.current?.act("toggle");
      if (event.detail > 0 && canvas.current?.tabIndex === 0)
        canvas.current.focus({ preventScroll: true });
    };
    element.addEventListener("keydown", handle);
    element.addEventListener("click", focus, true);
    return () => {
      element.removeEventListener("keydown", handle);
      element.removeEventListener("click", focus, true);
    };
  }, []);
  const live = mode === "live",
    loading = mode === "loading";
  const shade = live && program ? canopy[program] : undefined;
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
  const repair = playing || !live ? m.reconnect : m.listen;
  const showTip = live && !playing && !notice;
  const canDirect = live && notice && notice !== "quiet" && notice !== "hidden";
  return (
    <section
      aria-label={t(m.title)}
      ref={root}
      className="@container relative isolate h-full min-h-0 w-full overflow-hidden select-none"
      style={{ backgroundColor: "#19373a", color: "#fff3da" }}
    >
      <span hidden={!live} id={help} className="sr-only">
        {t(touch ? m.touchGuide : m.guide)}
      </span>
      <canvas
        key={guest}
        ref={canvas}
        hidden={!live && !loading}
        tabIndex={live ? 0 : -1}
        role="button"
        aria-label={t(m.title)}
        aria-describedby={help}
        aria-keyshortcuts={
          touch ? undefined : "ArrowLeft ArrowRight Space R M T 1 2 3"
        }
        className="absolute inset-0 h-full w-full touch-none focus-visible:outline-2 focus-visible:-outline-offset-4"
        style={{ outlineColor: "#ffe5a9" }}
      />
      <button
        type="button"
        hidden={mode !== "film"}
        aria-label={t(m.filmGuide)}
        onClick={() => act("toggle")}
        className="absolute inset-0 w-full py-20 focus-visible:outline-2 focus-visible:-outline-offset-4"
        style={{ outlineColor: "#ffe5a9" }}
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
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0"
        style={{
          height: "clamp(85px, 15vh, 148px)",
          backgroundImage: shade
            ? `linear-gradient(to right, ${shade} 64%, transparent), linear-gradient(to left, ${shade} 72%, transparent)`
            : "linear-gradient(to bottom, rgba(5,25,29,.48), transparent)",
          backgroundSize: shade ? "398px 100%, 452px 100%" : undefined,
          backgroundRepeat: "no-repeat",
          backgroundPosition: "top left, top right",
          maskImage: shade
            ? "linear-gradient(black 76%, transparent)"
            : undefined,
        }}
      />
      <header className="pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 p-3 @4xl:p-6">
        <div
          className="mr-auto text-left"
          style={{ textShadow: "0 2px 4px rgba(0,0,0,.45)" }}
        >
          <h2 className="font-serif text-lg font-semibold tracking-wide @4xl:text-2xl">
            {t(m.title)}
          </h2>
          {!loading && (
            <p className="text-xs @lg:mt-1" style={gold}>
              {live
                ? t(m.invited, { name: t(name) })
                : t(reduced ? m.still : m.film)}
            </p>
          )}
          {touch && showTip && (
            <p
              className="absolute top-full hidden max-w-32 text-xs text-balance [@media(min-width:512px)_and_(max-height:560px)]:block"
              style={{
                textShadow: "0 1px 4px #06171a",
                backgroundColor: shade,
                boxShadow: shade ? `0 0 10px 6px ${shade}` : undefined,
              }}
            >
              {t(m.touchHint)}
            </p>
          )}
        </div>
        {live && (
          <div
            role="group"
            style={enamel}
            aria-label={t(m.program)}
            className={
              rail +
              " pointer-events-auto absolute top-20 left-1/2 w-max -translate-x-1/2 @lg:static @lg:translate-x-0"
            }
          >
            <button
              type="button"
              className={button}
              style={!festival ? brass : undefined}
              aria-pressed={!festival}
              onClick={() => setFestival(false)}
            >
              {t(m.classic)}
            </button>
            <button
              type="button"
              className={button}
              style={festival ? brass : undefined}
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
            button + " pointer-events-auto size-12 border hover:brightness-110"
          }
          style={enamel}
          onClick={() => {
            player.current?.dispose();
            onClose();
          }}
        >
          <Icon icon={Cancel01Icon} size={20} />
        </button>
      </header>
      {!loading && (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-2 px-1 pt-5 pb-3 @4xl:pb-5"
          style={{
            background: "linear-gradient(to top, rgba(0,0,0,.4), transparent)",
          }}
        >
          {notice && (
            <div
              style={enamel}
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
                  className={button + " bg-white/10"}
                  style={gold}
                  onClick={() => act("direct")}
                >
                  {t(m.direct)}
                </button>
              )}
            </div>
          )}
          {showTip && (
            <p
              style={{ backgroundColor: "rgba(13,37,40,.8)" }}
              className="rounded-full px-3 py-1 text-xs [@media(max-height:560px)]:hidden"
            >
              {t(touch ? m.touchHint : m.hint)}
            </p>
          )}
          <div className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-2">
            {live && (
              <div
                role="group"
                style={enamel}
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
                    aria-keyshortcuts={touch ? undefined : String(index + 1)}
                    title={t(names[index])}
                    onClick={(e) => act(index, e.timeStamp)}
                  >
                    {!touch && (
                      <span className="tabular-nums" style={gold}>
                        {index + 1}
                      </span>
                    )}
                    {t(timbres[index])}
                  </button>
                ))}
              </div>
            )}
            <div
              role="group"
              style={enamel}
              aria-label={t(m.controls)}
              className={rail + " max-w-full flex-wrap justify-center"}
            >
              <button
                type="button"
                className={
                  button +
                  " min-w-10 font-semibold hover:brightness-110 @lg:min-w-38"
                }
                style={brass}
                aria-label={t(go)}
                title={t(go)}
                aria-keyshortcuts={touch ? undefined : "Space"}
                onClick={() => act("toggle")}
              >
                <Icon icon={playing ? PauseIcon : PlayIcon} />
                <span className="hidden @sm:inline">{t(go)}</span>
              </button>
              <button
                type="button"
                className={button + " min-w-10"}
                aria-label={t(m.reset)}
                title={t(m.reset)}
                aria-keyshortcuts={touch ? undefined : "R"}
                onClick={() => act("reset")}
              >
                <Icon icon={RefreshIcon} />
              </button>
              <button
                type="button"
                className={button + " min-w-10"}
                aria-label={t(sound)}
                title={t(sound)}
                aria-keyshortcuts={touch ? undefined : "M"}
                onClick={mute}
              >
                <Icon icon={muted ? VolumeOffIcon : VolumeHighIcon} size={18} />
              </button>
              <button
                type="button"
                className={textButton + " @lg:min-w-25"}
                title={t(repair)}
                aria-keyshortcuts={touch ? undefined : "T"}
                onClick={() => act("listen")}
              >
                {t(repair)}
              </button>
              <button
                type="button"
                className={textButton}
                style={reduced ? brass : undefined}
                title={t(m.reduced)}
                aria-pressed={reduced}
                disabled={reduce}
                onClick={() => {
                  still = !less;
                  setLess(still);
                }}
              >
                {t(m.reduced)}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
