import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import tar from "tar-stream";
import yauzl from "yauzl";

const execFileAsync = promisify(execFile);
const computerRoot = fileURLToPath(new URL("../", import.meta.url));
export const COMPUTER_TOOL_VERSIONS = Object.freeze({
  playwright: "0.0.86",
  pi: "1.5.2",
  cua: "0.84.1",
  quickjs: "3.6.2",
});
export const piRuntimeEntry = (target) =>
  target.startsWith("win32-") ? "bin/pi.exe" : "bin/pi";
// The entry imports the three sibling modules. Plain scripts need no
// optional QuickJS extensions; the bundled Pi also loads the base VM.
const quickjsFiles = [
  "LICENSE",
  "package.json",
  "quickjs.wasm",
  "dist/index.js",
  "dist/extensions.js",
  "dist/version.js",
  "dist/wasi-shim.js",
];
export const QUICKJS_TOOL_ASSETS = Object.freeze(
  quickjsFiles.map((name) => `node_modules/quickjs-wasi/${name}`),
);
const piExtensionFiles = [
  "pi-mcp.mjs",
  "pi-ui-obs-meta.mjs",
  "pi-ui-compaction.mjs",
  "pi-compaction-fallback.mjs",
  "pi-ui-masking.mjs",
  "pi-think-gears.mjs",
  "pi-network-activity.mjs",
  "pi-incomplete-response.mjs",
  "pi-tool-output-guard.mjs",
];
export const PI_EXTENSION_ASSETS = Object.freeze(
  piExtensionFiles.map((name) => `extensions/${name}`),
);
// Pinned Cua desktop drivers per release target. Windows drives the signed-in
// desktop through the standalone driver; it needs no app bundle or SDK.
const cuaArchive = (name, sha256, entry, required) =>
  Object.freeze({
    name,
    sha256,
    url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/${name}`,
    root: `${name.replace(/\.(tar\.gz|zip)$/u, "")}/`,
    entry,
    required,
  });
const darwinCua = cuaArchive(
  "cua-driver-rs-0.84.1-darwin-universal.tar.gz",
  "bd5d1750cb4e175400a600a9c80ec45e8472e839785a64535923d9fea61f9db1",
  "cua/cua-driver",
  ["cua/cua-driver", "cua/CuaDriver.app/Contents/MacOS/cua-driver"],
);
export const CUA_ARCHIVES = Object.freeze({
  "darwin-arm64": darwinCua,
  "darwin-x64": darwinCua,
  "win32-x64": cuaArchive(
    "cua-driver-rs-0.84.1-windows-x86_64.zip",
    "73c012fa4b560ea4a7da4e506af82f18ed4fe64614b4f92f47a961cd9a749b3c",
    "cua/cua-driver.exe",
    ["cua/cua-driver.exe"],
  ),
  "win32-arm64": cuaArchive(
    "cua-driver-rs-0.84.1-windows-arm64.zip",
    "141d96162da4caff4860d029545619b81db9a57f7efcb45784cae5d47ee462f3",
    "cua/cua-driver.exe",
    ["cua/cua-driver.exe"],
  ),
});
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

async function packageRoot(name, from) {
  const require = createRequire(pathToFileURL(path.join(from, "package.json")));
  for (const directory of require.resolve.paths(name) ?? []) {
    const candidate = path.join(directory, name);
    const manifest = await readFile(
      path.join(candidate, "package.json"),
      "utf8",
    )
      .then(JSON.parse)
      .catch(() => null);
    if (manifest?.name === name) return realpath(candidate);
  }
  throw new Error(`Cannot resolve tool package ${name}`);
}

const piAllowedPaths = new Set([
  "",
  "package.json",
  "LICENSE",
  "dist",
  "dist/bundle",
  "dist/modes",
  "dist/modes/interactive",
  "dist/modes/interactive/theme",
  "dist/modes/interactive/theme/dark.json",
  "dist/modes/interactive/theme/light.json",
  "dist/modes/interactive/assets",
  "dist/modes/interactive/assets/clankolas.png",
  "dist/core",
  "dist/core/export-html",
  "dist/core/export-html/template.css",
  "dist/core/export-html/template.html",
  "dist/core/export-html/template.js",
  "dist/core/export-html/vendor",
]);

const piCoreExternalRuntimePackages = ["jiti"];
const piOptionalExternalRuntimePackages = ["@silvia-odwyer/photon-node"];

export const COMPUTER_USE_OPTIONAL_PACKAGES = Object.freeze([
  "@playwright/mcp",
  "playwright-core",
  "@silvia-odwyer/photon-node",
  "quickjs-wasi",
]);

export function resolveComputerToolsProfile(
  raw = process.env.LINGER_PACKAGE_PROFILE,
  fallback = "offline-full",
) {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (!normalized) return fallback;
  if (normalized === "slim") return "slim";
  if (normalized === "offline-full" || normalized === "offline_full") {
    return "offline-full";
  }
  throw new Error(
    `Invalid computer tools profile "${raw}": expected "slim" or "offline-full"`,
  );
}

const piCoreRequiredStagedFiles = [
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  "node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js",
  "node_modules/jiti/package.json",
];

const piRequiredStagedFiles = [
  ...piCoreRequiredStagedFiles,
  "node_modules/@silvia-odwyer/photon-node/package.json",
];

async function stagePiExternalPackages(
  destination,
  installed,
  versions,
  packageNames = [
    ...piCoreExternalRuntimePackages,
    ...piOptionalExternalRuntimePackages,
  ],
) {
  const piName = "@earendil-works/pi-coding-agent";
  const source = await packageRoot(piName, computerRoot);
  for (const depName of packageNames) {
    const depSource = await packageRoot(depName, source);
    const depManifest = JSON.parse(
      await readFile(path.join(depSource, "package.json"), "utf8"),
    );
    const depTarget = path.join(destination, "node_modules", depName);
    if (installed.has(depTarget)) {
      if (installed.get(depTarget) === depSource) continue;
      throw new Error(`Conflicting tool dependency ${depName}`);
    }
    installed.set(depTarget, depSource);
    await cp(depSource, depTarget, {
      recursive: true,
      dereference: false,
      filter: (entry) => {
        const relative = path.relative(depSource, entry);
        if (!relative) return true;
        const parts = relative.split(path.sep);
        return (
          !parts.some(
            (part) =>
              part === "node_modules" ||
              part === ".git" ||
              part === "README.md" ||
              part === "__tests__" ||
              part === "docs" ||
              part === "examples" ||
              part.startsWith("test"),
          ) && !/\.(?:map|d\.[cm]?ts)$/u.test(entry)
        );
      },
    });
    versions.push({
      name: depName,
      version: depManifest.version,
      path: path.relative(destination, depTarget).split(path.sep).join("/"),
    });
  }
}

// Pi's dist/bundle/ already embeds its JS dependencies, except two
// zero-dependency packages loaded dynamically at runtime: `jiti` (required by
// Pi to load every `--extension`, including `extensions/pi-mcp.mjs` and the
// localmodels extension probe, so it must stay in core for both slim and
// offline-full) and `@silvia-odwyer/photon-node` (optional image resizing,
// packaged in the on-demand `computer-use` pack in slim mode).
async function stagePiRuntimePackages(
  destination,
  installed,
  versions,
  { includeOptionalExternalRuntimePackages = true } = {},
) {
  const piName = "@earendil-works/pi-coding-agent";
  const source = await packageRoot(piName, computerRoot);
  const manifest = JSON.parse(
    await readFile(path.join(source, "package.json"), "utf8"),
  );
  if (manifest.version !== COMPUTER_TOOL_VERSIONS.pi)
    throw new Error(`Expected ${piName}@${COMPUTER_TOOL_VERSIONS.pi}`);
  const piTarget = path.join(destination, "node_modules", piName);
  if (installed.has(piTarget)) {
    if (installed.get(piTarget) !== source)
      throw new Error(`Conflicting tool dependency ${piName}`);
  } else {
    installed.set(piTarget, source);
    await cp(source, piTarget, {
      recursive: true,
      dereference: false,
      filter: (entry) => {
        const relative = path.relative(source, entry).split(path.sep).join("/");
        if (piAllowedPaths.has(relative)) return true;
        return (
          (relative.startsWith("dist/bundle/") ||
            relative.startsWith("dist/core/export-html/vendor/")) &&
          !/\.(?:map|d\.[cm]?ts)$/u.test(relative)
        );
      },
    });
    versions.push({
      name: piName,
      version: manifest.version,
      path: path.relative(destination, piTarget).split(path.sep).join("/"),
    });
  }
  await stagePiExternalPackages(
    destination,
    installed,
    versions,
    includeOptionalExternalRuntimePackages
      ? [...piCoreExternalRuntimePackages, ...piOptionalExternalRuntimePackages]
      : piCoreExternalRuntimePackages,
  );
  const requiredFiles = includeOptionalExternalRuntimePackages
    ? piRequiredStagedFiles
    : piCoreRequiredStagedFiles;
  for (const relative of requiredFiles) {
    const info = await lstat(path.join(destination, relative)).catch(
      () => null,
    );
    if (!info?.isFile())
      throw new Error(`Bundled Pi runtime asset is missing: ${relative}`);
  }
}

// @playwright/mcp declares `playwright` alongside `playwright-core`, but its
// runtime entrypoints (cli.js and index.js) import only `playwright-core`.
// Leaving out `playwright` drops the unused test runner (e.g. babelBundle.js)
// without affecting Playwright MCP execution.
const PRUNED_TOOL_PACKAGES = new Set(["playwright"]);

// Interactive debugging UI bundles inside playwright-core (traceViewer,
// htmlReport, recorder, dashboard) that headless Playwright MCP never loads.
const PRUNED_PACKAGE_SUBPATHS = {
  "playwright-core": ["lib/vite"],
};

// Preserve upstream modules and dynamic resources. Resolution uses only this
// worktree's frozen installation; no npx, npm install, or runtime download.
async function stagePackages(
  destination,
  { includeComputerUse = true, includePi = true } = {},
) {
  const installed = new Map();
  const versions = [];
  async function copyPackage(name, from, parent, ancestors = new Map()) {
    if (PRUNED_TOOL_PACKAGES.has(name)) return;
    const source = await packageRoot(name, from);
    if (ancestors.has(source)) return;
    const manifest = JSON.parse(
      await readFile(path.join(source, "package.json"), "utf8"),
    );
    const rootPath = path.join(destination, "node_modules", name);
    let target = rootPath;
    if (installed.has(rootPath)) {
      if (installed.get(rootPath) === source) return;
      target = path.join(parent, "node_modules", name);
    }
    if (installed.get(target) === source) return;
    if (installed.has(target))
      throw new Error(`Conflicting tool dependency ${name}`);
    installed.set(target, source);
    const prunedSubpaths = PRUNED_PACKAGE_SUBPATHS[name];
    await cp(source, target, {
      recursive: true,
      dereference: false,
      filter: (entry) => {
        const parts = path.relative(source, entry).split(path.sep);
        const relative = parts.join("/");
        if (
          prunedSubpaths &&
          relative &&
          prunedSubpaths.some(
            (prefix) =>
              relative === prefix || relative.startsWith(`${prefix}/`),
          )
        ) {
          return false;
        }
        if (
          name === "quickjs-wasi" &&
          manifest.version === COMPUTER_TOOL_VERSIONS.quickjs
        ) {
          return (
            !relative || relative === "dist" || quickjsFiles.includes(relative)
          );
        }
        return (
          !parts.some((part) =>
            [
              "node_modules",
              ".git",
              "test",
              "tests",
              "__tests__",
              "docs",
              "examples",
            ].includes(part),
          ) && !/\.(?:map|d\.[cm]?ts)$/u.test(entry)
        );
      },
    });
    versions.push({
      name,
      version: manifest.version,
      path: path.relative(destination, target).split(path.sep).join("/"),
    });
    const next = new Map(ancestors);
    next.set(source, target);
    const required = manifest.dependencies ?? {};
    const optional = manifest.optionalDependencies ?? {};
    for (const dependency of [
      ...new Set([...Object.keys(required), ...Object.keys(optional)]),
    ].sort()) {
      if (dependency in optional) {
        try {
          await packageRoot(dependency, source);
        } catch {
          continue;
        }
      }
      await copyPackage(dependency, source, target, next);
    }
  }
  if (includeComputerUse) {
    for (const [name, version] of [
      ["quickjs-wasi", COMPUTER_TOOL_VERSIONS.quickjs],
      ["@playwright/mcp", COMPUTER_TOOL_VERSIONS.playwright],
    ]) {
      const source = await packageRoot(name, computerRoot);
      const manifest = JSON.parse(
        await readFile(path.join(source, "package.json"), "utf8"),
      );
      if (manifest.version !== version)
        throw new Error(`Expected ${name}@${version}`);
      await copyPackage(name, computerRoot, destination);
    }
  }
  if (includePi) {
    await stagePiRuntimePackages(destination, installed, versions, {
      includeOptionalExternalRuntimePackages: includeComputerUse,
    });
  } else if (includeComputerUse) {
    await stagePiExternalPackages(
      destination,
      installed,
      versions,
      piOptionalExternalRuntimePackages,
    );
  }
  return versions.sort((a, b) => a.path.localeCompare(b.path));
}

async function ensureCuaArchive(release, cacheDirectory) {
  await mkdir(cacheDirectory, { recursive: true });
  const archive = path.join(cacheDirectory, release.name);
  const valid = async () => sha256(await readFile(archive)) === release.sha256;
  try {
    if (await valid()) return archive;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const partial = `${archive}.${process.pid}.partial`;
  try {
    const response = await fetch(release.url, {
      // This pinned release is about 80 MiB. CI can reach GitHub over a slow
      // link; bound the complete transfer without requiring a fast mirror.
      signal: AbortSignal.timeout(30 * 60_000),
    });
    if (!response.ok || !response.body)
      throw new Error("Cua release download failed");
    await pipeline(
      response.body,
      createWriteStream(partial, { mode: 0o600, flags: "wx" }),
    );
    if (sha256(await readFile(partial)) !== release.sha256)
      throw new Error("Cua release checksum mismatch");
    await rename(partial, archive);
  } finally {
    await rm(partial, { force: true });
  }
  return archive;
}

// The MCP proxy and signed app are the only macOS Cua execution paths; the
// standalone driver is the only Windows one. SDK libraries, Node bindings, the
// UIA and cursor-theme helpers, and headers are not loaded, so they are not
// shipped.
const keptCuaFile = (relative) =>
  relative.startsWith("CuaDriver.app/") ||
  relative === "CuaDriver.app" ||
  [
    "cua-driver",
    "cua-driver.exe",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
  ].includes(relative);

const cuaRelativePath = (release, name) => {
  if (!name.startsWith(release.root))
    throw new Error("Unexpected Cua archive root");
  const relative = name.slice(release.root.length).replace(/\/$/u, "");
  if (
    relative &&
    (relative
      .split("/")
      .some((part) => !part || part === "." || part === "..") ||
      relative.includes("\\"))
  )
    throw new Error("Unsafe Cua archive path");
  return relative;
};

async function extractCuaZip(release, archive, destination) {
  const zip = await promisify(yauzl.open)(archive, {
    lazyEntries: true,
    decodeStrings: true,
  });
  try {
    await new Promise((resolve, reject) => {
      zip.on("error", reject);
      zip.on("end", resolve);
      zip.on("entry", (entry) => {
        (async () => {
          const relative = cuaRelativePath(release, entry.fileName);
          const directory = entry.fileName.endsWith("/");
          if (!relative || directory || !keptCuaFile(relative)) return;
          // Unix mode bits in the high word mark links; refuse them.
          if (((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000)
            throw new Error("Cua archive links are not permitted");
          const target = path.join(destination, relative);
          await mkdir(path.dirname(target), { recursive: true });
          const stream = await promisify(zip.openReadStream.bind(zip))(entry);
          await pipeline(
            stream,
            createWriteStream(target, {
              flags: "wx",
              mode: relative.endsWith(".exe") ? 0o755 : 0o644,
            }),
          );
        })().then(() => zip.readEntry(), reject);
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

async function extractCua(release, archive, destination) {
  if (release.name.endsWith(".zip"))
    return extractCuaZip(release, archive, destination);
  const extract = tar.extract();
  extract.on("entry", (header, stream, next) => {
    (async () => {
      const relative = cuaRelativePath(release, header.name);
      if (!relative || !keptCuaFile(relative)) {
        stream.resume();
        return;
      }
      const target = path.join(destination, relative);
      if (header.type === "directory") {
        await mkdir(target, { recursive: true });
        stream.resume();
        return;
      }
      if (header.type !== "file")
        throw new Error("Cua archive links are not permitted");
      await mkdir(path.dirname(target), { recursive: true });
      await pipeline(
        stream,
        createWriteStream(target, {
          flags: "wx",
          mode: header.mode & 0o111 ? 0o755 : 0o644,
        }),
      );
    })().then(next, (error) => extract.destroy(error));
  });
  await pipeline(createReadStream(archive), createGunzip(), extract);
}

async function assetFiles(root, relative = "") {
  const files = [];
  for (const entry of (await readdir(path.join(root, relative))).sort()) {
    const name = path.posix.join(relative, entry);
    const info = await lstat(path.join(root, name));
    if (info.isSymbolicLink())
      throw new Error(`Tool asset links are not permitted: ${name}`);
    if (info.isDirectory()) files.push(...(await assetFiles(root, name)));
    else if (info.isFile()) {
      const data = await readFile(path.join(root, name));
      files.push({
        path: name,
        size_bytes: data.length,
        sha256: sha256(data),
        mode: info.mode & 0o111 ? 0o755 : 0o644,
      });
    } else throw new Error(`Unsupported tool asset: ${name}`);
  }
  return files;
}

// The pnpm patch keeps focus emulation on CDP connections, routes extension
// relay handshakes over the Daemon callback, and emits viewportObservation +
// inlineGenericRows + viewportScope metadata with in-page viewport pruning; without it Agents cannot work in background tabs,
// attach to the Linger extension without stealing focus, or verify
// viewport/pointer-row observations. An install that skipped the patch would
// still bundle, so check the staged file.
async function assertPlaywrightPatched(root, packages) {
  const core = packages.filter(({ name }) => name === "playwright-core");
  if (core.length === 0) throw new Error("Playwright core was not staged");
  for (const { path: relative } of core) {
    const bundle = await readFile(
      path.join(root, relative, "lib/coreBundle.js"),
      "utf8",
    );
    if (!bundle.includes("// Linger: keep focus emulation on every CDP"))
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the focus emulation patch`,
      );
    if (
      !bundle.includes("// Linger: bind IPv4 loopback explicitly") ||
      !bundle.includes('this._wsServer.listen(0, "127.0.0.1", "")')
    )
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the IPv4 loopback relay bind patch`,
      );
    if (
      !bundle.includes("// Linger: deliver the relay endpoint over the Daemon")
    )
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the extension relay callback patch`,
      );
    if (!bundle.includes("viewportObservation"))
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the viewportObservation patch`,
      );
    if (!bundle.includes("inlineGenericRows"))
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the inlineGenericRows patch`,
      );
    if (!bundle.includes("hasSnapshot"))
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the structured page metadata patch`,
      );
    if (!bundle.includes("checkClickTargetActionable"))
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the pre-click occlusion check patch`,
      );
    if (
      !bundle.includes("lingerPatchInjectedAriaSource") ||
      !bundle.includes("lingerSliceAriaJSONToViewport")
    )
      throw new Error(
        `${relative}/lib/coreBundle.js lacks the viewport snapshot scope patch`,
      );
  }
}

// The daemon names this node_modules on Pi's module path, because a Pi
// installed without its dependencies loads the extension through jiti only
// from there.
function assertPiExtensionLoader(packages) {
  if (
    !packages.some(
      ({ name, path: relative }) =>
        name === "jiti" && relative === "node_modules/jiti",
    )
  )
    throw new Error("jiti was not staged at the top of node_modules");
}

export const posixPiLauncherScript = [
  "#!/bin/sh",
  "set -eu",
  "self=$0",
  'while [ -L "$self" ]; do',
  '  link=$(readlink "$self")',
  '  case "$link" in',
  "    /*) self=$link ;;",
  '    *) self=$(dirname -- "$self")/$link ;;',
  "  esac",
  "done",
  'here=$(CDPATH=\'\' cd -- "$(dirname -- "$self")" && pwd -P)',
  'tools=$(dirname -- "$here")',
  'entry="$tools/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"',
  'if [ ! -f "$entry" ]; then',
  '  echo "linger bundled pi: cli entrypoint not found at $entry" >&2',
  "  exit 127",
  "fi",
  "tools_node=${LINGER_TOOLS_NODE_PATH:-}",
  'while [ -n "$tools_node" ]; do',
  '  case "$tools_node" in',
  "    ' '*|'\t'*) tools_node=${tools_node#?} ;;",
  "    *) break ;;",
  "  esac",
  "done",
  'while [ -n "$tools_node" ]; do',
  '  case "$tools_node" in',
  "    *' '|*'\t') tools_node=${tools_node%?} ;;",
  "    *) break ;;",
  "  esac",
  "done",
  'case "$tools_node" in',
  "  /*)",
  '    if [ -f "$tools_node" ] && [ -x "$tools_node" ]; then',
  '      exec "$tools_node" "$entry" "$@"',
  "    fi",
  "    ;;",
  "esac",
  'for candidate in "$tools/../../runtime/bin/node" "$tools/../runtime/bin/node"; do',
  '  if [ -f "$candidate" ] && [ -x "$candidate" ]; then',
  '    exec "$candidate" "$entry" "$@"',
  "  fi",
  "done",
  "parent=${tools%/*}",
  "runtime_dir=${parent%/*}",
  "store_dir=${runtime_dir%/*}",
  'if [ "${parent##*/}" = "computer-tools" ] && [ "${runtime_dir##*/}" = "runtime" ] && [ "${store_dir##*/}" = "store" ]; then',
  "  home_dir=${store_dir%/*}",
  '  desktop_node_root="$home_dir/desktop/node"',
  '  if [ -d "$desktop_node_root" ]; then',
  '    best_node=""',
  "    best_maj=0",
  "    best_min=0",
  "    best_pat=0",
  '    fallback_node=""',
  '    for dir in "$desktop_node_root"/*; do',
  '      [ -d "$dir" ] || continue',
  "      name=${dir##*/}",
  '      case "$name" in',
  "        *.staging-*) continue ;;",
  "      esac",
  '      candidate=""',
  '      if [ -f "$dir/bin/node" ] && [ -x "$dir/bin/node" ]; then',
  '        candidate="$dir/bin/node"',
  '      elif [ -f "$dir/node" ] && [ -x "$dir/node" ]; then',
  '        candidate="$dir/node"',
  "      else",
  "        continue",
  "      fi",
  "      ver=${name#v}",
  "      is_semver=0",
  '      case "$ver" in',
  "        [0-9]*.[0-9]*.[0-9]*)",
  "          maj=${ver%%.*}",
  "          rest=${ver#*.}",
  "          min=${rest%%.*}",
  "          pat=${rest#*.}",
  "          pat=${pat%%-*}",
  "          pat=${pat%%+*}",
  '          case "$maj" in',
  "            ''|*[!0-9]*) ;;",
  "            *)",
  '              case "$min" in',
  "                ''|*[!0-9]*) ;;",
  "                *)",
  '                  case "$pat" in',
  "                    ''|*[!0-9]*) ;;",
  "                    *)",
  '                      if [ "${#maj}" -le 9 ] && [ "${#min}" -le 9 ] && [ "${#pat}" -le 9 ]; then',
  "                        is_semver=1",
  "                      fi",
  "                      ;;",
  "                  esac",
  "                  ;;",
  "              esac",
  "              ;;",
  "          esac",
  "          ;;",
  "      esac",
  '      if [ "$is_semver" -eq 1 ]; then',
  '        case "$maj" in 0?*) maj=${maj#"${maj%%[!0]*}"}; [ -n "$maj" ] || maj=0 ;; esac',
  '        case "$min" in 0?*) min=${min#"${min%%[!0]*}"}; [ -n "$min" ] || min=0 ;; esac',
  '        case "$pat" in 0?*) pat=${pat#"${pat%%[!0]*}"}; [ -n "$pat" ] || pat=0 ;; esac',
  '        if [ -z "$best_node" ] \\',
  '          || [ "$maj" -gt "$best_maj" ] \\',
  '          || { [ "$maj" -eq "$best_maj" ] && [ "$min" -gt "$best_min" ]; } \\',
  '          || { [ "$maj" -eq "$best_maj" ] && [ "$min" -eq "$best_min" ] && [ "$pat" -gt "$best_pat" ]; }; then',
  "          best_node=$candidate",
  "          best_maj=$maj",
  "          best_min=$min",
  "          best_pat=$pat",
  "        fi",
  "      else",
  "        fallback_node=$candidate",
  "      fi",
  "    done",
  '    if [ -n "$best_node" ]; then',
  '      exec "$best_node" "$entry" "$@"',
  "    fi",
  '    if [ -n "$fallback_node" ]; then',
  '      exec "$fallback_node" "$entry" "$@"',
  "    fi",
  "  fi",
  '  staged_node_root="$home_dir/store/runtime/node"',
  '  if [ -d "$staged_node_root" ]; then',
  '    for dir in "$staged_node_root"/*; do',
  '      [ -d "$dir" ] || continue',
  "      name=${dir##*/}",
  '      case "$name" in',
  "        *.staging-*) continue ;;",
  "      esac",
  '      for candidate in "$dir/node" "$dir/bin/node"; do',
  '        if [ -f "$candidate" ] && [ -x "$candidate" ]; then',
  '          exec "$candidate" "$entry" "$@"',
  "        fi",
  "      done",
  "    done",
  "  fi",
  "fi",
  'echo "linger bundled pi: runtime/bin/node not found" >&2',
  "exit 127",
  "",
].join("\n");

async function stagePiLauncher(root, target) {
  await mkdir(path.join(root, "bin"), { recursive: true });
  const output = path.join(root, piRuntimeEntry(target));
  if (target.startsWith("win32-")) {
    const goarch = target === "win32-arm64" ? "arm64" : "amd64";
    await execFileAsync(
      "go",
      [
        "build",
        "-trimpath",
        "-buildvcs=false",
        "-ldflags",
        "-s -w",
        "-o",
        output,
        "./cmd/linger-pi-launcher",
      ],
      {
        cwd: path.join(computerRoot, "local-daemon"),
        env: {
          ...process.env,
          CGO_ENABLED: "0",
          GOOS: "windows",
          GOARCH: goarch,
        },
      },
    );
    return;
  }
  await writeFile(output, posixPiLauncherScript, { mode: 0o755 });
  await chmod(output, 0o755);
}

const cuaCursorThemeFilename = "com.heylinger.cursor.purple.cua-theme";

async function stageCuaCursorThemes(cuaRoot) {
  const source = path.join(
    computerRoot,
    "assets/cursor-themes",
    cuaCursorThemeFilename,
  );
  const destinationDir = path.join(cuaRoot, "cursor-themes");
  await mkdir(destinationDir, { recursive: true });
  await cp(source, path.join(destinationDir, cuaCursorThemeFilename));
}

/**
 * Stages the standalone `computer-use` optional capability pack
 * (`CuaDriver`, `@playwright/mcp`, `playwright-core`, `photon-node`, and
 * `quickjs-wasi`) into `outputDir` for on-demand packaging.
 */
export async function stageComputerUsePack(
  outputDir,
  {
    target = `${process.platform}-${process.arch}`,
    cacheDirectory = path.join(os.homedir(), ".cache/linger-computer-tools"),
    includeCua = true,
  } = {},
) {
  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  const packages = await stagePackages(outputDir, {
    includeComputerUse: true,
    includePi: false,
  });
  await assertPlaywrightPatched(outputDir, packages);
  const cua = includeCua ? CUA_ARCHIVES[target] : undefined;
  if (cua) {
    const cuaRoot = path.join(outputDir, "cua");
    await extractCua(cua, await ensureCuaArchive(cua, cacheDirectory), cuaRoot);
    await stageCuaCursorThemes(cuaRoot);
  }
  const assets = await assetFiles(outputDir);
  const manifest = {
    schema_version: 1,
    pack_id: "computer-use",
    versions: COMPUTER_TOOL_VERSIONS,
    target,
    playwright_entry: "node_modules/@playwright/mcp/cli.js",
    cua_entry: cua?.entry ?? "",
    packages,
    assets,
    artifact_sha256: sha256(JSON.stringify(assets)),
  };
  await writeFile(
    path.join(outputDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

export async function stageComputerTools(
  bundle,
  {
    target = `${process.platform}-${process.arch}`,
    cacheDirectory = path.join(os.homedir(), ".cache/linger-computer-tools"),
    profile = resolveComputerToolsProfile(),
    computerUseOutput,
    includeCua = true,
  } = {},
) {
  const resolvedProfile = resolveComputerToolsProfile(profile);
  const isSlim = resolvedProfile === "slim";
  const root = path.join(bundle, "cli/computer-tools");
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  const packages = await stagePackages(root, {
    includeComputerUse: !isSlim,
    includePi: true,
  });
  assertPiExtensionLoader(packages);
  if (!isSlim) {
    await assertPlaywrightPatched(root, packages);
  }
  await mkdir(path.join(root, "extensions"), { recursive: true });
  for (const filename of piExtensionFiles) {
    await cp(
      path.join(computerRoot, "tools", filename),
      path.join(root, "extensions", filename),
    );
  }
  await stagePiLauncher(root, target);
  const cua = !isSlim && includeCua ? CUA_ARCHIVES[target] : undefined;
  if (cua) {
    const cuaRoot = path.join(root, "cua");
    await extractCua(cua, await ensureCuaArchive(cua, cacheDirectory), cuaRoot);
    await stageCuaCursorThemes(cuaRoot);
  }
  if (isSlim && computerUseOutput) {
    await stageComputerUsePack(computerUseOutput, {
      target,
      cacheDirectory,
      includeCua,
    });
  }
  const assets = await assetFiles(root);
  const manifest = {
    schema_version: 1,
    profile: resolvedProfile,
    optional_packs: isSlim ? ["computer-use"] : [],
    versions: COMPUTER_TOOL_VERSIONS,
    target,
    playwright_entry: isSlim ? "" : "node_modules/@playwright/mcp/cli.js",
    pi_extension: "extensions/pi-mcp.mjs",
    pi_entry: piRuntimeEntry(target),
    cua_entry: cua?.entry ?? "",
    packages,
    assets,
    artifact_sha256: sha256(JSON.stringify(assets)),
  };
  await writeFile(
    path.join(root, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

export async function validatedComputerToolAssets(bundle, target) {
  const root = path.join(bundle, "cli/computer-tools");
  const manifest = JSON.parse(
    await readFile(path.join(root, "manifest.json"), "utf8"),
  );
  const isSlim = manifest.profile === "slim";
  if (
    manifest.schema_version !== 1 ||
    manifest.target !== target ||
    JSON.stringify(manifest.versions) !==
      JSON.stringify(COMPUTER_TOOL_VERSIONS) ||
    !Array.isArray(manifest.assets) ||
    sha256(JSON.stringify(manifest.assets)) !== manifest.artifact_sha256
  )
    throw new Error("Invalid Computer tool manifest");
  const expectedPlaywright = isSlim
    ? ""
    : "node_modules/@playwright/mcp/cli.js";
  const expectedCua = isSlim ? "" : (CUA_ARCHIVES[target]?.entry ?? "");
  if (
    manifest.playwright_entry !== expectedPlaywright ||
    manifest.pi_extension !== "extensions/pi-mcp.mjs" ||
    manifest.pi_entry !== piRuntimeEntry(target) ||
    manifest.cua_entry !== expectedCua
  )
    throw new Error("Invalid Computer tool entrypoints");
  const actual = await assetFiles(root);
  const expected = manifest.assets;
  const withoutManifest = actual.filter(
    (asset) => asset.path !== "manifest.json",
  );
  if (JSON.stringify(withoutManifest) !== JSON.stringify(expected))
    throw new Error("Computer tool assets do not match their manifest");
  const requiredAssets = isSlim
    ? [manifest.pi_extension, ...PI_EXTENSION_ASSETS, manifest.pi_entry]
    : [
        manifest.playwright_entry,
        manifest.pi_extension,
        ...PI_EXTENSION_ASSETS,
        manifest.pi_entry,
        ...QUICKJS_TOOL_ASSETS,
        ...(CUA_ARCHIVES[target]?.required ?? []),
      ];
  for (const required of requiredAssets) {
    if (!required || !expected.some((asset) => asset.path === required))
      throw new Error("Computer tool entrypoint is missing");
  }
  const piAsset = expected.find((asset) => asset.path === manifest.pi_entry);
  if (!target.startsWith("win32-") && !(piAsset.mode & 0o111))
    throw new Error("Computer tool Pi entrypoint is not executable");
  return [
    "cli/computer-tools/manifest.json",
    ...expected.map((asset) => `cli/computer-tools/${asset.path}`),
  ];
}
