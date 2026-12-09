import { generateKeyPairSync, sign } from "node:crypto";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  compareVersions,
  dayCut,
  hasRequiredAssets,
  isUrgentRelease,
  parseCliArgs,
  readBuiltInUpdatePublicKey,
  requiredAssetsForVersion,
  selectDailyRelease,
  selectStableRelease,
  verifySignedReleaseManifest,
  weekStart,
  type ReleaseCandidate,
} from "./release-channels.mjs";

function makeCandidate(
  version: string,
  publishedAt: string,
  overrides: Partial<ReleaseCandidate> = {},
): ReleaseCandidate {
  return {
    tagName: `v${version}`,
    version,
    publishedAt,
    draft: false,
    prerelease: false,
    notes: `LingerX ${version}`,
    assets: [...requiredAssetsForVersion(version)],
    ...overrides,
  };
}

describe("release-channels selector", () => {
  it("computes daily 20:00 UTC cuts and Monday 00:00 UTC week starts", () => {
    // 2026-12-09 is Wednesday.
    expect(
      new Date(dayCut(Date.parse("2026-12-09T21:30:00Z"))).toISOString(),
    ).toBe("2026-12-09T20:00:00.000Z");
    expect(
      new Date(dayCut(Date.parse("2026-12-09T19:59:59Z"))).toISOString(),
    ).toBe("2026-12-08T20:00:00.000Z");
    expect(
      new Date(weekStart(Date.parse("2026-12-09T12:00:00Z"))).toISOString(),
    ).toBe("2026-12-07T00:00:00.000Z");
    expect(
      new Date(weekStart(Date.parse("2026-12-07T00:00:00Z"))).toISOString(),
    ).toBe("2026-12-07T00:00:00.000Z");
    // Sunday rolls back to Monday of the same ISO week.
    expect(
      new Date(weekStart(Date.parse("2026-12-13T23:59:59Z"))).toISOString(),
    ).toBe("2026-12-07T00:00:00.000Z");
  });

  it("detects urgent release markers in notes including quoted lines", () => {
    expect(isUrgentRelease("**Urgent release:** Fix critical auth issue")).toBe(
      true,
    );
    expect(isUrgentRelease("> **urgent release:** Security hotfix")).toBe(true);
    expect(isUrgentRelease("Regular release notes")).toBe(false);
  });

  it("compares SemVer versions including prereleases accurately", () => {
    expect(compareVersions("0.3.12", "0.3.9")).toBeGreaterThan(0);
    expect(compareVersions("0.3.10", "0.3.10-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("v0.3.10", "0.3.10")).toBe(0);
  });

  it("picks the newest complete CI-eligible release at or before the daily cut", () => {
    const nowMs = Date.parse("2026-12-09T20:15:00Z"); // cut = 2026-12-09T20:00:00Z
    const candidates: ReleaseCandidate[] = [
      // Published after the daily cut -> waits for tomorrow.
      makeCandidate("0.3.13", "2026-12-09T20:05:00Z", { commitSha: "sha13" }),
      // Red CI -> skipped.
      makeCandidate("0.3.12", "2026-12-09T18:00:00Z", { commitSha: "sha12" }),
      // Incomplete assets -> skipped.
      makeCandidate("0.3.11", "2026-12-09T16:00:00Z", {
        commitSha: "sha11",
        assets: ["manifest.json"],
      }),
      // Complete + green CI before cut -> selected.
      makeCandidate("0.3.10", "2026-12-09T14:00:00Z", { commitSha: "sha10" }),
      makeCandidate("0.3.9", "2026-12-08T19:00:00Z", { commitSha: "sha9" }),
    ];

    const pick = selectDailyRelease(candidates, {
      nowMs,
      previousVersion: "0.3.9",
      ciStatusBySha: {
        sha13: "success",
        sha12: "failure",
        sha11: "success",
        sha10: "success",
      },
    });
    expect(pick).toMatchObject({
      channel: "daily",
      action: "promote",
      version: "0.3.10",
      tag: "v0.3.10",
      urgent: false,
      reason: "daily-cut",
    });
  });

  it("promotes urgent releases immediately to both daily and stable channels", () => {
    const nowMs = Date.parse("2026-12-09T21:00:00Z");
    const candidates: ReleaseCandidate[] = [
      makeCandidate("0.3.14", "2026-12-09T20:45:00Z", {
        notes: "**Urgent release:** Fix updater signature check",
      }),
      makeCandidate("0.3.4", "2026-12-03T12:00:00Z"),
    ];

    expect(
      selectDailyRelease(candidates, { nowMs, previousVersion: "0.3.10" }),
    ).toMatchObject({
      channel: "daily",
      action: "promote",
      version: "0.3.14",
      urgent: true,
      reason: "urgent",
    });

    expect(
      selectStableRelease(candidates, { nowMs, previousVersion: "0.3.4" }),
    ).toMatchObject({
      channel: "stable",
      action: "promote",
      version: "0.3.14",
      urgent: true,
      reason: "urgent",
    });
  });

  it("enforces the 3-day soak before Monday 00:00 UTC for stable releases and never downgrades", () => {
    // Monday 2026-12-07 00:15 UTC -> soak cut is Friday 2026-12-04 00:00 UTC.
    const nowMs = Date.parse("2026-12-07T00:15:00Z");
    const candidates: ReleaseCandidate[] = [
      // Too fresh (Saturday) -> excluded from stable this week.
      makeCandidate("0.3.8", "2026-12-05T10:00:00Z"),
      // Published before Friday 00:00 UTC -> soaked >= 3 days -> selected.
      makeCandidate("0.3.6", "2026-12-03T22:00:00Z"),
      makeCandidate("0.3.5", "2026-12-02T12:00:00Z"),
      // Prereleases are never eligible.
      makeCandidate("0.3.9-rc.1", "2026-12-03T23:00:00Z", { prerelease: true }),
    ];

    expect(selectStableRelease(candidates, { nowMs })).toMatchObject({
      channel: "stable",
      action: "promote",
      version: "0.3.6",
      reason: "weekly-soak",
      urgent: false,
    });

    // If an urgent 0.3.7 was already promoted earlier, weekly pick 0.3.6 must NOT downgrade.
    expect(
      selectStableRelease(candidates, { nowMs, previousVersion: "0.3.7" }),
    ).toMatchObject({
      channel: "stable",
      action: "keep",
      version: "0.3.7",
      reason: "already-current",
    });
  });

  it("verifies signed schema-2 manifests and reads the built-in repository public key", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const builtInKey = readBuiltInUpdatePublicKey(repoRoot);
    expect(builtInKey).toContain("-----BEGIN PUBLIC KEY-----");

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const manifestBytes = Buffer.from(
      JSON.stringify({ schema: 2, version: "0.3.12", packages: {} }),
    );
    const sig = sign(null, manifestBytes, privateKey).toString("base64");

    expect(
      verifySignedReleaseManifest(manifestBytes, sig, "0.3.12", pubPem),
    ).toEqual({
      schema: 2,
      version: "0.3.12",
      packages: {},
    });
    expect(() =>
      verifySignedReleaseManifest(manifestBytes, sig, "0.3.11", pubPem),
    ).toThrow(/does not match expected/);
    expect(() =>
      verifySignedReleaseManifest(manifestBytes, "invalid", "0.3.12", pubPem),
    ).toThrow(/Invalid Ed25519 signature/);
    expect(
      hasRequiredAssets("0.3.12", requiredAssetsForVersion("0.3.12")),
    ).toBe(true);
  });

  it("parses CLI arguments cleanly", () => {
    const parsed = parseCliArgs([
      "promote",
      "--repo",
      "oldwinter/linger",
      "--channel",
      "stable",
      "--version",
      "v0.3.10",
      "--urgent",
      "--dry-run",
    ]);
    expect(parsed).toMatchObject({
      command: "promote",
      repo: "oldwinter/linger",
      channels: ["stable"],
      versionOverride: "0.3.10",
      urgent: true,
      dryRun: true,
    });
  });
});
