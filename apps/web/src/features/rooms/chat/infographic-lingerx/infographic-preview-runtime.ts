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
const CANVAS_PADDING = 16;
const COMPARE_SIMPLE_ITEM_MIN_WIDTH = 264;
const COMPARE_SIMPLE_ITEM_MIN_GAP = 10;
const COMPARE_BINARY_MIN_ROW_GAP = 40;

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

      // Give horizontal binary comparison templates enough column width and row
      // gap so multi-line system sans-serif labels never collide across rows.
      if (mod.getTemplates && mod.getTemplate && mod.registerTemplate) {
        for (const templateName of mod.getTemplates()) {
          if (!templateName.startsWith("compare-binary-horizontal-")) continue;
          const template = mod.getTemplate(templateName);
          if (!template?.design) continue;
          const rawStructure = template.design.structure;
          const structureObj =
            typeof rawStructure === "string"
              ? { type: rawStructure }
              : rawStructure && typeof rawStructure === "object"
                ? rawStructure
                : null;
          if (structureObj?.type !== "compare-binary-horizontal") continue;

          const currentRowGap =
            typeof structureObj.gap === "number" ? structureObj.gap : 0;
          const nextStructure: Record<string, unknown> = {
            ...structureObj,
            gap: Math.max(currentRowGap, COMPARE_BINARY_MIN_ROW_GAP),
          };

          const nextItems = template.design.items?.map((item) => {
            const itemObj =
              typeof item === "string"
                ? { type: item }
                : item && typeof item === "object"
                  ? item
                  : null;
            if (itemObj?.type !== "simple") return item;
            const currentWidth =
              typeof itemObj.width === "number" ? itemObj.width : 0;
            const currentGap =
              typeof itemObj.gap === "number" ? itemObj.gap : 0;
            return {
              ...itemObj,
              gap: Math.max(currentGap, COMPARE_SIMPLE_ITEM_MIN_GAP),
              width: Math.max(currentWidth, COMPARE_SIMPLE_ITEM_MIN_WIDTH),
            };
          });

          mod.registerTemplate(templateName, {
            ...template,
            design: {
              ...template.design,
              ...(nextItems ? { items: nextItems } : {}),
              structure: nextStructure,
            },
          });
        }
      }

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

interface SvgBox {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

const NON_VISUAL_SVG_TAGS = new Set([
  "defs",
  "desc",
  "metadata",
  "style",
  "title",
]);

function parseViewBox(raw: string | null): SvgBox | null {
  if (!raw) return null;
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (
    parts.length !== 4 ||
    !parts.every((value) => Number.isFinite(value)) ||
    parts[2]! <= 0 ||
    parts[3]! <= 0
  ) {
    return null;
  }
  return {
    height: parts[3]!,
    width: parts[2]!,
    x: parts[0]!,
    y: parts[1]!,
  };
}

/**
 * Expands `<foreignObject>` containers whose wrapped HTML `<span>` text exceeds
 * the declared SVG `height` attribute so `getBBox()` reflects the true vertical
 * extent and bottom lines never clip at the edge of the SVG viewport.
 */
function expandOverflowingForeignObjects(svg: SVGSVGElement): void {
  const foreignObjects = svg.querySelectorAll("foreignObject");
  for (const fo of foreignObjects) {
    const span = fo.querySelector("span");
    if (!(span instanceof HTMLElement)) continue;
    const declaredHeight = Number.parseFloat(fo.getAttribute("height") ?? "");
    const declaredY = Number.parseFloat(fo.getAttribute("y") ?? "0");
    if (!Number.isFinite(declaredHeight) || declaredHeight <= 0) continue;

    const prevHeight = span.style.height;
    const prevAlignContent = span.style.alignContent;
    span.style.height = "auto";
    span.style.alignContent = "flex-start";
    const measuredHeight = Math.ceil(
      Math.max(span.scrollHeight, span.offsetHeight),
    );
    span.style.height = prevHeight;
    span.style.alignContent = prevAlignContent;

    if (measuredHeight > declaredHeight + 1) {
      const delta = measuredHeight - declaredHeight;
      const verticalAlign = (
        fo.getAttribute("data-vertical-align") ?? ""
      ).toUpperCase();
      let nextY = declaredY;
      if (verticalAlign === "MIDDLE") {
        nextY = declaredY - delta / 2;
      } else if (verticalAlign === "BOTTOM") {
        nextY = declaredY - delta;
      }
      fo.setAttribute("y", String(Math.round(nextY * 100) / 100));
      fo.setAttribute("height", String(measuredHeight));
    }
  }
}

function measureSvgContentBBox(svg: SVGSVGElement): SvgBox | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const child of Array.from(svg.children)) {
    const tag = child.tagName.toLowerCase();
    if (NON_VISUAL_SVG_TAGS.has(tag)) continue;
    if (child.getAttribute("data-element-type") === "background") continue;
    if (typeof (child as SVGGraphicsElement).getBBox !== "function") continue;
    try {
      const box = (child as SVGGraphicsElement).getBBox();
      if (
        Number.isFinite(box.x) &&
        Number.isFinite(box.y) &&
        Number.isFinite(box.width) &&
        Number.isFinite(box.height) &&
        (box.width > 0 || box.height > 0)
      ) {
        minX = Math.min(minX, box.x);
        minY = Math.min(minY, box.y);
        maxX = Math.max(maxX, box.x + box.width);
        maxY = Math.max(maxY, box.y + box.height);
      }
    } catch {
      // Ignore non-rendered SVG children without a bounding box.
    }
  }

  if (
    Number.isFinite(minX) &&
    Number.isFinite(minY) &&
    maxX > minX &&
    maxY > minY
  ) {
    return {
      height: maxY - minY,
      width: maxX - minX,
      x: minX,
      y: minY,
    };
  }

  try {
    const fallbackBox = svg.getBBox();
    if (fallbackBox.width > 0 && fallbackBox.height > 0) {
      return {
        height: fallbackBox.height,
        width: fallbackBox.width,
        x: fallbackBox.x,
        y: fallbackBox.y,
      };
    }
  } catch {
    // Fallback below when getBBox is unavailable.
  }

  return null;
}

function normalizeRenderedSvg(
  svg: SVGSVGElement,
  preserveBackground: boolean,
  fallbackWidth: number,
): string {
  svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  svg.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");

  const bgRects = Array.from(
    svg.querySelectorAll<SVGElement>('[data-element-type="background"]'),
  );
  if (!preserveBackground) {
    svg.style.backgroundColor = "transparent";
    for (const bg of bgRects) {
      bg.setAttribute("fill", "transparent");
      bg.style.fill = "transparent";
    }
  }

  expandOverflowingForeignObjects(svg);

  const existingViewBox = parseViewBox(svg.getAttribute("viewBox"));
  const contentBBox = measureSvgContentBBox(svg);

  let finalBox: SvgBox | null = existingViewBox;
  if (contentBBox) {
    const paddedMinX = Math.floor(contentBBox.x - CANVAS_PADDING);
    const paddedMinY = Math.floor(contentBBox.y - CANVAS_PADDING);
    const paddedMaxX = Math.ceil(
      contentBBox.x + contentBBox.width + CANVAS_PADDING,
    );
    const paddedMaxY = Math.ceil(
      contentBBox.y + contentBBox.height + CANVAS_PADDING,
    );
    if (existingViewBox) {
      const minX = Math.min(existingViewBox.x, paddedMinX);
      const minY = Math.min(existingViewBox.y, paddedMinY);
      const maxX = Math.max(
        existingViewBox.x + existingViewBox.width,
        paddedMaxX,
      );
      const maxY = Math.max(
        existingViewBox.y + existingViewBox.height,
        paddedMaxY,
      );
      finalBox = {
        height: maxY - minY,
        width: maxX - minX,
        x: minX,
        y: minY,
      };
    } else {
      finalBox = {
        height: paddedMaxY - paddedMinY,
        width: paddedMaxX - paddedMinX,
        x: paddedMinX,
        y: paddedMinY,
      };
    }
  }

  if (!finalBox) {
    const attrWidth = Number.parseFloat(svg.getAttribute("width") ?? "");
    const attrHeight = Number.parseFloat(svg.getAttribute("height") ?? "");
    const width =
      Number.isFinite(attrWidth) && attrWidth > 0 ? attrWidth : fallbackWidth;
    const height =
      Number.isFinite(attrHeight) && attrHeight > 0
        ? attrHeight
        : Math.round(fallbackWidth * 0.6);
    finalBox = { height, width, x: 0, y: 0 };
  }

  svg.setAttribute(
    "viewBox",
    `${finalBox.x} ${finalBox.y} ${finalBox.width} ${finalBox.height}`,
  );
  svg.setAttribute("width", String(Math.round(finalBox.width)));
  svg.setAttribute("height", String(Math.round(finalBox.height)));

  for (const bg of bgRects) {
    if (bg.tagName.toLowerCase() === "rect") {
      bg.setAttribute("x", String(finalBox.x));
      bg.setAttribute("y", String(finalBox.y));
      bg.setAttribute("width", String(finalBox.width));
      bg.setAttribute("height", String(finalBox.height));
    }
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
      padding: CANVAS_PADDING,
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
