// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  codeBlockFilename,
  downloadCodeBlock,
} from "./code-block-download-lingerx";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("code block download", () => {
  it.each([
    ["python py", "py"],
    ["bash sh shell zsh", "sh"],
    ["powershell ps1", "ps1"],
    ["typescript ts", "ts"],
    ["tsx", "tsx"],
    ["javascript js", "js"],
    ["jsx", "jsx"],
    ["go golang", "go"],
    ["rust rs", "rs"],
    ["java", "java"],
    ["kotlin kt", "kt"],
    ["swift", "swift"],
    ["c", "c"],
    ["cpp c++ cc cxx", "cpp"],
    ["csharp cs", "cs"],
    ["ruby rb", "rb"],
    ["php", "php"],
    ["sql", "sql"],
    ["html htm", "html"],
    ["css", "css"],
    ["scss", "scss"],
    ["json jsonc", "json"],
    ["yaml yml", "yaml"],
    ["toml", "toml"],
    ["xml", "xml"],
    ["markdown md", "md"],
    ["diff patch", "patch"],
    ["ini conf cfg", "ini"],
    ["graphql gql", "graphql"],
    ["proto protobuf", "proto"],
    ["lua", "lua"],
    ["r", "r"],
    ["dart", "dart"],
    ["zig", "zig"],
    ["vue", "vue"],
    ["svelte", "svelte"],
    ["csv", "csv"],
    ["svg", "svg"],
    ["tex latex", "tex"],
    ["scala", "scala"],
    ["clojure", "clj"],
    ["haskell", "hs"],
    ["elixir", "ex"],
    ["erlang", "erl"],
    ["ocaml", "ml"],
    ["fsharp", "fs"],
    ["perl", "pl"],
    ["julia", "jl"],
    ["terraform", "tf"],
    ["solidity", "sol"],
  ])("uses a fixed extension for %s", (aliases, extension) => {
    for (const alias of aliases.split(" ")) {
      expect(codeBlockFilename(" " + alias.toUpperCase() + " ")).toBe(
        "snippet." + extension,
      );
    }
  });
  it("discards untrusted fence text and only allows two extensionless names", () => {
    for (const lang of [
      undefined,
      "",
      "text",
      "plaintext",
      "__proto__",
      "constructor",
      "toString",
      "../bad.py",
      "..\\evil",
      "py/bad",
      "py\n.exe",
      "js.exe",
      "makefile/backup",
    ]) {
      expect(codeBlockFilename(lang)).toBe("snippet.txt");
    }
    for (const lang of ["dockerfile", "Docker"])
      expect(codeBlockFilename(lang)).toBe("Dockerfile");
    for (const lang of ["makefile", "MAKE"])
      expect(codeBlockFilename(lang)).toBe("Makefile");
  });

  it.each([true, false])(
    "removes the link and revokes the local URL asynchronously (throw=%s)",
    (fail) => {
      vi.useFakeTimers();
      const code = "# ../../bad.exe\n  print('hello')\n";
      const createObjectURL = vi.fn((_blob: Blob) => "blob:local");
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
      const click = vi
        .spyOn(HTMLAnchorElement.prototype, "click")
        .mockImplementation(function (this: HTMLAnchorElement) {
          expect(this.isConnected && this.hidden).toBe(true);
          expect(this.download).toBe("snippet.py");
          expect(this.href).toBe("blob:local");
          if (fail) throw new Error("blocked");
        });
      if (fail) expect(() => downloadCodeBlock(code, "py")).toThrow("blocked");
      else downloadCodeBlock(code, "py");
      expect(click).toHaveBeenCalledOnce();
      const blob = createObjectURL.mock.calls[0]![0];
      expect(blob.type).toBe("text/plain;charset=utf-8");
      expect(blob.size).toBe(code.length);
      expect(document.querySelector("a[download]")).toBeNull();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:local");
    },
  );
});
