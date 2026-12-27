import { splitFenceSafeMarkdown } from "../channel-resilience-lingerx.js";

/** Splits markdown monotonically with grapheme safety and balanced CommonMark fences. */
export function splitCommonMarkMarkdown(
  text: string,
  maxChars: number,
): readonly string[] {
  return splitFenceSafeMarkdown(text, maxChars);
}
