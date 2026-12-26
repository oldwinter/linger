import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkProductionExampleTestStubs,
  checkWebLocalStorageEntityAllowlist,
  extractAccountPreferencePrefixes,
  LOCAL_PREFERENCE_KEYS_FILE,
  matchesAllowedStorageKey,
} from "./production-stub-and-storage-ratchet.mjs";
import { loadGuardBaseline } from "./wave4-static-analysis-helpers.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "production-stub-and-storage-ratchet.mjs",
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-stub-storage-"));
  try {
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

describe("Guard 70: C9-4 Production .example.test Stub and Web localStorage Entity Allowlist Ratchets", () => {
  test("passes cleanly on the live repository with zero unallowlisted regressions", () => {
    const baseline = loadGuardBaseline();

    const stubRes = checkProductionExampleTestStubs(REPO_ROOT, baseline);
    assert.equal(stubRes.ok, true, stubRes.violations.join("\n"));
    assert.deepEqual(baseline.production_example_test_legacy_sites, {});
    assert.equal(stubRes.violations.length, 0);
    assert.equal(stubRes.ratchetDownCandidates.length, 0);
    assert.equal(stubRes.measured.observedSiteCount, 0);
    assert.deepEqual(stubRes.measured.observedSites, {});

    const storageRes = checkWebLocalStorageEntityAllowlist(REPO_ROOT, baseline);
    assert.equal(storageRes.ok, true, storageRes.violations.join("\n"));
    assert.equal(storageRes.violations.length, 0);
    assert.equal(storageRes.ratchetDownCandidates.length, 0);
    assert.equal(
      storageRes.measured.observedFileCount,
      baseline.web_localstorage_ui_preference_files.length +
        baseline.web_localstorage_legacy_entity_files.length,
    );
  });

  test("blocks new .example.test stubs, ignores @example.test redaction allowlists and comments, and ratchets down when fixed", () => {
    const watchPanel =
      "apps/web/src/features/routines/browser-selection-watch-panel.tsx";
    const baseline = {
      production_example_test_legacy_sites: {
        [watchPanel]: 1,
      },
    };

    // Catches a brand-new .example.test stub in Go and TS, plus a 2nd hit in the legacy file.
    withTempRepo(
      {
        [watchPanel]: `const A = "https://status.example.test/overview";\nconst B = "https://backup.example.test/health";\n`,
        "apps/teamhub/internal/service/demo.go": `package service\nconst endpoint = "https://api.example.test/v1"\n`,
        "apps/web/src/features/packs/bare.ts": `export const host = "example.test";\n`,
      },
      (dir) => {
        const res = checkProductionExampleTestStubs(dir, baseline);
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 3);
        assert.ok(res.violations.some((v) => v.includes(watchPanel)));
        assert.ok(res.violations.some((v) => v.includes("demo.go")));
        assert.ok(res.violations.some((v) => v.includes("bare.ts")));
      },
    );

    // Ignores email-redaction suffix allowlists (@example.test), comments, and test files;
    // emits ratchet-down candidate when the legacy watch panel stub is removed.
    withTempRepo(
      {
        [watchPanel]: `// Previously used https://status.example.test/overview\nexport const DEFAULT_URL = "";\n`,
        "apps/teamhub/internal/wikisync/garden.go": `package wikisync\nimport "strings"\nfunc isSample(s string) bool { return strings.HasSuffix(s, "@example.test") }\n`,
        "apps/web/src/features/routines/browser-selection-watch-panel.test.tsx": `const url = "https://status.example.test/overview";\n`,
        "packages/localmodels-multimodal/localmodels_multimodal/helper.py": `# example: https://api.example.test\nURL = ""\n`,
      },
      (dir) => {
        const res = checkProductionExampleTestStubs(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.measured.observedSiteCount, 0);
        assert.equal(res.ratchetDownCandidates.length, 1);
        assert.equal(res.ratchetDownCandidates[0].file, watchPanel);
        assert.equal(res.ratchetDownCandidates[0].actual, 0);
      },
    );
  });

  test("blocks unallowlisted web localStorage files and keys while ratcheting down migrated entity stores", () => {
    const basePrefKeys = `export const ACCOUNT_PREFERENCE_KEY_PREFIXES = {\n  themePref: "linger.theme",\n  commitments: "linger.commitments.v1:",\n} as const;\nexport function clear() { window.localStorage.removeItem("linger.theme"); }\n`;
    const baseline = {
      web_localstorage_ui_preference_files: [
        LOCAL_PREFERENCE_KEYS_FILE,
        "apps/web/src/app/theme.ts",
      ],
      web_localstorage_legacy_entity_files: [
        "apps/web/src/features/commitments/ledger.ts",
      ],
      web_localstorage_allowed_keys: ["linger.theme", "linger.commitments.v1:"],
    };

    // Blocks: (1) new production file using localStorage, (2) unallowlisted key in
    // an allowlisted file, (3) unallowlisted key added to ACCOUNT_PREFERENCE_KEY_PREFIXES.
    withTempRepo(
      {
        [LOCAL_PREFERENCE_KEYS_FILE]: `export const ACCOUNT_PREFERENCE_KEY_PREFIXES = {\n  themePref: "linger.theme",\n  commitments: "linger.commitments.v1:",\n  newEntity: "lingerx.playbooks.v1:",\n} as const;\nexport function clear() { window.localStorage.removeItem("linger.theme"); }\n`,
        "apps/web/src/app/theme.ts": `export function save() { const storage = window.localStorage; storage.setItem("linger.theme", "dark"); storage.setItem("linger.rogue-entity", "1"); }\n`,
        "apps/web/src/features/commitments/ledger.ts": `export function read() { return window.localStorage.getItem("linger.commitments.v1:u1"); }\n`,
        "apps/web/src/features/packs/pack-store.ts": `export function savePack(v: string) { localStorage.setItem("lingerx.pack-cache", v); }\n`,
      },
      (dir) => {
        const res = checkWebLocalStorageEntityAllowlist(dir, baseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) =>
            v.includes(
              "Unallowlisted production file apps/web/src/features/packs/pack-store.ts",
            ),
          ),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes('Unallowlisted localStorage key "linger.rogue-entity"'),
          ),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes(
              'Unallowlisted localStorage key "lingerx.playbooks.v1:"',
            ),
          ),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes('Unallowlisted localStorage key "lingerx.pack-cache"'),
          ),
        );
      },
    );

    // Migrating a legacy entity store off localStorage passes and emits a ratchet-down candidate.
    // Comments mentioning localStorage and test files are ignored.
    withTempRepo(
      {
        [LOCAL_PREFERENCE_KEYS_FILE]: basePrefKeys,
        "apps/web/src/app/theme.ts": `export function readTheme() { return localStorage.getItem("linger.theme"); }\n`,
        "apps/web/src/features/commitments/ledger.ts": `// Migrated off localStorage to TeamHub API\nexport async function read() { return []; }\n`,
        "apps/web/src/features/packs/pack-store.test.ts": `localStorage.setItem("test-only", "1");\n`,
      },
      (dir) => {
        const res = checkWebLocalStorageEntityAllowlist(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.ok(
          res.ratchetDownCandidates.some(
            (c) =>
              c.file === "apps/web/src/features/commitments/ledger.ts" &&
              c.actual === "migrated_off_localstorage",
          ),
        );
      },
    );

    // Rejects overlapping baseline configuration.
    withTempRepo(
      {
        [LOCAL_PREFERENCE_KEYS_FILE]: basePrefKeys,
        "apps/web/src/app/theme.ts": `export function readTheme() { return localStorage.getItem("linger.theme"); }\n`,
      },
      (dir) => {
        const res = checkWebLocalStorageEntityAllowlist(dir, {
          ...baseline,
          web_localstorage_legacy_entity_files: ["apps/web/src/app/theme.ts"],
        });
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("Baseline overlap")));
      },
    );
  });

  test("helper functions parse prefixes and run CLI end-to-end", () => {
    assert.deepEqual(
      extractAccountPreferencePrefixes(
        `export const ACCOUNT_PREFERENCE_KEY_PREFIXES = { a: "k.a:", b: "k.b" } as const;`,
      ),
      ["k.a:", "k.b"],
    );
    assert.equal(
      matchesAllowedStorageKey("linger.commitments.v1:user1", [
        "linger.commitments.v1:",
      ]),
      "linger.commitments.v1:",
    );
    assert.equal(
      matchesAllowedStorageKey("linger.other", ["linger.commitments.v1:"]),
      null,
    );

    const out = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
  });
});
