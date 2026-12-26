import { extractSvgTextBlocks } from "./document-normalizer-lingerx.js";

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
