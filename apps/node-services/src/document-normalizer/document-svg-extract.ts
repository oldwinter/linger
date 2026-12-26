import { DocumentNormalizationError } from "./document-normalizer.js";
import {
  decodeXmlEntitiesSafe,
  sanitizeNormalizedText,
} from "./document-normalizer-lingerx.js";

const FORBIDDEN_SVG_TAGS = new Set(["script", "style", "metadata"]);

type TextBlockTag = "title" | "desc" | "text";

function resolveTextBlockKind(lowerTagName: string): TextBlockTag | null {
  const localName = extractXmlLocalName(lowerTagName);
  if (localName === "title" || localName === "desc" || localName === "text") {
    return localName;
  }
  return null;
}

function isAsciiWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0c
  );
}

function isTagNameBoundary(code: number): boolean {
  return isAsciiWhitespace(code) || code === 0x3e || code === 0x2f;
}

/**
 * Matches XML 1.0 (Fifth Edition) NameStartChar (excluding bare ':') so both
 * ASCII and non-ASCII XML namespace prefixes are parsed accurately.
 */
function isXmlNameStartCodePoint(cp: number): boolean {
  return (
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a) ||
    cp === 0x5f ||
    (cp >= 0xc0 && cp <= 0xd6) ||
    (cp >= 0xd8 && cp <= 0xf6) ||
    (cp >= 0xf8 && cp <= 0x2ff) ||
    (cp >= 0x370 && cp <= 0x37d) ||
    (cp >= 0x37f && cp <= 0x1fff) ||
    (cp >= 0x200c && cp <= 0x200d) ||
    (cp >= 0x2070 && cp <= 0x218f) ||
    (cp >= 0x2c00 && cp <= 0x2fef) ||
    (cp >= 0x3001 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfdcf) ||
    (cp >= 0xfdf0 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0xeffff)
  );
}

/** Matches XML 1.0 (Fifth Edition) NameChar including ':' for QNames. */
function isXmlNameCodePoint(cp: number): boolean {
  return (
    isXmlNameStartCodePoint(cp) ||
    (cp >= 0x30 && cp <= 0x39) ||
    cp === 0x2d ||
    cp === 0x2e ||
    cp === 0x3a ||
    cp === 0xb7 ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x203f && cp <= 0x2040)
  );
}

function scanXmlTagNameEnd(xml: string, start: number, limit: number): number {
  if (start >= limit) return start;
  const firstCp = xml.codePointAt(start)!;
  if (!isXmlNameStartCodePoint(firstCp)) return start;
  let i = start + (firstCp > 0xffff ? 2 : 1);
  while (i < limit) {
    const cp = xml.codePointAt(i)!;
    if (!isXmlNameCodePoint(cp)) break;
    i += cp > 0xffff ? 2 : 1;
  }
  return i;
}

function extractXmlLocalName(lowerTagName: string): string | null {
  const colonIdx = lowerTagName.indexOf(":");
  if (colonIdx === -1) return lowerTagName;
  if (colonIdx === 0 || lowerTagName.indexOf(":", colonIdx + 1) !== -1) {
    return null;
  }
  return lowerTagName.slice(colonIdx + 1);
}

function isForbiddenSvgTagName(lowerTagName: string): boolean {
  const localName = extractXmlLocalName(lowerTagName);
  return localName !== null && FORBIDDEN_SVG_TAGS.has(localName);
}

function isSvgRootTagName(lowerTagName: string): boolean {
  const localName = extractXmlLocalName(lowerTagName);
  return localName === "svg";
}

function isDoctypeStart(xml: string, lt: number, limit: number): boolean {
  return (
    lt + 9 <= limit &&
    xml.charCodeAt(lt + 1) === 0x21 &&
    xml.slice(lt + 2, lt + 9).toLowerCase() === "doctype"
  );
}

/**
 * Skips a `<!DOCTYPE ...>` declaration (including any `[...]` internal subset
 * with declarations, comments, PIs, CDATA sections, and quoted literals) in
 * O(n). Unterminated DOCTYPE declarations and nested constructs fail closed to
 * `limit`.
 */
function skipDoctype(xml: string, start: number, limit: number): number {
  let i = start + 9;
  let quote = 0;
  let inInternalSubset = false;
  let declDepth = 0;

  while (i < limit) {
    const code = xml.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      i += 1;
      continue;
    }

    if (xml.startsWith("<!--", i)) {
      const closeComment = xml.indexOf("-->", i + 4);
      if (closeComment === -1 || closeComment + 3 > limit) return limit;
      i = closeComment + 3;
      continue;
    }
    if (xml.startsWith("<?", i)) {
      const closePi = xml.indexOf("?>", i + 2);
      if (closePi === -1 || closePi + 2 > limit) return limit;
      i = closePi + 2;
      continue;
    }
    if (xml.startsWith("<![CDATA[", i)) {
      const closeCdata = xml.indexOf("]]>", i + 9);
      if (closeCdata === -1 || closeCdata + 3 > limit) return limit;
      i = closeCdata + 3;
      continue;
    }

    if (inInternalSubset) {
      if (declDepth === 0) {
        if (code === 0x5d) {
          inInternalSubset = false;
          i += 1;
          continue;
        }
        if (code === 0x3c) {
          declDepth = 1;
          i += 1;
          continue;
        }
      } else {
        if (code === 0x22 || code === 0x27) {
          quote = code;
        } else if (code === 0x3c) {
          declDepth += 1;
        } else if (code === 0x3e) {
          declDepth -= 1;
        }
      }
      i += 1;
      continue;
    }

    if (code === 0x22 || code === 0x27) {
      quote = code;
      i += 1;
      continue;
    }
    if (code === 0x5b) {
      inInternalSubset = true;
      i += 1;
      continue;
    }
    if (code === 0x3e) {
      return i + 1;
    }
    i += 1;
  }

  return limit;
}

interface OpeningTagMatch {
  readonly tagEnd: number;
  readonly selfClosing: boolean;
}

type OpeningTagState =
  | "beforeAttrName"
  | "attrName"
  | "afterAttrName"
  | "beforeAttrValue"
  | "unquotedValue"
  | "quotedValue";

/**
 * Scans an opening tag from `nameEnd` to its unquoted `>` within `limit` in
 * O(n) via an explicit attribute-value state machine, rejecting unquoted `<`
 * and preventing `/` in attribute-value positions (e.g. `<script a= />`,
 * `<script a=/>`, `<script a=x"y"/>`) from being treated as self-closing.
 */
function scanOpeningTag(
  xml: string,
  nameEnd: number,
  limit: number,
): OpeningTagMatch | null {
  let state: OpeningTagState = "beforeAttrName";
  let quote = 0;

  for (let i = nameEnd; i < limit; i += 1) {
    const code = xml.charCodeAt(i);

    switch (state) {
      case "quotedValue":
        if (code === quote) {
          quote = 0;
          state = "beforeAttrName";
        }
        break;

      case "beforeAttrName":
        if (isAsciiWhitespace(code)) break;
        if (code === 0x3c) return null;
        if (code === 0x3e) return { tagEnd: i, selfClosing: false };
        if (code === 0x2f) {
          if (i + 1 < limit && xml.charCodeAt(i + 1) === 0x3e) {
            return { tagEnd: i + 1, selfClosing: true };
          }
          state = "unquotedValue";
          break;
        }
        if (code === 0x22 || code === 0x27) {
          quote = code;
          state = "quotedValue";
          break;
        }
        state = "attrName";
        break;

      case "attrName":
        if (isAsciiWhitespace(code)) {
          state = "afterAttrName";
          break;
        }
        if (code === 0x3d) {
          state = "beforeAttrValue";
          break;
        }
        if (code === 0x3c) return null;
        if (code === 0x3e) return { tagEnd: i, selfClosing: false };
        if (code === 0x2f) {
          if (i + 1 < limit && xml.charCodeAt(i + 1) === 0x3e) {
            return { tagEnd: i + 1, selfClosing: false };
          }
          state = "unquotedValue";
          break;
        }
        if (code === 0x22 || code === 0x27) {
          quote = code;
          state = "quotedValue";
        }
        break;

      case "afterAttrName":
        if (isAsciiWhitespace(code)) break;
        if (code === 0x3d) {
          state = "beforeAttrValue";
          break;
        }
        if (code === 0x3c) return null;
        if (code === 0x3e) return { tagEnd: i, selfClosing: false };
        if (code === 0x2f) {
          if (i + 1 < limit && xml.charCodeAt(i + 1) === 0x3e) {
            return { tagEnd: i + 1, selfClosing: true };
          }
          state = "unquotedValue";
          break;
        }
        if (code === 0x22 || code === 0x27) {
          quote = code;
          state = "quotedValue";
          break;
        }
        state = "attrName";
        break;

      case "beforeAttrValue":
        if (isAsciiWhitespace(code)) break;
        if (code === 0x22 || code === 0x27) {
          quote = code;
          state = "quotedValue";
          break;
        }
        if (code === 0x3c) return null;
        if (code === 0x3e) return { tagEnd: i, selfClosing: false };
        state = "unquotedValue";
        break;

      case "unquotedValue":
        if (isAsciiWhitespace(code)) {
          state = "beforeAttrName";
          break;
        }
        if (code === 0x3c) return null;
        if (code === 0x3e) return { tagEnd: i, selfClosing: false };
        break;
    }
  }

  return null;
}

/**
 * Quote-aware O(n) skip for the remainder of a nested non-matching tag,
 * non-boundary tag name, malformed closing tag, or bogus declaration inside a
 * forbidden element (`script`/`style`/`metadata`). Advances strictly past
 * quoted strings to the terminating unquoted `>` (matching HTML5 SVG
 * foreign-content tag tokenization), failing closed to `limit` on EOF or
 * unterminated quotes.
 */
function skipForbiddenInnerTagRest(
  xml: string,
  start: number,
  limit: number,
): number {
  let pos = start;
  while (pos < limit) {
    const code = xml.charCodeAt(pos);
    if (code === 0x22 || code === 0x27) {
      const quoteChar = code === 0x22 ? '"' : "'";
      const closeQuote = xml.indexOf(quoteChar, pos + 1);
      if (closeQuote === -1 || closeQuote >= limit) return limit;
      pos = closeQuote + 1;
      continue;
    }
    if (code === 0x3e) {
      return pos + 1;
    }
    pos += 1;
  }
  return limit;
}

/**
 * Skips the body of an already-opened forbidden element (`script`, `style`, or
 * `metadata`, including prefixed variants) in a single XML-aware O(n) pass.
 * Ignores closing tags inside comments, PIs, CDATA sections, nested tag
 * attributes, malformed closing tags, bogus comments, and nested same-name
 * elements; unterminated constructs fail closed to `limit`.
 */
function skipForbiddenElement(
  xml: string,
  bodyStart: number,
  openLowerTagName: string,
  limit: number,
): number {
  let depth = 1;
  let i = bodyStart;

  while (i < limit) {
    const lt = xml.indexOf("<", i);
    if (lt === -1 || lt >= limit) return limit;

    if (xml.startsWith("<!--", lt)) {
      const closeComment = xml.indexOf("-->", lt + 4);
      if (closeComment === -1 || closeComment + 3 > limit) return limit;
      i = closeComment + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const closeCdata = xml.indexOf("]]>", lt + 9);
      if (closeCdata === -1 || closeCdata + 3 > limit) return limit;
      i = closeCdata + 3;
      continue;
    }

    if (xml.startsWith("<?", lt)) {
      const closePi = xml.indexOf("?>", lt + 2);
      if (closePi === -1 || closePi + 2 > limit) return limit;
      i = closePi + 2;
      continue;
    }

    if (lt + 1 < limit && xml.charCodeAt(lt + 1) === 0x21) {
      i = skipForbiddenInnerTagRest(xml, lt + 2, limit);
      continue;
    }

    if (lt + 1 < limit && xml.charCodeAt(lt + 1) === 0x2f) {
      const nameStart = lt + 2;
      const nameEnd = scanXmlTagNameEnd(xml, nameStart, limit);
      if (nameEnd > nameStart) {
        let p = nameEnd;
        while (p < limit && isAsciiWhitespace(xml.charCodeAt(p))) {
          p += 1;
        }
        if (p < limit && xml.charCodeAt(p) === 0x3e) {
          if (
            xml.slice(nameStart, nameEnd).toLowerCase() === openLowerTagName
          ) {
            depth -= 1;
            i = p + 1;
            if (depth === 0) return i;
            continue;
          }
          i = p + 1;
          continue;
        }
        i = skipForbiddenInnerTagRest(xml, p, limit);
        continue;
      }
      i = skipForbiddenInnerTagRest(xml, lt + 2, limit);
      continue;
    }

    const nameStart = lt + 1;
    const nameEnd = scanXmlTagNameEnd(xml, nameStart, limit);
    if (nameEnd > nameStart) {
      if (nameEnd < limit && !isTagNameBoundary(xml.charCodeAt(nameEnd))) {
        i = skipForbiddenInnerTagRest(xml, nameEnd, limit);
        continue;
      }
      if (xml.slice(nameStart, nameEnd).toLowerCase() === openLowerTagName) {
        const tag = scanOpeningTag(xml, nameEnd, limit);
        if (!tag) return limit;
        if (!tag.selfClosing) {
          depth += 1;
        }
        i = tag.tagEnd + 1;
        continue;
      }
      i = skipForbiddenInnerTagRest(xml, nameEnd, limit);
      continue;
    }

    i = lt + 1;
  }

  return limit;
}

interface TextBlockClose {
  readonly closeStart: number;
  readonly closeEnd: number;
}

function findTextBlockClose(
  xml: string,
  bodyStart: number,
  lowerTagName: string,
  textKind: TextBlockTag,
  seenClosePositions?: Map<string, number>,
): TextBlockClose | null {
  const len = xml.length;
  let i = bodyStart;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) return null;

    if (xml.startsWith("<!--", lt)) {
      const closeComment = xml.indexOf("-->", lt + 4);
      if (closeComment === -1) return null;
      i = closeComment + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const closeCdata = xml.indexOf("]]>", lt + 9);
      if (closeCdata === -1) return null;
      i = closeCdata + 3;
      continue;
    }

    if (xml.startsWith("<?", lt)) {
      const closePi = xml.indexOf("?>", lt + 2);
      if (closePi === -1) return null;
      i = closePi + 2;
      continue;
    }

    if (isDoctypeStart(xml, lt, len)) {
      i = skipDoctype(xml, lt, len);
      continue;
    }

    if (lt + 1 < len && xml.charCodeAt(lt + 1) === 0x21) {
      const gt = xml.indexOf(">", lt + 2);
      if (gt === -1) return null;
      i = gt + 1;
      continue;
    }

    if (lt + 1 < len && xml.charCodeAt(lt + 1) === 0x2f) {
      const nameStart = lt + 2;
      const nameEnd = scanXmlTagNameEnd(xml, nameStart, len);
      if (nameEnd === nameStart) {
        return { closeStart: lt, closeEnd: len };
      }
      let p = nameEnd;
      while (p < len && isAsciiWhitespace(xml.charCodeAt(p))) {
        p += 1;
      }
      if (p >= len || xml.charCodeAt(p) !== 0x3e) {
        return { closeStart: lt, closeEnd: len };
      }
      const closeLower = xml.slice(nameStart, nameEnd).toLowerCase();
      if (closeLower === lowerTagName) {
        return { closeStart: lt, closeEnd: p + 1 };
      }
      if (seenClosePositions && extractXmlLocalName(closeLower) === textKind) {
        seenClosePositions.set(closeLower, lt);
      }
      i = p + 1;
      continue;
    }

    const nameStart = lt + 1;
    const nameEnd = scanXmlTagNameEnd(xml, nameStart, len);
    if (nameEnd > nameStart) {
      if (nameEnd < len && !isTagNameBoundary(xml.charCodeAt(nameEnd))) {
        return { closeStart: lt, closeEnd: len };
      }
      const nestedLower = xml.slice(nameStart, nameEnd).toLowerCase();
      const tag = scanOpeningTag(xml, nameEnd, len);
      if (!tag) {
        return { closeStart: lt, closeEnd: len };
      }
      if (isForbiddenSvgTagName(nestedLower)) {
        i = tag.selfClosing
          ? tag.tagEnd + 1
          : skipForbiddenElement(xml, tag.tagEnd + 1, nestedLower, len);
        continue;
      }
      i = tag.tagEnd + 1;
      continue;
    }

    i = lt + 1;
  }

  return null;
}

function isLineBreakingTspanAttrs(
  xml: string,
  start: number,
  end: number,
): boolean {
  let i = start;
  while (i < end) {
    while (i < end && isAsciiWhitespace(xml.charCodeAt(i))) i += 1;
    if (i >= end) break;
    const attrNameStart = i;
    while (
      i < end &&
      !isAsciiWhitespace(xml.charCodeAt(i)) &&
      xml.charCodeAt(i) !== 0x3d &&
      xml.charCodeAt(i) !== 0x2f
    ) {
      i += 1;
    }
    const attrName = xml.slice(attrNameStart, i).toLowerCase();
    while (i < end && isAsciiWhitespace(xml.charCodeAt(i))) i += 1;
    if (i >= end || xml.charCodeAt(i) !== 0x3d) {
      i += 1;
      continue;
    }
    i += 1;
    while (i < end && isAsciiWhitespace(xml.charCodeAt(i))) i += 1;
    if (i >= end) break;

    let valStart: number;
    let valEnd: number;
    const first = xml.charCodeAt(i);
    if (first === 0x22 || first === 0x27) {
      i += 1;
      valStart = i;
      while (i < end && xml.charCodeAt(i) !== first) i += 1;
      valEnd = i;
      if (i < end) i += 1;
    } else {
      valStart = i;
      while (i < end && !isAsciiWhitespace(xml.charCodeAt(i))) i += 1;
      valEnd = i;
    }

    if (attrName === "y") {
      return true;
    }
    if (attrName === "dy") {
      const rawDy = xml.slice(valStart, valEnd).trim();
      if (rawDy) {
        const numeric = Number.parseFloat(rawDy);
        if (Number.isFinite(numeric) && numeric !== 0) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractInnerSvgText(xml: string, start: number, end: number): string {
  const parts: string[] = [];
  let textStart = start;
  let i = start;

  const flushText = (until: number): void => {
    if (until > textStart) {
      parts.push(decodeXmlEntitiesSafe(xml.slice(textStart, until)));
    }
  };

  while (i < end) {
    const lt = xml.indexOf("<", i);
    if (lt === -1 || lt >= end) break;

    if (xml.startsWith("<!--", lt)) {
      flushText(lt);
      const closeComment = xml.indexOf("-->", lt + 4);
      i =
        closeComment === -1 || closeComment + 3 > end ? end : closeComment + 3;
      textStart = i;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      flushText(lt);
      const closeCdata = xml.indexOf("]]>", lt + 9);
      if (closeCdata === -1 || closeCdata + 3 > end) {
        textStart = end;
        break;
      }
      parts.push(xml.slice(lt + 9, closeCdata));
      i = closeCdata + 3;
      textStart = i;
      continue;
    }

    if (xml.startsWith("<?", lt)) {
      flushText(lt);
      const closePi = xml.indexOf("?>", lt + 2);
      i = closePi === -1 || closePi + 2 > end ? end : closePi + 2;
      textStart = i;
      continue;
    }

    if (isDoctypeStart(xml, lt, end)) {
      flushText(lt);
      i = skipDoctype(xml, lt, end);
      textStart = i;
      continue;
    }

    const nextIdx = lt + 1;
    if (nextIdx >= end) break;

    const nextCode = xml.charCodeAt(nextIdx);
    if (nextCode === 0x21) {
      flushText(lt);
      const gt = xml.indexOf(">", lt + 2);
      if (gt === -1 || gt >= end) {
        textStart = end;
        break;
      }
      i = gt + 1;
      textStart = i;
      continue;
    }

    if (nextCode === 0x2f) {
      flushText(lt);
      const closeNameStart = nextIdx + 1;
      const closeNameEnd = scanXmlTagNameEnd(xml, closeNameStart, end);
      if (closeNameEnd === closeNameStart) {
        textStart = end;
        break;
      }
      let p = closeNameEnd;
      while (p < end && isAsciiWhitespace(xml.charCodeAt(p))) {
        p += 1;
      }
      if (p >= end || xml.charCodeAt(p) !== 0x3e) {
        textStart = end;
        break;
      }
      i = p + 1;
      textStart = i;
      continue;
    }

    const nameEnd = scanXmlTagNameEnd(xml, nextIdx, end);
    if (nameEnd === nextIdx) {
      i = nextIdx;
      continue;
    }

    if (nameEnd < end && !isTagNameBoundary(xml.charCodeAt(nameEnd))) {
      flushText(lt);
      textStart = end;
      break;
    }

    const lowerTagName = xml.slice(nextIdx, nameEnd).toLowerCase();

    if (isForbiddenSvgTagName(lowerTagName)) {
      flushText(lt);
      const tag = scanOpeningTag(xml, nameEnd, end);
      if (!tag) {
        textStart = end;
        break;
      }
      i = tag.selfClosing
        ? tag.tagEnd + 1
        : skipForbiddenElement(xml, tag.tagEnd + 1, lowerTagName, end);
      textStart = i;
      continue;
    }

    if (extractXmlLocalName(lowerTagName) === "tspan") {
      flushText(lt);
      const tag = scanOpeningTag(xml, nameEnd, end);
      if (!tag) {
        textStart = end;
        break;
      }
      if (isLineBreakingTspanAttrs(xml, nameEnd, tag.tagEnd)) {
        parts.push("\n");
      }
      i = tag.tagEnd + 1;
      textStart = i;
      continue;
    }

    flushText(lt);
    const tag = scanOpeningTag(xml, nameEnd, end);
    if (!tag) {
      textStart = end;
      break;
    }
    i = tag.tagEnd + 1;
    textStart = i;
  }

  flushText(end);
  return sanitizeNormalizedText(parts.join(""))
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/[ \t]*\n[ \t]*/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * Extracts visible text blocks (`title`, `desc`, `text`) from an SVG document
 * in linear time while stripping XML comments, processing instructions,
 * DOCTYPE declarations, and `<script>`, `<style>`, and `<metadata>` blocks
 * (closed, self-closing, nested, namespaced, or unclosed), preserving literal
 * CDATA and honoring multiline `<tspan>` vertical offsets.
 */
export function extractSvgTextBlocks(xml: string): string[] {
  const len = xml.length;
  let hasSvgRoot = false;
  const buckets: Record<TextBlockTag, string[]> = {
    title: [],
    desc: [],
    text: [],
  };
  const lastClosePosByKind: Record<TextBlockTag, Map<string, number> | null> = {
    title: null,
    desc: null,
    text: null,
  };

  let i = 0;
  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;

    if (xml.startsWith("<!--", lt)) {
      const closeComment = xml.indexOf("-->", lt + 4);
      if (closeComment === -1) break;
      i = closeComment + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const closeCdata = xml.indexOf("]]>", lt + 9);
      if (closeCdata === -1) break;
      i = closeCdata + 3;
      continue;
    }

    if (xml.startsWith("<?", lt)) {
      const closePi = xml.indexOf("?>", lt + 2);
      if (closePi === -1) break;
      i = closePi + 2;
      continue;
    }

    if (isDoctypeStart(xml, lt, len)) {
      i = skipDoctype(xml, lt, len);
      continue;
    }

    if (lt + 1 < len && xml.charCodeAt(lt + 1) === 0x21) {
      const gt = xml.indexOf(">", lt + 2);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }

    if (lt + 1 < len && xml.charCodeAt(lt + 1) === 0x2f) {
      const closeNameStart = lt + 2;
      const closeNameEnd = scanXmlTagNameEnd(xml, closeNameStart, len);
      if (closeNameEnd === closeNameStart) {
        break;
      }
      let p = closeNameEnd;
      while (p < len && isAsciiWhitespace(xml.charCodeAt(p))) {
        p += 1;
      }
      if (p >= len || xml.charCodeAt(p) !== 0x3e) {
        break;
      }
      i = p + 1;
      continue;
    }

    const nameStart = lt + 1;
    const nameEnd = scanXmlTagNameEnd(xml, nameStart, len);
    if (nameEnd === nameStart) {
      i = lt + 1;
      continue;
    }
    if (nameEnd < len && !isTagNameBoundary(xml.charCodeAt(nameEnd))) {
      break;
    }

    const lowerTagName = xml.slice(nameStart, nameEnd).toLowerCase();

    if (isForbiddenSvgTagName(lowerTagName)) {
      const tag = scanOpeningTag(xml, nameEnd, len);
      if (!tag) break;
      i = tag.selfClosing
        ? tag.tagEnd + 1
        : skipForbiddenElement(xml, tag.tagEnd + 1, lowerTagName, len);
      continue;
    }

    if (isSvgRootTagName(lowerTagName)) {
      hasSvgRoot = true;
      const tag = scanOpeningTag(xml, nameEnd, len);
      if (!tag) break;
      i = tag.tagEnd + 1;
      continue;
    }

    const textKind = resolveTextBlockKind(lowerTagName);
    if (textKind !== null) {
      const tag = scanOpeningTag(xml, nameEnd, len);
      if (!tag) break;
      const knownLastClose = lastClosePosByKind[textKind];
      if (
        tag.selfClosing ||
        (knownLastClose !== null &&
          (knownLastClose.get(lowerTagName) ?? -1) <= tag.tagEnd)
      ) {
        i = tag.tagEnd + 1;
        continue;
      }
      const seenClosePositions =
        knownLastClose === null ? new Map<string, number>() : undefined;
      const close = findTextBlockClose(
        xml,
        tag.tagEnd + 1,
        lowerTagName,
        textKind,
        seenClosePositions,
      );
      if (!close) {
        if (knownLastClose === null) {
          seenClosePositions!.set(lowerTagName, -1);
          lastClosePosByKind[textKind] = seenClosePositions!;
        } else {
          knownLastClose.set(lowerTagName, -1);
        }
        i = tag.tagEnd + 1;
        continue;
      }
      const extracted = extractInnerSvgText(
        xml,
        tag.tagEnd + 1,
        close.closeStart,
      );
      if (extracted) {
        buckets[textKind].push(extracted);
      }
      i = close.closeEnd;
      continue;
    }

    const tag = scanOpeningTag(xml, nameEnd, len);
    if (!tag) break;
    i = tag.tagEnd + 1;
  }

  if (!hasSvgRoot) {
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }

  return [...buckets.title, ...buckets.desc, ...buckets.text];
}

export function svgToMarkdown(xml: string, filename?: string): string {
  const pieces = extractSvgTextBlocks(xml);
  const heading = imageHeading(filename, "SVG");
  if (pieces.length > 0) {
    return `# ${heading}\n\n${pieces.join("\n\n")}`;
  }
  return `# ${heading}\n\n- Format: SVG`;
}

function imageHeading(filename: string | undefined, fallback: string): string {
  const base = filename?.split(/[/\\]/u).at(-1)?.trim();
  return (base && base.length > 0 ? base : fallback)
    .replace(/[\r\n]+/gu, " ")
    .trim();
}
