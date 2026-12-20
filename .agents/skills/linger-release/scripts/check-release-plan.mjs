#!/usr/bin/env node
// Deterministic Linger release mode & version checker.
// Classifies changes since the latest release tag into:
//   - "desktop" (shell changed -> unified vX.Y.Z / desktop-vX.Y.Z with minShellVersion=X.Y.Z)
//   - "app"     (2+1 incremental-compatible -> unified vX.Y.Z / desktop-vX.Y.Z on stable
//                inheriting minShellVersion, or prerelease app-vX.Y.Z on beta/canary)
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
import {
  SHELL_ADVISORY_PATHS as BASE_SHELL_ADVISORY_PATHS,
  SHELL_REQUIRED_EXACT,
  SHELL_REQUIRED_EXCEPTIONS,
  SHELL_REQUIRED_PREFIXES,
  classifyChangedFiles as baseClassifyChangedFiles,
  defaultGitExec,
  hasNativeDepsLockChanged,
  inspectDistributionDiffs,
  isTestOrDoc as baseIsTestOrDoc,
  matchesBundleSpec,
  readNodeMajorAtRef,
  resolveUnifiedMinShellFromGit,
  resolveUnifiedMinShellVersion,
} from "../../../../scripts/ci/release-classification.mjs";

export const SHELL_ADVISORY_PATHS = new Set([
  ...BASE_SHELL_ADVISORY_PATHS,
  ".github/workflows/release.yml",
]);

export {
  SHELL_REQUIRED_EXACT,
  SHELL_REQUIRED_EXCEPTIONS,
  SHELL_REQUIRED_PREFIXES,
  matchesBundleSpec,
  parseReleaseTag,
  resolveUnifiedMinShellFromGit,
  resolveUnifiedMinShellVersion,
};

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const DEFAULT_RELEASE_REPO = process.env.RELEASE_REPO || "oldwinter/linger";
const VALID_CHANNELS = new Set(["stable", "beta", "canary"]);

const DESTRUCTIVE_SQL_RE =
  /\b(?:DROP\s+TABLE|DROP\s+COLUMN|ALTER\s+TABLE\s+\S+\s+DROP|ALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE|ALTER\s+TYPE|TRUNCATE\s+TABLE)\b/i;

const TEAR_TEST_RE = /\.tear\.[cm]?[jt]sx?$/;

function parseReleaseTagForPlan(tag, repo) {
  return (
    parseReleaseTag(tag, repo) ??
    (typeof tag === "string" && tag.startsWith("desktop-v")
      ? parseReleaseTag(tag, "simplexai-labs/linger")
      : null)
  );
}

export function isTestOrDoc(filePath) {
  return baseIsTestOrDoc(filePath) || TEAR_TEST_RE.test(filePath);
}

export function classifyChangedFiles(
  files,
  {
    nativeDepsLockChanged = true,
    changedProductionBundles = [],
    distributionDiffs = null,
  } = {},
) {
  const result = baseClassifyChangedFiles(files, {
    nativeDepsLockChanged,
    distributionDiffs,
  });
  const other = [];
  for (const file of result.other) {
    if (SHELL_ADVISORY_PATHS.has(file)) {
      result.shellAdvisory.push(file);
      continue;
    }
    if (file === "pnpm-lock.yaml" && changedProductionBundles.length > 0) {
      let matched = false;
      for (const bundleId of changedProductionBundles) {
        if (
          result.appBundles[bundleId] &&
          !result.appBundles[bundleId].includes(file)
        ) {
          result.appBundles[bundleId].push(file);
          matched = true;
        }
      }
      if (matched) continue;
    }
    other.push(file);
  }
  const stripTear = (list) => {
    const kept = [];
    for (const file of list) {
      if (TEAR_TEST_RE.test(file)) {
        other.push(file);
      } else {
        kept.push(file);
      }
    }
    return kept;
  };
  result.shellRequired = stripTear(result.shellRequired);
  for (const bundleId of Object.keys(result.appBundles)) {
    result.appBundles[bundleId] = stripTear(result.appBundles[bundleId]);
  }
  if (files.includes("pnpm-lock.yaml") && changedProductionBundles.length > 0) {
    for (const bundleId of changedProductionBundles) {
      if (
        result.appBundles[bundleId] &&
        !result.appBundles[bundleId].includes("pnpm-lock.yaml")
      ) {
        result.appBundles[bundleId].push("pnpm-lock.yaml");
      }
    }
  }
  result.other = other;
  return result;
}

function resolveRepoUnifiedMinShellFromGit({
  repo,
  repoRoot = REPO_ROOT,
  ref = "HEAD",
  releaseVersion,
  inputMinShell = "auto",
  prevManifest = null,
  gitExec = defaultGitExec,
}) {
  const normalizedInput =
    typeof inputMinShell === "string" ? inputMinShell.trim() : "";
  const prevMin = prevManifest?.compat?.minShellVersion?.trim();
  if (!prevMin || (normalizedInput && normalizedInput !== "auto")) {
    return resolveUnifiedMinShellVersion({
      inputMinShell: normalizedInput || "auto",
      releaseVersion,
      prevManifest,
    });
  }

  const candidateTags = [
    `${desktopTagPrefix(repo)}${prevMin}`,
    `desktop-v${prevMin}`,
  ].filter((tag, index, tags) => tags.indexOf(tag) === index);
  const prevMinTag =
    candidateTags.find((tag) =>
      gitExec(["rev-parse", "--verify", `${tag}^{commit}`], {
        cwd: repoRoot,
        allowFailure: true,
      }),
    ) ?? candidateTags[0];
  const resolvedTag = gitExec(
    ["rev-parse", "--verify", `${prevMinTag}^{commit}`],
    { cwd: repoRoot, allowFailure: true },
  );
  if (!resolvedTag) {
    return resolveUnifiedMinShellVersion({
      inputMinShell: normalizedInput || "auto",
      releaseVersion,
      prevManifest,
      prevMinTagFound: false,
    });
  }

  const diffOut = gitExec(
    ["diff", "--name-only", "--no-renames", `${prevMinTag}..${ref}`],
    { cwd: repoRoot },
  );
  const changedFilesSincePrevMin = diffOut
    ? diffOut.split("\n").filter(Boolean)
    : [];

  const nativeDepsLockChanged = hasNativeDepsLockChanged(
    repoRoot,
    prevMinTag,
    ref,
    changedFilesSincePrevMin,
    gitExec,
  );
  const distributionDiffs = inspectDistributionDiffs(
    repoRoot,
    prevMinTag,
    ref,
    changedFilesSincePrevMin,
    gitExec,
  );

  return resolveUnifiedMinShellVersion({
    inputMinShell: normalizedInput || "auto",
    releaseVersion,
    prevManifest,
    changedFilesSincePrevMin,
    prevMinTagFound: true,
    nativeDepsLockChanged,
    distributionDiffs,
  });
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
  const out = gitExec(
    ["tag", "-l", `${desktopTagPrefix(repo)}*`, "desktop-v*", "app-v*"],
    {
      cwd,
      allowFailure: true,
    },
  );
  return out
    .split("\n")
    .map((t) => parseReleaseTagForPlan(t.trim(), repo))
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
  const channelSource =
    channel === "stable" ? "releases/latest" : `channel-${channel}`;
  if (offline) {
    return {
      checked: false,
      latestDesktopTag: null,
      channelStatus: "skipped",
      channelSource,
      channelError: null,
      channelManifest: null,
      remoteTags: [],
      draftTags: [],
    };
  }
  // A successful empty list is different from a failed GitHub query.
  let releases;
  try {
    releases = listReleases(repo);
  } catch (error) {
    return {
      checked: false,
      latestDesktopTag: null,
      channelStatus: "skipped",
      channelSource,
      channelError: extractExecErrorMessage(error),
      channelManifest: null,
      remoteTags: [],
      draftTags: [],
    };
  }
  if (releases.length === 0) {
    return {
      checked: true,
      latestDesktopTag: null,
      channelStatus: "missing",
      channelSource,
      channelError: null,
      channelManifest: null,
      remoteTags: [],
      draftTags: [],
    };
  }
  let latestDesktopTag = latestShellTag(repo, releases);
  let channelManifest = null;
  let channelStatus;
  let channelError = null;
  const remoteTags = [];
  const draftTags = [];
  for (const release of releases) {
    const parsed = parseReleaseTagForPlan(release.tagName, repo);
    if (parsed) (release.isDraft ? draftTags : remoteTags).push(parsed);
  }

  let downloadTag = `channel-${channel}`;
  if (channel === "stable") {
    try {
      const latestRaw = execFileSync(
        "gh",
        ["api", "--include", `repos/${repo}/releases/latest`],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const bodyIndex = latestRaw.search(/\r?\n\r?\n/);
      const latest = JSON.parse(
        bodyIndex >= 0 ? latestRaw.slice(bodyIndex).trim() : latestRaw,
      );
      const assetNames = new Set((latest.assets ?? []).map((a) => a?.name));
      if (!assetNames.has("app-manifest.json")) {
        return {
          checked: true,
          latestDesktopTag: latest.tag_name ?? latestDesktopTag,
          channelStatus: "missing",
          channelSource,
          channelError: null,
          channelManifest: null,
          remoteTags,
          draftTags,
        };
      }
      downloadTag = latest.tag_name;
      const parsedLatest = parseReleaseTagForPlan(latest.tag_name, repo);
      if (parsedLatest?.kind === "desktop" && !parsedLatest.prerelease) {
        latestDesktopTag = latest.tag_name;
      }
    } catch (error) {
      if (isHttp404Error(error)) {
        return {
          checked: true,
          latestDesktopTag,
          channelStatus: "missing",
          channelSource,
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
        channelSource,
        channelError: extractExecErrorMessage(error),
        channelManifest: null,
        remoteTags,
        draftTags,
      };
    }
  } else {
    // Distinguish uninitialized prerelease channel (HTTP 404) from transient
    // network, rate-limit, auth, or missing-asset failures.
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
          channelSource,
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
        channelSource,
        channelError: extractExecErrorMessage(error),
        channelManifest: null,
        remoteTags,
        draftTags,
      };
    }
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-release-check-"));
  try {
    execFileSync(
      "gh",
      [
        "release",
        "download",
        downloadTag,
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
      channelError = `${downloadTag} release is missing app-manifest.json`;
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
    channelSource,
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
  const channelSource =
    ghState.channelSource ??
    (channel === "stable" ? "releases/latest" : `channel-${channel}`);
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
      parseReleaseTagForPlan(ghState.latestDesktopTag, repo)) ||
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

  const distributionDiffs = inspectDistributionDiffs(
    repoRoot,
    sinceTag,
    ref,
    changedFiles,
    gitExec,
  );

  const classified = classifyChangedFiles(changedFiles, {
    nativeDepsLockChanged,
    changedProductionBundles,
    distributionDiffs,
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

  const baseNextVersion = proposedVersion
    ? validateProposedVersion(proposedVersion, occupiedVersions)
    : computeNextPatchVersion(occupiedVersions);

  // Stable releases ALWAYS ship as one unified Latest Release containing both
  // full installers and 2+1 incremental bundles (`v<version>` on oldwinter/linger,
  // `desktop-v<version>` on simplexai-labs/linger). Standalone `app-v*` releases
  // are restricted to prerelease channels.
  const testBuild = baseNextVersion.toLowerCase().includes("-v2test");
  const delivery =
    mode === "none"
      ? "none"
      : channel === "stable" || mode === "desktop"
        ? "unified-desktop-release"
        : "prerelease-app-bundle";

  const nextVersion =
    !testBuild &&
    delivery === "prerelease-app-bundle" &&
    !baseNextVersion.includes("-")
      ? `${baseNextVersion}-${channel}.1`
      : baseNextVersion;

  const nextTag = testBuild
    ? null
    : delivery === "unified-desktop-release"
      ? `${desktopTagPrefix(repo)}${nextVersion}`
      : delivery === "prerelease-app-bundle"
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

  // Use the exact same `<prefix><prevMinShell>..ref` resolution logic as CI
  // (`desktop-release.yml`) whenever we have a verified channel manifest or
  // know the channel is uninitialized, so pre-flight and CI never disagree.
  let minShellResolution = null;
  if (!testBuild && delivery === "unified-desktop-release") {
    if (mode === "desktop") {
      minShellResolution = {
        minShellVersion: nextVersion,
        reason: "shell-changed",
        shellRequiredFiles: classified.shellRequired,
      };
    } else if (channelStatus === "ready") {
      minShellResolution = resolveRepoUnifiedMinShellFromGit({
        repo,
        repoRoot,
        ref,
        releaseVersion: nextVersion,
        inputMinShell: "auto",
        prevManifest: ghState.channelManifest,
        gitExec,
      });
    } else if (channelStatus === "missing") {
      minShellResolution = {
        minShellVersion: nextVersion,
        reason: "initial-baseline",
        shellRequiredFiles: [],
      };
    }
  } else if (!testBuild && delivery === "prerelease-app-bundle") {
    minShellResolution =
      channelStatus === "ready" &&
      ghState.channelManifest?.compat?.minShellVersion
        ? {
            minShellVersion: ghState.channelManifest.compat.minShellVersion,
            reason: "inherited",
            shellRequiredFiles: [],
          }
        : latestDesktop
          ? {
              minShellVersion: latestDesktop.version,
              reason: "latest-desktop",
              shellRequiredFiles: [],
            }
          : null;
  }

  const recommendedMinShellVersion =
    minShellResolution?.minShellVersion ?? null;
  const effectiveShellRequiredFiles =
    classified.shellRequired.length > 0
      ? classified.shellRequired
      : (minShellResolution?.shellRequiredFiles ?? []);
  const shellUpgradeRequired =
    mode === "desktop" ||
    (delivery === "unified-desktop-release" &&
      recommendedMinShellVersion === nextVersion);
  const riskyMigrations = inspectDestructiveMigrations(
    classified.migrations,
    ref,
    repoRoot,
    gitExec,
  );

  const warnings = [];
  if ((nextTag || testBuild) && !releaseRemote)
    warnings.push(missingRemoteMessage(repo));
  if (classified.shellAdvisory.length > 0 && !shellUpgradeRequired) {
    warnings.push(
      `Release workflow/script changed (${classified.shellAdvisory.join(", ")}); confirm whether min_shell_version should bump to ${nextVersion}.`,
    );
  }
  if (!testBuild && mode === "app" && channelStatus === "missing") {
    if (delivery === "unified-desktop-release") {
      warnings.push(
        `Latest release on ${repo} does not carry app-manifest.json yet; the first unified ${desktopTagPrefix(repo)}* publish will build all 3 baseline 2+1 bundles (web + backend + node-native-deps) with minShellVersion=${nextVersion}.`,
      );
    } else {
      warnings.push(
        `channel-${channel} does not exist yet on ${repo}; the first app-v* publish will build all 3 baseline bundles (web + backend + node-native-deps).`,
      );
    }
  }
  if (channelStatus === "error") {
    warnings.push(
      `Could not fetch ${channelSource} manifest from ${repo} (${channelError ?? "unknown error"}); channel appVersion, min_shell_version, and bundle reuse checks were skipped.`,
    );
  }
  if (
    delivery === "unified-desktop-release" &&
    mode === "app" &&
    minShellResolution?.reason === "shell-changed"
  ) {
    warnings.push(
      `Shell files changed since desktop-v${ghState.channelManifest?.compat?.minShellVersion} (${effectiveShellRequiredFiles.slice(0, 3).join(", ")}${effectiveShellRequiredFiles.length > 3 ? ", ..." : ""}); CI auto mode will bump minShellVersion to ${nextVersion} (full shell upgrade).`,
    );
  }
  if (
    !testBuild &&
    mode === "app" &&
    channelStatus === "ready" &&
    !shellUpgradeRequired &&
    ghState.channelManifest?.compat?.minShellVersion &&
    latestDesktop &&
    compareSemver(
      latestDesktop.version,
      ghState.channelManifest.compat.minShellVersion,
    ) > 0
  ) {
    const workflowName =
      delivery === "unified-desktop-release"
        ? "desktop-release.yml"
        : "app-release.yml";
    warnings.push(
      `${channelSource} minShellVersion is ${ghState.channelManifest.compat.minShellVersion}, older than latest desktop shell ${latestDesktop.version}. If these app changes depend on ${latestDesktop.version} shell APIs, dispatch ${workflowName} with min_shell_version=${latestDesktop.version}.`,
    );
  }
  if (riskyMigrations.length > 0) {
    const workflowName =
      delivery === "unified-desktop-release"
        ? "desktop-release.yml"
        : "app-release.yml";
    warnings.push(
      `Potentially irreversible SQL migration(s) detected (${riskyMigrations.join(", ")}); review and dispatch ${workflowName} with rollback_safe=false if not backward-compatible.`,
    );
  }
  const hasChangelogEntry = changelogVersions.includes(nextVersion);
  if (
    !hasChangelogEntry &&
    nextTag &&
    delivery === "unified-desktop-release" &&
    !nextVersion.includes("-")
  ) {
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
    channelSource,
    githubChecked: Boolean(ghState.checked),
    channelStatus,
    channelError,
    channelManifestVersion: ghState.channelManifest?.appVersion ?? null,
    channelMinShellVersion:
      ghState.channelManifest?.compat?.minShellVersion ?? null,
    hasChangelogEntry,
    changedFileCount: changedFiles.length,
    mode,
    delivery,
    shellUpgradeRequired,
    recommendedMinShellVersion,
    recommendedMinShellReason: minShellResolution?.reason ?? null,
    recommendedVersion: nextVersion,
    recommendedTag: nextTag,
    testBuild,
    shellRequiredFiles: effectiveShellRequiredFiles,
    shellAdvisoryFiles: classified.shellAdvisory,
    changedByBundlePath: {
      web: classified.appBundles.web.length,
      backend: classified.appBundles.backend.length,
      "node-native-deps": classified.appBundles["node-native-deps"].length,
      localmodels: classified.appBundles.localmodels.length,
      "localmodels-python": classified.appBundles["localmodels-python"].length,
    },
    exactBundlePlan: {
      toBuild: bundlePlan.toBuild,
      external: bundlePlan.external ?? [],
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
        ? "not initialized yet (no app-manifest.json)"
        : result.channelStatus === "error"
          ? `unavailable (${result.channelError ?? "fetch failed"})`
          : "skipped (--offline)";

  const prefix = desktopTagPrefix(result.repo);
  const modeLabel =
    result.mode === "none"
      ? "NO RUNTIME RELEASE NEEDED (docs/tests/CI only)"
      : result.delivery === "prerelease-app-bundle"
        ? "PRERELEASE 2+1 APP BUNDLE (app-v*)"
        : result.shellUpgradeRequired
          ? `UNIFIED RELEASE - FULL DESKTOP SHELL UPGRADE (${prefix}*)`
          : `UNIFIED RELEASE - 2+1 INCREMENTAL FOR EXISTING CLIENTS (${prefix}*)`;

  const lines = [
    `=== Linger Release Plan (${result.sinceTag}..${result.ref}) ===`,
    `Mode:                ${modeLabel}`,
    `Recommended Version: ${result.recommendedVersion}${result.recommendedTag ? `  (tag: ${result.recommendedTag})` : ""}`,
    `Release repository:  ${result.repo}`,
    `Verified remote:     ${result.releaseRemote ?? "(none)"}`,
    ...(result.recommendedMinShellVersion
      ? [
          `Min Shell Version:   ${result.recommendedMinShellVersion}${result.shellUpgradeRequired ? " (shell upgrade required)" : " (compatible clients take 2+1 hot-update)"}`,
        ]
      : result.minShellVersion
        ? [`Minimum Shell:       ${result.minShellVersion}`]
        : []),
    `Latest Desktop Tag:  ${result.latestDesktopTag ?? "(unknown)"}`,
    `Channel (${result.channel}):    ${channelSummary} [${result.channelSource ?? "releases/latest"}]`,
    `Changed Files:       ${result.changedFileCount} total (shell=${result.shellRequiredFiles.length}, web=${result.changedByBundlePath.web}, backend=${result.changedByBundlePath.backend}, nativeDeps=${result.changedByBundlePath["node-native-deps"]})`,
    `2+1 Plan toBuild:    ${result.exactBundlePlan.toBuild.join(", ") || "none"} (reused: ${result.exactBundlePlan.reused.join(", ") || "none"})`,
  ];

  if (result.shellRequiredFiles.length > 0) {
    lines.push(
      "",
      "Files requiring Desktop Shell upgrade (bumps minShellVersion):",
    );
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

  if (result.testBuild) {
    if (result.releaseRemote) {
      lines.push(
        "",
        "Private QA test pack only (no release or tag):",
        `  gh workflow run desktop-release.yml --repo ${result.repo} --ref main -f version=${result.recommendedVersion} -f publish=false`,
      );
    }
  } else if (
    result.delivery === "unified-desktop-release" &&
    result.releaseRemote
  ) {
    const remote = result.releaseRemote;
    const tag = result.recommendedTag;
    lines.push(
      "",
      "Next commands (Unified Desktop + 2+1 Release):",
      `  1. Add "${result.recommendedVersion}" to docs/changelog/releases.json and merge to ${result.repo} main`,
      `     node scripts/ci/changelog.mjs validate --require-version ${result.recommendedVersion}`,
      `  2. git fetch --no-tags ${remote} refs/heads/main && git tag ${tag} FETCH_HEAD && git push ${remote} refs/tags/${tag}`,
      `     (Or use 'gh workflow run desktop-release.yml --repo ${result.repo} --ref main -f version=${result.recommendedVersion} -f publish=true' if overriding min_shell_version / rollback_safe / rollout_percent / urgent.)`,
      `  3. After Draft Release passes 3-OS smoke & upgrade verification:`,
      `     scripts/ci/desktop-release.sh publish ${tag}`,
      `     (During legacy 0.2.4 cutover, append --sync-channel-stable to refresh the temporary channel-stable pointer.)`,
    );
  } else if (
    result.delivery === "prerelease-app-bundle" &&
    result.releaseRemote
  ) {
    lines.push(
      "",
      `Next commands (Prerelease 2+1 App Bundle on ${result.channel}):`,
      `  gh workflow run app-release.yml --repo ${result.repo} --ref main \\`,
      `    -f version=${result.recommendedVersion} \\`,
      `    -f channel=${result.channel} \\`,
      `    -f publish=true`,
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
