/** Keep a short excerpt with the totals. The full view includes every line. */
export function diffStats(patch: string) {
  const lines = (typeof patch === "string" ? patch : "").split("\n");
  return {
    added: lines.filter(
      (line) => line.startsWith("+") && !line.startsWith("+++"),
    ).length,
    lines,
    removed: lines.filter(
      (line) => line.startsWith("-") && !line.startsWith("---"),
    ).length,
  };
}
