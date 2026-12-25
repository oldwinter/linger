import { createOfflineInfographicResourceLoader } from "./infographic-icon-registry";
import {
  infographicDefaultRenderWidth,
  infographicPreviewMaxSourceLength,
  type InfographicPreviewRequest,
  type InfographicPreviewResponse,
} from "./infographic-preview-protocol";
import {
  loadAntvInfographic,
  type AntvInfographicInstance,
  type AntvInfographicModule,
} from "./infographic-vendor-loader.mjs";

const SYSTEM_FONT_STACK =
  "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans SC', sans-serif";

const LOADED_EVENT_WAIT_MS = 1_200;

/**
 * Hard-blocks outbound network APIs BEFORE importing `@antv/infographic`,
 * because `@antv/infographic`'s internal `fetchWithCache` captures
 * `globalThis.fetch` at module-evaluation time.
 */
function lockdownSandboxNetwork(): void {
  const blockedFetch: typeof fetch = () =>
    Promise.reject(
      new Error("Offline infographic sandbox forbids network requests."),
    );
  try {
    Object.defineProperty(globalThis, "fetch", {
      configurable: false,
      value: blockedFetch,
      writable: false,
    });
  } catch {
    globalThis.fetch = blockedFetch;
  }

  class BlockedXMLHttpRequest {
    open(): never {
      throw new Error("Offline infographic sandbox forbids XMLHttpRequest.");
    }
    send(): never {
      throw new Error("Offline infographic sandbox forbids XMLHttpRequest.");
    }
  }
  try {
    Object.defineProperty(globalThis, "XMLHttpRequest", {
      configurable: false,
      value: BlockedXMLHttpRequest,
      writable: false,
    });
  } catch {
    // Some environments make XMLHttpRequest non-configurable; CSP still blocks connect-src.
  }
}

lockdownSandboxNetwork();

let runtimePromise: Promise<AntvInfographicModule> | undefined;

async function loadInfographicRuntime(): Promise<AntvInfographicModule> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const mod = await loadAntvInfographic();

      // Strip remote font CDN URLs (`https://assets.antv.antgroup.com/...`) so
      // `loadFonts()` never injects external `<link rel="stylesheet">` tags.
      // Note: `@antv/infographic`'s `registerFont()` mutates `f.fontFamily` via
      // `encodeFontFamily()` after inserting under the raw key, so we decode
      // surrounding quotes before overwriting AND clear the live registry entry.
      for (const font of mod.getFonts()) {
        const mutableFont = font as {
          baseUrl: string;
          fontWeight: Record<string, string | undefined>;
        };
        mutableFont.baseUrl = "";
        mutableFont.fontWeight = {};
        const decodedFamily = font.fontFamily.replace(/^['"]|['"]$/g, "");
        mod.registerFont({
          ...font,
          baseUrl: "",
          fontFamily: decodedFamily,
          fontWeight: {},
        });
      }
      mod.setDefaultFont(SYSTEM_FONT_STACK);
      // Give measured `<foreignObject>` text boxes horizontal breathing room
      // so system sans-serif metrics never wrap single-line headings into
      // adjacent subtitles.
      mod.setFontExtendFactor?.(1.18);

      // Register calibrated Town Light / Town Dark / Pure Black OLED themes.
      mod.registerTheme("light", {
        base: { text: { fill: "#1a1918", "font-family": SYSTEM_FONT_STACK } },
        colorBg: "#ffffff",
      });
      mod.registerTheme("dark", {
        base: { text: { fill: "#f5f5f7", "font-family": SYSTEM_FONT_STACK } },
        colorBg: "#121316",
      });
      mod.registerTheme("linger-light", {
        base: { text: { fill: "#1a1918", "font-family": SYSTEM_FONT_STACK } },
        colorBg: "#ffffff",
      });
      mod.registerTheme("linger-dark", {
        base: { text: { fill: "#f5f5f7", "font-family": SYSTEM_FONT_STACK } },
        colorBg: "#121316",
      });
      mod.registerTheme("linger-black", {
        base: { text: { fill: "#f0f0f0", "font-family": SYSTEM_FONT_STACK } },
        colorBg: "#111111",
      });

      // Register 100% offline local Hugeicons resource loader (never calls weavefox.cn).
      mod.registerResourceLoader(
        createOfflineInfographicResourceLoader((svg) =>
          mod.loadSVGResource(svg),
        ),
      );

      return mod;
    })();
  }
  return runtimePromise;
}

function post(message: InfographicPreviewResponse, targetOrigin: string): void {
  window.parent.postMessage(message, targetOrigin);
}

function isRenderRequest(value: unknown): value is InfographicPreviewRequest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<InfographicPreviewRequest>;
  return (
    candidate.kind === "linger.infographic.render" &&
    typeof candidate.requestId === "string" &&
    typeof candidate.source === "string" &&
    (candidate.theme === "light" ||
      candidate.theme === "dark" ||
      candidate.theme === "black") &&
    typeof candidate.width === "number"
  );
}

function hasExplicitColorBg(source: string): boolean {
  const lines = source.split(/\r\n?|\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("colorBg ") || trimmed.startsWith("colorBg:")) {
      return true;
    }
  }
  return false;
}

function normalizeRenderedSvg(
  svg: SVGSVGElement,
  preserveBackground: boolean,
  fallbackWidth: number,
): string {
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  svg.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");

  if (!preserveBackground) {
    svg.style.backgroundColor = "transparent";
    const bgRects = svg.querySelectorAll<SVGElement>(
      '[data-element-type="background"]',
    );
    for (const bg of bgRects) {
      bg.setAttribute("fill", "transparent");
      bg.style.fill = "transparent";
    }
  }

  const existingViewBox = svg.getAttribute("viewBox");
  if (!existingViewBox) {
    let width = Number.parseFloat(svg.getAttribute("width") ?? "");
    let height = Number.parseFloat(svg.getAttribute("height") ?? "");
    if (
      !Number.isFinite(width) ||
      width <= 0 ||
      !Number.isFinite(height) ||
      height <= 0
    ) {
      try {
        const bbox = svg.getBBox();
        if (bbox.width > 0 && bbox.height > 0) {
          svg.setAttribute(
            "viewBox",
            `${bbox.x} ${bbox.y} ${bbox.width} ${bbox.height}`,
          );
          width = bbox.width;
          height = bbox.height;
        }
      } catch {
        width = fallbackWidth;
        height = Math.round(fallbackWidth * 0.6);
      }
    }
    if (!svg.getAttribute("viewBox") && width > 0 && height > 0) {
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    }
  }

  const viewBoxParts = (svg.getAttribute("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (
    viewBoxParts.length === 4 &&
    viewBoxParts.every((n) => Number.isFinite(n)) &&
    viewBoxParts[2]! > 0 &&
    viewBoxParts[3]! > 0
  ) {
    svg.setAttribute("width", String(Math.round(viewBoxParts[2]!)));
    svg.setAttribute("height", String(Math.round(viewBoxParts[3]!)));
  }

  svg.style.fontFamily = SYSTEM_FONT_STACK;
  svg.style.letterSpacing = "0px";
  svg.style.lineHeight = "normal";
  svg.style.removeProperty("visibility");
  return new XMLSerializer().serializeToString(svg);
}

async function renderInfographic(
  mod: AntvInfographicModule,
  request: InfographicPreviewRequest,
  targetOrigin: string,
): Promise<void> {
  if (request.source.length > infographicPreviewMaxSourceLength) {
    post(
      {
        error: "Infographic source is too large to preview safely.",
        kind: "linger.infographic.error",
        requestId: request.requestId,
      },
      targetOrigin,
    );
    return;
  }

  const parsed = mod.parseSyntax(request.source);
  if (
    parsed.errors.length > 0 ||
    (!parsed.options.template && !parsed.options.design) ||
    !parsed.options.data
  ) {
    const firstError =
      parsed.errors[0]?.message ?? "Incomplete infographic syntax.";
    post(
      {
        error: firstError,
        kind: "linger.infographic.error",
        requestId: request.requestId,
      },
      targetOrigin,
    );
    return;
  }

  const renderWidth = Math.max(
    320,
    Math.min(1_200, Math.round(request.width || infographicDefaultRenderWidth)),
  );
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.left = "-9999px";
  host.style.top = "0";
  host.style.width = `${renderWidth}px`;
  host.style.pointerEvents = "none";
  document.body.appendChild(host);

  let instance: AntvInfographicInstance | undefined;
  try {
    instance = new mod.Infographic({
      container: host,
      editable: false,
      interactions: [],
      padding: 0,
      plugins: [],
      width: renderWidth,
    });

    const svgNode = await new Promise<SVGSVGElement>((resolve, reject) => {
      let settled = false;
      let renderedNode: SVGSVGElement | null = null;
      const done = (err?: Error, node?: SVGSVGElement) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(fallbackTimer);
        if (err) {
          reject(err);
        } else if (node) {
          resolve(node);
        } else {
          reject(new Error("Infographic did not emit an SVG element."));
        }
      };

      const fallbackTimer = window.setTimeout(() => {
        const fallback = renderedNode ?? host.querySelector("svg");
        if (fallback instanceof SVGSVGElement) {
          done(undefined, fallback);
        } else {
          done(new Error("Infographic rendering timed out."));
        }
      }, LOADED_EVENT_WAIT_MS);

      instance!.on("error", (err: unknown) => {
        if (Array.isArray(err) && err.length > 0) {
          const msg =
            typeof (err[0] as { message?: unknown })?.message === "string"
              ? (err[0] as { message: string }).message
              : "Infographic syntax error.";
          done(new Error(msg));
          return;
        }
        done(
          err instanceof Error
            ? err
            : new Error("Infographic could not be rendered."),
        );
      });

      instance!.on("rendered", (payload: unknown) => {
        const node = (payload as { node?: SVGSVGElement } | undefined)?.node;
        if (node instanceof SVGSVGElement) {
          renderedNode = node;
        }
      });

      instance!.on("loaded", (payload: unknown) => {
        const payloadNode = (payload as { node?: SVGSVGElement } | undefined)
          ?.node;
        const node = payloadNode ?? renderedNode ?? host.querySelector("svg");
        if (node instanceof SVGSVGElement) {
          done(undefined, node);
        } else {
          done(new Error("Infographic SVG was not attached."));
        }
      });

      instance!.render(request.source);
    });

    const preserveBg = hasExplicitColorBg(request.source);
    const svgString = normalizeRenderedSvg(svgNode, preserveBg, renderWidth);
    post(
      {
        kind: "linger.infographic.result",
        requestId: request.requestId,
        svg: svgString,
      },
      targetOrigin,
    );
  } catch (error) {
    post(
      {
        error:
          error instanceof Error
            ? error.message
            : "Infographic could not be rendered.",
        kind: "linger.infographic.error",
        requestId: request.requestId,
      },
      targetOrigin,
    );
  } finally {
    try {
      instance?.destroy();
    } catch {
      // Ignore teardown errors from partially initialized instances.
    }
    host.remove();
  }
}

void loadInfographicRuntime().then(
  (mod) => {
    window.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (event.source !== window.parent || !isRenderRequest(event.data)) {
        return;
      }
      void renderInfographic(mod, event.data, event.origin || "*");
    });
    post({ kind: "linger.infographic.ready" }, "*");
  },
  () => {
    // Parent load timeout handles initialization failure.
  },
);
