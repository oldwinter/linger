import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { EXPERIMENTAL_FEATURE_IDS } from "@/features/labs/experimental-features";

import {
  EVOLUTION_ATLAS_SCHEMA_VERSION,
  EVOLUTION_EPOCHS,
  EVOLUTION_EPOCH_IDS,
  EVOLUTION_LINEAGES,
  EVOLUTION_LINEAGE_IDS,
  EVOLUTION_NODES,
  GENESIS_TELEMETRY,
  NODE_BY_ID,
  buildLineageTrail,
  computeCausalClosure,
  resolveCurrentVersionTag,
} from "./evolution-manifest";
import {
  epochSubtitleMessage,
  epochTitleMessage,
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
    "/radio",
    "/library/wiki",
    "/library/pinned-cards",
    "/library/life-alchemy",
  ]);
  for (const raw of declaredPaths) {
    if (
      [
        "general",
        "my-rules",
        "skills",
        "shortcuts",
        "computers",
        "channels",
        "companion",
        "models",
        "modules",
        "system-models",
        "phones",
        "voice",
        "system",
        "privacy-router",
        "labs",
        "about",
      ].includes(raw)
    ) {
      normalized.add(`/settings/${raw}`);
    }
  }
  return normalized;
}

describe("evolution-atlas manifest invariants", () => {
  it("keeps schema version, epochs, lineages, and node IDs well-formed and unique", () => {
    expect(EVOLUTION_ATLAS_SCHEMA_VERSION).toBe(1);
    expect(GENESIS_TELEMETRY.latestReleaseTag).toBe("v0.6.0");
    expect(resolveCurrentVersionTag(undefined)).toBe("v0.6.0");
    expect(resolveCurrentVersionTag("0.0.0")).toBe("v0.6.0");
    expect(resolveCurrentVersionTag("0.6.0")).toBe("v0.6.0");
    expect(resolveCurrentVersionTag("0.7.1")).toBe("v0.7.1");
    expect(resolveCurrentVersionTag("v0.8.0-beta.1")).toBe("v0.8.0-beta.1");
    expect(NODE_BY_ID["horizon-my-helpers"]?.status).toBe("released");
    expect(NODE_BY_ID["horizon-my-helpers"]?.version).toBe("v0.6.0");
    expect(NODE_BY_ID["airgap-core-modules"]?.version).toBe("v0.6.0");
    expect(NODE_BY_ID["companion-cloud-e2ee"]?.version).toBe("v0.6.0");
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

    // Spot-check causal closure & trail ordering on an anchor milestone.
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

  it("verifies every in-app route target exists in router.tsx and every Lab ID exists in experimental-features.ts", () => {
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
      if (node.action.kind === "lab-route") {
        expect(validLabIds.has(node.action.featureId)).toBe(true);
      }
      if (node.id === "world-radio-compact-tabs") {
        expect(node.tier).toBe("labs");
        expect(node.labFeatureId).toBe("voice-companion-bot-fm");
        expect(node.action).toEqual({
          kind: "lab-route",
          featureId: "voice-companion-bot-fm",
          pathSuffix: "/radio",
        });
      }
      if (
        node.action.kind === "desktop-shortcut" &&
        node.action.fallbackPathSuffix
      ) {
        const basePath = node.action.fallbackPathSuffix.split("?")[0]!;
        expect(validRoutes.has(basePath)).toBe(true);
      }
    }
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
