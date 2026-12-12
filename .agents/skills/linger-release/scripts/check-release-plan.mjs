#!/usr/bin/env node
// Deterministic Linger release mode & version checker.
// Classifies changes since the latest release tag into:
//   - "desktop" (full Electron shell installer: vX.Y.Z or upstream desktop-vX.Y.Z)
//   - "app"     (2+1 incremental bundle update: app-vX.Y.Z)
//   - "none"    (only docs/tests/CI changed)
// Reuses apps/desktop/scripts/compute-bundle-inputs.mjs,
// scripts/prepare-source-archive.mjs, and scripts/ci/changelog.mjs.
// Requires repository dependencies installed (`pnpm install`).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BUNDLE_INPUT_SPECS,
  computeProductionInputs,
  planBundleBuilds,
} from "../../../../apps/desktop/scripts/compute-bundle-inputs.mjs";
import {
  baseSemverOf,
  compareSemver,
} from "../../../../scripts/ci/changelog.mjs";
import {
  desktopTagPrefix,
  latestShellTag,
  listReleases,
  parseReleaseTag,
  resolveMinShellVersion,
  VERSION_RE as SEMVER_RE,
} from "../../../../scripts/ci/release-policy.mjs";
import { SOURCE_SKELETON_FILES } from "../../../../scripts/prepare-source-archive.mjs";

export { parseReleaseTag };

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const DEFAULT_RELEASE_REPO = process.env.RELEASE_REPO || "oldwinter/linger";
const VALID_CHANNELS = new Set(["stable", "beta", "canary"]);

// Paths whose non-test changes require a full vX.Y.Z or upstream desktop-vX.Y.Z installer.
// Includes Electron shell, native packaging/distribution, bundled Computer
// Tools, bundled installer, @linger/local-installation, and source skeleton.
export const SHELL_REQUIRED_PREFIXES = [
  "apps/desktop/src/",
  "apps/desktop/packaging/",
  "apps/desktop/distribution/",
  "apps/desktop/resources/",
  "apps/linger-installer/",
  "packages/local-installation/",
  "apps/computer/tools/",
  "apps/computer/assets/cursor-themes/",
  "apps/computer/local-daemon/cmd/linger-pi-launcher/",
  "patches/playwright-core@",
];

// Exceptions under SHELL_REQUIRED_PREFIXES that ARE delivered by 2+1 bundles.
export const SHELL_REQUIRED_EXCEPTIONS = new Set([
  "packages/local-installation/src/v2-esm-resolve.mjs",
]);

export const SHELL_REQUIRED_EXACT = new Set([
  "apps/desktop/package.json",
  "apps/desktop/build.mjs",
  "apps/desktop/scripts/build-steps.mjs",
  "apps/desktop/scripts/build-shell-seed-manifest.mjs",
  "apps/desktop/scripts/stage-bundled-localmodels-kit.mjs",
  "apps/desktop/scripts/stage-computer-tools.mjs",
  "apps/desktop/scripts/diagnostics-upload-url.mjs",
  "apps/desktop/scripts/teamhub.sh",
  "apps/computer/scripts/bundle-computer-tools.mjs",
  "scripts/computer-tool-bundle.mjs",
  "scripts/local-computer-node-distributions.mjs",
  "scripts/prepare-local-computer-release.mjs",
  "scripts/prepare-source-archive.mjs",
  // apps/teamhub/go.mod is only a directory marker in the offline skeleton;
  // actual TeamHub Go dependency updates ship in the 2+1 backend bundle.
  ...SOURCE_SKELETON_FILES.filter((file) => file !== "apps/teamhub/go.mod"),
  ".node-version",
]);

export const SHELL_ADVISORY_PATHS = new Set([
  ".github/workflows/desktop-release.yml",
  ".github/workflows/release.yml",
  "scripts/ci/desktop-release.sh",
]);

const TEST_OR_DOC_EXCLUDE = [
  /(?:^|\/)__tests__\//,
  /\.(?:test|spec|tear)\.[cm]?[jt]sx?$/,
  /_test\.go$/,
  /_test\.py$/,
  /(?:^|\/)test_[^/]+\.py$/,
  /\.d\.mts$/,
  /(?:^|\/)AGENTS\.md$/,
  /(?:^|\/)README\.md$/,
];

const DESTRUCTIVE_SQL_RE =
  /\b(?:DROP\s+TABLE|DROP\s+COLUMN|ALTER\s+TABLE\s+\S+\s+DROP|ALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE|ALTER\s+TYPE|TRUNCATE\s+TABLE)\b/i;

function defaultGitExec(args, { cwd = REPO_ROOT, allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    }).trim();
  } catch (error) {
    if (allowFailure) return "";
    throw error;
  }
}

export function isTestOrDoc(filePath) {
  return TEST_OR_DOC_EXCLUDE.some((re) => re.test(filePath));
}

export function matchesBundleSpec(filePath, spec) {
  if (spec.exclude?.some((re) => re.test(filePath))) return false;
  return spec.paths.some((p) => filePath === p || filePath.startsWith(`${p}/`));
}

export function classifyChangedFiles(
  files,
  { nativeDepsLockChanged = true, changedProductionBundles = [] } = {},
) {
  const shellRequired = [];
  const shellAdvisory = [];
  const migrations = [];
  const appBundles = { web: [], backend: [], "node-native-deps": [] };
  const other = [];

  for (const file of files) {
    if (!file) continue;
    if (SHELL_ADVISORY_PATHS.has(file)) {
      shellAdvisory.push(file);
      continue;
    }
    if (isTestOrDoc(file)) {
      other.push(file);
      continue;
    }
    if (file.startsWith("apps/teamhub/migrations/") && file.endsWith(".sql")) {
      migrations.push(file);
    }

    const isShellPath =
      !SHELL_REQUIRED_EXCEPTIONS.has(file) &&
      (SHELL_REQUIRED_EXACT.has(file) ||
        SHELL_REQUIRED_PREFIXES.some((prefix) => file.startsWith(prefix)));
    if (isShellPath) {
      shellRequired.push(file);
      // .node-version also affects node-native-deps
      if (file === ".node-version") {
        appBundles["node-native-deps"].push(file);
      }
      continue;
    }

    let matchedAnyBundle = false;
    for (const [bundleId, spec] of Object.entries(BUNDLE_INPUT_SPECS)) {
      const matchedLock =
        file === "pnpm-lock.yaml" &&
        ((spec.usesNativeDepsLock && nativeDepsLockChanged) ||
          changedProductionBundles.includes(bundleId));
      if (matchesBundleSpec(file, spec) || matchedLock) {
        appBundles[bundleId].push(file);
        matchedAnyBundle = true;
      }
    }
    if (!matchedAnyBundle) {
      other.push(file);
    }
  }

  return { shellRequired, shellAdvisory, migrations, appBundles, other };
}

export function computeNextPatchVersion(versions) {
  const stable = versions
    .filter(
      (v) => typeof v === "string" && SEMVER_RE.test(v) && !v.includes("-"),
    )
    .sort((a, b) => compareSemver(b, a));
  if (stable.length === 0) return "0.1.0";
  const [, major, minor, patch] = SEMVER_RE.exec(stable[0]);
  return `${Number(major)}.${Number(minor)}.${Number(patch) + 1}`;
}

/**
 * Validates that a proposed release version does not reuse or downgrade any
 * already-published Desktop Shell, app-v*, draft-release, or channel-manifest
 * version.
 */
export function validateProposedVersion(candidate, occupiedVersions) {
  if (typeof candidate !== "string" || !SEMVER_RE.test(candidate)) {
    throw new Error(
      `Invalid SemVer version "${String(candidate)}". Expected X.Y.Z or X.Y.Z-prerelease.`,
    );
  }
  const normalizedKnown = occupiedVersions.filter(
    (v) => typeof v === "string" && SEMVER_RE.test(v),
  );
  if (normalizedKnown.includes(candidate)) {
    throw new Error(
      `Version ${candidate} is already used across Desktop Shell/App Bundle releases or channel manifest. Never reuse the same X.Y.Z across Desktop Shell and app-v* releases; use ${computeNextPatchVersion(normalizedKnown)} instead.`,
    );
  }
  const stableKnown = normalizedKnown
    .filter((v) => !v.includes("-"))
    .sort((a, b) => compareSemver(b, a));
  if (stableKnown.length > 0) {
    const highestStable = stableKnown[0];
    const candidateBase = baseSemverOf(candidate);
    if (compareSemver(candidateBase, highestStable) <= 0) {
      throw new Error(
        `Version ${candidate} is not strictly greater than the latest released stable version ${highestStable}. Reusing or downgrading a version fails changelog validation and client updater comparisons; use ${computeNextPatchVersion(normalizedKnown)} or higher.`,
      );
    }
  }
  return candidate;
}

export function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

export function hasDestructiveSql(sql) {
  if (typeof sql !== "string" || !sql) return false;
  return DESTRUCTIVE_SQL_RE.test(stripSqlComments(sql));
}

function findReleaseRemote(cwd, gitExec, repo) {
  const options = { cwd, allowFailure: true };
  const remotes = gitExec(["remote"], options).split("\n");
  for (const name of remotes) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) continue;
    const matches = (args) => {
      const url = gitExec(
        ["remote", "get-url", "--all", ...args, name],
        options,
      );
      const match =
        /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
          url,
        );
      return match?.[1].toLowerCase() === repo;
    };
    if (matches([]) && matches(["--push"])) return name;
  }
  return null;
}

function missingRemoteMessage(repo) {
  return `No verified fetch and push remote for ${repo}. Check both URLs before rerunning the planner. Release commands withheld.`;
}

function listLocalReleaseTags(cwd, gitExec, repo) {
  const out = gitExec(["tag", "-l", `${desktopTagPrefix(repo)}*`, "app-v*"], {
    cwd,
    allowFailure: true,
  });
  return out
    .split("\n")
    .map((t) => parseReleaseTag(t.trim(), repo))
    .filter(Boolean);
}

function readChangelogVersions(cwd, ref, gitExec) {
  const fromRef = gitExec(["show", `${ref}:docs/changelog/releases.json`], {
    cwd,
    allowFailure: true,
  });
  if (fromRef) {
    try {
      const data = JSON.parse(fromRef);
      return (data.releases ?? []).map((r) => r.version).filter(Boolean);
    } catch {
      // Fall back to worktree file if ref content could not be parsed.
    }
  }
  const p = path.join(cwd, "docs/changelog/releases.json");
  if (!existsSync(p)) return [];
  const data = JSON.parse(readFileSync(p, "utf8"));
  return (data.releases ?? []).map((r) => r.version).filter(Boolean);
}

function readNodeMajorAtRef(cwd, ref, gitExec) {
  const raw = gitExec(["show", `${ref}:.node-version`], {
    cwd,
    allowFailure: true,
  });
  const match = /^v?(\d+)/.exec(raw.trim());
  return match ? match[1] : undefined;
}

function extractExecErrorMessage(error) {
  const stderr =
    error && typeof error === "object" && "stderr" in error && error.stderr
      ? String(error.stderr).trim()
      : "";
  if (stderr) return stderr.split("\n")[0];
  return error instanceof Error ? error.message : String(error);
}

function isHttp404Error(error) {
  return /^HTTP\/\S+ 404\b/m.test(String(error.stdout ?? ""));
}

function probeGithubState({ repo, channel, offline }) {
  if (offline) {
    return {
      checked: false,
      latestDesktopTag: null,
      channelStatus: "skipped",
      channelError: null,
      channelManifest: null,
      remoteTags: [],
      draftTags: [],
    };
  }
  // A successful empty list is different from a failed GitHub query.
  const releases = listReleases(repo);
  if (releases.length === 0) {
    return {
      checked: true,
      latestDesktopTag: null,
      channelStatus: "missing",
      channelError: null,
      channelManifest: null,
      remoteTags: [],
      draftTags: [],
    };
  }
  const latestDesktopTag = latestShellTag(repo, releases);
  let channelManifest = null;
  let channelStatus;
  let channelError = null;
  const remoteTags = [];
  const draftTags = [];
  for (const release of releases) {
    const parsed = parseReleaseTag(release.tagName, repo);
    if (parsed) (release.isDraft ? draftTags : remoteTags).push(parsed);
  }

  // Distinguish uninitialized channel (HTTP 404) from transient network,
  // rate-limit, auth, or missing-asset failures.
  try {
    execFileSync(
      "gh",
      ["api", "--include", `repos/${repo}/releases/tags/channel-${channel}`],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    if (isHttp404Error(error)) {
      return {
        checked: true,
        latestDesktopTag,
        channelStatus: "missing",
        channelError: null,
        channelManifest: null,
        remoteTags,
        draftTags,
      };
    }
    return {
      checked: true,
      latestDesktopTag,
      channelStatus: "error",
      channelError: extractExecErrorMessage(error),
      channelManifest: null,
      remoteTags,
      draftTags,
    };
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-release-check-"));
  try {
    execFileSync(
      "gh",
      [
        "release",
        "download",
        `channel-${channel}`,
        "--repo",
        repo,
        "-p",
        "app-manifest.json",
        "-D",
        tmpDir,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const manifestPath = path.join(tmpDir, "app-manifest.json");
    if (existsSync(manifestPath)) {
      channelManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      channelStatus = "ready";
    } else {
      channelStatus = "error";
      channelError = `channel-${channel} release is missing app-manifest.json`;
    }
  } catch (error) {
    channelManifest = null;
    channelStatus = "error";
    channelError = extractExecErrorMessage(error);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    checked: true,
    latestDesktopTag,
    channelStatus,
    channelError,
    channelManifest,
    remoteTags,
    draftTags,
  };
}

function inspectDestructiveMigrations(migrations, ref, cwd, gitExec) {
  const risky = [];
  for (const file of migrations) {
    const content = gitExec(["show", `${ref}:${file}`], {
      cwd,
      allowFailure: true,
    });
    if (hasDestructiveSql(content)) {
      risky.push(file);
    }
  }
  return risky;
}

export function parseArgs(argv) {
  const opts = {
    ref: "HEAD",
    since: undefined,
    channel: "stable",
    repo: DEFAULT_RELEASE_REPO,
    version: undefined,
    offline: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--offline") {
      opts.offline = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (
      arg === "--since" ||
      arg === "--ref" ||
      arg === "--channel" ||
      arg === "--repo" ||
      arg === "--version"
    ) {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Flag ${arg} requires a value.`);
      }
      opts[arg.slice(2)] = value;
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  if (!VALID_CHANNELS.has(opts.channel)) {
    throw new Error(
      `Invalid --channel "${opts.channel}". Expected one of: stable, beta, canary.`,
    );
  }
  return opts;
}

function resolveChannelStatus(ghState) {
  if (ghState.channelStatus) return ghState.channelStatus;
  if (!ghState.checked) return "skipped";
  return ghState.channelManifest ? "ready" : "missing";
}

export function evaluateReleasePlan({
  repoRoot = REPO_ROOT,
  ref = "HEAD",
  since,
  channel = "stable",
  offline = false,
  repo = DEFAULT_RELEASE_REPO,
  version: proposedVersion,
  ghState: providedGhState,
  gitExec = defaultGitExec,
  changelogVersions: providedChangelogVersions,
  bundlePlan: providedBundlePlan,
} = {}) {
  if (!VALID_CHANNELS.has(channel)) {
    throw new Error(
      `Invalid channel "${channel}". Expected one of: stable, beta, canary.`,
    );
  }

  repo = repo.toLowerCase();
  const releaseRemote = findReleaseRemote(repoRoot, gitExec, repo);
  const localTags = listLocalReleaseTags(repoRoot, gitExec, repo);
  const changelogVersions =
    providedChangelogVersions ?? readChangelogVersions(repoRoot, ref, gitExec);
  const ghState =
    providedGhState ?? probeGithubState({ repo, channel, offline });
  const channelStatus = resolveChannelStatus(ghState);
  const channelError = ghState.channelError ?? null;

  const dedupedTags = new Map();
  for (const tag of [...localTags, ...(ghState.remoteTags ?? [])]) {
    dedupedTags.set(tag.tag, tag);
  }
  const allTags = [...dedupedTags.values()];
  const stableTags = allTags
    .filter((t) => !t.prerelease)
    .sort((a, b) => compareSemver(b.version, a.version));
  const latestDesktop =
    (ghState.latestDesktopTag &&
      parseReleaseTag(ghState.latestDesktopTag, repo)) ||
    (!ghState.checked && stableTags.find((t) => t.kind === "desktop")) ||
    null;

  const sinceTag = since ?? stableTags[0]?.tag ?? latestDesktop?.tag;
  if (!sinceTag) {
    throw new Error(
      "Could not find a baseline Desktop Shell or app-v* tag. Pass --since <tag> explicitly. Without a stable shell release or prior manifest, set min_shell_version explicitly for app releases.",
    );
  }

  const resolvedSince = gitExec(
    ["rev-parse", "--verify", `${sinceTag}^{commit}`],
    { cwd: repoRoot, allowFailure: true },
  );
  if (!resolvedSince) {
    throw new Error(
      `Baseline tag ${sinceTag} is not in local git. ${releaseRemote ? `Run 'git fetch --tags ${releaseRemote}' for ${repo} first.` : missingRemoteMessage(repo)}`,
    );
  }

  const diffOut = gitExec(
    ["diff", "--name-only", "--no-renames", `${sinceTag}..${ref}`],
    { cwd: repoRoot },
  );
  const changedFiles = diffOut ? diffOut.split("\n").filter(Boolean) : [];

  // Compare the same production closures used by the offline bundle planner.
  const refLock = gitExec(["show", `${ref}:pnpm-lock.yaml`], {
    cwd: repoRoot,
    allowFailure: true,
  });
  const refNodeMajor = readNodeMajorAtRef(repoRoot, ref, gitExec);
  let nativeDepsLockChanged = true;
  const changedProductionBundles = [];
  if (changedFiles.includes("pnpm-lock.yaml") && refLock) {
    const sinceLock = gitExec(["show", `${sinceTag}:pnpm-lock.yaml`], {
      cwd: repoRoot,
      allowFailure: true,
    });
    const sinceNodeMajor = readNodeMajorAtRef(repoRoot, sinceTag, gitExec);
    if (sinceLock) {
      const before = computeProductionInputs(sinceLock, {
        nodeMajor: sinceNodeMajor ?? "26",
      });
      const after = computeProductionInputs(refLock, {
        nodeMajor: refNodeMajor ?? "26",
      });
      nativeDepsLockChanged = before.native.hash !== after.native.hash;
      for (const bundle of ["web", "backend"]) {
        if (before[bundle] !== after[bundle])
          changedProductionBundles.push(bundle);
      }
    }
  }

  const classified = classifyChangedFiles(changedFiles, {
    nativeDepsLockChanged,
    changedProductionBundles,
  });

  const bundlePlan =
    providedBundlePlan ??
    planBundleBuilds(repoRoot, {
      ref,
      prevManifest: ghState.channelManifest,
      ...(refLock ? { lockfileText: refLock } : {}),
      ...(refNodeMajor ? { toolchain: { nodeMajor: refNodeMajor } } : {}),
    });

  // A devDependencies-only package.json edit matches an owned path even
  // when every production fingerprint and inherited artifact is unchanged.
  const appFiles = Object.values(classified.appBundles).flat();
  const manifestsReused =
    appFiles.every((file) => file.endsWith("/package.json")) &&
    bundlePlan.toBuild.length === 0 &&
    Object.keys(BUNDLE_INPUT_SPECS).every((id) =>
      bundlePlan.reused.includes(id),
    );

  let mode = "none";
  if (classified.shellRequired.length > 0) {
    mode = "desktop";
  } else if (appFiles.length > 0 && !manifestsReused) {
    mode = "app";
  }

  // Occupied versions come strictly from released tags, draft releases, and
  // the active channel manifest — never from docs/changelog/releases.json,
  // because Step 1 merges the upcoming release's changelog entry before tagging.
  const occupiedVersions = [
    ...allTags.map((t) => t.version),
    ...(ghState.draftTags ?? []).map((t) => t.version),
    ...(ghState.channelManifest?.appVersion
      ? [ghState.channelManifest.appVersion]
      : []),
  ];

  const nextVersion = proposedVersion
    ? validateProposedVersion(proposedVersion, occupiedVersions)
    : computeNextPatchVersion(occupiedVersions);

  const testBuild = nextVersion.toLowerCase().includes("-v2test");
  const nextTag = testBuild
    ? null
    : mode === "desktop"
      ? `${desktopTagPrefix(repo)}${nextVersion}`
      : mode === "app"
        ? `app-v${nextVersion}`
        : null;

  const minShellVersion =
    !testBuild && mode === "app"
      ? resolveMinShellVersion({
          repo,
          previous: ghState.channelManifest,
          latestTag: latestDesktop?.tag,
        })
      : null;
  const riskyMigrations = inspectDestructiveMigrations(
    classified.migrations,
    ref,
    repoRoot,
    gitExec,
  );

  const warnings = [];
  if ((nextTag || testBuild) && !releaseRemote)
    warnings.push(missingRemoteMessage(repo));
  if (classified.shellAdvisory.length > 0 && mode !== "desktop") {
    warnings.push(
      `Release workflow/script changed (${classified.shellAdvisory.join(", ")}); confirm whether a full Desktop Shell rebuild is needed.`,
    );
  }
  if (!testBuild && mode === "app" && channelStatus === "missing") {
    warnings.push(
      `channel-${channel} does not exist yet on ${repo}; the first app-v* publish will build all 3 baseline bundles (web + backend + node-native-deps).`,
    );
  }
  if (channelStatus === "error") {
    warnings.push(
      `Could not fetch channel-${channel} manifest from ${repo} (${channelError ?? "unknown error"}); channel appVersion, min_shell_version, and bundle reuse checks were skipped.`,
    );
  }
  if (
    !testBuild &&
    mode === "app" &&
    channelStatus === "ready" &&
    ghState.channelManifest?.compat?.minShellVersion &&
    latestDesktop &&
    compareSemver(
      latestDesktop.version,
      ghState.channelManifest.compat.minShellVersion,
    ) > 0
  ) {
    warnings.push(
      `channel-${channel} minShellVersion is ${ghState.channelManifest.compat.minShellVersion}, older than latest desktop shell ${latestDesktop.version}. If these app changes depend on ${latestDesktop.version} shell APIs, dispatch app-release.yml with min_shell_version=${latestDesktop.version}.`,
    );
  }
  if (riskyMigrations.length > 0) {
    warnings.push(
      `Potentially irreversible SQL migration(s) detected (${riskyMigrations.join(", ")}); review and set rollback_safe=false if not backward-compatible.`,
    );
  }
  const hasChangelogEntry = changelogVersions.includes(nextVersion);
  if (!hasChangelogEntry && nextTag) {
    warnings.push(
      `Add version ${nextVersion} to docs/changelog/releases.json and run 'node scripts/ci/changelog.mjs validate --require-version ${nextVersion}' before tagging.`,
    );
  }

  return {
    ref,
    sinceTag,
    repo,
    releaseRemote,
    minShellVersion,
    latestDesktopTag: latestDesktop?.tag ?? null,
    channel,
    githubChecked: Boolean(ghState.checked),
    channelStatus,
    channelError,
    channelManifestVersion: ghState.channelManifest?.appVersion ?? null,
    channelMinShellVersion:
      ghState.channelManifest?.compat?.minShellVersion ?? null,
    hasChangelogEntry,
    changedFileCount: changedFiles.length,
    mode,
    recommendedVersion: nextVersion,
    recommendedTag: nextTag,
    testBuild,
    shellRequiredFiles: classified.shellRequired,
    shellAdvisoryFiles: classified.shellAdvisory,
    changedByBundlePath: {
      web: classified.appBundles.web.length,
      backend: classified.appBundles.backend.length,
      "node-native-deps": classified.appBundles["node-native-deps"].length,
    },
    exactBundlePlan: {
      toBuild: bundlePlan.toBuild,
      reused: bundlePlan.reused,
    },
    migrations: classified.migrations,
    riskyMigrations,
    warnings,
  };
}

export function formatReleasePlan(result) {
  const channelSummary =
    result.channelStatus === "ready"
      ? `appVersion=${result.channelManifestVersion}, minShellVersion=${result.channelMinShellVersion}`
      : result.channelStatus === "missing"
        ? "not initialized yet (HTTP 404)"
        : result.channelStatus === "error"
          ? `unavailable (${result.channelError ?? "fetch failed"})`
          : "skipped (--offline)";

  const lines = [
    `=== Linger Release Plan (${result.sinceTag}..${result.ref}) ===`,
    `Mode:                ${result.mode === "desktop" ? `FULL DESKTOP SHELL (${desktopTagPrefix(result.repo)}*)` : result.mode === "app" ? "2+1 INCREMENTAL APP BUNDLE (app-v*)" : "NO RUNTIME RELEASE NEEDED"}`,
    `Recommended Version: ${result.recommendedVersion}${result.recommendedTag ? `  (tag: ${result.recommendedTag})` : ""}`,
    `Release repository:  ${result.repo}`,
    `Verified remote:     ${result.releaseRemote ?? "(none)"}`,
    ...(result.minShellVersion
      ? [`Minimum Shell:       ${result.minShellVersion}`]
      : []),
    `Latest Desktop Tag:  ${result.latestDesktopTag ?? "(unknown)"}`,
    `Channel (${result.channel}):    ${channelSummary}`,
    `Changed Files:       ${result.changedFileCount} total (shell=${result.shellRequiredFiles.length}, web=${result.changedByBundlePath.web}, backend=${result.changedByBundlePath.backend}, nativeDeps=${result.changedByBundlePath["node-native-deps"]})`,
    `2+1 Plan toBuild:    ${result.exactBundlePlan.toBuild.join(", ") || "none"} (reused: ${result.exactBundlePlan.reused.join(", ") || "none"})`,
  ];

  if (result.shellRequiredFiles.length > 0) {
    lines.push("", "Files requiring a full Desktop Shell installer:");
    for (const f of result.shellRequiredFiles.slice(0, 20)) {
      lines.push(`  - ${f}`);
    }
    if (result.shellRequiredFiles.length > 20) {
      lines.push(`  ... and ${result.shellRequiredFiles.length - 20} more`);
    }
  }

  if (result.warnings.length > 0) {
    lines.push("", "Warnings / Pre-flight checks:");
    for (const w of result.warnings) lines.push(`  ! ${w}`);
  }

  if (result.testBuild && result.releaseRemote) {
    lines.push(
      "",
      "Private QA test pack only (no release or tag):",
      `  gh workflow run desktop-release.yml --repo ${result.repo} --ref main -f version=${result.recommendedVersion} -f publish=false`,
    );
  } else if (result.recommendedTag && result.releaseRemote) {
    const desktop = result.mode === "desktop";
    const remote = result.releaseRemote;
    const tag = result.recommendedTag;
    lines.push(
      "",
      `Next commands (${desktop ? "Full Desktop Shell" : "2+1 Incremental App Bundle"}):`,
      `  1. Add "${result.recommendedVersion}" to docs/changelog/releases.json and merge to ${result.repo} main`,
      `     node scripts/ci/changelog.mjs validate --require-version ${result.recommendedVersion}`,
      `  2. git fetch --no-tags ${remote} refs/heads/main && git tag ${tag} FETCH_HEAD && git push ${remote} refs/tags/${tag}`,
      desktop
        ? `  3. Check ${result.repo} for the release and verify the installers.`
        : `     (Or override inputs with 'gh workflow run app-release.yml --repo ${result.repo} --ref main -f version=${result.recommendedVersion} -f publish=false' for a dry run.)`,
    );
  }

  return `${lines.join("\n")}\n`;
}

function usageText() {
  return [
    "Usage: node .agents/skills/linger-release/scripts/check-release-plan.mjs [options]",
    "",
    "Options:",
    "  --since <tag>                    Baseline release tag (default: latest stable Desktop Shell/App Bundle)",
    "  --ref <git-ref>                  Target git ref to evaluate (default: HEAD)",
    "  --channel <stable|beta|canary>   Update channel to inspect (default: stable)",
    "  --version <X.Y.Z>                Validate a proposed release version against released versions",
    "  --repo <owner/name>              GitHub release repository (default: oldwinter/linger)",
    "  --offline                        Skip gh queries; inspect local git tags and changelog only",
    "  --json                           Print machine-readable JSON output",
    "  -h, --help                       Show this help text",
    "",
  ].join("\n");
}

function runCli(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(usageText());
    return;
  }
  const result = evaluateReleasePlan({
    ref: opts.ref,
    since: opts.since,
    channel: opts.channel,
    offline: opts.offline,
    repo: opts.repo,
    version: opts.version,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(formatReleasePlan(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `check-release-plan: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
