import type { Vector2 } from "three";
import type { Season } from "../../environment";
import { bindCrank, type Grip } from "./crank";
import { clamp, fade, fromTurns, turns } from "./score.js";
import { voiceBox } from "./audio.js";
import mixUrl from "./mix.wav?url";
import filmUrl from "./offline.mp4?url";

export interface Accent {
  actor: number;
  value: number;
}
export interface Frame {
  time: number;
  fixed: number;
  reduced: boolean;
  season?: Season;
  greeting: number;
  accent?: Accent;
}
export interface Stage {
  draw(frame: Frame): Grip;
  resize(): void;
  dispose(): void;
  hit(point: Vector2): number;
  grip(point: Vector2): Vector2;
}
export type Notice =
  | "permission"
  | "clock"
  | "interrupted"
  | "unsupported"
  | "media"
  | "hidden"
  | "quiet"
  | "bell"
  | "resume"
  | "kept";
export interface Sound {
  wake(): Promise<void> | undefined;
  run(time: number): number;
  exchange(
    origin: number,
    done: (origin: number) => void,
    unavailable: () => void,
  ): boolean;
  hush(keep?: boolean): void;
  cancelSolos(): void;
  reset(): void;
  mute(on: boolean): void;
  solo(note: number, time: number): void;
  tick(kind: "grab"): void;
  cross(start: number, end: number): void;
  now(): number;
  close(): void;
}
export interface Settings {
  reduced: boolean;
  muted: boolean;
  season?: Season;
}
export interface Playback {
  playing: boolean;
  started: boolean;
  direct: boolean;
  notice?: Notice;
  solo?: number;
}
export type Action =
  | "toggle"
  | "reset"
  | "listen"
  | "direct"
  | "back"
  | "forward"
  | 0
  | 1
  | 2;

export function transport(
  canvas: HTMLCanvasElement,
  film: HTMLVideoElement,
  live: { stage: Stage; wav: ArrayBuffer } | undefined,
  settings: Settings,
  update: (info: Playback) => void,
) {
  const events = new AbortController(),
    { signal } = events;
  const stage = live?.stage;
  const audio = live ? voiceBox(live.wav, failure) : undefined;
  let { muted, reduced, season } = settings;
  let direct = false,
    playing = false,
    time = 0,
    phase = 0,
    fixed = 1;
  let view: { at: number; from: number; to: number } | undefined;
  let glide: { at: number; v: number } | undefined;
  let reply: { at: number; actor: number } | undefined;
  let greeting = stage && !reduced ? performance.now() : undefined;
  let start: number | undefined, notice: Notice | undefined;
  let raf: number | undefined,
    alarm: number | undefined,
    mediaTimer: number | undefined;
  let generation = 0;
  let media: HTMLMediaElement | undefined;
  let grip: Grip;
  let visible = true;
  const canPlay = () =>
    !signal.aborted && !document.hidden && document.hasFocus() && visible;
  function publish() {
    if (!signal.aborted)
      update({
        playing,
        started: time > 0,
        direct,
        notice,
        solo: reply?.actor,
      });
  }
  function message(reason: Notice) {
    notice = reason;
    publish();
  }
  function paint(now = performance.now()) {
    if (!stage || signal.aborted || !visible || document.hidden) return;
    let bow = 0;
    if (greeting !== undefined) {
      const age = now - greeting;
      bow = fade(age, 120, 470) * (1 - fade(age, 470, 985));
      if (age >= 985) greeting = undefined;
    }
    let accent: Accent | undefined;
    if (reply) {
      const age = now - reply.at;
      if (age >= 465) {
        reply = undefined;
        publish();
      } else
        accent = {
          actor: reply.actor,
          value: fade(age, 0, 94) * (1 - fade(age, 112, 465)),
        };
    }
    grip = stage.draw({ time, fixed, reduced, season, greeting: bow, accent });
  }
  function unschedule() {
    if (raf !== undefined) cancelAnimationFrame(raf);
    window.clearTimeout(alarm);
    raf = alarm = undefined;
  }
  // A dropped first rAF must not leave the control stuck after the score ends.
  // Both callbacks sample the same audio clock. Neither can start a sound.
  function schedule() {
    if (raf !== undefined || signal.aborted) return;
    const token = generation;
    const tick = (now: number) => {
      if (token !== generation || raf !== id) return;
      unschedule();
      if (!canPlay()) return lose();
      if (playing && start !== undefined) {
        time = Math.max(time, clock() - start);
        if (time >= 12) return reset();
        phase = turns(time);
      }
      if (view) {
        const u = fade(now - view.at, 0, 420);
        fixed = view.from + (view.to - view.from) * u;
        if (u >= 1) view = undefined;
      }
      if (glide) {
        const k = Math.exp(-Math.max(0, now - glide.at) / 83);
        advance(0.083 * glide.v * (1 - k), false);
        glide.v *= k;
        glide.at = now;
        if (Math.abs(glide.v) < 0.017) glide = undefined;
      }
      if (!reduced || !playing || view || reply) paint(now);
      if (playing || view || glide || reply || greeting !== undefined)
        schedule();
    };
    const id = requestAnimationFrame(tick);
    raf = id;
    alarm = window.setTimeout(() => tick(performance.now()), 210);
  }
  function clock() {
    if (media) return media.currentTime;
    return muted ? performance.now() / 1000 : (audio?.now() ?? 0);
  }
  function pull(to: number) {
    if (!stage || reduced || time < 0.14 || fixed === to) {
      fixed = to;
      view = undefined;
      return;
    }
    view = { at: performance.now(), from: fixed, to };
    schedule();
  }
  function stop(keepSolos = false) {
    generation++;
    if (playing && start !== undefined) {
      time = clamp(Math.max(time, clock() - start), 0, 12);
      phase = turns(time);
    }
    window.clearTimeout(mediaTimer);
    if (media) {
      media.onended = null;
      media.onerror = null;
      media.pause();
      if (media !== film) {
        media.removeAttribute("src");
        media.load();
      }
      media = undefined;
    }
    playing = false;
    start = greeting = glide = view = reply = notice = undefined;
    audio?.hush(keepSolos);
    unschedule();
    crank?.clear();
  }
  function reset() {
    stop();
    audio?.reset();
    time = phase = 0;
    fixed = 1;
    if (!stage) film.currentTime = 0;
    publish();
    paint();
  }
  function lose() {
    stop();
    audio?.close();
    fixed = 1;
    publish();
  }
  function failure(reason: Notice) {
    stop();
    audio?.close();
    direct = false;
    fixed = 1;
    message(reason);
    if (canPlay()) paint();
  }
  function startMedia(token: number) {
    audio?.close();
    const element = stage ? new Audio(mixUrl) : film;
    media = element;
    element.muted = muted;
    if (element.error) element.load();
    element.currentTime = time;
    const failed = () => {
      if (token === generation) failure("media");
    };
    let last = time,
      lastChange = performance.now();
    function check() {
      if (token !== generation) return;
      if (!canPlay()) return lose();
      if (element.currentTime > last) {
        last = element.currentTime;
        lastChange = performance.now();
      } else if (!element.ended && performance.now() - lastChange > 2600)
        return failed();
      mediaTimer = window.setTimeout(check, 200);
    }
    element.onerror = failed;
    element.onended = () => {
      if (token === generation) reset();
    };
    mediaTimer = window.setTimeout(check, 200);
    void element.play().then(() => {
      if (token !== generation) return;
      if (!canPlay()) return lose();
      start = 0;
      pull(0);
      paint();
      schedule();
    }, failed);
  }
  function begin() {
    stop();
    if (!canPlay()) return message("hidden");
    const token = generation;
    if (time > 11.995) time = phase = 0;
    playing = true;
    publish();
    const play = () => {
      if (token !== generation) return;
      if (!canPlay()) return lose();
      start = muted ? clock() - time : audio?.run(time);
      pull(0);
      paint();
      schedule();
    };
    try {
      if (!stage || (direct && !muted)) return startMedia(token);
      const wake = muted ? undefined : audio?.wake();
      if (wake)
        void wake.then(play).catch(() => {
          if (token === generation) failure("permission");
        });
      else play();
    } catch {
      failure(media ? "media" : "unsupported");
    }
  }
  function toggle() {
    if (!playing) return begin();
    stop();
    publish();
    pull(1);
    paint();
  }
  function listen() {
    if (muted) return message("quiet");
    if (!audio) {
      stop();
      film.load();
      return begin();
    }
    const token = generation;
    if (
      playing &&
      start !== undefined &&
      !direct &&
      audio.exchange(
        start,
        (origin) => {
          if (token === generation) {
            start = origin;
            message("resume");
          }
        },
        () => {
          if (token === generation) message("kept");
        },
      )
    )
      return;
    const resume = playing;
    stop();
    audio.close();
    direct = false;
    if (resume) return begin();
    respond(2, performance.now());
    if (!notice) message("bell");
  }
  function advance(delta: number, audible = true) {
    const end = phase + delta;
    if (audible) audio?.cross(phase, end);
    phase = ((end % 12) + 12) % 12;
    time = fromTurns(phase);
    if (audible) publish();
  }
  function wind() {
    if (muted || !audio || !canPlay()) return false;
    try {
      void audio.wake();
      return true;
    } catch {
      failure("unsupported");
      return false;
    }
  }
  function step(delta: number) {
    if (
      playing ||
      view ||
      reply ||
      glide ||
      crank?.active() ||
      greeting !== undefined
    )
      stop();
    else audio?.cancelSolos();
    fixed = 1;
    notice = undefined;
    if (wind() && time === 0) audio?.tick("grab");
    advance(delta);
    paint();
  }
  function respond(actor: number, stamp: number) {
    if (!audio || playing || crank?.active() || !canPlay()) return;
    stop(true);
    fixed = 1;
    const now = performance.now();
    if (!muted) {
      try {
        audio.solo(
          [7, 4, 0][actor]!,
          stamp > 0 && stamp <= now + 8 ? stamp : now,
        );
      } catch {
        return failure("unsupported");
      }
    }
    reply = { actor, at: now };
    publish();
    schedule();
  }
  const crank = stage
    ? bindCrank(canvas, signal, {
        position: () => grip,
        grip: stage.grip,
        grab() {
          const caught = !!glide;
          stop();
          fixed = 1;
          if (wind() && !caught) audio?.tick("grab");
          publish();
          paint();
          return caught;
        },
        advance(delta) {
          advance(delta);
          paint();
        },
        release(velocity) {
          if (!reduced && Math.abs(velocity) > 0.24) {
            glide = { at: performance.now(), v: velocity };
            schedule();
          }
        },
        hit(p, e) {
          const actor = playing ? -1 : stage.hit(p);
          if (actor >= 0) respond(actor, e.timeStamp);
          else toggle();
        },
        cancel: lose,
      })
    : undefined;
  function resize() {
    if (crank?.active()) lose();
    stage?.resize();
    paint();
  }
  const observer = new ResizeObserver(resize);
  if (stage) observer.observe(canvas);
  else film.src = filmUrl;
  function syncVisibility(entries: IntersectionObserverEntry[] = []) {
    if (signal.aborted) return;
    // A single delivery can contain a whole trip offscreen and back.
    // Preserve the interruption, then redraw at the final visibility without
    // restarting playback or accepting a pending wake from the previous run.
    visible = entries.at(-1)?.isIntersecting ?? visible;
    if (!canPlay() || entries.some((entry) => !entry.isIntersecting)) lose();
    // A hidden resize clears the canvas. Restore its still frame even if
    // the host has become visible before regaining focus.
    paint();
  }
  const visibility = () => syncVisibility();
  const intersection =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(syncVisibility)
      : undefined;
  intersection?.observe(stage ? canvas : film);
  window.addEventListener("blur", lose, { signal });
  window.addEventListener("pagehide", lose, { signal });
  window.addEventListener("focus", visibility, { signal });
  document.addEventListener("freeze", lose, { signal });
  document.addEventListener("visibilitychange", visibility, { signal });
  function detach() {
    events.abort();
    observer.disconnect();
    intersection?.disconnect();
    stop();
    audio?.close();
  }
  try {
    audio?.mute(muted);
    resize();
    publish();
    if (greeting !== undefined) schedule();
  } catch (error) {
    // The venue owns the GL resources until the first paint succeeds.
    detach();
    throw error;
  }
  return {
    act(action: Action, stamp = performance.now()) {
      if (signal.aborted) return;
      if (action === "reset") return reset();
      if (!canPlay()) return message("hidden");
      if (action === "toggle") return toggle();
      if (action === "listen") return listen();
      if (!stage) return;
      if (action === "direct") {
        if (muted) return message("quiet");
        stop();
        direct = true;
        return begin();
      }
      if (action === "back" || action === "forward")
        return step((action === "back" ? -1 : 1) / 24);
      respond(action, stamp);
    },
    configure(next: Settings) {
      const change = muted !== next.muted;
      const resume = change && playing;
      if (change) stop();
      muted = next.muted;
      season = next.season;
      reduced = next.reduced;
      if (reduced) {
        fixed = 1;
        greeting = view = glide = undefined;
      } else if (playing) pull(0);
      if (change) {
        audio?.mute(muted);
        film.muted = muted;
      }
      if (resume) return begin();
      publish();
      paint();
    },
    dispose() {
      if (signal.aborted) return;
      detach();
      stage?.dispose();
      if (!stage) {
        film.removeAttribute("src");
        film.load();
      }
    },
  };
}
