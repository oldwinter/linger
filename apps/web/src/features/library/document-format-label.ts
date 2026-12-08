export function documentFormatLabel(format: string | null | undefined) {
  const safe = typeof format === "string" ? format : "";
  switch (safe.toLocaleLowerCase()) {
    case "blocknote":
    case "markdown":
      return "md";
    case "plain_text":
      return "txt";
    default:
      return safe.replaceAll("_", " ").toLocaleLowerCase();
  }
}
