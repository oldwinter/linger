export const htmlFragmentSizeMessageType = "linger-html-fragment-size";

export const htmlFragmentContentSecurityPolicy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: 'self'; connect-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const htmlFragmentCspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${htmlFragmentContentSecurityPolicy}" />`;
const trustedHostedDocumentPrefix = `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="utf-8" />\n  ${htmlFragmentCspMetaTag}\n`;

const safeHtmlRootAttrNameRe = /^(?:lang|dir|class|data-[a-z0-9-]+)$/i;
const safeBodyAttrNameRe = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;

function escapeHtmlAttrValue(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function serializeElementAttributes(
  element: Element | null,
  namePattern: RegExp,
): string {
  if (!element) return "";
  let attrs = "";
  for (const attr of Array.from(element.attributes)) {
    if (!namePattern.test(attr.name)) continue;
    attrs += ` ${attr.name}="${escapeHtmlAttrValue(attr.value)}"`;
  }
  return attrs;
}

function stripMetaRefreshElements(doc: Document): void {
  for (const meta of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
    const equiv = meta.getAttribute("http-equiv")?.trim().toLowerCase();
    if (equiv === "refresh") {
      meta.remove();
    }
  }
}

function isTrustedWrappedFragmentDocument(html: string): boolean {
  return (
    html.startsWith(trustedHostedDocumentPrefix) &&
    html.endsWith(`\n  ${fragmentSizeReporterScript()}\n</body>\n</html>\n`)
  );
}

/**
 * Rebuilds an arbitrary HTML document with a fresh, unforgeable <head> whose
 * very first directive is the strict fragment CSP <meta>. Never relies on
 * substring/regex matching of <head> or a forged CSP prefix, so payloads inside
 * <title>, <script>, <style>, <textarea>, comments, or attributes cannot bypass
 * the sandbox Content-Security-Policy.
 */
function hostCompleteHtmlDocument(html: string): string {
  if (isTrustedWrappedFragmentDocument(html)) {
    return html;
  }

  if (typeof DOMParser === "function") {
    const doc = new DOMParser().parseFromString(html, "text/html");
    stripMetaRefreshElements(doc);
    const htmlAttrs = serializeElementAttributes(
      doc.documentElement,
      safeHtmlRootAttrNameRe,
    );
    const bodyAttrs = serializeElementAttributes(doc.body, safeBodyAttrNameRe);
    const headHtml = doc.head ? doc.head.innerHTML : "";
    const bodyHtml = doc.body ? doc.body.innerHTML : "";
    const hasSizeReporter = Array.from(doc.querySelectorAll("script")).some(
      (script) =>
        script.textContent?.includes(htmlFragmentSizeMessageType) ?? false,
    );
    const reporter = hasSizeReporter ? "" : fragmentSizeReporterScript();
    return `<!DOCTYPE html>\n<html${htmlAttrs}>\n<head>\n  <meta charset="utf-8" />\n  ${htmlFragmentCspMetaTag}\n${headHtml}\n</head>\n<body${bodyAttrs}>${bodyHtml}${reporter}</body>\n</html>`;
  }

  // Non-DOM fallback: unconditionally prepend a real <head> containing our CSP
  // at byte 0 after stripping only a clean leading doctype.
  const withoutDoctype = html.replace(
    /^[\uFEFF\s]*(?:<!DOCTYPE\s+html\s*>[\s]*)?/i,
    "",
  );
  const cspShell = `<!DOCTYPE html>\n<html>\n<head>\n  <meta charset="utf-8" />\n  ${htmlFragmentCspMetaTag}\n</head>\n${withoutDoctype}`;
  return ensureFragmentSizeReporter(cspShell);
}

function fragmentSizeReporterScript() {
  return `<script>
    (() => {
      let layoutFrame = 0;
      const post = () => {
        const vis = document.getElementById("vis-container");
        const content = document.getElementById("vis-content");
        if (vis && content) {
          const availableWidth = vis.clientWidth;
          const naturalWidth = Math.max(content.scrollWidth, content.offsetWidth);
          const naturalHeight = Math.max(content.scrollHeight, content.offsetHeight);
          const scale = Math.min(1, availableWidth / naturalWidth);
          if (availableWidth > 0 && naturalWidth > 0) {
            content.style.transform = scale < 1 ? \`scale(\${scale})\` : "";
            const scaledHeight = Math.ceil(naturalHeight * scale);
            if (scaledHeight > 0) {
              const nextHeight = \`\${scaledHeight}px\`;
              if (vis.style.height !== nextHeight) vis.style.height = nextHeight;
            }
          }
        }
        // When every outer element caps its width with a px max-width, the
        // fragment reports the widest cap so the frame can hug it; anything
        // fluid reports none and the frame keeps the chat width. Only the
        // declared cap counts, so the frame's own width never feeds back.
        let width = 0;
        if (content) {
          for (const child of content.children) {
            if (child.tagName === "STYLE" || child.tagName === "SCRIPT") continue;
            const style = getComputedStyle(child);
            if (style.display === "none") continue;
            const cap = style.maxWidth.endsWith("px") ? parseFloat(style.maxWidth) : NaN;
            width = Number.isFinite(cap) ? Math.max(width, cap) : Infinity;
          }
        }
        const visRect = vis ? vis.getBoundingClientRect().height : 0;
        const height = Math.ceil(vis ? visRect : Math.max(
          document.documentElement.scrollHeight,
          document.body.scrollHeight
        ));
        parent.postMessage({
          type: "${htmlFragmentSizeMessageType}",
          height,
          width: Number.isFinite(width) && width > 0 ? Math.ceil(width) : null,
        }, "*");
      };
      const schedule = () => {
        if (layoutFrame) cancelAnimationFrame(layoutFrame);
        layoutFrame = requestAnimationFrame(() => {
          layoutFrame = 0;
          post();
        });
      };
      if (typeof ResizeObserver === "function") {
        const observer = new ResizeObserver(schedule);
        observer.observe(document.documentElement);
        const vis = document.getElementById("vis-container");
        const content = document.getElementById("vis-content");
        if (vis) observer.observe(vis);
        if (content) observer.observe(content);
      }
      requestAnimationFrame(() => requestAnimationFrame(post));
      window.addEventListener("load", post);
      window.addEventListener("resize", schedule);
    })();
  </script>`;
}

function ensureFragmentSizeReporter(html: string) {
  if (html.includes(htmlFragmentSizeMessageType)) return html;
  const script = fragmentSizeReporterScript();
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${script}</body>`);
  }
  return `${html}${script}`;
}

function isHostedVisDocument(html: string) {
  return (
    /^<!DOCTYPE html/i.test(html) && /id=["']vis-container["']/i.test(html)
  );
}

interface HtmlFragmentDocumentParts {
  body: string;
  presentationHead: string;
}

function extractHtmlFragmentDocumentParts(
  html: string,
): HtmlFragmentDocumentParts | null {
  const trimmed = html.trim();
  if (!/^<!DOCTYPE html/i.test(trimmed) && !/<html\b/i.test(trimmed)) {
    return null;
  }
  if (typeof DOMParser !== "function") return null;

  const document = new DOMParser().parseFromString(trimmed, "text/html");
  stripMetaRefreshElements(document);
  const presentationHead = Array.from(
    document.head.querySelectorAll('style, link[rel~="stylesheet"]'),
  )
    .map((element) => element.outerHTML)
    .join("\n");

  return {
    body: document.body.innerHTML.trim(),
    presentationHead,
  };
}

export function extractWidgetBody(html: string): string {
  const trimmed = html.trim();
  if (!trimmed || isHostedVisDocument(trimmed)) return trimmed;
  const body = trimmed.match(/<body\b[^>]*>([\s\S]*)<\/body>/i);
  if (body?.[1] !== undefined) return body[1].trim();
  return trimmed;
}

/**
 * The variables an Agent's HTML fragment styles itself with, so it matches the
 * chat and follows the app's theme instead of hard-coding colors. Each takes
 * the value of the app token beside it when the fragment renders; the
 * fallback is used where no app stylesheet is loaded (tests, exports).
 */
const fragmentThemeTokens = [
  ["--color-text-primary", "--app-ink", "#1a1a17"],
  ["--color-text-secondary", "--app-body", "#414038"],
  ["--color-text-tertiary", "--app-muted", "#726f66"],
  ["--color-background-primary", "--app-surface", "#ffffff"],
  ["--color-background-secondary", "--app-surface-soft", "#f4f4f0"],
  ["--color-border-secondary", "--app-border-strong", "rgba(30, 30, 29, 0.18)"],
  ["--color-border-tertiary", "--app-border", "#ecece9"],
  ["--color-accent", "--app-accent", "#262626"],
  ["--color-text-info", "--app-link", "#184f95"],
  ["--color-text-success", "--app-status-success-text", "#265b19"],
  ["--color-text-warning", "--app-status-warning-text", "#5a4815"],
  ["--color-text-danger", "--app-status-danger-text", "#7f2c28"],
  ["--color-on-accent", "--app-action-foreground", "#ffffff"],
  ["--color-focus", "--app-ring", "rgba(38, 38, 38, 0.4)"],
  ["--shadow", "--app-card-shadow", "0 1px 2px rgba(0, 0, 0, 0.04)"],
  [
    "--font-sans",
    "--app-font-sans",
    'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
  ],
  ["--border-radius", "--app-card-radius", "12px"],
] as const;

export type FragmentColorScheme = "light" | "dark";

export type FragmentTheme = Record<
  (typeof fragmentThemeTokens)[number][0],
  string
> & {
  readonly colorScheme?: FragmentColorScheme;
};

export const defaultFragmentTheme: FragmentTheme = {
  ...(Object.fromEntries(
    fragmentThemeTokens.map(([name, , fallback]) => [name, fallback]),
  ) as Record<(typeof fragmentThemeTokens)[number][0], string>),
  colorScheme: "light",
};

function resolveFragmentColorScheme(
  root: Element,
  style: CSSStyleDeclaration,
): FragmentColorScheme {
  const dataTheme = root.getAttribute("data-theme")?.trim().toLowerCase();
  if (dataTheme === "dark") return "dark";
  if (dataTheme === "light") return "light";
  if (root.classList.contains("dark")) return "dark";
  const declaredScheme = (
    style.getPropertyValue("color-scheme") ||
    style.colorScheme ||
    ""
  )
    .trim()
    .toLowerCase();
  if (declaredScheme === "dark" || declaredScheme === "only dark") {
    return "dark";
  }
  return "light";
}

/** The fragment variables as the app's stylesheet currently resolves them. */
export function currentFragmentTheme(
  root: Element = document.documentElement,
): FragmentTheme {
  const style = getComputedStyle(root);
  return {
    ...(Object.fromEntries(
      fragmentThemeTokens.map(([name, token, fallback]) => [
        name,
        style.getPropertyValue(token).trim() || fallback,
      ]),
    ) as Record<(typeof fragmentThemeTokens)[number][0], string>),
    colorScheme: resolveFragmentColorScheme(root, style),
  };
}

/**
 * The app's own font faces as CSS, with absolute URLs, so a fragment's frame
 * (a separate document) loads the same font the chat uses.
 */
export function appFontFaces(root: Document = document): string {
  const faces: string[] = [];
  for (const sheet of Array.from(root.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    const base = sheet.href ?? root.baseURI;
    for (const rule of Array.from(rules)) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
      if (!/geist/i.test(rule.style.getPropertyValue("font-family"))) continue;
      faces.push(
        rule.cssText.replace(
          /url\((['"]?)([^'")]+)\1\)/g,
          (_match, quote: string, url: string) =>
            `url(${quote}${new URL(url, base).href}${quote})`,
        ),
      );
    }
  }
  return faces.join("\n");
}

function fragmentThemeDeclarations(theme: FragmentTheme): string {
  const colorScheme: FragmentColorScheme =
    theme.colorScheme === "dark" ? "dark" : "light";
  return [
    `      color-scheme: ${colorScheme};`,
    ...Object.entries(theme)
      .filter(([name]) => name.startsWith("--"))
      .map(
        // A value never closes the declaration or the style element.
        ([name, value]) =>
          `      ${name}: ${String(value).replace(/[;{}<>]/g, "")};`,
      ),
  ].join("\n");
}

export function wrapHtmlFragment(
  body: string,
  presentationHead = "",
  theme: FragmentTheme = defaultFragmentTheme,
  fontFaces = "",
): string {
  const widget = body.trim();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  ${htmlFragmentCspMetaTag}
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${presentationHead}
  ${fontFaces ? `<style>${fontFaces}</style>` : ""}
  <style>
    :root {
${fragmentThemeDeclarations(theme)}
    }
    button, input, select, textarea {
      font: inherit;
      color: inherit;
      letter-spacing: inherit;
    }
    :where(
      input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]),
      select,
      textarea
    ) {
      background-color: var(--color-background-secondary);
      color: var(--color-text-primary);
      border: 1px solid var(--color-border-secondary);
    }
    :where(option, optgroup) {
      background-color: var(--color-background-primary);
      color: var(--color-text-primary);
    }
    :where(input, textarea)::placeholder {
      color: var(--color-text-tertiary);
    }
    html, body {
      margin: 0;
      width: 100%;
      overflow: hidden;
      background: transparent;
      color: var(--color-text-primary);
      font-family: var(--font-sans);
      /* Chat body size, so text the fragment does not size reads like the chat. */
      font-size: 15px;
      line-height: 1.5;
    }
    #vis-container {
      width: 100%;
      position: relative;
      overflow: hidden;
      border-radius: var(--border-radius);
      background: var(--color-background-primary);
    }
    #vis-content {
      width: 100%;
      transform-origin: top left;
    }
    /* The frame grows with the fragment, so an outer element never fixes its
       height (100vh would chase the frame) or scrolls inside it. */
    #vis-content > :not(style):not(script) {
      height: auto !important;
      max-height: none !important;
      overflow: visible !important;
    }
    #vis-container > svg,
    #vis-content > svg {
      display: block;
      width: 100%;
      max-width: 100%;
      height: auto;
      margin-inline: auto;
      overflow: visible;
    }
    #vis-container[data-placeholder="true"]::before {
      content: "";
      display: block;
      height: 8px;
      margin: 16px;
      border-radius: 999px;
      background: linear-gradient(
        90deg,
        var(--color-border-tertiary) 0%,
        var(--color-background-secondary) 50%,
        var(--color-border-tertiary) 100%
      );
      background-size: 200% 100%;
      animation: vis-placeholder 1.4s ease-in-out infinite;
    }
    @keyframes vis-placeholder {
      0% { background-position: 100% 0; }
      100% { background-position: -100% 0; }
    }
    @media (prefers-reduced-motion: reduce) {
      #vis-container[data-placeholder="true"]::before {
        animation: none;
      }
    }
  </style>
</head>
<body>
  <div id="vis-container"${widget ? "" : ' data-placeholder="true"'}><div id="vis-content">${widget}</div></div>
  ${fragmentSizeReporterScript()}
</body>
</html>
`;
}

export function hostedHtmlDocument(body: string): string {
  const trimmed = body.trim();
  if (
    /^<!DOCTYPE html/i.test(trimmed) ||
    /id=["']vis-container["']/i.test(trimmed)
  ) {
    return hostCompleteHtmlDocument(body);
  }
  return wrapHtmlFragment(body);
}

export function hostedFragmentDocument(
  body: string,
  theme: FragmentTheme = defaultFragmentTheme,
  fontFaces = "",
): string {
  const trimmed = body.trim();
  if (
    isHostedVisDocument(trimmed) ||
    /id=["']vis-container["']/i.test(trimmed)
  ) {
    return hostCompleteHtmlDocument(body);
  }
  const documentParts = extractHtmlFragmentDocumentParts(trimmed);
  if (documentParts) {
    return wrapHtmlFragment(
      documentParts.body,
      documentParts.presentationHead,
      theme,
      fontFaces,
    );
  }
  return wrapHtmlFragment(extractWidgetBody(body), "", theme, fontFaces);
}

export function fragmentDownloadFileName(title: string, html: string): string {
  const isSvg = /^\s*<svg[\s>]/i.test(html);
  const stem =
    title
      .trim()
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || "visual-fragment";
  return `${stem}.${isSvg ? "svg" : "html"}`;
}
