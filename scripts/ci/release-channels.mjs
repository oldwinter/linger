#!/usr/bin/env node
/**
 * Deterministic Desktop release channel selector and GitHub Releases promoter.
 *
 * Promotes verified full-installer `vX.Y.Z` releases onto floating prerelease
 * channel pointers (`desktop-channel-daily`, `desktop-channel-stable`):
 *   - `daily`: once per day at 20:00 UTC (04:00 CST), picks the newest complete
 *     release published by the cut whose CI run is green (or not failed).
 *   - `stable`: once per week at Monday 00:00 UTC, picks the newest complete
 *     release that has soaked for at least 3 days (published <= Monday - 72h).
 *   - `urgent`: any complete release marked with `**Urgent release:**` in its
 *     release notes (or explicitly promoted with `--urgent`) promotes immediately
 *     to both channels without waiting for the next cut or soak window.
 *
 * The promoter never needs the Ed25519 signing private key: it copies the
 * already-signed `manifest.json` + `manifest.json.sig` verbatim from the
 * promoted `vX.Y.Z` release after verifying them against the built-in public
 * key in `apps/desktop/src/main/update-manifest.ts`.
 */

import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DAY_MS = 86_400_000;
export const STABLE_SOAK_DAYS = 3;
export const STABLE_SOAK_MS = STABLE_SOAK_DAYS * DAY_MS;
export const DAILY_CUT_HOUR_UTC = 20;
export const CHANNEL_TAG_PREFIX = "desktop-channel-";
export const PROMOTED_CHANNELS = /** @type {const} */ (["daily", "stable"]);

const STABLE_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const ANY_SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const URGENT_LINE_RE = /^[ \t]*(?:>[ \t]*)?\*\*urgent release:\*\*/im;
const CI_FAILED_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
]);

/**
 * Strip a leading `v` prefix when present.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeVersion(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^v/, "");
}

/**
 * True for non-prerelease `X.Y.Z` versions eligible for daily/stable channels.
 * @param {string} version
 * @returns {boolean}
 */
export function isStableVersion(version) {
  return STABLE_SEMVER_RE.test(normalizeVersion(version));
}

/**
 * True when release notes declare an urgent release (`**Urgent release:** ...`).
 * @param {string | null | undefined} notes
 * @returns {boolean}
 */
export function isUrgentRelease(notes) {
  return URGENT_LINE_RE.test(notes ?? "");
}

/**
 * Required release assets for a complete cross-platform LingerX desktop release.
 * @param {string} version
 * @returns {readonly string[]}
 */
export function requiredAssetsForVersion(version) {
  const v = normalizeVersion(version);
  return [
    "manifest.json",
    "manifest.json.sig",
    "SHA256SUMS.txt",
    `LingerX-${v}-macos-arm64.app.tar.gz`,
    `LingerX-${v}-windows-x64-setup.exe`,
    `LingerX-${v}-linux-x64.tar.gz`,
  ];
}

/**
 * True when a release contains all required desktop update assets.
 * @param {string} version
 * @param {readonly string[]} assetNames
 * @returns {boolean}
 */
export function hasRequiredAssets(version, assetNames) {
  const present = new Set(assetNames ?? []);
  return requiredAssetsForVersion(version).every((name) => present.has(name));
}

/**
 * Compare two numeric version segments cleanly using BigInt.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareNumericSegments(a, b) {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }
  return Number(a) - Number(b);
}

/**
 * SemVer precedence comparison matching `apps/desktop/src/main/update-manifest.ts`.
 * Positive when `a > b`, negative when `a < b`, 0 when equal.
 * @param {string} rawA
 * @param {string} rawB
 * @returns {number}
 */
export function compareVersions(rawA, rawB) {
  const a = normalizeVersion(rawA);
  const b = normalizeVersion(rawB);
  const split = (v) => {
    const dash = v.indexOf("-");
    return dash < 0 ? [v, undefined] : [v.slice(0, dash), v.slice(dash + 1)];
  };
  const [coreA, preA] = split(a);
  const [coreB, preB] = split(b);
  const pa = coreA.split(".");
  const pb = coreB.split(".");
  for (let i = 0; i < 3; i += 1) {
    const diff = compareNumericSegments(pa[i] ?? "0", pb[i] ?? "0");
    if (diff !== 0) return diff;
  }
  if (preA === undefined || preB === undefined) {
    return preA === preB ? 0 : preA === undefined ? 1 : -1;
  }
  const ia = preA.split(".");
  const ib = preB.split(".");
  for (let i = 0; i < Math.max(ia.length, ib.length); i += 1) {
    const x = ia[i];
    const y = ib[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return compareNumericSegments(x, y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Most recent `DAILY_CUT_HOUR_UTC:00:00.000Z` at or before `nowMs`.
 * @param {number} nowMs
 * @returns {number}
 */
export function dayCut(nowMs) {
  const d = new Date(nowMs);
  const cut = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    DAILY_CUT_HOUR_UTC,
  );
  return cut > nowMs ? cut - DAY_MS : cut;
}

/**
 * Most recent Monday `00:00:00.000Z` at or before `nowMs`.
 * @param {number} nowMs
 * @returns {number}
 */
export function weekStart(nowMs) {
  const d = new Date(nowMs);
  const dayStart = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
  );
  const daysSinceMonday = (d.getUTCDay() + 6) % 7;
  return dayStart - daysSinceMonday * DAY_MS;
}

/**
 * Checks whether a commit SHA's CI conclusion permits scheduled channel promotion.
 * Known failing CI conclusions block promotion; a green run or an absent CI
 * record (for commits verified via PR checks and release smoke tests) passes.
 * @param {string | undefined} commitSha
 * @param {ReadonlyMap<string, string> | Record<string, string> | undefined} ciStatusBySha
 * @returns {boolean}
 */
export function isCommitCiEligible(commitSha, ciStatusBySha) {
  if (!commitSha || !ciStatusBySha) return true;
  const conclusion =
    ciStatusBySha instanceof Map
      ? ciStatusBySha.get(commitSha)
      : ciStatusBySha[commitSha];
  if (!conclusion) return true;
  return !CI_FAILED_CONCLUSIONS.has(String(conclusion).toLowerCase());
}

/**
 * Filter release candidates down to complete, published, non-prerelease builds.
 * @param {readonly ReleaseCandidate[]} candidates
 * @param {number} nowMs
 */
function eligibleCompleteReleases(candidates, nowMs) {
  return candidates.filter((release) => {
    if (!release || release.draft || release.prerelease) return false;
    const version = normalizeVersion(release.version || release.tagName);
    if (!isStableVersion(version)) return false;
    const publishedMs = Date.parse(release.publishedAt);
    if (!Number.isFinite(publishedMs) || publishedMs > nowMs) return false;
    return hasRequiredAssets(version, release.assets);
  });
}

/**
 * Pick the target release for the `daily` channel.
 * @param {readonly ReleaseCandidate[]} candidates
 * @param {ChannelSelectOptions} options
 * @returns {ChannelSelection}
 */
export function selectDailyRelease(
  candidates,
  { nowMs, previousVersion, ciStatusBySha } = {},
) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cut = dayCut(now);
  const complete = eligibleCompleteReleases(candidates, now);

  let regularPick = null;
  let urgentPick = null;
  for (const rel of complete) {
    const version = normalizeVersion(rel.version || rel.tagName);
    const publishedMs = Date.parse(rel.publishedAt);
    const urgent = rel.urgent === true || isUrgentRelease(rel.notes);
    if (
      publishedMs <= cut &&
      isCommitCiEligible(rel.commitSha, ciStatusBySha)
    ) {
      if (!regularPick || compareVersions(version, regularPick.version) > 0) {
        regularPick = { ...rel, version, urgent };
      }
    }
    if (urgent) {
      if (!urgentPick || compareVersions(version, urgentPick.version) > 0) {
        urgentPick = { ...rel, version, urgent: true };
      }
    }
  }

  let chosen = regularPick;
  let reason = "daily-cut";
  if (
    urgentPick &&
    (!chosen || compareVersions(urgentPick.version, chosen.version) > 0)
  ) {
    chosen = urgentPick;
    reason = "urgent";
  }

  if (!chosen) {
    return previousVersion
      ? {
          channel: "daily",
          action: "keep",
          version: normalizeVersion(previousVersion),
          reason: "no-new-eligible-release",
          cutAt: new Date(cut).toISOString(),
        }
      : {
          channel: "daily",
          action: "none",
          reason: "no-eligible-release",
          cutAt: new Date(cut).toISOString(),
        };
  }

  if (
    previousVersion &&
    compareVersions(chosen.version, previousVersion) <= 0
  ) {
    return {
      channel: "daily",
      action: "keep",
      version: normalizeVersion(previousVersion),
      reason: "already-current",
      cutAt: new Date(cut).toISOString(),
    };
  }

  return {
    channel: "daily",
    action: "promote",
    version: chosen.version,
    tag: chosen.tagName || `v${chosen.version}`,
    publishedAt: chosen.publishedAt,
    urgent: reason === "urgent",
    reason,
    cutAt: new Date(cut).toISOString(),
  };
}

/**
 * Pick the target release for the `stable` channel.
 * @param {readonly ReleaseCandidate[]} candidates
 * @param {ChannelSelectOptions} options
 * @returns {ChannelSelection}
 */
export function selectStableRelease(
  candidates,
  { nowMs, previousVersion, ciStatusBySha } = {},
) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const weekCut = weekStart(now);
  const soakCut = weekCut - STABLE_SOAK_MS;
  const complete = eligibleCompleteReleases(candidates, now);

  let weeklyPick = null;
  let urgentPick = null;
  for (const rel of complete) {
    const version = normalizeVersion(rel.version || rel.tagName);
    const publishedMs = Date.parse(rel.publishedAt);
    const urgent = rel.urgent === true || isUrgentRelease(rel.notes);
    if (
      publishedMs <= soakCut &&
      isCommitCiEligible(rel.commitSha, ciStatusBySha)
    ) {
      if (!weeklyPick || compareVersions(version, weeklyPick.version) > 0) {
        weeklyPick = { ...rel, version, urgent };
      }
    }
    if (urgent) {
      if (!urgentPick || compareVersions(version, urgentPick.version) > 0) {
        urgentPick = { ...rel, version, urgent: true };
      }
    }
  }

  let chosen = weeklyPick;
  let reason = "weekly-soak";
  if (
    urgentPick &&
    (!chosen || compareVersions(urgentPick.version, chosen.version) > 0)
  ) {
    chosen = urgentPick;
    reason = "urgent";
  }

  if (!chosen) {
    return previousVersion
      ? {
          channel: "stable",
          action: "keep",
          version: normalizeVersion(previousVersion),
          reason: "no-new-eligible-release",
          cutAt: new Date(soakCut).toISOString(),
        }
      : {
          channel: "stable",
          action: "none",
          reason: "no-soaked-release",
          cutAt: new Date(soakCut).toISOString(),
        };
  }

  if (
    previousVersion &&
    compareVersions(chosen.version, previousVersion) <= 0
  ) {
    return {
      channel: "stable",
      action: "keep",
      version: normalizeVersion(previousVersion),
      reason: "already-current",
      cutAt: new Date(soakCut).toISOString(),
    };
  }

  return {
    channel: "stable",
    action: "promote",
    version: chosen.version,
    tag: chosen.tagName || `v${chosen.version}`,
    publishedAt: chosen.publishedAt,
    urgent: reason === "urgent",
    reason,
    cutAt: new Date(soakCut).toISOString(),
  };
}

/**
 * Extract the built-in Ed25519 public key from `apps/desktop/src/main/update-manifest.ts`.
 * @param {string} repoRoot
 * @returns {string}
 */
export function readBuiltInUpdatePublicKey(repoRoot) {
  const sourcePath = path.join(
    repoRoot,
    "apps/desktop/src/main/update-manifest.ts",
  );
  const source = readFileSync(sourcePath, "utf8");
  const match =
    /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(source);
  if (!match) {
    throw new Error(`Could not find UPDATE_PUBLIC_KEY in ${sourcePath}`);
  }
  return match[0];
}

/**
 * Verify that `manifestBytes` is a valid Schema 2 manifest for `expectedVersion`
 * signed by the private half of `publicKeyPem`.
 * @param {Buffer} manifestBytes
 * @param {string} signatureBase64
 * @param {string} expectedVersion
 * @param {string} publicKeyPem
 */
export function verifySignedReleaseManifest(
  manifestBytes,
  signatureBase64,
  expectedVersion,
  publicKeyPem,
) {
  const sig = Buffer.from(signatureBase64.trim(), "base64");
  if (sig.length !== 64) {
    throw new Error("Invalid Ed25519 signature length");
  }
  const ok = verify(null, manifestBytes, createPublicKey(publicKeyPem), sig);
  if (!ok) {
    throw new Error("manifest.json signature does not match UPDATE_PUBLIC_KEY");
  }
  const parsed = JSON.parse(manifestBytes.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || parsed.schema !== 2) {
    throw new Error("Expected schema 2 desktop update manifest");
  }
  if (normalizeVersion(parsed.version) !== normalizeVersion(expectedVersion)) {
    throw new Error(
      `Manifest version ${parsed.version} does not match expected ${expectedVersion}`,
    );
  }
  return parsed;
}

const GH_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const GH_RELEASES_PROJECTION = String.raw`[.[] | {
  tag_name,
  created_at,
  published_at,
  draft,
  prerelease,
  assets: [.assets[].name],
  body
}]`;

/**
 * Run `gh` with fixed arguments and return stdout.
 * @param {readonly string[]} args
 * @returns {string}
 */
function runGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: GH_MAX_BUFFER_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Fetch published releases and tag commit SHAs from GitHub.
 * @param {string} repo
 */
function fetchGitHubReleaseState(repo) {
  const rawReleases = JSON.parse(
    runGh([
      "api",
      `repos/${repo}/releases?per_page=100`,
      "--jq",
      GH_RELEASES_PROJECTION,
    ]),
  );
  const rawTags = JSON.parse(runGh(["api", `repos/${repo}/tags?per_page=100`]));
  const tagSha = new Map();
  for (const tag of Array.isArray(rawTags) ? rawTags : []) {
    if (tag?.name && tag?.commit?.sha) {
      tagSha.set(tag.name, tag.commit.sha);
    }
  }

  let ciStatusBySha = new Map();
  try {
    const rawRuns = JSON.parse(
      runGh([
        "api",
        `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=100`,
      ]),
    );
    for (const run of rawRuns?.workflow_runs ?? []) {
      if (
        run?.head_sha &&
        run?.conclusion &&
        !ciStatusBySha.has(run.head_sha)
      ) {
        ciStatusBySha.set(run.head_sha, run.conclusion);
      }
    }
  } catch {
    ciStatusBySha = new Map();
  }

  const candidates = [];
  const existingChannelReleases = new Map();
  for (const rel of Array.isArray(rawReleases) ? rawReleases : []) {
    const tagName = String(rel.tag_name ?? "");
    const assets = (rel.assets ?? []).map((asset) =>
      typeof asset === "string" ? asset : String(asset?.name ?? ""),
    );
    if (tagName.startsWith(CHANNEL_TAG_PREFIX)) {
      const ch = tagName.slice(CHANNEL_TAG_PREFIX.length);
      existingChannelReleases.set(ch, {
        tagName,
        assets,
      });
      continue;
    }
    if (!tagName.startsWith("v")) continue;
    const version = normalizeVersion(tagName);
    if (!ANY_SEMVER_RE.test(version)) continue;
    candidates.push({
      tagName,
      version,
      publishedAt: String(rel.published_at ?? rel.created_at ?? ""),
      draft: Boolean(rel.draft),
      prerelease: Boolean(rel.prerelease),
      notes: String(rel.body ?? ""),
      urgent: isUrgentRelease(rel.body),
      commitSha: tagSha.get(tagName),
      assets,
    });
  }

  return { candidates, existingChannelReleases, ciStatusBySha };
}

/**
 * Read the currently active version from an existing channel pointer release.
 * @param {string} repo
 * @param {string} channel
 * @param {Map<string, { tagName: string; assets: string[] }>} existingChannelReleases
 * @returns {string | undefined}
 */
function readCurrentChannelVersion(repo, channel, existingChannelReleases) {
  const existing = existingChannelReleases.get(channel);
  if (!existing) return undefined;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-channel-read-"));
  try {
    if (existing.assets.includes("channel.json")) {
      runGh([
        "release",
        "download",
        existing.tagName,
        "--repo",
        repo,
        "-p",
        "channel.json",
        "-D",
        tmpDir,
      ]);
      const data = JSON.parse(
        readFileSync(path.join(tmpDir, "channel.json"), "utf8"),
      );
      if (typeof data?.version === "string" && data.version.trim()) {
        return normalizeVersion(data.version);
      }
    }
    if (existing.assets.includes("manifest.json")) {
      runGh([
        "release",
        "download",
        existing.tagName,
        "--repo",
        repo,
        "-p",
        "manifest.json",
        "-D",
        tmpDir,
      ]);
      const data = JSON.parse(
        readFileSync(path.join(tmpDir, "manifest.json"), "utf8"),
      );
      if (typeof data?.version === "string" && data.version.trim()) {
        return normalizeVersion(data.version);
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Promote a verified release onto `desktop-channel-<channel>`.
 * @param {object} params
 */
function publishChannelPointer({
  repo,
  selection,
  publicKeyPem,
  dryRun,
  existingChannelReleases,
}) {
  const channelTag = `${CHANNEL_TAG_PREFIX}${selection.channel}`;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-channel-promote-"));
  try {
    runGh([
      "release",
      "download",
      selection.tag,
      "--repo",
      repo,
      "-p",
      "manifest.json",
      "-p",
      "manifest.json.sig",
      "-D",
      tmpDir,
    ]);
    const manifestPath = path.join(tmpDir, "manifest.json");
    const sigPath = path.join(tmpDir, "manifest.json.sig");
    const manifestBytes = readFileSync(manifestPath);
    const sigText = readFileSync(sigPath, "utf8");
    verifySignedReleaseManifest(
      manifestBytes,
      sigText,
      selection.version,
      publicKeyPem,
    );

    const filesToUpload = [manifestPath, sigPath];
    try {
      runGh([
        "release",
        "download",
        selection.tag,
        "--repo",
        repo,
        "-p",
        "changelog.json",
        "-D",
        tmpDir,
      ]);
      const changelogPath = path.join(tmpDir, "changelog.json");
      if (existsSync(changelogPath)) {
        filesToUpload.push(changelogPath);
      }
    } catch {
      // changelog.json is optional on desktop releases.
    }

    const promotedAt = new Date().toISOString();
    const channelMeta = {
      schema: 1,
      channel: selection.channel,
      version: selection.version,
      tag: selection.tag,
      publishedAt: selection.publishedAt,
      promotedAt,
      urgent: Boolean(selection.urgent),
      reason: selection.reason,
    };
    const metaPath = path.join(tmpDir, "channel.json");
    writeFileSync(metaPath, `${JSON.stringify(channelMeta, null, 2)}\n`);
    filesToUpload.push(metaPath);

    const title = `LingerX Desktop Channel: ${selection.channel}`;
    const notesPath = path.join(tmpDir, "CHANNEL_NOTES.md");
    const notes = [
      `Active **${selection.channel}** release pointer for LingerX Desktop auto-updates.`,
      "",
      `- **Version**: \`${selection.version}\` ([\`${selection.tag}\`](https://github.com/${repo}/releases/tag/${selection.tag}))`,
      `- **Published**: \`${selection.publishedAt}\``,
      `- **Promoted**: \`${promotedAt}\``,
      `- **Reason**: \`${selection.reason}\`${selection.urgent ? " (**urgent**)" : ""}`,
      "",
      "> Published as a prerelease pointer so GitHub `releases/latest` stays on the newest `v*` release.",
      "",
    ].join("\n");
    writeFileSync(notesPath, notes);

    if (dryRun) {
      return {
        ...selection,
        channelTag,
        verified: true,
        dryRun: true,
      };
    }

    if (existingChannelReleases.has(selection.channel)) {
      runGh([
        "release",
        "upload",
        channelTag,
        ...filesToUpload,
        "--repo",
        repo,
        "--clobber",
      ]);
      runGh([
        "release",
        "edit",
        channelTag,
        "--repo",
        repo,
        "--title",
        title,
        "--notes-file",
        notesPath,
        "--prerelease",
      ]);
    } else {
      runGh([
        "release",
        "create",
        channelTag,
        ...filesToUpload,
        "--repo",
        repo,
        "--title",
        title,
        "--notes-file",
        notesPath,
        "--prerelease",
      ]);
    }

    return {
      ...selection,
      channelTag,
      verified: true,
      dryRun: false,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Parse CLI flags for `plan` and `promote`.
 * @param {readonly string[]} argv
 */
export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== "plan" && command !== "promote") {
    throw new Error(
      "Usage: release-channels.mjs <plan|promote> --repo <owner/repo> [--channel all|daily|stable] [--version <v>] [--urgent] [--dry-run] [--now <iso>]",
    );
  }
  let repo = process.env.GITHUB_REPOSITORY || "oldwinter/linger";
  let channel = "all";
  let versionOverride;
  let urgent = false;
  let dryRun = false;
  let nowIso;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--repo") {
      repo = rest[++i] ?? "";
    } else if (arg === "--channel") {
      channel = rest[++i] ?? "all";
    } else if (arg === "--version") {
      versionOverride = rest[++i];
    } else if (arg === "--urgent") {
      urgent = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--now") {
      nowIso = rest[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid --repo value: ${repo}`);
  }
  if (channel !== "all" && channel !== "daily" && channel !== "stable") {
    throw new Error(`Invalid --channel value: ${channel}`);
  }
  const nowMs = nowIso ? Date.parse(nowIso) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid --now timestamp: ${nowIso}`);
  }
  return {
    command,
    repo,
    channels: channel === "all" ? [...PROMOTED_CHANNELS] : [channel],
    versionOverride: versionOverride
      ? normalizeVersion(versionOverride)
      : undefined,
    urgent,
    dryRun: dryRun || command === "plan",
    nowMs,
  };
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "../..");
  const publicKeyPem = readBuiltInUpdatePublicKey(repoRoot);
  const { candidates, existingChannelReleases, ciStatusBySha } =
    fetchGitHubReleaseState(parsed.repo);

  const results = [];
  for (const ch of parsed.channels) {
    const previousVersion = readCurrentChannelVersion(
      parsed.repo,
      ch,
      existingChannelReleases,
    );

    let selection;
    if (parsed.versionOverride) {
      const target = candidates.find(
        (candidate) => candidate.version === parsed.versionOverride,
      );
      if (!target) {
        throw new Error(
          `Release v${parsed.versionOverride} was not found in ${parsed.repo}`,
        );
      }
      if (!hasRequiredAssets(target.version, target.assets)) {
        throw new Error(
          `Release ${target.tagName} is missing required desktop assets`,
        );
      }
      selection = {
        channel: ch,
        action: "promote",
        version: target.version,
        tag: target.tagName,
        publishedAt: target.publishedAt,
        urgent: parsed.urgent || target.urgent,
        reason: parsed.urgent ? "manual-urgent" : "manual-override",
      };
    } else if (ch === "daily") {
      selection = selectDailyRelease(candidates, {
        nowMs: parsed.nowMs,
        previousVersion,
        ciStatusBySha,
      });
    } else {
      selection = selectStableRelease(candidates, {
        nowMs: parsed.nowMs,
        previousVersion,
        ciStatusBySha,
      });
    }

    if (selection.action === "promote") {
      results.push(
        publishChannelPointer({
          repo: parsed.repo,
          selection,
          publicKeyPem,
          dryRun: parsed.dryRun,
          existingChannelReleases,
        }),
      );
    } else {
      results.push({
        ...selection,
        channelTag: `${CHANNEL_TAG_PREFIX}${ch}`,
        dryRun: parsed.dryRun,
      });
    }
  }

  process.stdout.write(
    `${JSON.stringify({ repo: parsed.repo, results }, null, 2)}\n`,
  );

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const lines = [
      `## LingerX Desktop Release Channels (\`${parsed.repo}\`)`,
      "",
      "| Channel | Action | Version | Reason | Tag |",
      "| --- | --- | --- | --- | --- |",
      ...results.map(
        (item) =>
          `| \`${item.channel}\` | \`${item.action}${item.dryRun ? " (dry-run)" : ""}\` | \`${item.version ?? "-"}\` | \`${item.reason}\` | \`${item.channelTag}\` |`,
      ),
      "",
    ];
    appendFileSync(summaryPath, `${lines.join("\n")}\n`);
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
