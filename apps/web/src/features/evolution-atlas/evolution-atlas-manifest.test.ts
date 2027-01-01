import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { EXPERIMENTAL_FEATURE_IDS } from "@/features/labs/experimental-features";
import { SETTINGS_TOOL_IDS } from "@/features/settings/tools-lingerx/tools-registry";

import { buildSpineTicks } from "./evolution-genesis-strip";
import { EVOLUTION_ATLAS_EDITION } from "./evolution-atlas-storage";
import {
  EVOLUTION_ATLAS_SCHEMA_VERSION,
  EVOLUTION_EPOCHS,
  EVOLUTION_EPOCH_IDS,
  EVOLUTION_LINEAGES,
  EVOLUTION_LINEAGE_IDS,
  EVOLUTION_NODES,
  FORMAL_SPINE_RELEASES,
  GENESIS_TELEMETRY,
  NODE_BY_ID,
  buildLineageTrail,
  computeCausalClosure,
  deriveFormalSpineReleases,
  formatVersionMinorKey,
  matchesSpineTickVersion,
  matchesVersionMinorSeries,
  parseVersionMinorSeries,
  resolveCurrentVersionTag,
  resolveReleaseAnchorNode,
  type FormalSpineRelease,
} from "./evolution-manifest";
import {
  epochSubtitleMessage,
  epochTitleMessage,
  evolutionAtlasMessages,
  getNodeMessages,
  lineageTaglineMessage,
  lineageTitleMessage,
} from "./evolution-atlas.messages";

const webSrcRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/**
 * Extracts concrete tenant-scoped route prefixes declared in `src/app/router.tsx`
 * so manifest action targets fail fast if a route is ever renamed or retired.
 */
function extractDeclaredTenantRoutes(): ReadonlySet<string> {
  const routerSource = readFileSync(
    path.join(webSrcRoot, "app/router.tsx"),
    "utf8",
  );
  const declaredPaths = new Set<string>();
  for (const match of routerSource.matchAll(/path:\s*"([^"]+)"/gu)) {
    declaredPaths.add(match[1]!);
  }
  const normalized = new Set<string>([
    "/rooms",
    "/dashboard",
    "/jump",
    "/apps",
    "/automations",
    "/routines",
    "/briefing",
    "/studio",
    "/moments",
    "/ideas",
    "/goals",
    "/evolution",
    "/wrapped",
    "/radio",
    "/library/wiki",
    "/library/pinned-cards",
    "/library/life-alchemy",
  ]);
  for (const raw of declaredPaths) {
    if (
      [
        "general",
        "data",
        "my-rules",
        "skills",
        "shortcuts",
        "recovery",
        "computers",
        "channels",
        "companion",
        "models",
        "gateway",
        "modules",
        "system-models",
        "phones",
        "voice",
        "system",
        "resources",
        "privacy-router",
        "point-chat",
        "mcp",
        "plugins",
        "knowledge-vaults",
        "team-bots",
        "enterprise",
        "trust-network",
        "labs",
        "about",
      ].includes(raw)
    ) {
      normalized.add(`/settings/${raw}`);
    }
  }
  if (declaredPaths.has("temporary-chat")) {
    normalized.add("/temporary-chat");
  }
  if (declaredPaths.has("library")) {
    normalized.add("/library");
  }
  if (declaredPaths.has("gallery")) {
    normalized.add("/library/gallery");
  }
  if (declaredPaths.has("meetings")) {
    normalized.add("/library/meetings");
  }
  if (declaredPaths.has("tools")) {
    normalized.add("/settings/tools");
    for (const toolId of SETTINGS_TOOL_IDS) {
      normalized.add(`/settings/tools/${toolId}`);
    }
  }
  return normalized;
}

describe("evolution-atlas manifest invariants", () => {
  it("keeps schema version, v0.17.0 telemetry, epochs, lineages, and node IDs well-formed and unique", () => {
    expect(EVOLUTION_ATLAS_SCHEMA_VERSION).toBe(1);
    expect(GENESIS_TELEMETRY.latestReleaseTag).toBe("v0.17.0");
    expect(GENESIS_TELEMETRY.latestReleaseDate).toBe("2026-12-31");
    expect(EVOLUTION_ATLAS_EDITION).toBe(
      `${GENESIS_TELEMETRY.latestReleaseTag.slice(1)}.${GENESIS_TELEMETRY.latestReleaseDate.replaceAll("-", "")}`,
    );
    expect(GENESIS_TELEMETRY.formalReleases).toBe(43);
    expect(GENESIS_TELEMETRY.evolutionDays).toBe(49);
    expect(GENESIS_TELEMETRY.forkExclusiveCommits).toBe(3630);
    expect(GENESIS_TELEMETRY.mergedPrs).toBe(2089);
    expect(GENESIS_TELEMETRY.upstreamSyncs).toBe(152);
    expect(
      EVOLUTION_EPOCHS.find((epoch) => epoch.id === "craft")?.versionSpan,
    ).toBe("v0.4.2 – v0.17.0");
    expect(
      EVOLUTION_EPOCHS.find((epoch) => epoch.id === "craft")?.dateSpan,
    ).toBe("2026-12-12 – 12-31");
    expect(resolveCurrentVersionTag(undefined)).toBe("v0.17.0");
    expect(resolveCurrentVersionTag("0.0.0")).toBe("v0.17.0");
    expect(resolveCurrentVersionTag("0.17.0")).toBe("v0.17.0");
    expect(resolveCurrentVersionTag("0.16.6")).toBe("v0.16.6");
    expect(resolveCurrentVersionTag("0.16.5")).toBe("v0.16.5");
    expect(resolveCurrentVersionTag("0.16.4")).toBe("v0.16.4");
    expect(resolveCurrentVersionTag("0.16.3")).toBe("v0.16.3");
    expect(resolveCurrentVersionTag("0.16.2")).toBe("v0.16.2");
    expect(resolveCurrentVersionTag("0.16.1")).toBe("v0.16.1");
    expect(resolveCurrentVersionTag("0.16.0")).toBe("v0.16.0");
    expect(resolveCurrentVersionTag("0.15.0")).toBe("v0.15.0");
    expect(resolveCurrentVersionTag("0.14.0")).toBe("v0.14.0");
    expect(resolveCurrentVersionTag("0.13.0")).toBe("v0.13.0");
    expect(resolveCurrentVersionTag("0.12.0")).toBe("v0.12.0");
    expect(resolveCurrentVersionTag("0.11.0")).toBe("v0.11.0");
    expect(resolveCurrentVersionTag("v0.17.0-beta.1")).toBe("v0.17.0-beta.1");

    // Promoted v0.7.x / v0.8.0 / v0.9.0 / v0.10.0 milestones
    expect(NODE_BY_ID["horizon-restart-resume-l2"]?.status).toBe("released");
    expect(NODE_BY_ID["horizon-restart-resume-l2"]?.version).toBe("v0.7.0");
    expect(NODE_BY_ID["horizon-another-me-crew"]?.status).toBe("released");
    expect(NODE_BY_ID["horizon-another-me-crew"]?.version).toBe("v0.7.0");
    expect(NODE_BY_ID["horizon-another-me-crew"]?.epochId).toBe("craft");
    expect(NODE_BY_ID["point-chat-screen-pointer"]?.version).toBe("v0.7.0");
    expect(NODE_BY_ID["voice-cloning-memory-hardening"]?.version).toBe(
      "v0.7.1",
    );
    expect(NODE_BY_ID["automation-wave2-events"]?.version).toBe("v0.8.0");
    expect(NODE_BY_ID["decision-receipts-workspace-polish"]?.version).toBe(
      "v0.8.0",
    );
    expect(NODE_BY_ID["cross-platform-resilience-v08"]?.version).toBe("v0.8.0");
    // Shipped PR #1385 (v0.9.0) and PR #1392 / #1507 (v0.10.0) are promoted into Era IV
    expect(NODE_BY_ID["horizon-pluggable-im-channels"]?.status).toBe(
      "released",
    );
    expect(NODE_BY_ID["horizon-pluggable-im-channels"]?.version).toBe("v0.9.0");
    expect(NODE_BY_ID["horizon-pluggable-im-channels"]?.epochId).toBe("craft");
    expect(NODE_BY_ID["horizon-pluggable-im-channels"]?.action).toEqual({
      kind: "route",
      pathSuffix: "/settings/channels",
    });
    expect(NODE_BY_ID["personal-suite-plan-a-v09"]?.version).toBe("v0.9.0");
    expect(NODE_BY_ID["horizon-crew-async-diagnosis"]?.status).toBe("released");
    expect(NODE_BY_ID["horizon-crew-async-diagnosis"]?.version).toBe("v0.10.0");
    expect(NODE_BY_ID["horizon-crew-async-diagnosis"]?.epochId).toBe("craft");
    expect(NODE_BY_ID["horizon-phase2-resource-manager"]?.status).toBe(
      "released",
    );
    expect(NODE_BY_ID["horizon-phase2-resource-manager"]?.version).toBe(
      "v0.10.0",
    );
    expect(NODE_BY_ID["horizon-phase2-resource-manager"]?.epochId).toBe(
      "craft",
    );
    expect(NODE_BY_ID["native-wrapped-progressive-ui"]?.version).toBe(
      "v0.10.0",
    );
    expect(NODE_BY_ID["discord-channel-automation-p2"]?.version).toBe(
      "v0.10.0",
    );
    expect(NODE_BY_ID["ios-swift-android-local-v011"]?.version).toBe("v0.11.0");
    expect(NODE_BY_ID["ios-swift-android-local-v011"]?.platforms).toContain(
      "ios",
    );
    expect(NODE_BY_ID["feishu-slack-im-channels"]?.version).toBe("v0.11.0");
    expect(NODE_BY_ID["group-threads-steer-calm-ux"]?.version).toBe("v0.11.0");
    expect(NODE_BY_ID["citations-dream-curation-v011"]?.version).toBe(
      "v0.11.0",
    );
    expect(NODE_BY_ID["cloud-passthrough-concurrency-v011"]?.version).toBe(
      "v0.11.0",
    );
    expect(NODE_BY_ID["local-models-voice-gateway-v012"]?.version).toBe(
      "v0.12.0",
    );
    expect(NODE_BY_ID["storage-files-library-trash-v012"]?.version).toBe(
      "v0.12.0",
    );
    expect(NODE_BY_ID["settings-mcp-orca-resources-v012"]?.version).toBe(
      "v0.12.0",
    );
    expect(NODE_BY_ID["nine-im-channels-sidechat-v012"]?.version).toBe(
      "v0.12.0",
    );
    expect(NODE_BY_ID["developer-mode-cdp-media-pin-v012"]?.version).toBe(
      "v0.12.0",
    );
    expect(NODE_BY_ID["point-chat-shield-region-auto-v012"]?.version).toBe(
      "v0.12.0",
    );
    expect(NODE_BY_ID["multimodal-hub-hardware-fit-v013"]?.version).toBe(
      "v0.13.0",
    );
    expect(NODE_BY_ID["dsh-extensions-bridge-streaming-v013"]?.version).toBe(
      "v0.13.0",
    );
    expect(NODE_BY_ID["cua-human-takeover-guard-v013"]?.version).toBe(
      "v0.13.0",
    );
    expect(NODE_BY_ID["markdown-inline-preview-editor-v013"]?.version).toBe(
      "v0.13.0",
    );
    expect(NODE_BY_ID["single-reply-read-aloud-atlas-v013"]?.version).toBe(
      "v0.13.0",
    );

    const current = EVOLUTION_NODES.filter(
      (node) => node.version === "v0.14.0",
    );
    expect(current.map((node) => node.id)).toEqual([
      "temporary-chat-v014",
      "quote-block-v014",
      "context-gauge-v014",
      "glance-v014",
      "shared-cli-v014",
      "terminal-health-v014",
      "sharing-review-v014",
      "safe-cleanup-v014",
      "assistant-background-v014",
      "skill-versions-v014",
      "thinking-depth-v014",
      "mac-dock-v014",
      "edit-recovery-v014",
      "browser-choice-v014",
      "message-receipts-v014",
      "companion-connection-v014",
      "model-storage-v014",
      "model-recovery-v014",
      "local-model-metrics-v014",
      "chat-controls-v014",
      "offline-math-v014",
      "codex-follow-up-v014",
      "prompt-history-v014",
      "draft-templates-v014",
      "sidebar-status-v014",
      "command-palette-v014",
      "desktop-controls-v014",
      "account-isolation-v014",
      "favorite-models-v014",
      "paused-follow-ups-v014",
      "mobile-requests-v014",
      "mobile-workspace-v014",
      "everyday-engineering-modes-v014",
      "one-line-installers-v014",
      "image-gallery-v014",
      "watch-pip-v014",
      "model-runtime-presets-v014",
      "local-reading-progress-v014",
      "focus-writing-v014",
      "archive-search-reopen-v014",
      "assistant-rapport-v014",
      "terminal-workbench-v014",
      "verification-apps-stop-v014",
      "daemon-quota-hygiene-v014",
      "mobile-outbox-v014",
    ]);
    expect(NODE_BY_ID["temporary-chat-v014"]).toMatchObject({
      prs: [2187],
      commits: ["393a6c51"],
      action: { kind: "route", pathSuffix: "/temporary-chat" },
    });
    expect(NODE_BY_ID["shared-cli-v014"]).toMatchObject({
      prs: [2221, 2222],
      commits: ["8ae617f9", "8e28415d"],
      action: { kind: "route", pathSuffix: "/settings/tools/cli-tools" },
    });
    expect(NODE_BY_ID["terminal-health-v014"]).toMatchObject({
      prs: [2185, 2203],
      commits: ["2908e561", "d7ced994"],
      action: { kind: "terminal" },
    });
    expect(NODE_BY_ID["mac-dock-v014"]?.platforms).toEqual(["desktop"]);
    expect(NODE_BY_ID["local-model-metrics-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2050],
      commits: ["4c78c0ff"],
      action: { kind: "route", pathSuffix: "/settings/models" },
    });
    expect(NODE_BY_ID["model-storage-v014"]?.platforms).toEqual(["desktop"]);
    expect(NODE_BY_ID["sidebar-status-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2176],
      commits: ["d219fe84"],
      action: { kind: "route", pathSuffix: "/rooms" },
    });
    expect(NODE_BY_ID["command-palette-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2177],
      commits: ["a60c27af"],
      action: { kind: "info", prNumber: 2177 },
    });
    expect(NODE_BY_ID["desktop-controls-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2178],
      commits: ["5fe32130"],
      action: { kind: "route", pathSuffix: "/settings/general" },
    });
    expect(NODE_BY_ID["account-isolation-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2188],
      commits: ["437d790c"],
      action: { kind: "info", prNumber: 2188 },
    });
    expect(NODE_BY_ID["codex-follow-up-v014"]).toMatchObject({
      prs: [2044, 2068, 2128, 2194, 2202, 2179],
      commits: [
        "8063556a",
        "41d45d97",
        "3f74bf09",
        "bfc00330",
        "bc5d9a43",
        "58803b1d",
      ],
    });
    expect(NODE_BY_ID["paused-follow-ups-v014"]).toMatchObject({
      prs: [2043, 2087, 2143],
      commits: ["aff7d51d", "e67da4ba", "5ae249b6"],
    });
    expect(NODE_BY_ID["mobile-outbox-v014"]?.platforms).toEqual(["android"]);
    expect(NODE_BY_ID["mobile-requests-v014"]).toMatchObject({
      platforms: ["android", "ios"],
      prs: [2051, 2052],
    });
    expect(NODE_BY_ID["mobile-workspace-v014"]).toMatchObject({
      platforms: ["android", "ios"],
      prs: [2120, 2121, 2122],
      commits: ["b0a50d12", "b16a283c", "a5139349"],
    });
    expect(NODE_BY_ID["everyday-engineering-modes-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2239, 2251, 2299],
      commits: ["2a4fb58f", "4369e948", "e4f41d44"],
      action: { kind: "route", pathSuffix: "/settings/general" },
    });
    expect(NODE_BY_ID["one-line-installers-v014"]).toMatchObject({
      platforms: ["desktop", "web"],
      prs: [2291, 2321],
      commits: ["4b1fd9fc", "1663621e"],
      action: { kind: "info", prNumber: 2291 },
    });
    expect(NODE_BY_ID["image-gallery-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2289],
      commits: ["b9bbdd1c"],
      action: { kind: "route", pathSuffix: "/library/gallery" },
    });
    expect(NODE_BY_ID["watch-pip-v014"]).toMatchObject({
      platforms: ["desktop"],
      prs: [2274],
      commits: ["34e6ea0f"],
    });
    expect(NODE_BY_ID["model-runtime-presets-v014"]).toMatchObject({
      platforms: ["desktop", "web"],
      prs: [2175],
      commits: ["ee191aba"],
      action: { kind: "route", pathSuffix: "/settings/models" },
    });
    expect(NODE_BY_ID["assistant-rapport-v014"]).toMatchObject({
      platforms: ["desktop", "web"],
      prs: [2307],
      commits: ["4700c6ff"],
      action: { kind: "route", pathSuffix: "/settings/my-rules" },
    });
    expect(NODE_BY_ID["terminal-workbench-v014"]).toMatchObject({
      platforms: ["web", "desktop"],
      prs: [2241, 2242, 2256, 2258, 2260],
      commits: ["ade56683", "bf92bc3f", "1a2a9f03", "d27edf3d", "be86e42a"],
      action: { kind: "terminal" },
    });
    expect(NODE_BY_ID["daemon-quota-hygiene-v014"]).toMatchObject({
      platforms: ["desktop", "web"],
      prs: [2322, 2310, 2281, 2282, 2247, 2213, 2246],
      commits: [
        "aac0a28f",
        "e903ec53",
        "13b1f2e9",
        "f764bd13",
        "26d0b3a1",
        "24446b00",
        "dcb5f28c",
      ],
      action: { kind: "route", pathSuffix: "/settings/computers" },
    });
    for (const node of current) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-26");
    }

    const v015 = EVOLUTION_NODES.filter((node) => node.version === "v0.15.0");
    expect(v015.map((node) => node.id)).toEqual([
      "agent-ops-canvas-v015",
      "active-goal-steering-v015",
      "channel-reliability-run-bridge-v015",
      "android-multi-engine-ai-v015",
      "mobile-dual-mode-tactile-v015",
      "desktop-cua-pip-containers-v015",
      "agent-cli-diagnostics-dryrun-v015",
      "cli-approval-stream-mcp-v015",
      "terminal-schedules-keepawake-v015",
      "meeting-workspace-3view-v015",
      "chat-infographics-media-annotation-v015",
      "wiki-rollback-drop-inbox-v015",
      "standalone-unified-gateway-v015",
      "privacy-shield-sandbox-passport-v015",
      "daemon-adaptive-memory-v015",
      "everyday-mode-declutter-v015",
      "temporary-chat-composer-polish-v015",
      "horizon-story-atlas-film-v015",
    ]);
    expect(NODE_BY_ID["agent-ops-canvas-v015"]).toMatchObject({
      lineageId: "orchestration",
      prominence: "anchor",
      prs: [2534, 2336, 2504, 2629, 2594, 2414],
      commits: [
        "194a005a",
        "dbf2aa99",
        "2fe30496",
        "e16a5ae8",
        "82e70171",
        "75418504",
      ],
      labFeatureId: "live-studio",
      action: {
        kind: "lab-route",
        featureId: "live-studio",
        pathSuffix: "/studio",
      },
    });
    expect(NODE_BY_ID["android-multi-engine-ai-v015"]).toMatchObject({
      lineageId: "horizon",
      platforms: ["android"],
      prs: [2337, 2503, 2574, 2653, 2680, 2500],
      commits: [
        "9dc9ec95",
        "ba7ed4f8",
        "bcbe82ac",
        "0123da96",
        "1da41a6d",
        "2e7f5f9c",
      ],
      action: { kind: "route", pathSuffix: "/settings/phones" },
    });
    expect(NODE_BY_ID["agent-cli-diagnostics-dryrun-v015"]).toMatchObject({
      lineageId: "workbench",
      prs: [2672, 2712, 2584],
      commits: ["91a7221f", "4118328a", "791a74ff"],
      action: { kind: "route", pathSuffix: "/settings/tools/cli-tools" },
    });
    expect(NODE_BY_ID["meeting-workspace-3view-v015"]).toMatchObject({
      lineageId: "knowledge",
      prs: [2583, 2567],
      commits: ["995063f3", "03610ae6"],
      action: { kind: "route", pathSuffix: "/library/meetings" },
    });
    expect(NODE_BY_ID["standalone-unified-gateway-v015"]).toMatchObject({
      lineageId: "sovereignty",
      prs: [2555, 2261, 2659],
      commits: ["542ea0b2", "493fecf3", "489325f4"],
      action: { kind: "route", pathSuffix: "/settings/gateway" },
    });
    expect(NODE_BY_ID["everyday-mode-declutter-v015"]).toMatchObject({
      lineageId: "craft",
      prs: [2634, 2635, 2641, 2645, 2533, 2590],
      commits: [
        "35e643bc",
        "19ac2e35",
        "7bd1f3f0",
        "17a9a721",
        "eafb3cdf",
        "ac0f8dda",
      ],
      action: {
        kind: "route",
        pathSuffix: "/settings/general",
        labelKey: "actionOpenGeneralSettings",
      },
    });
    for (const node of v015) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-27");
    }

    const v016 = EVOLUTION_NODES.filter((node) => node.version === "v0.16.0");
    expect(v016.map((node) => node.id)).toEqual([
      "artifact-diff-offline-export-v016",
      "personal-voice-vocab-wiki-v016",
      "calm-composer-activity-summary-v016",
      "offline-dictation-capsule-v016",
      "ops-canvas-context-zones-v016",
      "automations-quota-approval-guard-v016",
      "cua-blocked-apps-privacy-v016",
      "omlx-prefill-abort-keychain-v016",
      "cli-brief-catchup-preflight-v016",
      "airgap-security-perf-tlc-v016",
      "android-hexagon-voice-continuity-v016",
      "live-studio-pocket-ensemble-v016",
    ]);
    expect(NODE_BY_ID["artifact-diff-offline-export-v016"]).toMatchObject({
      lineageId: "knowledge",
      prominence: "anchor",
      prs: [2728],
      commits: ["2a811c2e"],
      action: {
        kind: "route",
        pathSuffix: "/rooms",
        labelKey: "actionOpenRooms",
      },
    });
    expect(NODE_BY_ID["personal-voice-vocab-wiki-v016"]).toMatchObject({
      lineageId: "knowledge",
      prs: [2756, 2778, 2763],
      commits: ["e779aa69", "5751b815", "f25b2dcf"],
      action: {
        kind: "info",
        repoPath: "docs/anarlog-wave1-contract.md",
        prNumber: 2756,
      },
    });
    expect(NODE_BY_ID["offline-dictation-capsule-v016"]).toMatchObject({
      lineageId: "craft",
      platforms: ["desktop"],
      prs: [2785, 2773, 2650],
      commits: ["7c904e2e", "7236a842", "7a2b571f"],
      action: {
        kind: "info",
        repoPath: "docs/anarlog-wave2-contract.md",
        prNumber: 2785,
      },
    });
    expect(NODE_BY_ID["calm-composer-activity-summary-v016"]).toMatchObject({
      lineageId: "craft",
      prominence: "anchor",
      prs: [2638, 2286, 2668, 2733, 2678, 2679],
      commits: [
        "85dc0656",
        "19eef9d1",
        "4773fbf2",
        "ee8ac6d1",
        "b8062c5b",
        "510a04a3",
      ],
    });
    expect(NODE_BY_ID["ops-canvas-context-zones-v016"]).toMatchObject({
      lineageId: "orchestration",
      labFeatureId: "live-studio",
      prs: [2732, 2755, 2781],
      commits: ["c8637963", "6d993bdf", "a4f9b150"],
      action: {
        kind: "lab-route",
        featureId: "live-studio",
        pathSuffix: "/studio",
      },
    });
    expect(NODE_BY_ID["cua-blocked-apps-privacy-v016"]).toMatchObject({
      lineageId: "sovereignty",
      prs: [2577, 2591],
      commits: ["f7335d1e", "33acc9d6"],
      action: {
        kind: "route",
        pathSuffix: "/settings/computers?tab=computer-use",
        labelKey: "actionOpenComputers",
      },
    });
    expect(NODE_BY_ID["cli-brief-catchup-preflight-v016"]).toMatchObject({
      lineageId: "workbench",
      prs: [2730, 2765, 2771, 2661, 2784],
      commits: ["5ee7abd7", "e4388699", "d69a8e46", "8321c6f0", "964e58b4"],
      action: { kind: "route", pathSuffix: "/settings/tools/cli-tools" },
      secondaryAction: {
        kind: "terminal",
        labelKey: "actionOpenTerminal",
      },
    });
    expect(NODE_BY_ID["android-hexagon-voice-continuity-v016"]).toMatchObject({
      lineageId: "horizon",
      platforms: ["android", "ios"],
      prs: [2758, 2701, 2760, 2766],
      commits: ["d92d177e", "3f7eac3f", "ca36fa09", "5eb52493"],
      action: { kind: "route", pathSuffix: "/settings/phones" },
    });
    for (const node of v016) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-27");
    }

    const v0161 = EVOLUTION_NODES.filter((node) => node.version === "v0.16.1");
    expect(v0161.map((node) => node.id)).toEqual([
      "html-artifact-preview-workbench-v0161",
      "personal-pulse-v2-engine-v0161",
      "everyday-mode-models-hub-v0161",
      "agent-activity-loading-ring-v0161",
      "ops-canvas-workflow-templates-v0161",
      "meeting-call-detector-focus-voice-v0161",
      "win11-sandbox-execute-security-v0161",
      "local-models-abort-omlx-hardening-v0161",
      "cli-mcp-perf-upstream-sync151-v0161",
      "airgap-browser-sandbox-durability-v0161",
      "android-native-ux-privacy-wave-v0161",
      "ci-guard70-release-hardening-v0161",
    ]);
    expect(NODE_BY_ID["html-artifact-preview-workbench-v0161"]).toMatchObject({
      lineageId: "knowledge",
      prominence: "anchor",
      prs: [2858, 2886],
      commits: ["36a9e66b", "c74b1c77"],
      action: {
        kind: "route",
        pathSuffix: "/rooms",
        labelKey: "actionOpenRooms",
      },
    });
    expect(NODE_BY_ID["personal-pulse-v2-engine-v0161"]).toMatchObject({
      lineageId: "knowledge",
      prs: [2772, 2787, 2947],
      commits: ["6db9f189", "fa907546", "a0d0e35f"],
      action: {
        kind: "info",
        repoPath: "docs/personal-pulse-v2-contract.md",
        prNumber: 2772,
      },
    });
    expect(NODE_BY_ID["everyday-mode-models-hub-v0161"]).toMatchObject({
      lineageId: "craft",
      prominence: "anchor",
      prs: [2780, 2777, 2847, 2587, 2946],
      commits: ["e3217df1", "8e18b0e2", "ac6d51ca", "1886775a", "3115c30a"],
      action: { kind: "route", pathSuffix: "/settings/models" },
      secondaryAction: {
        kind: "route",
        pathSuffix: "/settings/general",
        labelKey: "actionOpenGeneralSettings",
      },
    });
    expect(NODE_BY_ID["agent-activity-loading-ring-v0161"]).toMatchObject({
      lineageId: "craft",
      prs: [2791, 2786, 2842, 2936],
      commits: ["925d38ac", "70141a03", "915837d5", "e20d43ff"],
      action: {
        kind: "route",
        pathSuffix: "/rooms",
        labelKey: "actionOpenRooms",
      },
    });
    expect(NODE_BY_ID["ops-canvas-workflow-templates-v0161"]).toMatchObject({
      lineageId: "orchestration",
      labFeatureId: "live-studio",
      prs: [2731, 2674, 2839, 2937],
      commits: ["572b3659", "0896a131", "184efd8d", "b6e0ec9f"],
      action: {
        kind: "info",
        repoPath: "docs/ops-canvas-phase3-contract.md",
        prNumber: 2731,
      },
    });
    expect(NODE_BY_ID["meeting-call-detector-focus-voice-v0161"]).toMatchObject(
      {
        lineageId: "orchestration",
        platforms: ["desktop"],
        prs: [2809, 2870, 2944],
        commits: ["12fb1517", "81ea70bf", "d02b0e65"],
        action: {
          kind: "info",
          repoPath: "docs/anarlog-wave2-contract.md",
          prNumber: 2809,
        },
      },
    );
    expect(NODE_BY_ID["win11-sandbox-execute-security-v0161"]).toMatchObject({
      lineageId: "sovereignty",
      platforms: ["desktop"],
      prs: [2857, 2843, 2876, 2932, 2846, 2848, 2939, 2793, 2852],
      action: {
        kind: "info",
        repoPath:
          "apps/computer/local-daemon/internal/process/sandbox/sandbox_windows_acl.go",
        prNumber: 2857,
      },
    });
    expect(NODE_BY_ID["local-models-abort-omlx-hardening-v0161"]).toMatchObject(
      {
        lineageId: "sovereignty",
        prs: [2811, 2734, 2881, 2882, 2869, 2878, 2900, 2940, 2856, 2895],
        action: {
          kind: "info",
          repoPath: "docs/local-inference.md",
          prNumber: 2811,
        },
      },
    );
    expect(NODE_BY_ID["cli-mcp-perf-upstream-sync151-v0161"]).toMatchObject({
      lineageId: "workbench",
      prs: [
        2651, 2828, 2865, 2790, 2666, 2792, 2829, 2867, 2901, 2949, 2850, 2874,
        2891,
      ],
      action: { kind: "terminal" },
    });
    expect(NODE_BY_ID["android-native-ux-privacy-wave-v0161"]).toMatchObject({
      lineageId: "horizon",
      platforms: ["android"],
      prs: [2776, 2820, 2931, 2894, 2953],
      commits: ["10250ba3", "42f764e3", "98599e5c", "c1769d1e", "698a2b91"],
      action: {
        kind: "info",
        repoPath:
          "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/LockScreenNotificationPrivacyPolicy.kt",
        prNumber: 2776,
      },
    });
    expect(NODE_BY_ID["ci-guard70-release-hardening-v0161"]).toMatchObject({
      lineageId: "horizon",
      prs: [
        2860, 2872, 2885, 2933, 2950, 2831, 2783, 2808, 2832, 2838, 2890, 2892,
      ],
      action: {
        kind: "info",
        repoPath:
          "evolution/guards/wave6-post1846-dsh-hub-clitools-ratchet.mjs",
        prNumber: 2885,
      },
    });
    for (const node of v0161) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-28");
    }

    const v0162 = EVOLUTION_NODES.filter((node) => node.version === "v0.16.2");
    expect(v0162.map((node) => node.id)).toEqual([
      "personal-pulse-v2-ui-v0162",
      "voice-vocab-wiki-languages-ui-v0162",
      "live-studio-tower-60fps-camera-v0162",
      "calm-motion-undo-trash-lookaround-v0162",
      "mcp-diagnosis-sponsor-confirm-v0162",
      "html-workbench-channel-dock-v0162",
      "library-gallery-cli-parity-v0162",
      "desktop-dictation-win11-uia-cli-v0162",
      "chaos-qa-r10-security-resilience-v0162",
    ]);
    expect(NODE_BY_ID["personal-pulse-v2-ui-v0162"]).toMatchObject({
      lineageId: "knowledge",
      prominence: "anchor",
      prs: [3016, 3053],
      commits: ["fcb4671a", "44c22d1f"],
      action: { kind: "route", pathSuffix: "/moments" },
    });
    expect(NODE_BY_ID["voice-vocab-wiki-languages-ui-v0162"]).toMatchObject({
      lineageId: "knowledge",
      prs: [2971],
      commits: ["5b88c6f7"],
      action: { kind: "route", pathSuffix: "/settings/voice" },
    });
    expect(NODE_BY_ID["live-studio-tower-60fps-camera-v0162"]).toMatchObject({
      lineageId: "horizon",
      prominence: "anchor",
      labFeatureId: "live-studio",
      prs: [3051],
      commits: ["57479efb"],
      action: {
        kind: "lab-route",
        featureId: "live-studio",
        pathSuffix: "/studio",
      },
    });
    expect(NODE_BY_ID["calm-motion-undo-trash-lookaround-v0162"]).toMatchObject(
      {
        lineageId: "craft",
        prominence: "anchor",
        platforms: ["web", "desktop", "android", "ios"],
        prs: [3068, 3078, 3069],
        commits: ["93680a0c", "1cea3d82", "2e844f5f"],
        action: { kind: "route", pathSuffix: "/library" },
      },
    );
    expect(NODE_BY_ID["mcp-diagnosis-sponsor-confirm-v0162"]).toMatchObject({
      lineageId: "orchestration",
      prominence: "anchor",
      prs: [2736, 2970, 3006],
      commits: ["856f4dc5", "c13eb683", "fe370d41"],
      action: {
        kind: "route",
        pathSuffix: "/rooms",
        labelKey: "actionOpenRooms",
      },
    });
    expect(NODE_BY_ID["html-workbench-channel-dock-v0162"]).toMatchObject({
      lineageId: "knowledge",
      prs: [2935, 2969],
      commits: ["fcb53212", "db981a34"],
      action: {
        kind: "route",
        pathSuffix: "/rooms",
        labelKey: "actionOpenRooms",
      },
    });
    expect(NODE_BY_ID["library-gallery-cli-parity-v0162"]).toMatchObject({
      lineageId: "workbench",
      prominence: "anchor",
      prs: [2959, 3005],
      commits: ["a23aa4db", "02cdeb31"],
      action: { kind: "terminal" },
    });
    expect(NODE_BY_ID["desktop-dictation-win11-uia-cli-v0162"]).toMatchObject({
      lineageId: "craft",
      platforms: ["desktop"],
      prs: [2957, 3007, 3055, 3071, 3064, 2851],
      commits: [
        "dad83d0f",
        "4feee351",
        "243d2d56",
        "21a7528a",
        "91bc9f06",
        "342f87e9",
      ],
      action: {
        kind: "info",
        repoPath:
          "apps/desktop/src/main/global-dictation-lingerx/audio-capture.ts",
        prNumber: 2957,
      },
    });
    expect(NODE_BY_ID["chaos-qa-r10-security-resilience-v0162"]).toMatchObject({
      lineageId: "sovereignty",
      prominence: "anchor",
      platforms: ["web", "desktop", "android", "ios"],
      prs: [
        3075, 3076, 3060, 3021, 3059, 3052, 3017, 3074, 3079, 2966, 3054, 3058,
        3072,
      ],
      action: {
        kind: "info",
        repoPath:
          "apps/computer/local-daemon/internal/privacy/airlock_json_strict.go",
        prNumber: 3076,
      },
    });
    for (const node of v0162) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-29");
    }

    const v0163 = EVOLUTION_NODES.filter((node) => node.version === "v0.16.3");
    expect(v0163.map((node) => node.id)).toEqual([
      "standalone-gateway-setup-launch-v0163",
      "localmedia-binding-cua-memory-atomic-v0163",
    ]);
    expect(NODE_BY_ID["standalone-gateway-setup-launch-v0163"]).toMatchObject({
      lineageId: "sovereignty",
      prominence: "anchor",
      platforms: ["desktop"],
      prs: [3087],
      commits: ["9dea06e9"],
      action: {
        kind: "info",
        repoPath: "apps/desktop/src/shell/gateway.html",
        prNumber: 3087,
      },
    });
    expect(
      NODE_BY_ID["localmedia-binding-cua-memory-atomic-v0163"],
    ).toMatchObject({
      lineageId: "workbench",
      prs: [3085, 3082, 3081, 3073],
      commits: ["14e42c9b", "3adc521e", "1d0f948e", "95e00b16"],
      action: {
        kind: "info",
        repoPath: "apps/teamhub/internal/localmedia/gateway.go",
        prNumber: 3085,
      },
    });
    for (const node of v0163) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-29");
    }

    const v0164 = EVOLUTION_NODES.filter((node) => node.version === "v0.16.4");
    expect(v0164.map((node) => node.id)).toEqual([
      "standalone-gateway-mode-readiness-v0164",
      "win11-mcpproxy-shadowgit-probe-v0164",
    ]);
    expect(NODE_BY_ID["standalone-gateway-mode-readiness-v0164"]).toMatchObject(
      {
        lineageId: "sovereignty",
        prominence: "anchor",
        platforms: ["desktop"],
        prs: [3092],
        commits: ["6cbe0743", "c07a2d67"],
        action: {
          kind: "info",
          repoPath: "apps/desktop/src/shell/gateway.html",
          prNumber: 3092,
        },
      },
    );
    expect(NODE_BY_ID["win11-mcpproxy-shadowgit-probe-v0164"]).toMatchObject({
      lineageId: "workbench",
      platforms: ["desktop"],
      prs: [3086, 3083],
      commits: ["00c4f29b", "fe615713"],
      action: {
        kind: "info",
        repoPath:
          "apps/computer/local-daemon/internal/linger/mcpproxy/stdio.go",
        prNumber: 3086,
      },
    });
    for (const node of v0164) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-29");
    }

    const v0165 = EVOLUTION_NODES.filter((node) => node.version === "v0.16.5");
    expect(v0165.map((node) => node.id)).toEqual([
      "standalone-gateway-live-language-v0165",
    ]);
    expect(NODE_BY_ID["standalone-gateway-live-language-v0165"]).toMatchObject({
      lineageId: "sovereignty",
      prominence: "anchor",
      platforms: ["desktop"],
      prs: [3129],
      commits: ["549ebf8b", "1884c351"],
      parentIds: ["standalone-gateway-mode-readiness-v0164"],
      action: {
        kind: "info",
        repoPath: "apps/desktop/src/shell/gateway.html",
        prNumber: 3129,
      },
    });
    for (const node of v0165) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-29");
    }

    const v0166 = EVOLUTION_NODES.filter((node) => node.version === "v0.16.6");
    expect(v0166.map((node) => node.id)).toEqual([
      "standalone-gateway-theme-airgap-sync-v0166",
    ]);
    expect(
      NODE_BY_ID["standalone-gateway-theme-airgap-sync-v0166"],
    ).toMatchObject({
      lineageId: "sovereignty",
      prominence: "anchor",
      platforms: ["desktop"],
      prs: [3177],
      commits: ["7f5659ef"],
      parentIds: ["standalone-gateway-live-language-v0165"],
      action: {
        kind: "info",
        repoPath: "apps/desktop/src/shell/gateway.html",
        prNumber: 3177,
      },
    });
    for (const node of v0166) {
      expect(node.status).toBe("released");
      expect(node.date).toBe("2026-12-29");
    }

    const v0170 = EVOLUTION_NODES.filter((node) => node.version === "v0.17.0");
    expect(v0170.map((node) => node.id)).toEqual([
      "self-hosted-models-reuse-vlm-recovery-v017",
      "omlx-wave2-sampling-bench-idle-ttl-v017",
      "memory-arbiter-24gb-lan-offload-v017",
      "privacy-airlock-loopback-strict-hardening-v017",
      "local-plugins-ecosystem-v017",
      "mcp-tools-baseline-owner-approval-v017",
      "desktop-point-chat-recapture-quick-panel-v017",
      "usage-insights-cache-heatmap-quota-v017",
      "library-meetings-full-cli-parity-v017",
      "localvault-search-modes-routines-preflight-v017",
      "another-me-top-right-notice-canvas-60fps-v017",
      "doc-preview-origin-staged-shell-updates-v017",
      "mobile-pulse-brief-vocab-wiki-v017",
      "mobile-edge-sse-streaming-offline-banner-v017",
      "cross-device-computer-pin-withdrawal-scrub-v017",
      "long-context-compaction-breaker-isolation-v017",
    ]);
    expect(new Set(v0170.map((node) => node.lineageId))).toEqual(
      new Set(EVOLUTION_LINEAGE_IDS),
    );
    expect(
      NODE_BY_ID["self-hosted-models-reuse-vlm-recovery-v017"],
    ).toMatchObject({
      lineageId: "sovereignty",
      prominence: "anchor",
      platforms: ["desktop", "web"],
      prs: [2866, 3350],
      action: { kind: "route", pathSuffix: "/settings/models" },
    });
    expect(NODE_BY_ID["omlx-wave2-sampling-bench-idle-ttl-v017"]).toMatchObject(
      {
        lineageId: "sovereignty",
        prominence: "anchor",
        platforms: ["desktop"],
        action: {
          kind: "info",
          repoPath:
            "apps/computer/local-daemon/internal/localmodels/omlx_presets_v2_lingerx.go",
          prNumber: 3278,
        },
      },
    );
    expect(NODE_BY_ID["mobile-pulse-brief-vocab-wiki-v017"]).toMatchObject({
      lineageId: "horizon",
      prominence: "anchor",
      platforms: ["android", "ios"],
      prs: [3228, 3247],
      action: {
        kind: "info",
        repoPath: "mobile/corebridge/personal_pulse_actions.go",
        prNumber: 3228,
      },
    });
    expect(
      NODE_BY_ID["mobile-edge-sse-streaming-offline-banner-v017"],
    ).toMatchObject({
      lineageId: "horizon",
      prominence: "anchor",
      platforms: ["android", "ios"],
      prs: [3285, 3340, 3100, 3334],
      action: {
        kind: "info",
        repoPath: "mobile/internal/edgemodel/bridge_stream.go",
        prNumber: 3285,
      },
    });
    for (const node of v0170) {
      expect(node.status).toBe("released");
      expect(node.date).toBe(GENESIS_TELEMETRY.latestReleaseDate);
    }

    const repoRoot = path.resolve(webSrcRoot, "../../..");
    for (const node of [
      ...v0162,
      ...v0163,
      ...v0164,
      ...v0165,
      ...v0166,
      ...v0170,
    ]) {
      if (node.action.kind === "info") {
        expect(
          existsSync(path.join(repoRoot, node.action.repoPath)),
          `missing info repoPath ${node.action.repoPath} on ${node.id}`,
        ).toBe(true);
      }
    }

    const recent = EVOLUTION_NODES.filter((node) => node.recentDelta);
    expect(recent).toHaveLength(16);
    expect(recent).toEqual(v0170);

    expect(EVOLUTION_EPOCHS.map((epoch) => epoch.id)).toEqual([
      ...EVOLUTION_EPOCH_IDS,
    ]);
    expect(EVOLUTION_LINEAGES.map((lineage) => lineage.id)).toEqual([
      ...EVOLUTION_LINEAGE_IDS,
    ]);

    const seenIds = new Set<string>();
    for (const node of EVOLUTION_NODES) {
      expect(seenIds.has(node.id), `duplicate node id: ${node.id}`).toBe(false);
      seenIds.add(node.id);
      expect(EVOLUTION_EPOCH_IDS).toContain(node.epochId);
      expect(EVOLUTION_LINEAGE_IDS).toContain(node.lineageId);
      expect(
        node.prs.length,
        `${node.id} must cite at least one PR`,
      ).toBeGreaterThan(0);
      for (const pr of node.prs) {
        expect(Number.isInteger(pr) && pr > 0).toBe(true);
      }
      for (const commit of node.commits) {
        expect(commit).toMatch(/^[0-9a-f]{7,12}$/u);
      }
      expect(node.platforms.length).toBeGreaterThan(0);
    }
  });

  it("never skips v0.6.0 through v0.17.0 on the Genesis spine ruler and auto-derives future minors", () => {
    const labels = buildSpineTicks("v0.17.0").map((tick) => tick.label);
    expect(labels).toEqual([
      "PR #4",
      "v0.1.0",
      "v0.2.0",
      "v0.3.3",
      "v0.4.0",
      "v0.5.0",
      "v0.6.0",
      "v0.7.0",
      "v0.8.0",
      "v0.9.0",
      "v0.10.0",
      "v0.11.0",
      "v0.12.0",
      "v0.13.0",
      "v0.14.0",
      "v0.15.0",
      "v0.16.6",
      "v0.17.0",
    ]);
    expect(buildSpineTicks().find((t) => t.isNow)).toMatchObject({
      label: "v0.17.0",
      focusNodeId: "self-hosted-models-reuse-vlm-recovery-v017",
    });
    expect(buildSpineTicks("v0.16.6").find((t) => t.isNow)).toMatchObject({
      label: "v0.16.6",
      focusNodeId: "standalone-gateway-theme-airgap-sync-v0166",
    });
    expect(buildSpineTicks("v0.16.0").find((t) => t.isNow)).toMatchObject({
      label: "v0.16.0",
      focusNodeId: "standalone-gateway-theme-airgap-sync-v0166",
    });
    expect(buildSpineTicks("v0.15.0").find((t) => t.isNow)).toMatchObject({
      label: "v0.15.0",
      focusNodeId: "agent-ops-canvas-v015",
    });
    expect(buildSpineTicks("v0.14.0").find((t) => t.isNow)).toMatchObject({
      label: "v0.14.0",
      focusNodeId: "model-storage-v014",
    });
    expect(buildSpineTicks("v0.13.0").find((t) => t.isNow)?.label).toBe(
      "v0.13.0",
    );

    // Running on a newer future version preserves every prior minor tick
    const futureLabels = buildSpineTicks("0.18.0").map((tick) => tick.label);
    expect(futureLabels).toEqual([...labels, "v0.18.0"]);

    // Auto-derivation picks up new minor versions added to nodes without duplicating existing ones
    const synthetic = deriveFormalSpineReleases([
      ...EVOLUTION_NODES,
      {
        ...EVOLUTION_NODES[0]!,
        id: "synthetic-v0180",
        version: "v0.18.0",
        epochId: "craft",
        status: "released",
      },
    ]);
    expect(synthetic.map((r) => r.label)).toEqual(futureLabels);
    expect(FORMAL_SPINE_RELEASES.every((r) => Boolean(r.focusNodeId))).toBe(
      true,
    );
    for (const release of FORMAL_SPINE_RELEASES) {
      if (release.focusNodeId) {
        expect(NODE_BY_ID[release.focusNodeId]).toBeDefined();
      }
    }
  });

  it("matches semantic minor series strictly without prefix collisions across single-, double-, and triple-digit minors (#2009)", () => {
    expect(parseVersionMinorSeries("v0.1.0")).toEqual([0, 1]);
    expect(parseVersionMinorSeries("0.1.2")).toEqual([0, 1]);
    expect(parseVersionMinorSeries("v0.10.0")).toEqual([0, 10]);
    expect(parseVersionMinorSeries("0.10.4")).toEqual([0, 10]);
    expect(parseVersionMinorSeries("V0.12.0-beta.1")).toEqual([0, 12]);
    expect(parseVersionMinorSeries("v0.100.0")).toEqual([0, 100]);
    expect(parseVersionMinorSeries("v1.10.0")).toEqual([1, 10]);
    expect(parseVersionMinorSeries("v0.1")).toEqual([0, 1]);
    expect(parseVersionMinorSeries("PR #4")).toBeNull();
    expect(parseVersionMinorSeries("v0.1abc")).toBeNull();
    expect(parseVersionMinorSeries("v0.1.")).toBeNull();
    expect(parseVersionMinorSeries("v0.1.0.1")).toBeNull();
    expect(parseVersionMinorSeries("")).toBeNull();
    expect(parseVersionMinorSeries(undefined)).toBeNull();

    expect(formatVersionMinorKey("0.10.4")).toBe("v0.10");
    expect(formatVersionMinorKey("V0.1.2")).toBe("v0.1");
    expect(formatVersionMinorKey("PR #4")).toBeNull();

    // Negative: double/triple-digit minors never collide with v0.1 or v1.1
    for (const version of [
      "v0.10.0",
      "0.10.0",
      "v0.10.4",
      "v0.11.0",
      "v0.12.0",
      "v0.12.3",
      "v0.100.0",
      "v1.10.0",
    ]) {
      expect(matchesVersionMinorSeries(version, "v0.1")).toBe(false);
      expect(matchesVersionMinorSeries(version, "v0.1.0")).toBe(false);
    }
    expect(matchesVersionMinorSeries("v1.10.0", "v1.1")).toBe(false);
    expect(matchesVersionMinorSeries("v0.100.0", "v0.10")).toBe(false);

    // Positive: v0.1.x matches v0.1 and never matches v0.10/v0.11/v0.12/v0.100/v1.1
    for (const version of ["v0.1.0", "0.1.0", "v0.1.1", "v0.1.2", "v0.1.9"]) {
      expect(matchesVersionMinorSeries(version, "v0.1")).toBe(true);
      expect(matchesVersionMinorSeries(version, "v0.10")).toBe(false);
      expect(matchesVersionMinorSeries(version, "v0.11")).toBe(false);
      expect(matchesVersionMinorSeries(version, "v0.12")).toBe(false);
      expect(matchesVersionMinorSeries(version, "v0.100")).toBe(false);
      expect(matchesVersionMinorSeries(version, "v1.1")).toBe(false);
    }

    // Spine uniqueness: every version activates at most one tick across full + extended spines
    const extendedReleases: readonly FormalSpineRelease[] = [
      ...deriveFormalSpineReleases(),
      { label: "v0.100.0", epochId: "craft", versionMatch: "v0.100" },
      { label: "v1.1.0", epochId: "craft", versionMatch: "v1.1" },
      { label: "v1.10.0", epochId: "craft", versionMatch: "v1.10" },
    ];
    const extendedTicks = buildSpineTicks("v0.13.0", extendedReleases);
    const expectations: ReadonlyArray<readonly [string, string]> = [
      ["PR #4", "PR #4"],
      ["v0.1.0", "v0.1.0"],
      ["0.1.0", "v0.1.0"],
      ["v0.1.1", "v0.1.0"],
      ["v0.1.9", "v0.1.0"],
      ["v0.9.0", "v0.9.0"],
      ["v0.10.0", "v0.10.0"],
      ["0.10.0", "v0.10.0"],
      ["v0.10.4", "v0.10.0"],
      ["v0.11.0", "v0.11.0"],
      ["v0.12.0", "v0.12.0"],
      ["v0.13.0", "v0.13.0"],
      ["v0.14.0", "v0.14.0"],
      ["v0.15.0", "v0.15.0"],
      ["v0.16.0", "v0.16.6"],
      ["v0.16.1", "v0.16.6"],
      ["v0.16.2", "v0.16.6"],
      ["v0.16.3", "v0.16.6"],
      ["v0.16.4", "v0.16.6"],
      ["v0.16.5", "v0.16.6"],
      ["v0.16.6", "v0.16.6"],
      ["v0.17.0", "v0.17.0"],
      ["v0.17.1", "v0.17.0"],
      ["v0.100.0", "v0.100.0"],
      ["v1.1.0", "v1.1.0"],
      ["v1.10.0", "v1.10.0"],
    ];
    for (const [candidate, expectedTick] of expectations) {
      const matched = extendedTicks
        .filter((tick) => matchesSpineTickVersion(candidate, tick))
        .map((tick) => tick.label);
      expect(matched, `candidate ${candidate}`).toEqual([expectedTick]);
    }

    // Patch currentVersionTag collapses onto its existing minor tick without duplicating it
    const patchNowTicks = buildSpineTicks("0.13.1");
    expect(
      patchNowTicks.filter((tick) => tick.versionMatch === "v0.13"),
    ).toHaveLength(1);
    const nowTick = patchNowTicks.find((tick) => tick.isNow);
    expect(nowTick?.label).toBe("v0.13.1");
    expect(nowTick?.focusNodeId).toBe("multimodal-hub-hardware-fit-v013");

    // Exact-version anchor resolution distinguishes patch releases within a shared minor series
    expect(resolveReleaseAnchorNode("v0.17.0")?.id).toBe(
      "self-hosted-models-reuse-vlm-recovery-v017",
    );
    expect(resolveReleaseAnchorNode("v0.16.6")?.id).toBe(
      "standalone-gateway-theme-airgap-sync-v0166",
    );
    expect(resolveReleaseAnchorNode("v0.16.5")?.id).toBe(
      "standalone-gateway-live-language-v0165",
    );
    expect(resolveReleaseAnchorNode("v0.16.4")?.id).toBe(
      "standalone-gateway-mode-readiness-v0164",
    );
    expect(resolveReleaseAnchorNode("v0.16.3")?.id).toBe(
      "standalone-gateway-setup-launch-v0163",
    );
    expect(resolveReleaseAnchorNode("v0.16.2")?.id).toBe(
      "personal-pulse-v2-ui-v0162",
    );
    expect(resolveReleaseAnchorNode("v0.16.1")?.id).toBe(
      "html-artifact-preview-workbench-v0161",
    );
    expect(resolveReleaseAnchorNode("v0.16.0")?.id).toBe(
      "artifact-diff-offline-export-v016",
    );
    expect(resolveReleaseAnchorNode("v0.15.0")?.id).toBe(
      "agent-ops-canvas-v015",
    );
    expect(resolveReleaseAnchorNode("v0.14.0")?.id).toBe("model-storage-v014");
    expect(resolveReleaseAnchorNode("v0.3.0")?.id).toBe("omlx-silicon-24gb");
    expect(
      resolveReleaseAnchorNode("v0.3.0", EVOLUTION_NODES, { exactOnly: true }),
    ).toBeUndefined();
  });

  it("strictly isolates open Horizon PRs inside the Horizon epoch", () => {
    for (const node of EVOLUTION_NODES) {
      if (node.status === "horizon") {
        expect(node.epochId, `${node.id} must stay in horizon epoch`).toBe(
          "horizon",
        );
        expect(node.action.kind).toBe("external-pr");
      } else {
        expect(
          node.epochId,
          `${node.id} cannot live in horizon epoch`,
        ).not.toBe("horizon");
      }
    }
  });

  it("forms an acyclic forward-flowing causal DAG across epochs", () => {
    const epochRank = new Map(
      EVOLUTION_EPOCH_IDS.map((id, index) => [id, index]),
    );
    for (const node of EVOLUTION_NODES) {
      for (const parentId of node.parentIds ?? []) {
        const parent = NODE_BY_ID[parentId];
        expect(
          parent,
          `missing parent ${parentId} on ${node.id}`,
        ).toBeDefined();
        expect(parentId).not.toBe(node.id);
        expect(
          epochRank.get(parent!.epochId)!,
          `${parentId} (${parent!.epochId}) must precede or match ${node.id} (${node.epochId})`,
        ).toBeLessThanOrEqual(epochRank.get(node.epochId)!);
      }
    }

    // Cycle check via DFS coloring.
    const state = new Map<string, "visiting" | "done">();
    const visit = (id: string) => {
      const current = state.get(id);
      if (current === "done") return;
      expect(current, `cycle detected at ${id}`).not.toBe("visiting");
      state.set(id, "visiting");
      for (const parentId of NODE_BY_ID[id]?.parentIds ?? []) {
        visit(parentId);
      }
      state.set(id, "done");
    };
    for (const node of EVOLUTION_NODES) {
      visit(node.id);
    }

    const closure = computeCausalClosure("network-activity-telemetry");
    expect(closure.ancestors.has("privacy-airlock-magpie")).toBe(true);
    expect(closure.ancestors.has("omlx-silicon-24gb")).toBe(true);
    expect(closure.ancestors.has("magpie-cockpit")).toBe(true);
    expect(closure.descendants.has("horizon-agent-migration")).toBe(true);

    const trail = buildLineageTrail("privacy-airlock-magpie");
    expect(trail.ancestors.map((n) => n.id)).toEqual([
      "magpie-cockpit",
      "omlx-silicon-24gb",
    ]);
    expect(trail.descendants.map((n) => n.id)).toContain(
      "network-activity-telemetry",
    );
  });

  it("verifies every primary and secondary in-app route target exists in router.tsx and calibrated CTAs match destinations", () => {
    const validRoutes = extractDeclaredTenantRoutes();
    const validLabIds = new Set<string>(EXPERIMENTAL_FEATURE_IDS);

    for (const node of EVOLUTION_NODES) {
      if (node.labFeatureId) {
        expect(
          validLabIds.has(node.labFeatureId),
          `unknown labFeatureId ${node.labFeatureId} on ${node.id}`,
        ).toBe(true);
      }
      if (node.action.kind === "route" || node.action.kind === "lab-route") {
        const basePath = node.action.pathSuffix.split("?")[0]!;
        expect(
          validRoutes.has(basePath),
          `route ${basePath} on ${node.id} not found in router.tsx`,
        ).toBe(true);
      }
      if (node.action.kind === "route" && node.action.labelKey) {
        expect(
          evolutionAtlasMessages[node.action.labelKey]?.source,
        ).toBeTruthy();
      }
      if (node.secondaryAction) {
        expect(
          evolutionAtlasMessages[node.secondaryAction.labelKey]?.source,
        ).toBeTruthy();
        if (node.secondaryAction.kind === "route") {
          const basePath = node.secondaryAction.pathSuffix.split("?")[0]!;
          expect(
            validRoutes.has(basePath),
            `secondary route ${basePath} on ${node.id} not found in router.tsx`,
          ).toBe(true);
        }
      }
      if (node.action.kind === "lab-route") {
        expect(validLabIds.has(node.action.featureId)).toBe(true);
      }
      if (node.action.kind === "desktop-shortcut") {
        expect(
          evolutionAtlasMessages[node.action.shortcutHintKey]?.source,
        ).toBeTruthy();
        if (node.action.fallbackPathSuffix) {
          const basePath = node.action.fallbackPathSuffix.split("?")[0]!;
          expect(validRoutes.has(basePath)).toBe(true);
        }
      }
    }

    // Calibrated CTA destination contracts
    expect(NODE_BY_ID["horizon-agent-migration"]?.action).toEqual({
      kind: "route",
      pathSuffix: "/settings/data",
    });
    expect(NODE_BY_ID["local-vaults-health-checkup"]?.action).toEqual({
      kind: "route",
      pathSuffix: "/settings/knowledge-vaults",
      labelKey: "actionOpenKnowledgeVaults",
    });
    expect(NODE_BY_ID["local-vaults-health-checkup"]?.secondaryAction).toEqual({
      kind: "route",
      pathSuffix: "/settings/models?checkup=open",
      labelKey: "actionOpenModelCheckup",
    });
    expect(NODE_BY_ID["custom-rail-town-polish"]?.action).toEqual({
      kind: "route",
      pathSuffix: "/settings/general",
    });
    expect(NODE_BY_ID["specialist-mobilization"]?.action).toEqual({
      kind: "route",
      pathSuffix: "/settings/data",
    });
    expect(NODE_BY_ID["cli-parity-tierc"]?.action).toEqual({
      kind: "terminal",
    });
    expect(NODE_BY_ID["horizon-my-helpers"]?.action).toEqual({
      kind: "helpers",
    });
    expect(NODE_BY_ID["horizon-restart-resume-l2"]?.action).toEqual({
      kind: "route",
      pathSuffix: "/settings/general",
    });
    expect(NODE_BY_ID["horizon-another-me-crew"]?.action).toEqual({
      kind: "route",
      pathSuffix: "/settings/my-rules",
    });
    expect(NODE_BY_ID["world-radio-compact-tabs"]?.action).toEqual({
      kind: "lab-route",
      featureId: "voice-companion-bot-fm",
      pathSuffix: "/radio",
    });
  });

  it("provides complete localized message definitions for every epoch, lineage, and node", () => {
    for (const epoch of EVOLUTION_EPOCHS) {
      expect(epochTitleMessage(epoch.id).source).toBeTruthy();
      expect(epochSubtitleMessage(epoch.id).source).toBeTruthy();
    }
    for (const lineage of EVOLUTION_LINEAGES) {
      expect(lineageTitleMessage(lineage.id).source).toBeTruthy();
      expect(lineageTaglineMessage(lineage.id).source).toBeTruthy();
    }
    for (const node of EVOLUTION_NODES) {
      const msgs = getNodeMessages(node.id);
      expect(msgs.title?.source, `missing title for ${node.id}`).toBeTruthy();
      expect(
        msgs.summary?.source,
        `missing summary for ${node.id}`,
      ).toBeTruthy();
      expect(msgs.before?.source, `missing before for ${node.id}`).toBeTruthy();
      expect(msgs.after?.source, `missing after for ${node.id}`).toBeTruthy();
    }
  });
});
