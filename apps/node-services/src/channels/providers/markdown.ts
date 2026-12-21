const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)(?:\n|$)/mu;

function splitPrefix(value: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let rest = value;
  while (rest.length > maxChars) {
    const newline = rest.lastIndexOf("\n", maxChars);
    const space = rest.lastIndexOf(" ", maxChars);
    const cut =
      newline > Math.floor(maxChars * 0.45)
        ? newline + 1
        : space > Math.floor(maxChars * 0.45)
          ? space + 1
          : maxChars;
    const safeCut = Math.max(1, Math.min(cut, maxChars));
    chunks.push(rest.slice(0, safeCut));
    rest = rest.slice(safeCut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function removeFenceMarker(line: string, marker: string): string {
  const index = line.indexOf(marker);
  return index < 0
    ? line
    : `${line.slice(0, index)}${line.slice(index + marker.length)}`;
}

/** Splits markdown monotonically and keeps each complete fenced block valid. */
export function splitCommonMarkMarkdown(
  text: string,
  maxChars: number,
): readonly string[] {
  if (maxChars < 1) return [];
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest) {
    const opening = FENCE_LINE.exec(rest);
    if (!opening) {
      chunks.push(...splitPrefix(rest, maxChars));
      break;
    }
    if (opening.index > 0) {
      const prefix = rest.slice(0, opening.index);
      chunks.push(...splitPrefix(prefix, maxChars));
      rest = rest.slice(prefix.length);
      continue;
    }
    const marker = opening[2]!;
    const opener = opening[0];
    const close = new RegExp(
      `^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`,
      "mu",
    );
    const bodyStart = opener.length;
    const bodyEndMatch = close.exec(rest.slice(bodyStart));
    const bodyEnd = bodyEndMatch ? bodyStart + bodyEndMatch.index : rest.length;
    const body = rest.slice(bodyStart, bodyEnd);
    const closing = marker[0]!.repeat(marker.length);
    const overhead = opener.length + closing.length;
    if (overhead >= maxChars) {
      const closingWithoutMarker = bodyEndMatch
        ? removeFenceMarker(bodyEndMatch[0], marker[0]!.repeat(marker.length))
        : "";
      chunks.push(
        ...splitPrefix(
          `${removeFenceMarker(opener, marker)}${body}${closingWithoutMarker}`,
          maxChars,
        ),
      );
    } else {
      const bodyChunks = splitPrefix(body, maxChars - overhead);
      if (bodyChunks.length === 0) chunks.push(`${opener}${closing}`);
      else
        for (const part of bodyChunks)
          chunks.push(`${opener}${part}${closing}`);
    }
    rest = bodyEndMatch ? rest.slice(bodyEnd + bodyEndMatch[0].length) : "";
  }
  return chunks;
}
