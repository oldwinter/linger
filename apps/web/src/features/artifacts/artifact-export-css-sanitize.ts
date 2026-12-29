export const SAFE_OFFLINE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=\s]*[A-Za-z0-9+/=][A-Za-z0-9+/=\s]*$/iu;

export const SAFE_OFFLINE_BLOB_URL_RE =
  /^blob:(?:https?:\/\/[^/\s"'<>\\]+\/[^\s"'<>\\]+|null\/[^\s"'<>\\]+|nodedata:[^\s"'<>\\]+)$/iu;

const DANGEROUS_URI_SCHEME_RE =
  /^(?:javascript|vbscript|livescript|file|ftp):/iu;
const DATA_URI_SCHEME_RE = /^data:/iu;
export const EXTERNAL_URL_RE = /^(?:https?:|\/\/)/iu;

const HTML_NAMED_URI_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  bsol: "\\",
  colon: ":",
  gt: ">",
  lpar: "(",
  lt: "<",
  newline: "\n",
  quot: '"',
  rpar: ")",
  semi: ";",
  sol: "/",
  tab: "\t",
};

const SAFE_LOCAL_FRAGMENT_RE = /^#[A-Za-z0-9._:-]+$/u;
const SAFE_IMAGE_SET_MIME_RE = /^image\/(?:png|jpeg|jpg|gif|webp|bmp|avif)$/iu;
const IMAGE_SET_FN_RE = /^(?:-(?:webkit|moz|o|ms)-)?image-set$/iu;
const SAFE_GRADIENT_FN_RE =
  /^(?:repeating-)?(?:linear|radial|conic)-gradient$/iu;

const MAX_CSS_PASSES = 3;
const MAX_ENTITY_PASSES = 5;

function isValidXml10CodePoint(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

/** Strips characters forbidden in XML 1.0 documents (OOXML .docx / .pptx). */
export function stripInvalidXmlChars(input: string): string {
  let out = "";
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isValidXml10CodePoint(cp)) {
      out += ch;
    }
  }
  return out;
}

/**
 * Returns true only for strictly local, offline-safe image URLs (`blob:` or
 * base64-encoded raster `data:image/*`). Rejects `http:`, `https:`, `//`,
 * `file:`, `ftp:`, `javascript:`, `vbscript:`, `data:text/html`, and raw SVG
 * data URIs.
 */
export function isSafeOfflineImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (SAFE_OFFLINE_BLOB_URL_RE.test(trimmed)) return true;
  return SAFE_OFFLINE_DATA_IMAGE_RE.test(trimmed);
}

function stripAsciiControlAndWhitespace(input: string): string {
  let out = "";
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp <= 0x20 || cp === 0x7f) continue;
    if (/\s/u.test(ch)) continue;
    out += ch;
  }
  return out;
}

export function decodeHtmlEntitiesBounded(
  rawValue: string,
  options?: { readonly preserveWhitespace?: boolean },
): string {
  const preserveWhitespace = options?.preserveWhitespace ?? false;
  let decoded = rawValue;
  for (let pass = 0; pass < MAX_ENTITY_PASSES; pass += 1) {
    const next = decoded
      .replace(/&#x([0-9a-f]+);?/giu, (_match, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
        if (!preserveWhitespace && (cp <= 0x20 || cp === 0x7f)) return "";
        if (
          preserveWhitespace &&
          (cp <= 0x08 ||
            cp === 0x0b ||
            (cp >= 0x0e && cp <= 0x1f) ||
            cp === 0x7f)
        ) {
          return "";
        }
        return String.fromCodePoint(cp);
      })
      .replace(/&#(\d+);?/gu, (_match, dec: string) => {
        const cp = Number.parseInt(dec, 10);
        if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
        if (!preserveWhitespace && (cp <= 0x20 || cp === 0x7f)) return "";
        if (
          preserveWhitespace &&
          (cp <= 0x08 ||
            cp === 0x0b ||
            (cp >= 0x0e && cp <= 0x1f) ||
            cp === 0x7f)
        ) {
          return "";
        }
        return String.fromCodePoint(cp);
      })
      .replace(/&([a-z]+);/giu, (full, name: string) => {
        const mapped = HTML_NAMED_URI_ENTITIES[name.toLowerCase()];
        return mapped ?? full;
      });
    if (next === decoded) break;
    decoded = next;
  }
  return stripInvalidXmlChars(decoded);
}

/**
 * Bounded HTML entity decoder for URI scheme validation: decodes numeric
 * decimal (`&#9;`), numeric hex (`&#x09;`), and common named entities
 * (`&colon;`, `&tab;`, `&newline;`, etc.) up to a safe fixpoint, then strips
 * ASCII control and whitespace characters (`0x00-0x20`, `0x7f`) so obfuscated
 * schemes like `java&#x09;script:` or `javascript&colon;` cannot bypass checks.
 */
export function decodeHtmlEntitiesForUriCheck(rawValue: string): string {
  return stripAsciiControlAndWhitespace(decodeHtmlEntitiesBounded(rawValue));
}

export function isBlockedUriValue(
  rawValue: string,
  options: {
    readonly stripExternalUrls: boolean;
    readonly allowHashOnly?: boolean;
  },
): boolean {
  const normalized = decodeHtmlEntitiesForUriCheck(rawValue);
  if (!normalized) return false;
  if (normalized.startsWith("#")) return false;
  if (DANGEROUS_URI_SCHEME_RE.test(normalized)) return true;
  if (DATA_URI_SCHEME_RE.test(normalized)) {
    const trimmedRaw = rawValue.trim();
    const isSafeRasterDataUri =
      SAFE_OFFLINE_DATA_IMAGE_RE.test(trimmedRaw) &&
      SAFE_OFFLINE_DATA_IMAGE_RE.test(normalized);
    return !isSafeRasterDataUri;
  }
  if (options.stripExternalUrls && EXTERNAL_URL_RE.test(normalized)) {
    return true;
  }
  if (options.allowHashOnly && !isSafeOfflineImageUrl(rawValue)) {
    return true;
  }
  return false;
}

interface CssEscapeResult {
  readonly text: string;
  readonly nextIndex: number;
}

interface CssStringResult {
  readonly raw: string;
  readonly value: string;
  readonly nextIndex: number;
  readonly closed: boolean;
}

interface CssIdentResult {
  readonly raw: string;
  readonly decoded: string;
  readonly nextIndex: number;
}

interface BalancedParensResult {
  readonly inner: string;
  readonly nextIndex: number;
  readonly closed: boolean;
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isCssWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isCssNewline(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === "\f";
}

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    ch === "-" ||
    ch === "_" ||
    code >= 0x80
  );
}

function stripCssControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (
      code <= 0x08 ||
      code === 0x0b ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      continue;
    }
    out += input[i]!;
  }
  return out;
}

function consumeCssEscape(
  input: string,
  slashIdx: number,
  inString: boolean,
): CssEscapeResult {
  const next = input[slashIdx + 1];
  if (next === undefined) {
    return { nextIndex: slashIdx + 1, text: "\uFFFD" };
  }
  if (next === "\r" && input[slashIdx + 2] === "\n") {
    return { nextIndex: slashIdx + 3, text: inString ? "" : "\\\r\n" };
  }
  if (isCssNewline(next)) {
    return { nextIndex: slashIdx + 2, text: inString ? "" : `\\${next}` };
  }
  if (isHexDigit(next)) {
    let end = slashIdx + 1;
    let count = 0;
    while (end < input.length && count < 6 && isHexDigit(input[end]!)) {
      end += 1;
      count += 1;
    }
    const hex = input.slice(slashIdx + 1, end);
    if (input[end] === "\r" && input[end + 1] === "\n") {
      end += 2;
    } else if (end < input.length && isCssWhitespace(input[end]!)) {
      end += 1;
    }
    const cp = Number.parseInt(hex, 16);
    const decoded =
      !Number.isFinite(cp) ||
      cp === 0 ||
      cp > 0x10ffff ||
      (cp >= 0xd800 && cp <= 0xdfff)
        ? "\uFFFD"
        : String.fromCodePoint(cp);
    return { nextIndex: end, text: decoded };
  }
  return { nextIndex: slashIdx + 2, text: next };
}

function readCssString(input: string, quoteIdx: number): CssStringResult {
  const quote = input[quoteIdx]!;
  let i = quoteIdx + 1;
  let value = "";
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\\") {
      const esc = consumeCssEscape(input, i, true);
      value += esc.text;
      i = esc.nextIndex;
      continue;
    }
    if (ch === quote) {
      return {
        closed: true,
        nextIndex: i + 1,
        raw: input.slice(quoteIdx, i + 1),
        value,
      };
    }
    if (isCssNewline(ch)) {
      return {
        closed: false,
        nextIndex: i,
        raw: input.slice(quoteIdx, i),
        value,
      };
    }
    value += ch;
    i += 1;
  }
  return {
    closed: false,
    nextIndex: input.length,
    raw: input.slice(quoteIdx),
    value,
  };
}

function canStartCssEscape(input: string, index: number): boolean {
  if (input[index] !== "\\") return false;
  const next = input[index + 1];
  return next !== undefined && !isCssNewline(next);
}

function readCssIdent(input: string, start: number): CssIdentResult {
  let i = start;
  let decoded = "";
  while (i < input.length) {
    const ch = input[i]!;
    if (isIdentChar(ch)) {
      decoded += ch;
      i += 1;
      continue;
    }
    if (canStartCssEscape(input, i)) {
      const esc = consumeCssEscape(input, i, false);
      decoded += esc.text;
      i = esc.nextIndex;
      continue;
    }
    break;
  }
  return { decoded, nextIndex: i, raw: input.slice(start, i) };
}

function stripCssCommentsOutsideStrings(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"' || ch === "'") {
      const str = readCssString(input, i);
      out += str.raw;
      i = str.nextIndex;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      out += input.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      const close = input.indexOf("*/", i + 2);
      i = close === -1 ? input.length : close + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function skipCssWhitespace(input: string, start: number): number {
  let i = start;
  while (i < input.length && isCssWhitespace(input[i]!)) {
    i += 1;
  }
  return i;
}

function consumeBalancedParens(
  input: string,
  openParenIdx: number,
): BalancedParensResult {
  let depth = 1;
  let i = openParenIdx + 1;
  while (i < input.length && depth > 0) {
    const ch = input[i]!;
    if (ch === '"' || ch === "'") {
      const str = readCssString(input, i);
      i = str.nextIndex;
      continue;
    }
    if (ch === "\\") {
      const esc = consumeCssEscape(input, i, false);
      i = esc.nextIndex;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    i += 1;
  }
  if (depth === 0) {
    return {
      closed: true,
      inner: input.slice(openParenIdx + 1, i - 1),
      nextIndex: i,
    };
  }
  return {
    closed: false,
    inner: input.slice(openParenIdx + 1),
    nextIndex: input.length,
  };
}

function consumeAtImportRule(input: string, start: number): number {
  let i = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"' || ch === "'") {
      const str = readCssString(input, i);
      i = str.nextIndex;
      continue;
    }
    if (ch === "\\") {
      const esc = consumeCssEscape(input, i, false);
      i = esc.nextIndex;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        // Leave enclosing block closing brace intact.
        return i;
      }
      if (braceDepth > 0) braceDepth -= 1;
    } else if (
      ch === ";" &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0
    ) {
      return i + 1;
    }
    i += 1;
  }
  return input.length;
}

function formatSafeCssUrlTarget(decodedUrl: string): string | null {
  const trimmed = decodedUrl.trim();
  if (!trimmed) return null;
  if (SAFE_LOCAL_FRAGMENT_RE.test(trimmed)) {
    return `url(${trimmed})`;
  }
  if (SAFE_OFFLINE_DATA_IMAGE_RE.test(trimmed)) {
    return `url("${trimmed.replace(/\s+/gu, "")}")`;
  }
  return null;
}

function sanitizeCssUrlArgs(inner: string, closed: boolean): string {
  if (!closed) return "none";
  const pos = skipCssWhitespace(inner, 0);
  if (pos >= inner.length) return "none";
  const first = inner[pos]!;
  if (first === '"' || first === "'") {
    const str = readCssString(inner, pos);
    if (!str.closed) return "none";
    const after = skipCssWhitespace(inner, str.nextIndex);
    if (after < inner.length) return "none";
    return formatSafeCssUrlTarget(str.value) ?? "none";
  }

  let i = pos;
  let decoded = "";
  while (i < inner.length && !isCssWhitespace(inner[i]!)) {
    const ch = inner[i]!;
    if (ch === '"' || ch === "'" || ch === "(" || ch === ")") {
      return "none";
    }
    if (ch === "\\") {
      if (!canStartCssEscape(inner, i)) return "none";
      const esc = consumeCssEscape(inner, i, false);
      decoded += esc.text;
      i = esc.nextIndex;
      continue;
    }
    decoded += ch;
    i += 1;
  }
  if (skipCssWhitespace(inner, i) < inner.length) return "none";
  return formatSafeCssUrlTarget(decoded) ?? "none";
}

function sanitizeImageSetTypeArg(
  inner: string,
  closed: boolean,
): string | null {
  if (!closed) return null;
  const pos = skipCssWhitespace(inner, 0);
  if (pos >= inner.length) return null;
  const ch = inner[pos]!;
  if (ch !== '"' && ch !== "'") return null;
  const str = readCssString(inner, pos);
  if (!str.closed) return null;
  if (skipCssWhitespace(inner, str.nextIndex) < inner.length) return null;
  const mime = str.value.trim().toLowerCase();
  if (!SAFE_IMAGE_SET_MIME_RE.test(mime)) return null;
  return `type("${mime}")`;
}

function sanitizeCssImageSetArgs(
  fnName: string,
  inner: string,
  closed: boolean,
): string {
  if (!closed) return "none";
  let out = "";
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch === '"' || ch === "'") {
      const str = readCssString(inner, i);
      if (!str.closed) return "none";
      const trimmed = str.value.trim();
      if (!SAFE_OFFLINE_DATA_IMAGE_RE.test(trimmed)) {
        return "none";
      }
      out += `"${trimmed.replace(/\s+/gu, "")}"`;
      i = str.nextIndex;
      continue;
    }
    if (isIdentChar(ch) || canStartCssEscape(inner, i)) {
      const ident = readCssIdent(inner, i);
      const afterIdent = skipCssWhitespace(inner, ident.nextIndex);
      const lower = ident.decoded.toLowerCase();
      if (afterIdent < inner.length && inner[afterIdent] === "(") {
        const balanced = consumeBalancedParens(inner, afterIdent);
        if (lower === "url" || lower === "src") {
          const safeUrl = sanitizeCssUrlArgs(balanced.inner, balanced.closed);
          if (safeUrl === "none") return "none";
          out += safeUrl;
        } else if (lower === "type") {
          const safeType = sanitizeImageSetTypeArg(
            balanced.inner,
            balanced.closed,
          );
          if (!safeType) return "none";
          out += safeType;
        } else if (SAFE_GRADIENT_FN_RE.test(lower) && balanced.closed) {
          out += `${lower}(${stripUnsafeCssUrlsPass(balanced.inner)})`;
        } else {
          return "none";
        }
        i = balanced.nextIndex;
        continue;
      }
      out += ident.decoded;
      i = ident.nextIndex;
      continue;
    }
    out += ch;
    i += 1;
  }
  return `${fnName}(${out.trim()})`;
}

function sanitizeCssImageFnArgs(inner: string, closed: boolean): string {
  if (!closed) return "none";
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch === '"' || ch === "'") {
      const str = readCssString(inner, i);
      if (!str.closed || !SAFE_OFFLINE_DATA_IMAGE_RE.test(str.value.trim())) {
        return "none";
      }
      i = str.nextIndex;
      continue;
    }
    if (isIdentChar(ch) || canStartCssEscape(inner, i)) {
      const ident = readCssIdent(inner, i);
      const afterIdent = skipCssWhitespace(inner, ident.nextIndex);
      const lower = ident.decoded.toLowerCase();
      if (afterIdent < inner.length && inner[afterIdent] === "(") {
        const balanced = consumeBalancedParens(inner, afterIdent);
        if (lower === "url" || lower === "src") {
          if (sanitizeCssUrlArgs(balanced.inner, balanced.closed) === "none") {
            return "none";
          }
        } else if (
          IMAGE_SET_FN_RE.test(lower) ||
          lower === "image" ||
          lower === "var" ||
          lower === "expression"
        ) {
          return "none";
        }
        i = balanced.nextIndex;
        continue;
      }
      i = ident.nextIndex;
      continue;
    }
    i += 1;
  }
  return `image(${stripUnsafeCssUrlsPass(inner)})`;
}

function stripUnsafeCssUrlsPass(cssText: string): string {
  const withoutComments = stripCssCommentsOutsideStrings(
    stripCssControlChars(cssText),
  );
  let out = "";
  let i = 0;
  while (i < withoutComments.length) {
    const ch = withoutComments[i]!;
    if (ch === '"' || ch === "'") {
      const str = readCssString(withoutComments, i);
      out += str.raw;
      i = str.nextIndex;
      continue;
    }
    if (ch === "@") {
      const afterAt = i + 1;
      if (
        afterAt < withoutComments.length &&
        (isIdentChar(withoutComments[afterAt]!) ||
          canStartCssEscape(withoutComments, afterAt))
      ) {
        const ident = readCssIdent(withoutComments, afterAt);
        if (ident.decoded.toLowerCase() === "import") {
          i = consumeAtImportRule(withoutComments, ident.nextIndex);
          continue;
        }
        out += `@${ident.raw}`;
        i = ident.nextIndex;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (isIdentChar(ch) || canStartCssEscape(withoutComments, i)) {
      const ident = readCssIdent(withoutComments, i);
      const afterIdent = skipCssWhitespace(withoutComments, ident.nextIndex);
      const lower = ident.decoded.toLowerCase();
      if (
        afterIdent < withoutComments.length &&
        withoutComments[afterIdent] === "("
      ) {
        if (lower === "url" || lower === "src") {
          const balanced = consumeBalancedParens(withoutComments, afterIdent);
          out += sanitizeCssUrlArgs(balanced.inner, balanced.closed);
          i = balanced.nextIndex;
          continue;
        }
        if (lower === "expression") {
          const balanced = consumeBalancedParens(withoutComments, afterIdent);
          i = balanced.nextIndex;
          continue;
        }
        if (IMAGE_SET_FN_RE.test(lower)) {
          const balanced = consumeBalancedParens(withoutComments, afterIdent);
          out += sanitizeCssImageSetArgs(
            lower,
            balanced.inner,
            balanced.closed,
          );
          i = balanced.nextIndex;
          continue;
        }
        if (lower === "image") {
          const balanced = consumeBalancedParens(withoutComments, afterIdent);
          out += sanitizeCssImageFnArgs(balanced.inner, balanced.closed);
          i = balanced.nextIndex;
          continue;
        }
      }
      out += ident.raw;
      i = ident.nextIndex;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Strips external or unsafe `url(...)`, `src(...)`, `image(...)`, `image-set(...)`,
 * `-webkit-image-set(...)`, `@import`, and `expression(...)` from CSS text,
 * decoding CSS backslash/hex escapes and removing CSS comments outside strings.
 */
export function stripUnsafeCssUrls(cssText: string): string {
  if (!cssText) return "";
  let current = cssText;
  for (let pass = 0; pass < MAX_CSS_PASSES; pass += 1) {
    const next = stripUnsafeCssUrlsPass(current);
    if (next === current) break;
    current = next;
  }
  return current;
}
