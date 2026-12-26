import type { WebglAddon } from "@xterm/addon-webgl";

// Leave room for other WebGL users (including the rest of the workbench).
const MAX_RENDERERS = 4;
const waiting = new Set<() => void>();
let active = 0;
let webgl: Promise<typeof import("@xterm/addon-webgl")> | undefined;
let webglLoaderForTest:
  | (() => Promise<{ WebglAddon: new () => WebglAddon }>)
  | null = null;

export function setWebglAddonLoaderForTest(
  override: (() => Promise<{ WebglAddon: new () => WebglAddon }>) | null,
) {
  webglLoaderForTest = override;
  webgl = undefined;
  accelerated = undefined;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    webglLoaderForTest = null;
    webgl = undefined;
    accelerated = undefined;
  });
}

// Restoring a workspace mounts several panes in the same tick. Resolve one
// lazy import for the entire pool, then instantiate one addon per live lease.
function loadWebgl() {
  if (import.meta.env.MODE === "test" && webglLoaderForTest !== null) {
    webgl ??= (
      webglLoaderForTest() as Promise<typeof import("@xterm/addon-webgl")>
    ).catch((error: unknown) => {
      webgl = undefined;
      throw error;
    });
    return webgl;
  }
  webgl ??= import("@xterm/addon-webgl").catch((error: unknown) => {
    webgl = undefined;
    throw error;
  });
  return webgl;
}

let accelerated: boolean | undefined;
function supportsAcceleration() {
  if (typeof WebGL2RenderingContext === "undefined") return false;
  if (accelerated !== undefined) return accelerated;
  // A software WebGL backend can be much slower than xterm's DOM renderer.
  // Probe once, on the first visible pane, and return the temporary context.
  const probe = document.createElement("canvas").getContext("webgl2", {
    failIfMajorPerformanceCaveat: true,
  });
  accelerated = Boolean(probe);
  probe?.getExtension("WEBGL_lose_context")?.loseContext();
  return accelerated;
}

function allocate() {
  for (const start of waiting) {
    if (active >= MAX_RENDERERS) break;
    waiting.delete(start);
    active++;
    start();
  }
}

export function terminalRenderer(
  host: HTMLElement,
  term: { loadAddon(addon: unknown): void },
  visible: boolean,
) {
  let intersecting = typeof IntersectionObserver === "undefined";
  let lease: { addon?: WebglAddon } | undefined;
  let retry: number | undefined;
  let disposed = false;
  let failures = 0;
  const wanted = () => visible && intersecting && !document.hidden && !disposed;

  function release() {
    waiting.delete(start);
    if (!lease) return;
    const addon = lease.addon;
    // Detaching the canvas alone leaves the browser context alive until GC.
    // The link layer is a separate 2D canvas and may come first.
    let gl: WebGL2RenderingContext | null = null;
    if (addon) {
      for (const canvas of host.querySelectorAll<HTMLCanvasElement>(
        ".xterm-screen > canvas",
      )) {
        gl = canvas.getContext("webgl2");
        if (gl) break;
      }
    }
    lease = undefined;
    active--;
    addon?.dispose(); // xterm reinstates its DOM renderer.
    if (gl && !gl.isContextLost())
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    allocate();
  }

  function start() {
    const current: { addon?: WebglAddon } = {};
    lease = current;
    void loadWebgl()
      .then(({ WebglAddon }) => {
        if (lease !== current) return;
        const addon = new WebglAddon();
        current.addon = addon;
        addon.onContextLoss(() => {
          if (lease !== current) return;
          release();
          retry = window.setTimeout(
            () => {
              retry = undefined;
              update();
            },
            Math.min(30_000, 1000 * 2 ** failures++),
          );
        });
        term.loadAddon(addon);
      })
      .catch(() => {
        // A blocked GPU or unavailable dynamic chunk must not break the PTY.
        if (lease === current) release();
      });
  }

  function update() {
    if (!wanted()) {
      window.clearTimeout(retry);
      retry = undefined;
      release();
    } else if (!lease && retry === undefined && supportsAcceleration()) {
      waiting.add(start);
      allocate();
    }
  }

  const observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver(([entry]) => {
          intersecting = Boolean(entry?.isIntersecting);
          update();
        });
  observer?.observe(host);
  document.addEventListener("visibilitychange", update);
  update();
  return {
    show(next: boolean) {
      visible = next;
      update();
    },
    dispose() {
      disposed = true;
      observer?.disconnect();
      document.removeEventListener("visibilitychange", update);
      update();
    },
  };
}
