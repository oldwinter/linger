/**
 * Validates a relative Wiki Markdown or collection path while allowing Unicode
 * letters/numbers and single internal ASCII spaces in `.md` filenames (such as
 * `people/Alice Smith.md` or CJK page names) without opening URI or traversal
 * injection vectors.
 */
export function isSafeRelativeWikiPath(base: string): boolean {
  if (
    base.includes(":") ||
    base.includes("#") ||
    base.startsWith("/") ||
    base.startsWith(".") ||
    base.startsWith("~") ||
    base.endsWith("/") ||
    base.endsWith(".")
  ) {
    return false;
  }
  const segments = base.split("/");
  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.includes("..") ||
        segment.startsWith(" ") ||
        segment.endsWith(" ") ||
        segment.startsWith(".") ||
        segment.endsWith(".") ||
        segment.includes("  ") ||
        !/^[\p{L}\p{N}_][\p{L}\p{N}._ -]*$/u.test(segment),
    )
  ) {
    return false;
  }
  const isMarkdown = base.toLowerCase().endsWith(".md");
  return isMarkdown || (segments.length >= 2 && !base.includes(" "));
}
