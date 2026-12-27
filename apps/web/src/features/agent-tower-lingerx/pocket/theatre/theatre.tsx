import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useId,
  useSyncExternalStore,
} from "react";
import { useT } from "@/i18n/use-translation";
import type { Season } from "../../environment";
import { cast, openVenue } from "./venue";
import type { Action, Playback, transport } from "./transport";
import { m } from "./theatre.messages";
import { PerformanceHeader, PlaybackControls } from "./theatre-controls";
import poster from "./poster.jpg?url";

interface Props {
  guest: string;
  season: Season;
  reduce: boolean;
  onClose: () => void;
}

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
    if (mode === "loading") return;
    const active = document.activeElement;
    // Only hand off the provisional stage or a surface that just went away.
    if (
      active === document.body ||
      active === root.current?.closest("dialog[open]") ||
      active === root.current ||
      active === canvas.current ||
      active === film.current?.parentElement
    ) {
      const target =
        mode === "live" ? canvas.current : film.current?.parentElement;
      target?.focus({ preventScroll: true });
    }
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
  const display = {
    t,
    live,
    touch,
    reduced,
    showTip: live && !state.playing && !state.notice,
  };
  return (
    <section
      aria-label={t(m.title)}
      ref={root}
      tabIndex={-1}
      data-autofocus={loading ? "" : undefined}
      className="@container relative isolate h-full min-h-0 w-full overflow-hidden select-none"
      style={{ backgroundColor: "#19373a", color: "#fff3da" }}
    >
      <span hidden={!live} id={help} className="sr-only">
        {t(touch ? m.touchGuide : m.guide)}
      </span>
      <canvas
        key={guest}
        ref={canvas}
        data-autofocus={live ? "" : undefined}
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
        data-autofocus={mode === "film" ? "" : undefined}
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
      <PerformanceHeader
        {...display}
        loading={loading}
        lead={cast.findIndex((id) => id === guest)}
        season={season}
        festival={festival}
        onSelect={setFestival}
        onClose={() => {
          player.current?.dispose();
          onClose();
        }}
      />
      {!loading && (
        <PlaybackControls
          {...display}
          state={state}
          muted={muted}
          motionLocked={reduce}
          act={act}
          onMute={mute}
          onMotion={() => {
            still = !less;
            setLess(still);
          }}
        />
      )}
    </section>
  );
}
