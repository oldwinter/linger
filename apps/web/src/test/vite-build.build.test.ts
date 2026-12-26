// @vitest-environment node

import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "vite";

import { afterEach, describe, expect, it, vi } from "vitest";

import viteConfig, { webNoticeAssets } from "../../vite.config";

vi.mock("vite", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vite")>()),
  loadEnv: vi.fn(() => ({})),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Vite build configuration", () => {
  it.each([
    ["office-preview-frame-doc", false],
    ["office-preview-frame-docx", false],
    ["office-preview-frame-ppt", false],
    ["office-preview-frame-pptx", false],
    ["office-preview-frame-sheet", false],

    ["office-preview-preflight-worker", true],
  ])(
    "builds %s with the intended renderer download boundary",
    async (entry, hasLazyChunks) => {
      const config = viteConfig({ command: "build", mode: "production" });
      const result = await build({
        configFile: false,
        root: fileURLToPath(new URL("../..", import.meta.url)),
        logLevel: "silent",
        worker: {
          ...config.worker,
          plugins: () => [
            ...(config.worker!.plugins!() as Plugin[]),
            {
              name: "assert-office-dependency-boundary",
              generateBundle() {
                const ids = [...this.getModuleIds()];
                if (entry === "office-preview-frame-pptx") {
                  expect(ids.some((id) => id.includes("/pptx-renderer/"))).toBe(
                    true,
                  );
                  for (const dependency of [
                    "docx-preview",
                    "mammoth",
                    "xlsx",
                    "@e965/xlsx",
                    "emf-converter",
                    "pdfjs-dist",
                  ])
                    expect(
                      ids.some((id) =>
                        id.includes(`/node_modules/${dependency}/`),
                      ),
                    ).toBe(false);
                }
                if (
                  entry === "office-preview-frame-docx" ||
                  entry === "office-preview-frame-sheet"
                )
                  expect(ids.some((id) => id.includes("/pptx-renderer/"))).toBe(
                    false,
                  );
                if (entry === "office-preview-frame-sheet") {
                  expect(
                    ids.some(
                      (id) =>
                        id.includes("/node_modules/xlsx/") ||
                        id.includes("/@e965/xlsx/"),
                    ),
                  ).toBe(true);
                  for (const dependency of [
                    "docx-preview",
                    "mammoth",
                    "emf-converter",
                    "pdfjs-dist",
                  ])
                    expect(
                      ids.some((id) =>
                        id.includes(`/node_modules/${dependency}/`),
                      ),
                    ).toBe(false);
                }
              },
            },
          ],
        },
        plugins: [
          {
            name: "worker-cache-test-entry",
            resolveId(id) {
              if (id === "worker-cache-test-entry") return `\0${id}`;
            },
            load(id) {
              if (id !== "\0worker-cache-test-entry") return;
              const entryPath = fileURLToPath(
                new URL(`../features/rooms/files/${entry}.ts`, import.meta.url),
              );
              return `import url from ${JSON.stringify(`${entryPath}?worker&url`)}; console.log(url);`;
            },
          },
        ],
        build: {
          write: false,
          minify: false,
          rolldownOptions: {
            input: "worker-cache-test-entry",
          },
        },
      });
      if (!("output" in result))
        throw new Error("Expected a single build output");
      // Worker chunks are emitted as assets by Vite. The frame must be executable
      // from srcdoc without fetching dependencies from its opaque origin.
      const scripts = result.output.filter(
        (output) => output.type === "asset" && output.fileName.endsWith(".js"),
      );
      expect(scripts.length > 1).toBe(hasLazyChunks);
      expect(scripts.some((script) => script.fileName.includes(entry))).toBe(
        true,
      );
    },
  );

  it("packages the Web and Desktop UI notices and licenses", async () => {
    const config = viteConfig({ command: "build", mode: "production" });
    const result = await build({
      configFile: false,
      logLevel: "silent",
      plugins: config.plugins,
      build: {
        write: false,
        rolldownOptions: {
          input: fileURLToPath(
            new URL(
              "../features/herdr-core/terminal-fonts.ts",
              import.meta.url,
            ),
          ),
        },
      },
    });
    if (!("output" in result))
      throw new Error("Expected a single build output");
    const assets = new Map(
      result.output.flatMap((output) =>
        output.type === "asset"
          ? [[output.fileName, output.source] as const]
          : [],
      ),
    );
    const root = new URL("../../../../", import.meta.url);
    for (const file of ["NOTICE", "third_party/licenses/alma-MIT.txt"]) {
      expect(assets.get(file)).toBe(readFileSync(new URL(file, root), "utf8"));
    }
    expect(assets.has("third_party/licenses/imsg-MIT.txt")).toBe(false);
    const authors = "Copyright 2020 The JetBrains Mono Project Authors";
    expect(assets.get("NOTICE")).toContain(authors);
    expect(assets.get("third_party/licenses/OFL-1.1.txt")).toContain(authors);
    for (const name of [
      "nerd-fonts-MIT",
      "powerline-symbols",
      "powerline-extra",
    ]) {
      const file = "third_party/licenses/" + name + ".txt";
      expect(assets.get("NOTICE")).toContain(file);
      expect(assets.get(file)).toMatch(/copyright/i);
    }
  });

  it("requires the infographic license only when NOTICE references it", () => {
    const root = mkdtempSync(join(tmpdir(), "web-notice-"));
    const fileName = "third_party/licenses/antv-infographic-MIT.txt";
    const notice = join(root, "NOTICE");
    try {
      writeFileSync(notice, "License text: " + fileName);
      expect(() => webNoticeAssets(root)).toThrow(/antv-infographic-MIT\.txt/);

      mkdirSync(join(root, "third_party/licenses"), { recursive: true });
      const source = "Local license fixture\r\n";
      writeFileSync(join(root, fileName), source);
      expect(webNoticeAssets(root)).toContainEqual({ fileName, source });

      writeFileSync(notice, "License text: " + fileName + ".bak");
      expect(webNoticeAssets(root).map((asset) => asset.fileName)).toEqual([
        "NOTICE",
      ]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("emits an acyclic static JavaScript chunk graph for the production bundle", async () => {
    const config = viteConfig({ command: "build", mode: "production" });
    const result = await build({
      ...config,
      configFile: false,
      logLevel: "silent",
      mode: "production",
      build: {
        ...config.build,
        cssMinify: false,
        manifest: false,
        write: false,
      },
    });
    if (!("output" in result)) {
      throw new Error("Expected a single build output");
    }

    const chunks = result.output.filter(
      (
        output,
      ): output is Extract<(typeof result.output)[number], { type: "chunk" }> =>
        output.type === "chunk" && /\.m?js$/i.test(output.fileName),
    );
    expect(chunks.length).toBeGreaterThan(0);

    const cycles = findStronglyConnectedCycles(
      new Map(chunks.map((chunk) => [chunk.fileName, chunk.imports])),
    );
    expect(
      cycles,
      "Production static JS chunks must remain acyclic to prevent top-level TDZ crashes.",
    ).toEqual([]);

    const sectionsChunks = chunks
      .filter((chunk) =>
        Object.keys(chunk.modules).some((moduleId) =>
          moduleId
            .split("\\")
            .join("/")
            .endsWith("packages/knowledge-format/src/sections.ts"),
        ),
      )
      .map((chunk) => chunk.fileName);
    expect(sectionsChunks.length).toBeGreaterThan(0);
    for (const fileName of sectionsChunks) {
      expect(fileName).not.toMatch(/feature-.*-shared/);
    }
  });
});

function findStronglyConnectedCycles(
  adjacency: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const strongConnect = (node: string) => {
    const index = nextIndex;
    nextIndex += 1;
    indices.set(node, index);
    lowlink.set(node, index);
    stack.push(node);
    onStack.add(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      if (!adjacency.has(neighbor)) continue;
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(neighbor)!));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(neighbor)!));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component: string[] = [];
      while (true) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1) {
        cycles.push(component.sort());
      }
    }
  };

  for (const node of [...adjacency.keys()].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}
