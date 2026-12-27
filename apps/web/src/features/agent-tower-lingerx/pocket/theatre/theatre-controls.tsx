import {
  Cancel01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import type { Season } from "../../environment";
import { m } from "./theatre.messages";
import type { Action, Playback } from "./transport";

const names = [m.guitar, m.beat, m.bellPlayer] as const;
const timbres = [m.strings, m.wood, m.bells] as const;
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

interface Display {
  t: Translate;
  live: boolean;
  touch: boolean;
  reduced: boolean;
  showTip: boolean;
}

interface HeaderProps extends Display {
  loading: boolean;
  lead: number;
  season: Season;
  festival: boolean;
  onSelect: (festival: boolean) => void;
  onClose: () => void;
}

export function PerformanceHeader({
  t,
  live,
  touch,
  reduced,
  showTip,
  loading,
  lead,
  season,
  festival,
  onSelect,
  onClose,
}: HeaderProps) {
  const shade = live && festival ? canopy[season] : undefined;
  const name = names[lead] ?? m.beat;
  return (
    <>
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
              onClick={() => onSelect(false)}
            >
              {t(m.classic)}
            </button>
            <button
              type="button"
              className={button}
              style={festival ? brass : undefined}
              aria-pressed={festival}
              onClick={() => onSelect(true)}
            >
              {t(m[season])}
            </button>
          </div>
        )}
        <button
          type="button"
          aria-label={t(m.close)}
          title={t(m.close)}
          data-voice-close=""
          className={
            button + " pointer-events-auto size-12 border hover:brightness-110"
          }
          style={enamel}
          onClick={onClose}
        >
          <Icon icon={Cancel01Icon} size={20} />
        </button>
      </header>
    </>
  );
}

interface PlaybackProps extends Display {
  state: Playback;
  muted: boolean;
  motionLocked: boolean;
  act: (action: Action, stamp?: number) => void;
  onMute: () => void;
  onMotion: () => void;
}

export function PlaybackControls({
  t,
  live,
  touch,
  reduced,
  showTip,
  state,
  muted,
  motionLocked,
  act,
  onMute,
  onMotion,
}: PlaybackProps) {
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
  const repair =
    playing || (!live && notice === "media")
      ? m.reconnect
      : live
        ? m.listen
        : muted
          ? m.muted
          : m.reloadPlay;
  const canDirect = live && notice && notice !== "quiet" && notice !== "hidden";
  return (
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
            onClick={onMute}
          >
            <Icon icon={muted ? VolumeOffIcon : VolumeHighIcon} size={18} />
          </button>
          <button
            type="button"
            className={textButton + (live ? " @lg:min-w-25" : " w-24 @lg:w-32")}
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
            disabled={motionLocked}
            onClick={onMotion}
          >
            {t(m.reduced)}
          </button>
        </div>
      </div>
    </div>
  );
}
