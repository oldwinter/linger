import DOMPurify from "dompurify";

import { translate } from "@/i18n/language";

import { isExternalResourceReference } from "./infographic-icon-registry";
import { infographicMessages as m } from "./infographic-lingerx.messages";
import {
  infographicDefaultRenderWidth,
  infographicPreviewLoadTimeoutMs,
  infographicPreviewMaxSourceLength,
  infographicPreviewMaxSvgLength,
  infographicPreviewRenderTimeoutMs,
  infographicPreviewRuntimePath,
  type InfographicPreviewRequest,
  type InfographicPreviewResponse,
  type InfographicSurfaceTheme,
} from "./infographic-preview-protocol";

const DISALLOWED_SVG_TAGS = new Set([
  "animate",
  "animatemotion",
  "animatetransform",
  "applet",
  "audio",
  "base",
  "button",
  "canvas",
  "embed",
  "form",
  "handler",
  "iframe",
  "input",
  "link",
  "meta",
  "object",
  "script",
  "select",
  "set",
  "source",
  "style",
  "textarea",
  "track",
  "video",
]);

const ALLOWED_FOREIGN_OBJECT_HTML_TAGS = new Set(["br", "div", "p", "span"]);

const SAFE_INLINE_STYLE_PROPERTIES = new Set([
  "align-content",
  "align-items",
  "background-color",
  "box-sizing",
  "color",
  "display",
  "fill",
  "fill-opacity",
  "flex-direction",
  "flex-wrap",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "height",
  "justify-content",
  "letter-spacing",
  "line-height",
  "margin",
  "opacity",
  "overflow",
  "overflow-wrap",
  "padding",
  "stroke",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-opacity",
  "stroke-width",
  "text-align",
  "text-decoration",
  "white-space",
  "width",
  "word-break",
]);

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

const DANGEROUS_CSS_OR_SCHEME_RE =
  /(?:(?:-webkit-)?image-set|cross-fade|src|element|expression)\s*\(|-moz-binding|(?:https?|javascript|vbscript|livescript|data|blob|file|ftp)\s*:|\/\//i;

const CSS_URL_OPEN_RE = /url\s*\(/gi;

const SAFE_LOCAL_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;

const RESOURCE_FIELD_LINE_RE = /^(\s*)(icon|illus)(\s*[:\s]\s*)(.+)$/i;

/**
 * PM-009 Pitfall 2 guard: detects whether the user's infographic DSL already
 * declares a `theme` block or inline theme name (matching both `theme` and
 * `theme <name>`).
 */
export function hasExplicitInfographicTheme(source: string): boolean {
  const lines = source.split(/\r\n?|\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "theme" || trimmed.startsWith("theme ")) {
      return true;
    }
  }
  return false;
}

export function themeNameForSurface(theme: InfographicSurfaceTheme): string {
  if (theme === "black") return "linger-black";
  if (theme === "dark") return "linger-dark";
  return "linger-light";
}

/**
 * Single-pass O(n) DSL preprocessor: strips external network resource URLs
 * (`http(s)://`, `ref:remote:`, `ref:url:`, `ref:search:`) from `icon`/`illus`
 * fields and injects the active LingerX theme only when the DSL has no
 * explicit `theme` declaration.
 */
export function prepareInfographicSource(
  source: string,
  theme: InfographicSurfaceTheme,
): string {
  const lines = source.split(/\r\n?|\n/);
  const cleanedLines: string[] = [];

  for (const line of lines) {
    const match = RESOURCE_FIELD_LINE_RE.exec(line);
    if (match) {
      const value = match[4]!.trim().replace(/^['"]|['"]$/g, "");
      if (isExternalResourceReference(value)) {
        // Drop external remote/search resource references so the renderer
        // degrades cleanly without issuing any network requests.
        continue;
      }
    }
    cleanedLines.push(line);
  }

  const normalized = cleanedLines.join("\n").trim();
  if (!normalized) return "";
  if (hasExplicitInfographicTheme(normalized)) {
    return normalized;
  }
  return `${normalized}\ntheme ${themeNameForSurface(theme)}`;
}

export function resolveParentInfographicTheme(): InfographicSurfaceTheme {
  if (typeof document === "undefined") return "light";
  const root = document.documentElement;
  if (root.dataset.theme === "dark") {
    return root.dataset.themeVariant === "black" ? "black" : "dark";
  }
  if (root.style.colorScheme === "dark") {
    return root.dataset.themeVariant === "black" ? "black" : "dark";
  }
  if (root.dataset.theme === "light" || root.style.colorScheme === "light") {
    return "light";
  }
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function stripAsciiControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += value[i]!;
    }
  }
  return out;
}

function containsDangerousUrlOrScheme(value: string): boolean {
  const normalized = stripAsciiControlChars(value);
  if (
    normalized.includes("\\") ||
    normalized.includes("/*") ||
    normalized.includes("@") ||
    DANGEROUS_CSS_OR_SCHEME_RE.test(normalized)
  ) {
    return true;
  }

  CSS_URL_OPEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_URL_OPEN_RE.exec(normalized)) !== null) {
    const argStart = match.index + match[0].length;
    const closeIdx = normalized.indexOf(")", argStart);
    if (closeIdx === -1) {
      return true;
    }
    const rawInner = normalized.slice(argStart, closeIdx).trim();
    const unquoted =
      (rawInner.startsWith('"') && rawInner.endsWith('"')) ||
      (rawInner.startsWith("'") && rawInner.endsWith("'"))
        ? rawInner.slice(1, -1).trim()
        : rawInner;
    if (!SAFE_LOCAL_FRAGMENT_RE.test(unquoted)) {
      return true;
    }
    CSS_URL_OPEN_RE.lastIndex = closeIdx + 1;
  }
  return false;
}

function sanitizeInlineStyleValue(styleText: string): string {
  const safeDeclarations: string[] = [];
  const declarations = styleText.split(";");
  for (const decl of declarations) {
    const colonIndex = decl.indexOf(":");
    if (colonIndex <= 0) continue;
    const prop = decl.slice(0, colonIndex).trim().toLowerCase();
    const val = decl.slice(colonIndex + 1).trim();
    if (!prop || !val) continue;
    if (!SAFE_INLINE_STYLE_PROPERTIES.has(prop)) continue;
    if (containsDangerousUrlOrScheme(val)) continue;
    safeDeclarations.push(`${prop}: ${val}`);
  }
  return safeDeclarations.join("; ");
}

function sanitizeForeignObjectSubtree(foreignObject: Element): void {
  const doc = foreignObject.ownerDocument;
  const walk = (parent: Element): void => {
    const children = Array.from(parent.childNodes);
    for (const child of children) {
      if (child.nodeType === Node.TEXT_NODE) {
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) {
        child.remove();
        continue;
      }
      const el = child as Element;
      const tag = el.tagName.toLowerCase();
      if (DISALLOWED_SVG_TAGS.has(tag) || tag === "style" || tag === "img") {
        el.remove();
        continue;
      }
      if (!ALLOWED_FOREIGN_OBJECT_HTML_TAGS.has(tag)) {
        const text = el.textContent ?? "";
        if (text) {
          el.replaceWith(doc.createTextNode(text));
        } else {
          el.remove();
        }
        continue;
      }
      // Keep only xmlns and sanitized inline style on safe HTML label wrappers.
      for (const attr of Array.from(el.attributes)) {
        const attrName = attr.name.toLowerCase();
        if (attrName === "xmlns") {
          if (attr.value !== "http://www.w3.org/1999/xhtml") {
            el.removeAttribute(attr.name);
          }
        } else if (attrName === "style") {
          const cleanStyle = sanitizeInlineStyleValue(attr.value);
          if (cleanStyle) {
            el.setAttribute("style", cleanStyle);
          } else {
            el.removeAttribute("style");
          }
        } else {
          el.removeAttribute(attr.name);
        }
      }
      walk(el);
    }
  };
  walk(foreignObject);
}

/**
 * Main-thread SVG sanitizer combining `DOMPurify` with a deterministic
 * single-pass DOM/CSS/URI/`<foreignObject>` scrubber:
 * - Strips `<script>`, `<style>`, `on*` event handlers, and dangerous URI schemes;
 * - Blocks external `<image href="http...">`, `<use href="http...">`, and CSS exfiltration
 *   (backslash escapes, comments, `image-set()`, `cross-fade()`, `src()`, `element()`, `@`-rules);
 * - Restricts `<foreignObject>` children to inert text wrappers (`<span>`/`<div>`/`<p>`/`<br>`)
 *   with safe typographic styles only.
 */
export function sanitizeInfographicSvg(rawSvg: string): string {
  if (rawSvg.length > infographicPreviewMaxSvgLength) {
    throw new Error(translate(m.outputTooLarge));
  }

  const purified = DOMPurify.sanitize(rawSvg, {
    ADD_TAGS: ["foreignObject", "use"],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    FORBID_ATTR: ["formaction", "srcdoc", "xlink:actuate", "xlink:show"],
    FORBID_TAGS: [
      "a",
      "animate",
      "animatemotion",
      "animatetransform",
      "applet",
      "audio",
      "base",
      "button",
      "canvas",
      "embed",
      "form",
      "handler",
      "iframe",
      "img",
      "input",
      "link",
      "meta",
      "object",
      "script",
      "select",
      "set",
      "source",
      "style",
      "textarea",
      "track",
      "video",
    ],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    USE_PROFILES: { html: true, svg: true, svgFilters: true },
  });

  const parsed = new DOMParser().parseFromString(purified, "text/html");
  const svg = parsed.querySelector("svg");
  if (!svg) return "";

  const queue: Element[] = [svg];
  while (queue.length > 0) {
    const el = queue.pop()!;
    const tag = el.tagName.toLowerCase();

    if (DISALLOWED_SVG_TAGS.has(tag)) {
      el.remove();
      continue;
    }

    // Scrub attributes on the SVG element.
    let removeElement = false;
    let hasValidImageHref = false;
    for (const attr of Array.from(el.attributes)) {
      const attrName = attr.name.toLowerCase();
      const attrValue = attr.value;

      if (
        attrName.startsWith("on") ||
        attrName === "srcdoc" ||
        attrName === "formaction"
      ) {
        el.removeAttribute(attr.name);
        continue;
      }

      if (attrName === "xmlns") {
        if (attrValue !== "http://www.w3.org/2000/svg") {
          el.removeAttribute(attr.name);
        }
        continue;
      }

      if (attrName === "xmlns:xlink") {
        if (attrValue !== "http://www.w3.org/1999/xlink") {
          el.removeAttribute(attr.name);
        }
        continue;
      }

      if (attrName === "href" || attrName === "xlink:href") {
        const trimmed = stripAsciiControlChars(attrValue).trim();
        if (tag === "image") {
          if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
            hasValidImageHref = true;
          } else {
            removeElement = true;
            break;
          }
        } else if (!SAFE_LOCAL_FRAGMENT_RE.test(trimmed)) {
          if (tag === "use") {
            removeElement = true;
            break;
          }
          el.removeAttribute(attr.name);
        }
        continue;
      }

      if (attrName === "style") {
        const cleanedStyle = sanitizeInlineStyleValue(attrValue);
        if (cleanedStyle) {
          el.setAttribute("style", cleanedStyle);
        } else {
          el.removeAttribute("style");
        }
        continue;
      }

      if (containsDangerousUrlOrScheme(attrValue)) {
        el.removeAttribute(attr.name);
      }
    }

    if (tag === "image" && !hasValidImageHref) {
      removeElement = true;
    }

    if (removeElement) {
      el.remove();
      continue;
    }

    if (tag === "foreignobject") {
      sanitizeForeignObjectSubtree(el);
      continue;
    }

    for (const child of Array.from(el.children)) {
      queue.push(child);
    }
  }

  return new XMLSerializer().serializeToString(svg);
}

export async function renderInfographicSvg(
  source: string,
  options: {
    loadTimeoutMs?: number;
    renderTimeoutMs?: number;
    runtimePath?: string;
    signal?: AbortSignal;
    theme?: InfographicSurfaceTheme;
    width?: number;
  } = {},
): Promise<string> {
  if (source.length > infographicPreviewMaxSourceLength) {
    throw new Error(translate(m.sourceTooLarge));
  }
  if (options.signal?.aborted) throw abortError();

  const surfaceTheme = options.theme ?? resolveParentInfographicTheme();
  const preparedSource = prepareInfographicSource(source, surfaceTheme);
  if (!preparedSource) {
    throw new Error(translate(m.incompleteFallback));
  }
  if (preparedSource.length > infographicPreviewMaxSourceLength) {
    throw new Error(translate(m.sourceTooLarge));
  }

  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.src = options.runtimePath ?? infographicPreviewRuntimePath;
  Object.assign(frame.style, {
    border: "0",
    clip: "rect(0 0 0 0)",
    clipPath: "inset(50%)",
    height: "1px",
    overflow: "hidden",
    pointerEvents: "none",
    position: "fixed",
    whiteSpace: "nowrap",
    width: "1px",
  });
  frame.title = "Infographic rendering runtime";

  const requestId =
    globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  const request: InfographicPreviewRequest = {
    kind: "linger.infographic.render",
    requestId,
    source: preparedSource,
    theme: surfaceTheme,
    width: options.width ?? infographicDefaultRenderWidth,
  };

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let timeout = window.setTimeout(
      () => finish(new Error(translate(m.runtimeDidNotLoad))),
      options.loadTimeoutMs ?? infographicPreviewLoadTimeoutMs,
    );

    const finish = (error?: Error, svg?: string) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      window.removeEventListener("message", onMessage);
      options.signal?.removeEventListener("abort", onAbort);
      frame.remove();
      if (error) {
        reject(error);
        return;
      }
      try {
        resolve(sanitizeInfographicSvg(svg ?? ""));
      } catch (sanitizeError) {
        reject(
          sanitizeError instanceof Error
            ? sanitizeError
            : new Error(translate(m.outputNotSanitized)),
        );
      }
    };

    const onAbort = () => finish(abortError());
    const onMessage = (event: MessageEvent<unknown>) => {
      if (
        event.source !== frame.contentWindow ||
        !isRuntimeResponse(event.data)
      ) {
        return;
      }
      if (event.data.kind === "linger.infographic.ready") {
        window.clearTimeout(timeout);
        timeout = window.setTimeout(
          () => finish(new Error(translate(m.timedOut))),
          options.renderTimeoutMs ?? infographicPreviewRenderTimeoutMs,
        );
        frame.contentWindow?.postMessage(request, "*");
        return;
      }
      if (event.data.requestId !== requestId) return;
      if (event.data.kind === "linger.infographic.error") {
        finish(new Error(event.data.error));
        return;
      }
      if (event.data.svg.length > infographicPreviewMaxSvgLength) {
        finish(new Error(translate(m.outputTooLarge)));
        return;
      }
      finish(undefined, event.data.svg);
    };

    window.addEventListener("message", onMessage);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    document.body.appendChild(frame);
  });
}

function isRuntimeResponse(
  value: unknown,
): value is InfographicPreviewResponse {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<InfographicPreviewResponse>;
  if (candidate.kind === "linger.infographic.ready") return true;
  if (
    candidate.kind === "linger.infographic.result" &&
    "requestId" in candidate &&
    "svg" in candidate
  ) {
    return (
      typeof candidate.requestId === "string" &&
      typeof candidate.svg === "string"
    );
  }
  return (
    candidate.kind === "linger.infographic.error" &&
    "requestId" in candidate &&
    "error" in candidate &&
    typeof candidate.requestId === "string" &&
    typeof candidate.error === "string"
  );
}

function abortError(): DOMException {
  return new DOMException("Infographic preview was cancelled.", "AbortError");
}
