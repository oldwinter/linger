// Builds the Go Local Computer daemon that the app runs as its child, into
// dist/computer/<platform>-<arch>/ (Node's names). It reports the Computer
// release of apps/computer, which the Runner Gateway checks.
//
//   node scripts/build-daemon.mjs [--target darwin-arm64 ...] [--all]
//
// Without a target it builds for this machine.
import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const localDaemon = path.join(desktop, "../computer/local-daemon");
const windowShareSource = path.join(
  desktop,
  "packaging/mac/linger-window-share.swift",
);
const windowSharePipSource = path.join(
  desktop,
  "packaging/mac/FloatingPIP.swift",
);
const windowShareIcon = path.join(desktop, "resources/linger.icns");
const WINDOW_SHARE_APP_NAME = "LingerWindowShare.app";
const WINDOW_SHARE_BUNDLE_ID = "dev.oldwinter.lingerx.window-share";
const hapticsSource = path.join(desktop, "packaging/mac/linger-haptics.swift");
const HAPTICS_EXECUTABLE = "linger-haptics";

// Node platform-arch -> Go GOOS/GOARCH.
export const DAEMON_TARGETS = {
  "darwin-arm64": {
    goos: "darwin",
    goarch: "arm64",
    swiftTarget: "arm64-apple-macos14.0",
  },
  "darwin-x64": {
    goos: "darwin",
    goarch: "amd64",
    swiftTarget: "x86_64-apple-macos14.0",
  },
  "linux-x64": { goos: "linux", goarch: "amd64" },
  "linux-arm64": { goos: "linux", goarch: "arm64" },
  "win32-x64": { goos: "windows", goarch: "amd64" },
};
// The targets CI compiles; packaging builds the one it ships.
const ALL_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"];

export const daemonFileName = (target) =>
  target.startsWith("win32-")
    ? "linger-computer-daemon.exe"
    : "linger-computer-daemon";

export const winLauncherFileName = "linger-win-launcher.exe";
export const winCliShimFileName = "linger-cli-shim.exe";

export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} ${args.join(" ")} failed (${code})`)),
    );
  });
}

function resolveDaemonBuildBudget(targetCount) {
  const cpus = Math.max(1, availableParallelism());
  if (targetCount <= 1) {
    return { concurrency: 1, goParallel: null };
  }
  const concurrency = Math.min(
    targetCount,
    Math.max(1, Math.min(4, Math.floor(cpus / 2))),
  );
  const goParallel =
    concurrency > 1 ? Math.max(1, Math.floor(cpus / concurrency)) : null;
  return { concurrency, goParallel };
}

async function buildSingleDaemonTarget(target, version, goParallel) {
  const go = DAEMON_TARGETS[target];
  if (!go) throw new Error(`Unknown daemon target ${target}`);
  const output = path.join(
    desktop,
    "dist/computer",
    target,
    daemonFileName(target),
  );
  const buildArgs = ["build", "-trimpath"];
  const hasExplicitParallel = /(?:^|\s)-p(?:=|\s|$)/.test(
    process.env.GOFLAGS ?? "",
  );
  if (goParallel !== null && !hasExplicitParallel) {
    buildArgs.push("-p", String(goParallel));
  }
  buildArgs.push(
    "-ldflags",
    `-s -w -X github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport.ReleaseVersion=${version}`,
    "-o",
    output,
    "./cmd/linger-computer-daemon",
  );
  await run("go", buildArgs, {
    cwd: localDaemon,
    env: {
      ...process.env,
      CGO_ENABLED: "0",
      GOOS: go.goos,
      GOARCH: go.goarch,
    },
  }).catch((error) => {
    if (error?.code === "ENOENT") throw error;
    throw new Error(`Go build of the daemon for ${target} failed`);
  });
  await stageWindowShareHelper(target, go, version);
  await stageHapticsHelper(target, go);
  if (go.goos === "windows") {
    await buildWinLauncher(
      target,
      path.join(desktop, "dist/computer", target, winLauncherFileName),
    );
    await buildWinCliShim(
      target,
      path.join(desktop, "dist/computer", target, winCliShimFileName),
    );
  }
}

export const buildDaemon = async (targets) => {
  const { version } = JSON.parse(
    await readFile(path.join(desktop, "../computer/package.json"), "utf8"),
  );
  await rm(path.join(desktop, "dist/computer"), {
    recursive: true,
    force: true,
  });
  // Overlap cross-target linking while budgeting per-invocation `-p` so
  // concurrent Go builds share GOCACHE without oversubscribing runner CPUs.
  const { concurrency, goParallel } = resolveDaemonBuildBudget(targets.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < targets.length) {
      const target = targets[nextIndex];
      nextIndex += 1;
      await buildSingleDaemonTarget(target, version, goParallel);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
};

function windowShareInfoPlist(version) {
  const safeVersion = String(version || "1.0.0").replace(/[<>&]/g, "");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>LingerX</string>
  <key>CFBundleExecutable</key>
  <string>linger-window-share</string>
  <key>CFBundleIconFile</key>
  <string>linger</string>
  <key>CFBundleIdentifier</key>
  <string>${WINDOW_SHARE_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>LingerX</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${safeVersion}</string>
  <key>CFBundleVersion</key>
  <string>${safeVersion}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
`;
}

async function stageWindowShareHelper(target, go, version) {
  if (go.goos !== "darwin") return;
  const outputDir = path.join(desktop, "dist/computer", target);
  const bundleContents = path.join(
    outputDir,
    WINDOW_SHARE_APP_NAME,
    "Contents",
  );
  const macosDir = path.join(bundleContents, "MacOS");
  const resourcesDir = path.join(bundleContents, "Resources");
  const output = path.join(macosDir, "linger-window-share");
  const prebuilt = process.env.LINGER_MACOS_WINDOW_SHARE_BIN?.trim();
  if (prebuilt) {
    await mkdir(macosDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await copyFile(prebuilt, output);
    await chmod(output, 0o755);
  } else {
    if (process.platform !== "darwin" || !go.swiftTarget) return;
    await mkdir(macosDir, { recursive: true });
    await mkdir(resourcesDir, { recursive: true });
    await run("swiftc", [
      "-O",
      "-target",
      go.swiftTarget,
      windowShareSource,
      windowSharePipSource,
      "-o",
      output,
    ]);
    await chmod(output, 0o755);
  }
  await writeFile(
    path.join(bundleContents, "Info.plist"),
    windowShareInfoPlist(version),
    "utf8",
  );
  await copyFile(windowShareIcon, path.join(resourcesDir, "linger.icns"));
}

export async function stageHapticsHelper(target, go = DAEMON_TARGETS[target]) {
  if (!go || go.goos !== "darwin") return;
  const outputDir = path.join(desktop, "dist/computer", target);
  const output = path.join(outputDir, HAPTICS_EXECUTABLE);
  const prebuilt = process.env.LINGER_MACOS_HAPTICS_BIN?.trim();
  if (prebuilt) {
    await mkdir(outputDir, { recursive: true });
    await copyFile(prebuilt, output);
    await chmod(output, 0o755);
    return;
  }
  if (process.platform !== "darwin" || !go.swiftTarget) return;
  await mkdir(outputDir, { recursive: true });
  await run("swiftc", [
    "-O",
    "-target",
    go.swiftTarget,
    hapticsSource,
    "-o",
    output,
  ]);
  await chmod(output, 0o755);
}

export async function buildWinLauncher(target, outputPath) {
  const go = DAEMON_TARGETS[target];
  if (!go || go.goos !== "windows")
    throw new Error(
      `Windows launcher requires a Windows target, got ${target}`,
    );
  const resolvedOutput = path.resolve(outputPath);
  await run(
    "go",
    [
      "build",
      "-trimpath",
      "-buildvcs=false",
      "-ldflags",
      "-s -w -H=windowsgui",
      "-o",
      resolvedOutput,
      "./cmd/linger-win-launcher",
    ],
    {
      cwd: localDaemon,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: go.goos,
        GOARCH: go.goarch,
      },
    },
  ).catch((error) => {
    if (error?.code === "ENOENT") throw error;
    throw new Error(`Go build of the Windows launcher for ${target} failed`);
  });
}

export async function buildWinCliShim(target, outputPath) {
  const go = DAEMON_TARGETS[target];
  if (!go || go.goos !== "windows")
    throw new Error(
      `Windows CLI shim requires a Windows target, got ${target}`,
    );
  const resolvedOutput = path.resolve(outputPath);
  await run(
    "go",
    [
      "build",
      "-trimpath",
      "-buildvcs=false",
      "-ldflags",
      "-s -w",
      "-o",
      resolvedOutput,
      "./cmd/linger-cli-shim",
    ],
    {
      cwd: localDaemon,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: go.goos,
        GOARCH: go.goarch,
      },
    },
  ).catch((error) => {
    if (error?.code === "ENOENT") throw error;
    throw new Error(`Go build of the Windows CLI shim for ${target} failed`);
  });
}

export async function buildTeamhubLauncher(target, outputPath) {
  const go = DAEMON_TARGETS[target];
  if (!go) throw new Error(`Unknown daemon target ${target}`);
  const resolvedOutput = path.resolve(outputPath);
  await run(
    "go",
    [
      "build",
      "-trimpath",
      "-buildvcs=false",
      "-ldflags",
      "-s -w",
      "-o",
      resolvedOutput,
      "./cmd/linger-teamhub-launcher",
    ],
    {
      cwd: localDaemon,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: go.goos,
        GOARCH: go.goarch,
      },
    },
  ).catch((error) => {
    if (error?.code === "ENOENT") throw error;
    throw new Error(`Go build of the teamhub launcher for ${target} failed`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const targets = args.includes("--all")
    ? ALL_TARGETS
    : args.flatMap((arg, index) =>
        args[index - 1] === "--target" ? [arg] : [],
      );
  await buildDaemon(
    targets.length > 0 ? targets : [`${process.platform}-${process.arch}`],
  );
}
