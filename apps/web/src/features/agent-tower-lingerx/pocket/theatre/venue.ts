import { FileLoader } from "three";
import { disposeTree } from "../../geometry";
import { loadFigure } from "../figure-model";
import { studio } from "./studio.js";
import { performanceStage } from "./stage.js";
import { transport, type Playback, type Settings } from "./transport";
import mixUrl from "./mix.wav?url";

export const cast = ["band_01", "beat_12", "note_01"] as const;

export function openVenue(
  canvas: HTMLCanvasElement,
  film: HTMLVideoElement,
  guest: string,
  current: () => Settings,
  ready: (mode: "live" | "film", player: ReturnType<typeof transport>) => void,
  publish: (state: Playback) => void,
) {
  const scope = new AbortController();
  const { signal } = scope;
  let player: ReturnType<typeof transport> | undefined;
  let room: ReturnType<typeof studio> | undefined;
  let context: WebGL2RenderingContext | null = null;
  let flat = false;
  let pending: number | undefined;

  function release() {
    window.clearTimeout(pending);
    if (player) player.dispose();
    else if (room) room.dispose();
    else if (context && !context.isContextLost())
      context.getExtension("WEBGL_lose_context")?.loseContext();
    player = undefined;
    room = undefined;
    context = null;
  }

  function fallback() {
    if (signal.aborted || flat) return;
    flat = true;
    canvas.removeEventListener("webglcontextlost", fallback);
    release();
    player = transport(canvas, film, undefined, current(), publish);
    ready("film", player);
  }
  async function checkpoint() {
    // A microtask alone would still block dismissal until the first paint.
    if (typeof globalThis.scheduler?.yield === "function")
      await scheduler.yield();
    else
      await new Promise<void>((resolve) => {
        pending = window.setTimeout(resolve, 0);
      });
    if (!context || context.isContextLost()) throw new Error("Stage closed");
  }
  async function enter() {
    if (signal.aborted) return;
    context = canvas.getContext("webgl2", {
      powerPreference: "high-performance",
    });
    const gl = context;
    if (!gl?.getExtension("EXT_color_buffer_float")) return fallback();
    canvas.addEventListener("webglcontextlost", fallback, { signal });
    const loader = new FileLoader().setResponseType("arraybuffer");
    const [music, ...models] = await Promise.allSettled([
      loader.loadAsync(mixUrl),
      ...cast.map(loadFigure),
    ] as const);
    const ensemble = models.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    if (
      signal.aborted ||
      flat ||
      music.status !== "fulfilled" ||
      typeof music.value === "string" ||
      ensemble.length !== cast.length
    ) {
      ensemble.forEach((model) => disposeTree(model));
      return fallback();
    }
    try {
      room = studio(canvas, gl);
    } catch (error) {
      ensemble.forEach((model) => disposeTree(model));
      throw error;
    }
    const index = cast.findIndex((id) => id === guest);
    const stage = await performanceStage(
      room,
      ensemble,
      index < 0 ? 1 : index,
      checkpoint,
    );
    if (signal.aborted || flat) return;
    player = transport(
      canvas,
      film,
      { stage, wav: music.value },
      current(),
      publish,
    );
    ready("live", player);
  }
  // A discarded mount must never allocate a context on a reused canvas.
  const opening = window.setTimeout(() => {
    void enter().catch(fallback);
  }, 0);
  return () => {
    window.clearTimeout(opening);
    scope.abort();
    release();
  };
}
