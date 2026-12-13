import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkSlimPackRuntimeParity,
  parseOptionalPacksCatalog,
  parseVoiceOptionalPackPatterns,
} from "./slim-pack-contract-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "slim-pack-contract-ratchet.mjs");

const CLEAN_BASELINE = {
  slim_optional_packs: ["computer-use", "voice", "windows-shell"],
  slim_pack_wiring_legacy_gaps: [],
};

function createHealthySyntheticFiles() {
  return {
    "apps/desktop/scripts/optional-packs-catalog.mjs": `
export const PACKAGE_PROFILES = Object.freeze(["slim", "offline-full"]);
export const OPTIONAL_PACK_IDS = Object.freeze(["voice", "computer-use", "windows-shell"]);
export const OPTIONAL_PACK_CATALOG = Object.freeze({
  voice: Object.freeze({
    id: "voice",
    required: false,
    extractTo: "extensions/voice",
    platforms: Object.freeze(["darwin-arm64", "linux-x64", "win32-x64"]),
  }),
  "computer-use": Object.freeze({
    id: "computer-use",
    required: false,
    extractTo: "extensions/computer-use",
    platforms: Object.freeze(["darwin-arm64", "linux-x64", "win32-x64"]),
  }),
  "windows-shell": Object.freeze({
    id: "windows-shell",
    required: false,
    extractTo: "extensions/windows-shell",
    platforms: Object.freeze(["win32-x64"]),
  }),
});
`,
    "apps/desktop/src/shared/optional-packs-api.ts": `
export type OptionalPackId = "voice" | "computer-use" | "windows-shell";
`,
    "apps/desktop/distribution/darwin-arm64.json": JSON.stringify({
      optionalPacks: {
        defaultProfile: "slim",
        profiles: {
          slim: { bundleOptionalPacks: false },
          "offline-full": { bundleOptionalPacks: true },
        },
        packs: [
          { id: "voice", required: false, extractTo: "extensions/voice" },
          {
            id: "computer-use",
            required: false,
            extractTo: "extensions/computer-use",
          },
        ],
      },
    }),
    "apps/desktop/distribution/linux-x64.json": JSON.stringify({
      optionalPacks: {
        defaultProfile: "slim",
        profiles: {
          slim: { bundleOptionalPacks: false },
          "offline-full": { bundleOptionalPacks: true },
        },
        packs: [
          { id: "voice", required: false, extractTo: "extensions/voice" },
          {
            id: "computer-use",
            required: false,
            extractTo: "extensions/computer-use",
          },
        ],
      },
    }),
    "apps/desktop/distribution/win32-x64.json": JSON.stringify({
      optionalPacks: {
        defaultProfile: "slim",
        profiles: {
          slim: { bundleOptionalPacks: false },
          "offline-full": { bundleOptionalPacks: true },
        },
        packs: [
          { id: "voice", required: false, extractTo: "extensions/voice" },
          {
            id: "computer-use",
            required: false,
            extractTo: "extensions/computer-use",
          },
          {
            id: "windows-shell",
            required: false,
            extractTo: "extensions/windows-shell",
          },
        ],
      },
    }),
    "apps/desktop/scripts/build-native-runtime.mjs": `
export const VOICE_OPTIONAL_PACK_PATTERNS = [
  /^@livekit\\/rtc-ffi-bindings(?:$|\\/|-)/,
  /^@livekit\\/local-inference(?:$|\\/|-)/,
  /^sharp$/,
  /^@img\\/sharp/,
  /^@linger\\/voice-runtime$/,
];
`,
    "apps/node-services/src/document/worker.ts": `
// Comment mentioning sharp and @livekit/rtc-ffi-bindings must be ignored.
import type { Sharp } from "sharp";
export const ok = true;
`,
    "apps/node-services/src/voice/runtime-probe.ts": `
const NON_RETRYABLE_MODULE_ERROR_CODES = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);
export function nonRetryableVoiceWorkerErrorCode(err: unknown) { return err ? "ERR_MODULE_NOT_FOUND" : undefined; }
export function resolveVoiceRuntime() { return undefined; }
`,
    "apps/node-services/src/voice/service.ts": `
export function startVoiceService() {
  const probeRuntime = () => undefined;
  const enterDormant = () => {};
  const restart = (err: unknown) => {
    if (nonRetryableVoiceWorkerErrorCode(err)) return;
  };
  if (!probeRuntime()) enterDormant();
  return { restart };
}
`,
    "apps/computer/scripts/bundle-computer-tools.mjs": `
const piCoreExternalRuntimePackages = ["jiti"];
export const COMPUTER_USE_OPTIONAL_PACKAGES = Object.freeze([
  "@playwright/mcp",
  "playwright-core",
  "@silvia-odwyer/photon-node",
  "quickjs-wasi",
]);
`,
    "apps/computer/local-daemon/internal/linger/localtools/installation.go": `
package localtools

func Installed(executable string) (*Installation, error) {
	isSlim := true
	requiredEntries := []string{manifest.Pi, manifest.PiEntry}
	if !isSlim {
		requiredEntries = append(requiredEntries, manifest.Playwright)
		requiredEntries = append(requiredEntries, quickJSAssets...)
	}
	return nil, nil
}

func resolveWindowsGitBashWithStat(env map[string]string) string {
	if isSlimProfile("", env) {
		return ""
	}
	return ""
}
`,
    "apps/computer/local-daemon/internal/linger/localtools/optional_pack.go": `
package localtools

import "errors"

var ErrManagedBrowserToolsNotInstalled = errors.New("BROWSER_UNAVAILABLE: missing pack")

func (m *Manager) HasManagedBrowserTools() bool {
	if !isRegularFile(m.options.NodePath) {
		return false
	}
	return isRegularFile(m.options.PlaywrightEntry)
}
`,
    "apps/computer/local-daemon/internal/linger/localtools/manager.go": `
package localtools

import "errors"

func (m *Manager) Bind() error {
	if !m.HasManagedBrowserTools() {
		m.logBrowserToolsSkippedOnce()
		return nil
	}
	_, err := m.toolCatalog(ctx, op)
	if err != nil {
		if errors.Is(err, ErrManagedBrowserToolsNotInstalled) {
			return nil
		}
		return err
	}
	return nil
}

func (m *Manager) Prewarm(ctx context.Context) {
	if !m.HasManagedBrowserTools() {
		return
	}
}
`,
    "apps/computer/local-daemon/internal/linger/localtools/ui_runtime.go": `
package localtools

func (m *Manager) BindUI() error {
	endpoints := set.ComputerEndpoints()
	if len(endpoints) == 0 {
		return nil
	}
	return nil
}
`,
    "apps/computer/local-daemon/cmd/linger-computer-daemon/main.go": `
package main

func run(args []string) error {
	if toolManager.HasManagedBrowserTools() {
		resolver.ToolGuide = localtools.MacToolGuide
	}
	return nil
}
`,
    "apps/computer/local-daemon/internal/linger/localtools/windows_shell.go": `
package localtools

const WindowsShellOptionalPackID = "windows-shell"

func probeWindowsShellWithStat() WindowsShellProbe {
	return WindowsShellProbe{
		NeedsOptionalShellPack: true,
		SuggestedPackID:        WindowsShellOptionalPackID,
	}
}

func OptionalPacksDirectory(root string) string {
	return filepath.Join(root, "extensions")
}
`,
    "apps/desktop/src/main/optional-packs/host.ts": `
function detectBundledPackDirs(resourcesPath: string, isPackaged: boolean) {
  const bundled: Record<string, string> = {};
  bundled["computer-use"] = resourcesPath;
  bundled["windows-shell"] = resourcesPath;
  bundled.voice = resourcesPath;
  return bundled;
}
export function createDesktopOptionalPackManager() {
  return new OptionalPackManager({ loadManifest: async () => null });
}
`,
    "apps/desktop/src/main/index.ts": `
async function daemonEnv(): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  env.LINGER_OPTIONAL_PACKS_DIR = "/tmp/packs";
  return env;
}
`,
  };
}

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-slim-pack-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("evolution/guards live Slim optional-pack parity ratchet", () => {
  test("current repository passes all Slim optional-pack vs runtime precondition invariants", () => {
    const res = checkSlimPackRuntimeParity(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.profiles, ["slim", "offline-full"]);
    assert.deepEqual(res.measured.optionalPacks, [
      "computer-use",
      "voice",
      "windows-shell",
    ]);
    assert.ok(
      res.measured.packResults.voice.voicePatterns >= 5,
      `expected >= 5 voice strip patterns, got ${res.measured.packResults.voice.voicePatterns}`,
    );
    assert.ok(
      res.measured.packResults.voice.coreFilesScanned >= 300,
      `expected >= 300 node-services source files scanned, got ${res.measured.packResults.voice.coreFilesScanned}`,
    );
  });

  test("CLI runs end-to-end with --json and exits 0", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.id, "slim-pack-runtime-parity");
    assert.deepEqual(parsed.violations, []);
  });
});

describe("evolution/guards Slim optional-pack synthetic regression proofs", () => {
  test("healthy synthetic fixture passes cleanly with zero violations", () => {
    withTempRepo(createHealthySyntheticFiles(), (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.wiringGaps, []);
    });
  });

  test("catches adding a new optional pack without a registered runtime degradation contract", () => {
    const files = createHealthySyntheticFiles();
    files["apps/desktop/scripts/optional-packs-catalog.mjs"] = `
export const PACKAGE_PROFILES = Object.freeze(["slim", "offline-full"]);
export const OPTIONAL_PACK_IDS = Object.freeze(["voice", "computer-use", "windows-shell", "local-media"]);
export const OPTIONAL_PACK_CATALOG = Object.freeze({
  voice: Object.freeze({ id: "voice", required: false, extractTo: "extensions/voice", platforms: Object.freeze(["darwin-arm64", "linux-x64", "win32-x64"]) }),
  "computer-use": Object.freeze({ id: "computer-use", required: false, extractTo: "extensions/computer-use", platforms: Object.freeze(["darwin-arm64", "linux-x64", "win32-x64"]) }),
  "windows-shell": Object.freeze({ id: "windows-shell", required: false, extractTo: "extensions/windows-shell", platforms: Object.freeze(["win32-x64"]) }),
  "local-media": Object.freeze({ id: "local-media", required: false, extractTo: "extensions/local-media", platforms: Object.freeze(["darwin-arm64"]) }),
});
`;
    files["apps/desktop/src/shared/optional-packs-api.ts"] =
      `export type OptionalPackId = "voice" | "computer-use" | "windows-shell" | "local-media";`;
    const darwin = JSON.parse(
      files["apps/desktop/distribution/darwin-arm64.json"],
    );
    darwin.optionalPacks.packs.push({
      id: "local-media",
      required: false,
      extractTo: "extensions/local-media",
    });
    files["apps/desktop/distribution/darwin-arm64.json"] =
      JSON.stringify(darwin);

    withTempRepo(files, (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, false);
      assert.match(
        res.violations.join("\n"),
        /Optional pack "local-media".*without a registered runtime graceful-degradation contract/,
      );
    });
  });

  test("catches distribution manifest drift vs optional-packs-catalog.mjs", () => {
    const files = createHealthySyntheticFiles();
    const darwin = JSON.parse(
      files["apps/desktop/distribution/darwin-arm64.json"],
    );
    darwin.optionalPacks.profiles.slim.bundleOptionalPacks = true;
    darwin.optionalPacks.packs = darwin.optionalPacks.packs.filter(
      (p) => p.id !== "computer-use",
    );
    files["apps/desktop/distribution/darwin-arm64.json"] =
      JSON.stringify(darwin);

    withTempRepo(files, (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, false);
      assert.match(
        res.violations.join("\n"),
        /slim profile must keep bundleOptionalPacks: false/,
      );
      assert.match(
        res.violations.join("\n"),
        /darwin-arm64\.json optionalPacks\.packs.*diverges from catalog/,
      );
    });
  });

  test("catches #1048 regression when Manager.Bind hard-fails on missing PlaywrightEntry", () => {
    const files = createHealthySyntheticFiles();
    files["apps/computer/local-daemon/internal/linger/localtools/manager.go"] =
      `
package localtools

import "errors"

func (m *Manager) Bind() error {
	if !filepath.IsAbs(m.options.NodePath) || !filepath.IsAbs(m.options.PlaywrightEntry) {
		return errors.New("managed browser tools are not installed; repair the Computer installation")
	}
	return nil
}

func (m *Manager) Prewarm(ctx context.Context) {
	if !filepath.IsAbs(m.options.NodePath) || !filepath.IsAbs(m.options.PlaywrightEntry) {
		return
	}
}
`;
    withTempRepo(files, (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, false);
      assert.match(
        res.violations.join("\n"),
        /Manager\.Bind\(\) hard-fails operations when PlaywrightEntry is absent/,
      );
    });
  });

  test("catches #1048 regression when main.go injects ToolGuide without HasManagedBrowserTools guard", () => {
    const files = createHealthySyntheticFiles();
    files["apps/computer/local-daemon/cmd/linger-computer-daemon/main.go"] = `
package main

func run(args []string) error {
	resolver.ToolGuide = localtools.MacToolGuide
	return nil
}
`;
    withTempRepo(files, (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, false);
      assert.match(
        res.violations.join("\n"),
        /gate resolver\.ToolGuide injection on toolManager\.HasManagedBrowserTools/,
      );
    });
  });

  test("catches #1048 regression when Installed() drops !isSlim guard or BindUI drops empty endpoints check", () => {
    const files = createHealthySyntheticFiles();
    files[
      "apps/computer/local-daemon/internal/linger/localtools/installation.go"
    ] = `
package localtools

func Installed(executable string) (*Installation, error) {
	requiredEntries := []string{manifest.Pi, manifest.Playwright}
	return nil, nil
}
func resolveWindowsGitBashWithStat(env map[string]string) string {
	if isSlimProfile("", env) { return "" }
	return ""
}
`;
    files[
      "apps/computer/local-daemon/internal/linger/localtools/ui_runtime.go"
    ] = `
package localtools

func (m *Manager) BindUI() error {
	return errors.New("missing quickjs")
}
`;
    withTempRepo(files, (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, false);
      assert.match(
        res.violations.join("\n"),
        /Installed\(\) must gate manifest\.Playwright and quickJSAssets behind "if !isSlim"/,
      );
      assert.match(
        res.violations.join("\n"),
        /Manager\.BindUI\(\) must return nil when len\(endpoints\) == 0/,
      );
    });
  });

  test("catches #1044 regression when jiti is removed from Pi core or moved into computer-use optional pack", () => {
    const files = createHealthySyntheticFiles();
    files["apps/computer/scripts/bundle-computer-tools.mjs"] = `
const piCoreExternalRuntimePackages = [];
export const COMPUTER_USE_OPTIONAL_PACKAGES = Object.freeze([
  "@playwright/mcp",
  "jiti",
]);
`;
    withTempRepo(files, (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, false);
      assert.match(
        res.violations.join("\n"),
        /piCoreExternalRuntimePackages must keep "jiti"/,
      );
      assert.match(
        res.violations.join("\n"),
        /COMPUTER_USE_OPTIONAL_PACKAGES must NOT include "jiti"/,
      );
    });
  });

  test("catches #1049 regression when core node-services statically imports sharp or drops dormant halt", () => {
    const files = createHealthySyntheticFiles();
    files["apps/node-services/src/document/worker.ts"] = `
import sharp from "sharp";
export const resize = sharp;
`;
    files["apps/node-services/src/voice/service.ts"] = `
export function startVoiceService() {
  return { restart: () => {} };
}
`;
    withTempRepo(files, (dir) => {
      const res = checkSlimPackRuntimeParity(dir, CLEAN_BASELINE);
      assert.equal(res.ok, false);
      assert.match(
        res.violations.join("\n"),
        /statically imports Slim-stripped voice pack dependency "sharp"/,
      );
      assert.match(
        res.violations.join("\n"),
        /missing pre-flight probeRuntime\(\) check/,
      );
      assert.match(
        res.violations.join("\n"),
        /missing non-retryable module error halt/,
      );
    });
  });

  test("emits ratchetDownCandidates when #1062 legacy production wiring gaps are resolved", () => {
    const legacyBaseline = {
      slim_optional_packs: ["computer-use", "voice", "windows-shell"],
      slim_pack_wiring_legacy_gaps: [
        "daemon.optional_packs_dir_unwired",
        "desktop.bundled_pack_detection_missing:voice",
        "desktop.optional_packs_manifest_loader_missing",
      ],
    };
    withTempRepo(createHealthySyntheticFiles(), (dir) => {
      const res = checkSlimPackRuntimeParity(dir, legacyBaseline);
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 1);
      assert.deepEqual(res.ratchetDownCandidates[0].actual, []);
    });
  });

  test("parsers extract catalog entries and voice strip patterns accurately", () => {
    const parsed = parseOptionalPacksCatalog(
      createHealthySyntheticFiles()[
        "apps/desktop/scripts/optional-packs-catalog.mjs"
      ],
    );
    assert.deepEqual(parsed.packIds, [
      "voice",
      "computer-use",
      "windows-shell",
    ]);
    assert.equal(
      parsed.catalog["computer-use"].extractTo,
      "extensions/computer-use",
    );

    const patterns = parseVoiceOptionalPackPatterns(
      createHealthySyntheticFiles()[
        "apps/desktop/scripts/build-native-runtime.mjs"
      ],
    );
    assert.equal(patterns.length, 5);
    assert.equal(
      patterns.some((p) => p.test("sharp")),
      true,
    );
    assert.equal(
      patterns.some((p) => p.test("@linger/voice-runtime")),
      true,
    );
    assert.equal(
      patterns.some((p) => p.test("better-sqlite3")),
      false,
    );
  });
});
