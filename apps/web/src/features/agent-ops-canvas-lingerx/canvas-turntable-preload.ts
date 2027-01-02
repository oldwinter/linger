/**
 * Zero-static-3D hover/focus preloader for the Ops Canvas 3D Turntable.
 * Warms the popover chunk, stage chunk, optional MeshoptDecoder, and target
 * GLB bytes in parallel after a brief hover intent delay without mounting any
 * WebGL2 context or pulling Three.js into the 2D Ops Canvas static graph.
 */
const DEFAULT_PRELOAD_DELAY_MS = 150;
let chunksPreloaded = false;

export function preloadTurntableForFigure(figureId: string): void {
  if (typeof window === "undefined") return;
  if (!chunksPreloaded) {
    chunksPreloaded = true;
    void import("./canvas-turntable-popover").catch(() => {});
    void import("./canvas-turntable-stage").catch(() => {});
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
