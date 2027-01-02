/**
 * Zero-static-3D hover/focus preloader for the Ops Canvas 3D Turntable.
 * Warms the popover chunk, stage chunk, optional MeshoptDecoder, and target
 * GLB bytes in parallel after a brief hover intent delay without mounting any
 * WebGL2 context or pulling Three.js into the 2D Ops Canvas static graph.
 */
const DEFAULT_PRELOAD_DELAY_MS = 150;
let chunksPreloaded = false;
let chunksPreloadInFlight: Promise<void> | null = null;

export function preloadTurntableForFigure(figureId: string): void {
  if (typeof window === "undefined") return;
  if (!chunksPreloaded && !chunksPreloadInFlight) {
    chunksPreloadInFlight = Promise.all([
      import("./canvas-turntable-popover"),
      import("./canvas-turntable-stage"),
    ])
      .then(() => {
        chunksPreloaded = true;
      })
      .catch(() => {
        // Allow future hover/focus attempts to retry after transient failures.
      })
      .finally(() => {
        chunksPreloadInFlight = null;
      });
  }
  void import("@/features/agent-tower-lingerx/pocket/figure-model")
    .then((mod) => mod.preloadFigureAndDecoder(figureId))
    .catch(() => {});
}

export function scheduleTurntablePreload(
  figureId: string,
  delayMs = DEFAULT_PRELOAD_DELAY_MS,
): () => void {
  if (typeof window === "undefined") return () => {};
  const timer = window.setTimeout(() => {
    preloadTurntableForFigure(figureId);
  }, delayMs);
  return () => {
    window.clearTimeout(timer);
  };
}
