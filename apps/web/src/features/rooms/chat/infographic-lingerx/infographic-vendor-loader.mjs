/**
 * Isolates the dynamic import of `@antv/infographic` from TypeScript's global
 * program so `@antv/infographic/esm/jsx/global.d.ts` does not pollute React's
 * global `JSX.IntrinsicElements` across `apps/web`, while Vite statically
 * bundles `@antv/infographic` into the standalone sandbox runtime.
 */
export function loadAntvInfographic() {
  return import("@antv/infographic");
}
