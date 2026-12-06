import { readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";

const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);
const compressibleExtensions = new Set([
  ".css",
  ".html",
  ".js",
  ".json",
  ".mjs",
  ".svg",
  ".txt",
  ".wasm",
  ".xml",
]);
const reactDevelopmentMarkers = [
  "A React Element from an older version of React was rendered",
  "Each child in a list should have a unique",
];

export const webInitialJavaScriptBudget = {
  brotliBytes: 180_000,
  gzipBytes: 210_000,
  minifiedBytes: 1_000_000,
};

export const webInitialCssBudget = {
  brotliBytes: 60_000,
  gzipBytes: 75_000,
  minifiedBytes: 420_000,
};

export const webRoomChatClosureBudget = {
  brotliBytes: 420_000,
  entry: "src/features/rooms/chat/room-chat.tsx",
  maxJavaScriptChunks: 20,
};

export async function prepareProductionAssets({
  budget = webInitialJavaScriptBudget,
  cssBudget = webInitialCssBudget,
  precompress = true,
  requireRoomChatClosure = false,
  roomChatBudget = webRoomChatClosureBudget,
  root,
}) {
  const outputRoot = resolve(root);
  const manifest = JSON.parse(
    await readFile(join(outputRoot, ".vite", "manifest.json"), "utf8"),
  );
  const initialClosure = resolveInitialClosure(manifest);
  const initialFiles = initialClosure.javaScriptFiles;
  const initialCssFiles = initialClosure.cssFiles;
  const roomChatClosureFiles = resolveOptionalClosureJavaScriptFiles(
    manifest,
    roomChatBudget?.entry,
    requireRoomChatClosure,
  );
  const productionJavaScriptFiles = resolveProductionJavaScriptFiles(manifest);
  const filesToCompress = precompress
    ? await listCompressibleFiles(outputRoot)
    : [
        ...new Set([
          ...initialFiles,
          ...initialCssFiles,
          ...(roomChatClosureFiles ?? []),
        ]),
      ].map((file) => join(outputRoot, file));
  const compressedAssets = await compressAssets(outputRoot, filesToCompress, {
    write: precompress,
  });
  const initialJavaScript = await measureAssetGroup(
    outputRoot,
    initialFiles,
    compressedAssets,
    "Initial JavaScript",
  );
  const initialCss = await measureAssetGroup(
    outputRoot,
    initialCssFiles,
    compressedAssets,
    "Initial CSS",
  );
  const roomChatClosure = roomChatClosureFiles
    ? await measureAssetGroup(
        outputRoot,
        roomChatClosureFiles,
        compressedAssets,
        "Room Chat JavaScript",
      )
    : null;

  await assertProductionReact(outputRoot, productionJavaScriptFiles);
  assertWithinByteBudget("Initial JavaScript", initialJavaScript, budget);
  if (cssBudget) {
    assertWithinByteBudget("Initial CSS", initialCss, cssBudget);
  }
  if (roomChatClosure && roomChatBudget) {
    assertRoomChatClosureWithinBudget(
      roomChatClosure,
      roomChatClosureFiles.length,
      roomChatBudget,
    );
  }

  return {
    compressedAssetCount: precompress ? compressedAssets.size : 0,
    initialCss: {
      brotliBytes: initialCss.brotliBytes,
      files: initialCssFiles,
      gzipBytes: initialCss.gzipBytes,
      minifiedBytes: initialCss.minifiedBytes,
    },
    initialJavaScript: {
      brotliBytes: initialJavaScript.brotliBytes,
      files: initialFiles,
      gzipBytes: initialJavaScript.gzipBytes,
      minifiedBytes: initialJavaScript.minifiedBytes,
    },
    roomChatClosure: roomChatClosure
      ? {
          brotliBytes: roomChatClosure.brotliBytes,
          chunkCount: roomChatClosureFiles.length,
          files: roomChatClosureFiles,
          gzipBytes: roomChatClosure.gzipBytes,
          minifiedBytes: roomChatClosure.minifiedBytes,
        }
      : null,
  };
}

function resolveProductionJavaScriptFiles(manifest) {
  const files = new Set();
  for (const chunk of Object.values(manifest)) {
    if (/\.m?js$/i.test(chunk.file)) {
      files.add(chunk.file);
    }
  }
  return [...files];
}

function resolveInitialClosure(manifest) {
  const entries = Object.entries(manifest).filter(([, chunk]) => chunk.isEntry);
  if (entries.length !== 1) {
    throw new Error(
      `Expected one Web entry in the Vite manifest, found ${entries.length}.`,
    );
  }

  return walkStaticClosure(manifest, entries[0][0]);
}

function resolveOptionalClosureJavaScriptFiles(manifest, entryKey, required) {
  if (!entryKey) {
    return null;
  }
  if (!manifest[entryKey]) {
    if (required) {
      throw new Error(
        `Missing expected Vite manifest entry for Room Chat closure check: ${entryKey}`,
      );
    }
    return null;
  }
  return walkStaticClosure(manifest, entryKey).javaScriptFiles;
}

function walkStaticClosure(manifest, startKey) {
  const javaScriptFiles = [];
  const cssFiles = [];
  const visitedChunks = new Set();
  const visit = (manifestKey) => {
    if (visitedChunks.has(manifestKey)) {
      return;
    }
    visitedChunks.add(manifestKey);

    const chunk = manifest[manifestKey];
    if (!chunk) {
      throw new Error(`Missing Vite manifest chunk: ${manifestKey}`);
    }
    if (/\.m?js$/i.test(chunk.file) && !javaScriptFiles.includes(chunk.file)) {
      javaScriptFiles.push(chunk.file);
    }
    for (const cssFile of chunk.css ?? []) {
      if (!cssFiles.includes(cssFile)) {
        cssFiles.push(cssFile);
      }
    }
    for (const importedKey of chunk.imports ?? []) {
      visit(importedKey);
    }
  };

  visit(startKey);
  return { cssFiles, javaScriptFiles };
}

async function compressAssets(root, sourceFiles, { write }) {
  const compressedAssets = new Map();

  await Promise.all(
    sourceFiles.map(async (absolutePath) => {
      const source = await readFile(absolutePath);
      const [brotli, gzipped] = await Promise.all([
        compressBrotli(source, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
          },
        }),
        compressGzip(source, { level: 9 }),
      ]);
      const relativePath = normalizePath(relative(root, absolutePath));
      const variants = {
        brotliBytes: Math.min(source.length, brotli.length),
        gzipBytes: Math.min(source.length, gzipped.length),
      };

      if (write) {
        await Promise.all([
          brotli.length < source.length
            ? writeFile(`${absolutePath}.br`, brotli)
            : undefined,
          gzipped.length < source.length
            ? writeFile(`${absolutePath}.gz`, gzipped)
            : undefined,
        ]);
      }
      compressedAssets.set(relativePath, variants);
    }),
  );

  return compressedAssets;
}

async function listCompressibleFiles(root) {
  const files = [];
  const directoryScans = [];
  const entries = await readdir(root, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const absolutePath = join(root, entry.name);
    if (entry.isDirectory()) {
      directoryScans.push(listCompressibleFiles(absolutePath));
    } else if (
      entry.isFile() &&
      compressibleExtensions.has(extname(entry.name).toLowerCase())
    ) {
      files.push(absolutePath);
    }
  }

  const nestedFiles = await Promise.all(directoryScans);
  files.push(...nestedFiles.flat());
  return files;
}

async function measureAssetGroup(root, files, compressedAssets, label) {
  const assets = await Promise.all(
    files.map(async (file) => {
      const contents = await readFile(join(root, file));
      const compressed = compressedAssets.get(file);
      if (!compressed) {
        throw new Error(`${label} asset was not measured: ${file}`);
      }
      return { contents, ...compressed };
    }),
  );

  return {
    brotliBytes: sum(assets, "brotliBytes"),
    contents: assets.map((asset) => asset.contents),
    gzipBytes: sum(assets, "gzipBytes"),
    minifiedBytes: assets.reduce(
      (total, asset) => total + asset.contents.length,
      0,
    ),
  };
}

async function assertProductionReact(root, files) {
  const sources = await Promise.all(
    files.map((file) => readFile(join(root, file), "utf8")),
  );
  for (const code of sources) {
    const marker = reactDevelopmentMarkers.find((candidate) =>
      code.includes(candidate),
    );
    if (marker) {
      throw new Error(
        `React development bundle detected in production output (${marker}).`,
      );
    }
  }
}

function assertWithinByteBudget(label, measured, budget) {
  const metrics = [
    ["minified", measured.minifiedBytes, budget.minifiedBytes],
    ["gzip", measured.gzipBytes, budget.gzipBytes],
    ["Brotli", measured.brotliBytes, budget.brotliBytes],
  ].filter(([, , maximum]) => typeof maximum === "number");
  const failures = metrics.filter(([, actual, maximum]) => actual > maximum);
  if (failures.length) {
    throw new Error(
      failures
        .map(
          ([name, actual, maximum]) =>
            `${label} ${name} budget exceeded: ${formatBytes(actual)} > ${formatBytes(maximum)}.`,
        )
        .join("\n"),
    );
  }
}

function assertRoomChatClosureWithinBudget(measured, chunkCount, budget) {
  const failures = [];
  if (
    typeof budget.maxJavaScriptChunks === "number" &&
    chunkCount > budget.maxJavaScriptChunks
  ) {
    failures.push(
      `Room Chat static JavaScript chunk budget exceeded: ${chunkCount} > ${budget.maxJavaScriptChunks}.`,
    );
  }
  if (
    typeof budget.brotliBytes === "number" &&
    measured.brotliBytes > budget.brotliBytes
  ) {
    failures.push(
      `Room Chat static JavaScript Brotli budget exceeded: ${formatBytes(measured.brotliBytes)} > ${formatBytes(budget.brotliBytes)}.`,
    );
  }
  if (failures.length) {
    throw new Error(failures.join("\n"));
  }
}

function sum(values, key) {
  return values.reduce((total, value) => total + value[key], 0);
}

function normalizePath(pathname) {
  return pathname.split("\\").join("/");
}

function formatBytes(bytes) {
  return `${(bytes / 1_000).toFixed(2)} kB`;
}

function printReport(result) {
  const { initialCss, initialJavaScript, roomChatClosure } = result;
  const lines = [
    "Web production initial JavaScript load graph",
    `  files: ${initialJavaScript.files.join(", ")}`,
    `  minified: ${formatBytes(initialJavaScript.minifiedBytes)} / ${formatBytes(webInitialJavaScriptBudget.minifiedBytes)}`,
    `  gzip: ${formatBytes(initialJavaScript.gzipBytes)} / ${formatBytes(webInitialJavaScriptBudget.gzipBytes)}`,
    `  Brotli: ${formatBytes(initialJavaScript.brotliBytes)} / ${formatBytes(webInitialJavaScriptBudget.brotliBytes)}`,
    "Web production initial CSS load graph",
    `  files: ${initialCss.files.join(", ")}`,
    `  minified: ${formatBytes(initialCss.minifiedBytes)} / ${formatBytes(webInitialCssBudget.minifiedBytes)}`,
    `  gzip: ${formatBytes(initialCss.gzipBytes)} / ${formatBytes(webInitialCssBudget.gzipBytes)}`,
    `  Brotli: ${formatBytes(initialCss.brotliBytes)} / ${formatBytes(webInitialCssBudget.brotliBytes)}`,
  ];
  if (roomChatClosure) {
    lines.push(
      "Web production Room Chat static JavaScript closure",
      `  chunks: ${roomChatClosure.chunkCount} / ${webRoomChatClosureBudget.maxJavaScriptChunks}`,
      `  minified: ${formatBytes(roomChatClosure.minifiedBytes)}`,
      `  gzip: ${formatBytes(roomChatClosure.gzipBytes)}`,
      `  Brotli: ${formatBytes(roomChatClosure.brotliBytes)} / ${formatBytes(webRoomChatClosureBudget.brotliBytes)}`,
    );
  }
  lines.push(`  compressed assets: ${result.compressedAssetCount}`, "");
  process.stdout.write(lines.join("\n"));
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  const precompress = !args.includes("--skip-precompress");
  const root = args.find((arg) => !arg.startsWith("--")) ?? "dist";
  prepareProductionAssets({
    precompress,
    requireRoomChatClosure: true,
    root,
  })
    .then(printReport)
    .catch((error) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : error}\n`,
      );
      process.exitCode = 1;
    });
}

function isMainModule() {
  const entrypoint = process.argv[1];
  return (
    typeof entrypoint === "string" &&
    pathToFileURL(resolve(entrypoint)).href === import.meta.url
  );
}
