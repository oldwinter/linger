/**
 * Single-pass XML entity decoder that rejects out-of-range, NUL, and lone
 * UTF-16 surrogate code points and never double-decodes numeric entities.
 */
export function decodeXmlEntitiesSafe(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(nbsp|quot|apos|lt|gt|amp));/giu,
    (_match, hex?: string, decimal?: string, named?: string): string => {
      if (hex !== undefined || decimal !== undefined) {
        const code =
          hex !== undefined
            ? Number.parseInt(hex, 16)
            : Number.parseInt(decimal!, 10);
        if (
          !Number.isSafeInteger(code) ||
          code < 1 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return "";
        }
        return String.fromCodePoint(code);
      }
      switch (named?.toLowerCase()) {
        case "nbsp":
          return " ";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "amp":
          return "&";
        default:
          return "";
      }
    },
  );
}

/**
 * Strips embedded NUL bytes and lone UTF-16 surrogates while preserving valid
 * surrogate pairs (such as emoji and CJK Extension B characters).
 */
export function sanitizeNormalizedText(value: string): string {
  let needsSanitization = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) {
      needsSanitization = true;
      break;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      needsSanitization = true;
      break;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      needsSanitization = true;
      break;
    }
  }
  if (!needsSanitization) return value;

  let out = "";
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) {
      if (i > sliceStart) out += value.slice(sliceStart, i);
      sliceStart = i + 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      if (i > sliceStart) out += value.slice(sliceStart, i);
      sliceStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      if (i > sliceStart) out += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart < value.length) {
    out += value.slice(sliceStart);
  }
  return out;
}
