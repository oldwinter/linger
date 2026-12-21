const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)(?:\n|$)/mu;

function plainChunks(value: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let rest = value;
  while (rest.length > maxChars) {
    const newline = rest.lastIndexOf("\n", maxChars);
    const space = rest.lastIndexOf(" ", maxChars);
    const cut =
      newline > Math.floor(maxChars * 0.45)
        ? newline
        : space > Math.floor(maxChars * 0.45)
          ? space
          : maxChars;
    const safeCut = Math.max(1, cut);
    chunks.push(rest.slice(0, safeCut).trimEnd());
    rest = rest.slice(safeCut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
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
    if (!opening || opening.index > 0) {
      const prefix = opening ? rest.slice(0, opening.index) : rest;
      const taken = plainChunks(prefix, maxChars);
      chunks.push(...taken);
      rest = rest.slice(prefix.length);
      if (!opening) break;
    }
    const current = FENCE_LINE.exec(rest);
    if (!current || current.index !== 0) continue;
    const marker = current[2]!;
    const opener = current[0];
    const close = new RegExp(
      `^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`,
      "mu",
    );
    const bodyStart = opener.length;
    const bodyEndMatch = close.exec(rest.slice(bodyStart));
    const bodyEnd = bodyEndMatch ? bodyStart + bodyEndMatch.index : rest.length;
    const body = rest.slice(bodyStart, bodyEnd);
    const wrapper = opener.length + marker.length + 1;
    if (wrapper >= maxChars) {
      chunks.push(...plainChunks(body, maxChars));
    } else {
      const bodyChunks = plainChunks(body, maxChars - wrapper);
      for (const part of bodyChunks)
        chunks.push(
          `${opener}${part}\n${marker.slice(0, 3)}`.slice(0, maxChars),
        );
    }
    rest = bodyEndMatch
      ? rest.slice(bodyEnd + bodyEndMatch[0].length).replace(/^\n/u, "")
      : "";
  }
  return chunks.filter(Boolean);
}
