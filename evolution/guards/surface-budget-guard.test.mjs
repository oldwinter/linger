import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkSurfaceBudgetGuard,
  countSourceLines,
  extractSettingsNavEntries,
  extractSettingsToolIds,
  isEmergencyHotfixExempt,
  isGeneratedSourceFile,
  isTestOrNonProductionPath,
  resolvePrLabels,
  SETTINGS_NAV_SCHEMA_FILE,
  SETTINGS_TOOLS_REGISTRY_FILE,
  WEB_FEATURES_DIR,
} from "./surface-budget-guard.mjs";
import { loadGuardBaseline } from "./wave4-static-analysis-helpers.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "surface-budget-guard.mjs");

function repeatLines(count, prefix = "export const line") {
  const lines = [];
  for (let i = 1; i <= count; i += 1) {
    lines.push(`${prefix}${i} = ${i};`);
  }
  return `${lines.join("\n")}\n`;
}

function makeNavSchemaSource(navIds, includeEnterprise = true) {
  const items = navIds
    .map((id) => `      { icon: Icon, label: m.x, to: "${id}" },`)
    .join("\n");
  const enterprise = includeEnterprise
    ? `export const SETTINGS_ENTERPRISE_ITEM_SCHEMA = { icon: Icon, label: m.ent, to: "enterprise" };\n`
    : "";
  return `export const SETTINGS_NAV_GROUPS = [\n  {\n    id: "core",\n    items: [\n${items}\n    ],\n  },\n];\n${enterprise}`;
}

function makeToolsRegistrySource(toolIds) {
  const entries = toolIds.map((id) => `  "${id}",`).join("\n");
  return `export const SETTINGS_TOOL_IDS = [\n${entries}\n] as const;\n`;
}

function withSyntheticRepo(
  { features, navIds, includeEnterprise = true, toolIds, files = {} },
  fn,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-surface-budget-"));
  try {
    for (const feature of features) {
      fs.mkdirSync(path.join(dir, WEB_FEATURES_DIR, feature), {
        recursive: true,
      });
    }
    const navAbs = path.join(dir, SETTINGS_NAV_SCHEMA_FILE);
    fs.mkdirSync(path.dirname(navAbs), { recursive: true });
    fs.writeFileSync(
      navAbs,
      makeNavSchemaSource(navIds, includeEnterprise),
      "utf8",
    );

    const toolsAbs = path.join(dir, SETTINGS_TOOLS_REGISTRY_FILE);
    fs.mkdirSync(path.dirname(toolsAbs), { recursive: true });
    fs.writeFileSync(toolsAbs, makeToolsRegistrySource(toolIds), "utf8");

    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("Guard 69: C9-1 Surface Budget and Monolith No-Bloat Ratchet", () => {
  test("passes cleanly on the live repository at locked main baseline", () => {
    const baseline = loadGuardBaseline();
    const result = checkSurfaceBudgetGuard(REPO_ROOT, baseline, {
      prLabels: [],
    });
    assert.equal(result.ok, true, result.violations.join("\n"));
    assert.equal(
      result.measured.webFeaturesCount,
      baseline.surface_budget_web_features_max,
    );
    assert.equal(
      result.measured.settingsTopNavCount,
      baseline.surface_budget_settings_top_nav_max,
    );
    assert.equal(
      result.measured.settingsToolsCount,
      baseline.surface_budget_settings_tools_max,
    );
    assert.equal(
      result.measured.monolithCount,
      Object.keys(baseline.surface_budget_monolith_loc_ceilings).length,
    );
    assert.equal(result.violations.length, 0);
    assert.equal(result.ratchetDownCandidates.length, 0);
  });

  test("blocks adding a new web feature directory beyond ceiling and ratchets down when merged", () => {
    const baseline = {
      surface_budget_web_features_max: 2,
      surface_budget_settings_top_nav_max: 3,
      surface_budget_settings_tools_max: 2,
      surface_budget_monolith_loc_threshold: 2000,
      surface_budget_monolith_loc_ceilings: {},
    };

    withSyntheticRepo(
      {
        features: ["rooms", "settings", "unapproved-feature"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
      },
      (dir) => {
        const res = checkSurfaceBudgetGuard(dir, baseline, { prLabels: [] });
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 1);
        assert.match(res.violations[0], /apps\/web\/src\/features grew to 3/);
      },
    );

    withSyntheticRepo(
      {
        features: ["settings"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
      },
      (dir) => {
        const res = checkSurfaceBudgetGuard(dir, baseline, { prLabels: [] });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.ok(
          res.ratchetDownCandidates.some(
            (c) => c.file === WEB_FEATURES_DIR && c.actual === 1,
          ),
        );
      },
    );
  });

  test("blocks growing SETTINGS_NAV_GROUPS or SETTINGS_TOOL_IDS and fails closed on missing schema", () => {
    const baseline = {
      surface_budget_web_features_max: 2,
      surface_budget_settings_top_nav_max: 3,
      surface_budget_settings_tools_max: 2,
      surface_budget_monolith_loc_threshold: 2000,
      surface_budget_monolith_loc_ceilings: {},
    };

    withSyntheticRepo(
      {
        features: ["rooms", "settings"],
        navIds: ["general", "models", "extra-page"],
        toolIds: ["browser", "cli-tools", "extra-tool"],
      },
      (dir) => {
        const res = checkSurfaceBudgetGuard(dir, baseline, { prLabels: [] });
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 2);
        assert.ok(
          res.violations.some((v) => v.includes("settings-nav-schema.ts")),
        );
        assert.ok(res.violations.some((v) => v.includes("tools-registry.ts")));
      },
    );

    withSyntheticRepo(
      {
        features: ["rooms", "settings"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
      },
      (dir) => {
        fs.writeFileSync(
          path.join(dir, SETTINGS_NAV_SCHEMA_FILE),
          "export const UNRELATED = [];\n",
          "utf8",
        );
        const res = checkSurfaceBudgetGuard(dir, baseline, { prLabels: [] });
        assert.equal(res.ok, false);
        assert.match(res.violations[0], /Could not parse SETTINGS_NAV_GROUPS/);
      },
    );
  });

  test("blocks bloat on existing >=2,000 LOC monoliths, blocks crossing 2,000 LOC, and emits ratchet-down on shrink", () => {
    const monolithRel = "apps/desktop/src/main/local-server.ts";
    const baseline = {
      surface_budget_web_features_max: 2,
      surface_budget_settings_top_nav_max: 3,
      surface_budget_settings_tools_max: 2,
      surface_budget_monolith_loc_threshold: 2000,
      surface_budget_monolith_loc_ceilings: {
        [monolithRel]: 2050,
      },
    };

    // Growth (+1 line) on existing monolith + new file crossing 2,000 LOC.
    withSyntheticRepo(
      {
        features: ["rooms", "settings"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
        files: {
          [monolithRel]: repeatLines(2051),
          "apps/computer/local-daemon/internal/new_big.go": `package internal\n${repeatLines(1999, "var l")}`,
        },
      },
      (dir) => {
        const res = checkSurfaceBudgetGuard(dir, baseline, { prLabels: [] });
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 2);
        assert.ok(
          res.violations.some((v) =>
            v.includes("local-server.ts grew from 2050 to 2051 LOC (+1)"),
          ),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("new_big.go reached 2000 LOC (>= 2000 threshold)"),
          ),
        );
      },
    );

    // Shrink emits ratchet-down candidate and passes cleanly.
    withSyntheticRepo(
      {
        features: ["rooms", "settings"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
        files: {
          [monolithRel]: repeatLines(1950),
        },
      },
      (dir) => {
        const res = checkSurfaceBudgetGuard(dir, baseline, { prLabels: [] });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.ok(
          res.ratchetDownCandidates.some(
            (c) => c.file === monolithRel && c.actual === 1950,
          ),
        );
      },
    );
  });

  test("ignores generated files and test/fixture/script files above 2,000 LOC", () => {
    const baseline = {
      surface_budget_web_features_max: 2,
      surface_budget_settings_top_nav_max: 3,
      surface_budget_settings_tools_max: 2,
      surface_budget_monolith_loc_threshold: 2000,
      surface_budget_monolith_loc_ceilings: {},
    };

    withSyntheticRepo(
      {
        features: ["rooms", "settings"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
        files: {
          "apps/teamhub/internal/api/types.pb.go": repeatLines(2500, "//"),
          "apps/teamhub/internal/api/gen_client.ts": `// Code generated by openapi-ts. DO NOT EDIT.\n${repeatLines(2500)}`,
          "apps/web/src/test/huge-harness.ts": repeatLines(2500),
          "apps/teamhub/internal/app/huge_test.go": repeatLines(2500, "//"),
          "mobile/internal/testutil/fakeserver_huge.go": repeatLines(
            2500,
            "//",
          ),
        },
      },
      (dir) => {
        const res = checkSurfaceBudgetGuard(dir, baseline, { prLabels: [] });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.measured.monolithCount, 0);
      },
    );

    assert.equal(isTestOrNonProductionPath("apps/web/src/test/foo.ts"), true);
    assert.equal(
      isTestOrNonProductionPath("apps/teamhub/internal/a_test.go"),
      true,
    );
    assert.equal(isGeneratedSourceFile("apps/a/b.pb.go", ""), true);
    assert.equal(
      isGeneratedSourceFile(
        "apps/a/b.ts",
        "// @generated\nexport const x = 1;",
      ),
      true,
    );
    assert.equal(countSourceLines("a\nb\n"), 2);
    assert.equal(countSourceLines("a\nb"), 2);
  });

  test("honors emergency-hotfix label via prLabels or GITHUB_EVENT_PATH only for monolith LOC bloat", () => {
    const monolithRel =
      "apps/computer/local-daemon/internal/linger/localtools/cua.go";
    const baseline = {
      surface_budget_web_features_max: 2,
      surface_budget_settings_top_nav_max: 3,
      surface_budget_settings_tools_max: 2,
      surface_budget_monolith_loc_threshold: 2000,
      surface_budget_monolith_loc_ceilings: {
        [monolithRel]: 2010,
      },
    };

    withSyntheticRepo(
      {
        features: ["rooms", "settings"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
        files: {
          [monolithRel]: `package localtools\n${repeatLines(2020, "var x")}`,
        },
      },
      (dir) => {
        // Explicit prLabels exempts monolith growth with 48h follow-up notice.
        const exempted = checkSurfaceBudgetGuard(dir, baseline, {
          prLabels: ["bug", "emergency-hotfix"],
        });
        assert.equal(exempted.ok, true);
        assert.equal(exempted.violations.length, 0);
        assert.equal(exempted.exemptedViolations.length, 1);
        assert.equal(exempted.exemption.active, true);
        assert.match(exempted.exemption.followupRequired, /48h/);

        // GITHUB_EVENT_PATH automatic detection in GitHub Actions PR runs.
        const eventPath = path.join(dir, "event.json");
        fs.writeFileSync(
          eventPath,
          JSON.stringify({
            pull_request: { labels: [{ name: "emergency-hotfix" }] },
          }),
          "utf8",
        );
        const viaEvent = checkSurfaceBudgetGuard(dir, baseline, {
          env: { GITHUB_EVENT_PATH: eventPath },
        });
        assert.equal(viaEvent.ok, true);
        assert.equal(viaEvent.exemptedViolations.length, 1);
        assert.deepEqual(
          resolvePrLabels({ env: { GITHUB_EVENT_PATH: eventPath } }),
          ["emergency-hotfix"],
        );

        // SURFACE_BUDGET_PR_LABELS overrides stale GITHUB_EVENT_PATH in both directions (GitHub Actions Re-run safety).
        const staleEmptyEvent = path.join(dir, "event-empty.json");
        fs.writeFileSync(
          staleEmptyEvent,
          JSON.stringify({ pull_request: { labels: [] } }),
          "utf8",
        );
        const liveAdded = checkSurfaceBudgetGuard(dir, baseline, {
          env: {
            SURFACE_BUDGET_PR_LABELS: '[{"name":"emergency-hotfix"}]',
            GITHUB_EVENT_PATH: staleEmptyEvent,
          },
        });
        assert.equal(liveAdded.ok, true);
        assert.equal(liveAdded.exemptedViolations.length, 1);

        const liveRemoved = checkSurfaceBudgetGuard(dir, baseline, {
          env: {
            SURFACE_BUDGET_PR_LABELS: "[]",
            GITHUB_EVENT_PATH: eventPath,
          },
        });
        assert.equal(liveRemoved.ok, false);
        assert.equal(liveRemoved.violations.length, 1);
        assert.equal(liveRemoved.exemptedViolations.length, 0);

        assert.equal(
          isEmergencyHotfixExempt('[{"name":"emergency-hotfix"}]'),
          true,
        );
      },
    );

    // Surface budget violation (new web feature dir) is NOT exempted by emergency-hotfix.
    withSyntheticRepo(
      {
        features: ["rooms", "settings", "extra-feature"],
        navIds: ["general", "models"],
        toolIds: ["browser", "cli-tools"],
        files: {
          [monolithRel]: `package localtools\n${repeatLines(2020, "var x")}`,
        },
      },
      (dir) => {
        const res = checkSurfaceBudgetGuard(dir, baseline, {
          prLabels: "emergency-hotfix",
        });
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 1);
        assert.match(res.violations[0], /apps\/web\/src\/features grew to 3/);
        assert.equal(res.exemptedViolations.length, 1);
      },
    );
  });

  test("parses commented schemas accurately and runs CLI end-to-end", () => {
    const schema = `
      // to: "commented-out"
      export const SETTINGS_NAV_GROUPS = [
        { id: "core", items: [{ to: "general" }, /* to: "nope" */ { to: "models" }] },
      ];
      export const SETTINGS_ENTERPRISE_ITEM_SCHEMA = { to: "enterprise" };
    `;
    assert.deepEqual(extractSettingsNavEntries(schema), [
      "general",
      "models",
      "enterprise",
    ]);
    assert.deepEqual(
      extractSettingsToolIds(
        `export const SETTINGS_TOOL_IDS = [/* "commented" */ "browser", "cli-tools"] as const;`,
      ),
      ["browser", "cli-tools"],
    );

    const out = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.id, "surface-budget-guard");

    const bad = spawnSync(process.execPath, [CLI_PATH, "--unknown-flag"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(bad.status, 1);
  });
});
