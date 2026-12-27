// Only these literal file names can reach the download attribute. Neither
// the fence info string nor the contents of the snippet are trusted paths.
const extensions = new Map<string, string>();
for (const group of [
  "py python python3",
  "sh bash shell zsh",
  "ps1 powershell pwsh",
  "ts typescript",
  "tsx",
  "js javascript",
  "jsx",
  "mjs",
  "cjs",
  "go golang",
  "rs rust",
  "java",
  "kt kotlin",
  "swift",
  "c",
  "h",
  "cpp c++ cc cxx",
  "hpp h++ hxx",
  "cs csharp c#",
  "rb ruby",
  "php",
  "sql sqlite mysql postgresql postgres",
  "html htm",
  "css",
  "scss",
  "sass",
  "less",
  "json jsonc",
  "jsonl ndjson",
  "yaml yml",
  "toml",
  "xml",
  "md markdown",
  "mdx",
  "patch diff",
  "ini conf cfg",
  "graphql gql",
  "proto protobuf",
  "lua",
  "r",
  "dart",
  "zig",
  "vue",
  "svelte",
  "csv",
  "tsv",
  "svg",
  "tex latex",
  "scala",
  "clj clojure",
  "hs haskell",
  "ex elixir",
  "erl erlang",
  "ml ocaml",
  "fs fsharp f#",
  "pl perl",
  "jl julia",
  "m objective-c objc matlab",
  "groovy",
  "gradle",
  "tf terraform",
  "sol solidity",
  "asm assembly",
  "bat batch",
  "fish",
  "mmd mermaid",
]) {
  const aliases = group.split(" ");
  for (const alias of aliases) extensions.set(alias, aliases[0]!);
}

export function codeBlockFilename(language?: string): string {
  const key = language?.trim().toLowerCase() ?? "";
  if (key === "dockerfile" || key === "docker") return "Dockerfile";
  if (key === "makefile" || key === "make") return "Makefile";
  return `snippet.${extensions.get(key) ?? "txt"}`;
}

let downloadCodeBlockForTest:
  | ((code: string, language?: string) => void)
  | null = null;

export function setDownloadCodeBlockForTest(
  override: ((code: string, language?: string) => void) | null,
) {
  downloadCodeBlockForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    downloadCodeBlockForTest = null;
  });
}

export function downloadCodeBlock(code: string, language?: string): void {
  if (import.meta.env.MODE === "test" && downloadCodeBlockForTest !== null) {
    downloadCodeBlockForTest(code, language);
    return;
  }
  const link = document.createElement("a");
  link.hidden = true;
  link.download = codeBlockFilename(language);
  const url = URL.createObjectURL(
    new Blob([code], { type: "text/plain;charset=utf-8" }),
  );
  try {
    link.href = url;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
