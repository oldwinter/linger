import {
  EXTERNAL_URL_RE,
  decodeHtmlEntitiesForUriCheck,
  isBlockedUriValue,
  stripUnsafeCssUrls,
} from "./artifact-export-css-sanitize";
import {
  PRESERVED_ENTITY_AMP,
  decodeHtmlEntitiesOnce,
  decodeXmlEntitiesOnce,
  isAsciiWhitespace,
  readAttrValueLinear,
  testAt,
} from "./artifact-export-xml-spans";

const wordSet = (words: string): ReadonlySet<string> =>
  new Set(words.split(" "));

export const FORBIDDEN_META_HTTP_EQUIV = wordSet("refresh location set-cookie");
const VALUED_STRIPPED_ATTRS = wordSet(
  "srcdoc srcset imagesrcset ping xml:base manifest archive codebase dynsrc lowsrc",
);
const BOOLEAN_STRIPPED_ATTRS = wordSet("attributionsrc browsingtopics");
export const URI_ATTRS = wordSet(
  "href src xlink:href action formaction poster background data cite longdesc",
);
export const CSS_URL_ATTRS = wordSet(
  "fill stroke filter clip-path mask marker-start marker-mid marker-end cursor shape-outside",
);
export const UNSAFE_LINK_REL_RE =
  /(?:preconnect|dns-prefetch|stylesheet|preload|prefetch|modulepreload)/iu;
const SLASH_ATTR_ASSIGN_AT_RE = /\/[^\s/>=]+=/uy;

export interface HtmlSanitizeOptions {
  readonly stripExternalUrls: boolean;
  readonly strictSvg?: boolean;
  readonly markdownMode?: boolean;
  readonly deferMarkdownLinks?: boolean;
}

export const localNameOf = (rawLower: string): string =>
  rawLower.includes(":") ? rawLower.slice(rawLower.indexOf(":") + 1) : rawLower;

export const isResourceUriAttr = (lower: string, localAttr: string): boolean =>
  lower === "src" ||
  lower === "poster" ||
  lower === "background" ||
  localAttr === "href";

export const isValuedForbiddenAttr = (
  lower: string,
  localAttr: string,
): boolean =>
  VALUED_STRIPPED_ATTRS.has(lower) || VALUED_STRIPPED_ATTRS.has(localAttr);

export const isBooleanForbiddenAttr = (
  lower: string,
  localAttr: string,
): boolean =>
  BOOLEAN_STRIPPED_ATTRS.has(lower) ||
  BOOLEAN_STRIPPED_ATTRS.has(localAttr) ||
  lower.startsWith("data-linger-") ||
  lower.startsWith("shadowroot");

export const escapeXmlStyleText = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const skipWs = (input: string, start: number): number => {
  let i = start;
  while (i < input.length && isAsciiWhitespace(input[i]!)) i += 1;
  return i;
};

export const isForbiddenMetaAttrSlice = (attrSlice: string): boolean => {
  const raw = readAttrValueLinear(attrSlice, "http-equiv");
  return (
    raw.length > 0 &&
    FORBIDDEN_META_HTTP_EQUIV.has(
      decodeHtmlEntitiesForUriCheck(raw).toLowerCase(),
    )
  );
};

export const isUnsafeLinkAttrSlice = (attrSlice: string): boolean =>
  EXTERNAL_URL_RE.test(
    decodeHtmlEntitiesForUriCheck(readAttrValueLinear(attrSlice, "href")),
  ) || UNSAFE_LINK_REL_RE.test(readAttrValueLinear(attrSlice, "rel"));

function isStandaloneBooleanAttr(
  slice: string,
  sepStart: number,
  nameStart: number,
  end: number,
): boolean {
  const sep = slice.slice(sepStart, nameStart);
  const prev = sepStart > 0 ? slice[sepStart - 1] : undefined;
  const prevPath =
    sep.includes("/") &&
    !/\s/u.test(sep) &&
    sepStart > 0 &&
    prev !== '"' &&
    prev !== "'";
  const nextPath =
    !(sepStart === 0 && sep.includes("/")) &&
    slice[end] === "/" &&
    end + 1 < slice.length &&
    !isAsciiWhitespace(slice[end + 1]!) &&
    !testAt(SLASH_ATTR_ASSIGN_AT_RE, slice, end);
  return !prevPath && !nextPath;
}

function appendUnmodifiedSpan(
  out: string,
  span: string,
  afterEdit: boolean,
): string {
  if (!span) return out;
  if (!afterEdit) return out + span;
  if (span.startsWith("/")) {
    const rest = span.replace(/^\/+/u, "");
    return rest ? out + (isAsciiWhitespace(rest[0]!) ? rest : ` ${rest}`) : out;
  }
  const needsSpace =
    out.length > 0 &&
    !isAsciiWhitespace(out[out.length - 1]!) &&
    !isAsciiWhitespace(span[0]!);
  return needsSpace ? `${out} ${span}` : out + span;
}

/**
 * Single-pass O(|attrSlice|) start-tag attribute sanitizer handling event
 * handlers, forbidden valued/boolean attributes, URI attributes, and CSS
 * `style` / SVG paint-server attributes with format-matched entity decoding.
 */
export function sanitizeStartTagAttributes(
  attrSlice: string,
  options: HtmlSanitizeOptions,
  isClosed: boolean,
): string {
  let out = "";
  let copiedUpTo = 0;
  let edited = false;
  let i = 0;
  while (i < attrSlice.length) {
    const sepStart = i;
    while (
      i < attrSlice.length &&
      (isAsciiWhitespace(attrSlice[i]!) || attrSlice[i] === "/")
    )
      i += 1;
    if (i >= attrSlice.length) break;
    const nameStart = i;
    while (
      i < attrSlice.length &&
      !isAsciiWhitespace(attrSlice[i]!) &&
      attrSlice[i] !== "=" &&
      attrSlice[i] !== "/"
    )
      i += 1;
    const name = attrSlice.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }

    let j = skipWs(attrSlice, i);
    let hasValue = false;
    let rawValue = "";
    let attrEnd = i;
    if (j < attrSlice.length && attrSlice[j] === "=") {
      hasValue = true;
      j = skipWs(attrSlice, j + 1);
      const ch = attrSlice[j];
      if (ch === '"' || ch === "'") {
        const close = attrSlice.indexOf(ch, j + 1);
        rawValue =
          close === -1 ? attrSlice.slice(j + 1) : attrSlice.slice(j + 1, close);
        attrEnd = close === -1 ? attrSlice.length : close + 1;
      } else {
        const valStart = j;
        while (j < attrSlice.length && !isAsciiWhitespace(attrSlice[j]!))
          j += 1;
        rawValue = attrSlice.slice(valStart, j);
        attrEnd = j;
      }
    }
    i = attrEnd;

    const lower = name.toLowerCase();
    const localAttr = localNameOf(lower);
    let replacement: string | null | undefined;
    if (
      (hasValue &&
        (lower.startsWith("on") || isValuedForbiddenAttr(lower, localAttr))) ||
      (isBooleanForbiddenAttr(lower, localAttr) &&
        (hasValue ||
          (isClosed &&
            isStandaloneBooleanAttr(attrSlice, sepStart, nameStart, attrEnd))))
    ) {
      replacement = null;
    } else if (hasValue && (URI_ATTRS.has(lower) || localAttr === "href")) {
      const stripExternal =
        options.stripExternalUrls ||
        (Boolean(options.markdownMode) &&
          (lower === "src" || lower === "poster" || lower === "background"));
      if (
        isBlockedUriValue(rawValue, {
          allowHashOnly: Boolean(
            options.strictSvg && isResourceUriAttr(lower, localAttr),
          ),
          stripExternalUrls: stripExternal,
        })
      )
        replacement = null;
    } else if (
      hasValue &&
      (lower === "style" ||
        (options.stripExternalUrls && CSS_URL_ATTRS.has(lower)))
    ) {
      const preserveUnknown = !options.strictSvg;
      const decoded = options.strictSvg
        ? decodeXmlEntitiesOnce(rawValue)
        : decodeHtmlEntitiesOnce(rawValue, preserveUnknown);
      const cleanedCss = stripUnsafeCssUrls(decoded).trim();
      if (!cleanedCss) replacement = null;
      else if (cleanedCss !== decoded) {
        const escaped = escapeXmlStyleText(cleanedCss).replaceAll(
          '"',
          "&quot;",
        );
        replacement = `${name}="${preserveUnknown ? escaped.replaceAll(PRESERVED_ENTITY_AMP, "&") : escaped}"`;
      }
    }
    if (replacement === undefined) continue;
    out = appendUnmodifiedSpan(
      out,
      attrSlice.slice(copiedUpTo, sepStart),
      edited,
    );
    if (replacement !== null) {
      const sep = attrSlice.slice(sepStart, nameStart);
      out += `${sep.includes("/") ? " " : sep || " "}${replacement}`;
    }
    copiedUpTo = attrEnd;
    edited = true;
  }
  return edited
    ? appendUnmodifiedSpan(out, attrSlice.slice(copiedUpTo), true)
    : attrSlice;
}
