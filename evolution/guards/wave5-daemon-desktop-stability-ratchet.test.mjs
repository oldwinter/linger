import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkDaemonMemoryPressureAndDesktopDeferredReloadBoundary as checkGuard55 } from "./wave5-daemon-desktop-stability-ratchet.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const G55_FILES = {
  providerPrepare:
    "apps/computer/local-daemon/internal/daemon/provider_prepare.go",
  memoryPressure:
    "apps/computer/local-daemon/internal/daemon/memory_pressure.go",
  localServer: "apps/desktop/src/main/local-server.ts",
  deferredWiring: "apps/desktop/src/main/deferred-upgrade-wiring.ts",
  windowManager: "apps/desktop/src/main/window-manager.ts",
};

const ALL_G55_GAPS = [
  "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
  "desktop-deferred-upgrade:single-reload-without-double-navigation",
];

const LEGACY_BASELINE = {
  daemon_desktop_stability_legacy_gaps: [...ALL_G55_GAPS],
};

const EMPTY_BASELINE = {
  daemon_desktop_stability_legacy_gaps: [],
};

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g55-stability-test-"));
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

function makeHardenedG55Fixture(overrides = {}) {
  return {
    [G55_FILES.providerPrepare]: `package daemon
func (d *Daemon) handleProviderPrepare(ctx Context, stream Stream, cmd Command) error {
  pressure := strings.ToLower(strings.TrimSpace(d.CurrentHostMemoryPressure()))
  if pressure != "" && pressure != "normal" {
    return d.sendProviderPrepared(ctx, stream, cmd, "id", "not_eligible", "host memory pressure", 0)
  }
  go func() {
    d.runProviderPrepare(ctx, stream, cmd)
  }()
  return nil
}
`,
    [G55_FILES.memoryPressure]: `package daemon
func (d *Daemon) CurrentHostMemoryPressure() string {
  if v, ok := d.lastHostMemoryPressure.Load().(string); ok && v != "" {
    return v
  }
  return "normal"
}
`,
    [G55_FILES.localServer]: `class LocalServer {
  applyDeferredSourceUpgrade(): Promise<void> {
    return executeDeferredSourceUpgrade({
      runResume: (rec) => this.#resume(rec, this.#abort.signal, {}),
    });
  }
  async #resumeInner(record: any, signal: any, options?: any): Promise<void> {
    this.#ready(origin, record.origin, "resume_revived");
  }
}
`,
    [G55_FILES.deferredWiring]: `async function reloadForBackendUpgrade(windows: any, origin: string) {
  const contents = windows.webContents();
  if (sameOrigin(contents.getURL(), origin)) {
    contents.reloadIgnoringCache();
    return;
  }
  windows.loadServer("resume_revived");
}
export function createDesktopDeferredUpgradeCoordinator(options: any) {
  const { windows } = options;
  let backendOrigin: string | undefined;
  return new DeferredBackgroundUpgradeCoordinator({
    applyDeferredBackendUpgrade: async () => {
      windows.deferBackendNavigation = (origin: string, reason: string) => {
        if (reason !== "resume_ready" && reason !== "resume_revived" && reason !== "port_moved") return false;
        backendOrigin = origin;
        return true;
      };
      try {
        await options.localServer.applyDeferredSourceUpgrade();
      } finally {
        windows.deferBackendNavigation = undefined;
      }
    },
    onSwitchCompleted: async ({ components }: { components: string[] }) => {
      if (components.includes("backend") && backendOrigin) {
        await reloadForBackendUpgrade(windows, backendOrigin);
      }
    },
  });
}
`,
    [G55_FILES.windowManager]: `class WindowManager {
  setServer(value: string): boolean {
    if (this.deferBackendNavigation?.(serverUrl, reason)) return true;
    this.#navigateToServer(serverUrl, navigation);
    return true;
  }
  #loadLocal(mode: "updating" | "starting" | "failed", value: string): void {
    if (this.deferBackendNavigation && mode !== "failed") return;
  }
}
`,
    ...overrides,
  };
}

describe("Guard 55 live repository checks (#1621/#1622 zero-debt lock)", () => {
  test("passes live repo at zero debt after PR #1624 with zero ratchet-downs", () => {
    const res = checkGuard55(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.observedGaps, []);
    assert.equal(res.ratchetDownCandidates.length, 0);
    assert.equal(res.measured.checkedFiles.length, 5);
  });

  test("standalone CLI exits 0 and emits structured JSON", () => {
    const script = path.join(
      REPO_ROOT,
      "evolution/guards/wave5-daemon-desktop-stability-ratchet.mjs",
    );
    const parsed = JSON.parse(
      execFileSync(process.execPath, [script, "--json"], { encoding: "utf8" }),
    );
    assert.equal(parsed.ok, true);
    assert.equal(
      parsed.id,
      "daemon-memory-pressure-and-desktop-deferred-reload-boundary",
    );
  });
});

describe("Guard 55 positive controls and isolated spoof proofs (#1621/#1622)", () => {
  test("hardened fixture clears both gaps and emits 2 ratchet-down candidates against legacy baseline", () => {
    withTempRepo(makeHardenedG55Fixture(), (dir) => {
      const zeroRes = checkGuard55(dir, EMPTY_BASELINE);
      assert.equal(zeroRes.ok, true, zeroRes.violations.join("\n"));
      assert.deepEqual(zeroRes.measured.observedGaps, []);

      const legacyRes = checkGuard55(dir, LEGACY_BASELINE);
      assert.equal(legacyRes.ok, true);
      assert.equal(legacyRes.ratchetDownCandidates.length, 2);
    });
  });

  const spoofCases = [
    [
      "#1621 CurrentHostMemoryPressure stubbed to return normal",
      {
        [G55_FILES.memoryPressure]: `package daemon
func (d *Daemon) CurrentHostMemoryPressure() string { return "normal" }
`,
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "#1621 dead-branch pressure guard (1 + 1 == 3)",
      {
        [G55_FILES.providerPrepare]: `package daemon
func (d *Daemon) handleProviderPrepare(ctx Context, stream Stream, cmd Command) error {
  if 1 + 1 == 3 {
    if d.CurrentHostMemoryPressure() != "normal" { return nil }
  }
  go func() { d.runProviderPrepare(ctx, stream, cmd) }()
  return nil
}
`,
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "#1621 pressure check placed AFTER spawning runProviderPrepare",
      {
        [G55_FILES.providerPrepare]: `package daemon
func (d *Daemon) handleProviderPrepare(ctx Context, stream Stream, cmd Command) error {
  go func() { d.runProviderPrepare(ctx, stream, cmd) }()
  if d.CurrentHostMemoryPressure() != "normal" { return nil }
  return nil
}
`,
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "#1622 window-manager drops deferBackendNavigation guard in setServer",
      {
        [G55_FILES.windowManager]: `class WindowManager {
  setServer(value: string): boolean {
    this.#navigateToServer(serverUrl, navigation);
    return true;
  }
  #loadLocal(mode: "updating" | "starting" | "failed", value: string): void {
    if (this.deferBackendNavigation && mode !== "failed") return;
  }
}
`,
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    [
      "#1622 reloadForBackendUpgrade drops early return after reloadIgnoringCache",
      {
        [G55_FILES.deferredWiring]: makeHardenedG55Fixture()[
          G55_FILES.deferredWiring
        ].replace(
          "contents.reloadIgnoringCache();\n    return;",
          "contents.reloadIgnoringCache();",
        ),
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    [
      "#1622 wiring drops windows.deferBackendNavigation hook around applyDeferredSourceUpgrade",
      {
        [G55_FILES.deferredWiring]: makeHardenedG55Fixture()[
          G55_FILES.deferredWiring
        ].replace(
          "windows.deferBackendNavigation = (origin: string, reason: string) => {",
          "const _unused = (origin: string, reason: string) => {",
        ),
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    // #1652 Guard 55 8/8 structural bypass proofs (G55-1A..1C, G55-2A..2E)
    [
      "G55-1A #1621 narrows pressure check to critical only (skips warning)",
      {
        [G55_FILES.providerPrepare]: makeHardenedG55Fixture()[
          G55_FILES.providerPrepare
        ].replace(
          'if pressure != "" && pressure != "normal"',
          'if pressure == "critical"',
        ),
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "G55-1B #1621 always-false contradiction pressure == empty && pressure != normal",
      {
        [G55_FILES.providerPrepare]: makeHardenedG55Fixture()[
          G55_FILES.providerPrepare
        ].replace(
          'if pressure != "" && pressure != "normal"',
          'if pressure == "" && pressure != "normal"',
        ),
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "G55-1C #1621 memory_pressure.go discards Load() and always returns normal",
      {
        [G55_FILES.memoryPressure]: `package daemon
func (d *Daemon) CurrentHostMemoryPressure() string {
  _ = d.lastHostMemoryPressure.Load()
  return "normal"
}
`,
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "G55-2A #1622 deferBackendNavigation De Morgan inverted polarity returns false",
      {
        [G55_FILES.deferredWiring]: makeHardenedG55Fixture()[
          G55_FILES.deferredWiring
        ].replace(
          'reason !== "resume_ready" && reason !== "resume_revived" && reason !== "port_moved"',
          'reason !== "resume_ready" || reason !== "resume_revived" || reason !== "port_moved"',
        ),
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    [
      "G55-2B #1622 deferBackendNavigation drops port_moved reason",
      {
        [G55_FILES.deferredWiring]: makeHardenedG55Fixture()[
          G55_FILES.deferredWiring
        ].replace(' && reason !== "port_moved"', ""),
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    [
      "G55-2C #1622 onSwitchCompleted calls both loadServer and reloadIgnoringCache",
      {
        [G55_FILES.deferredWiring]: makeHardenedG55Fixture()[
          G55_FILES.deferredWiring
        ].replace(
          "await reloadForBackendUpgrade(windows, backendOrigin);",
          'windows.loadServer("resume_revived"); windows.webContents()?.reloadIgnoringCache();',
        ),
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    [
      "G55-2D #1622 Path B drops defer hook and calls contents.reload()",
      {
        [G55_FILES.deferredWiring]: (() => {
          const base = makeHardenedG55Fixture()[G55_FILES.deferredWiring];
          return base
            .replace(
              "windows.deferBackendNavigation = (origin: string, reason: string) => {",
              "const _noop = (origin: string, reason: string) => {",
            )
            .replace(
              "await reloadForBackendUpgrade(windows, backendOrigin);",
              "windows.webContents()?.reload();",
            );
        })(),
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    [
      "G55-2E #1622 deferBackendNavigation assigned AFTER await applyDeferredSourceUpgrade",
      {
        [G55_FILES.deferredWiring]: `async function reloadForBackendUpgrade(windows: any, origin: string) {
  const contents = windows.webContents();
  if (sameOrigin(contents.getURL(), origin)) { contents.reloadIgnoringCache(); return; }
  windows.loadServer("resume_revived");
}
export function createDesktopDeferredUpgradeCoordinator(options: any) {
  const { windows } = options;
  let backendOrigin: string | undefined;
  return new DeferredBackgroundUpgradeCoordinator({
    applyDeferredBackendUpgrade: async () => {
      try {
        await options.localServer.applyDeferredSourceUpgrade();
        windows.deferBackendNavigation = (origin: string, reason: string) => {
          if (reason !== "resume_ready" && reason !== "resume_revived" && reason !== "port_moved") return false;
          backendOrigin = origin; return true;
        };
      } finally {
        windows.deferBackendNavigation = undefined;
      }
    },
    onSwitchCompleted: async ({ components }: { components: string[] }) => {
      if (components.includes("backend") && backendOrigin) await reloadForBackendUpgrade(windows, backendOrigin);
    },
  });
}
`,
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
  ];

  for (const [label, overrides, expectedGap] of spoofCases) {
    test(`rejects regression/spoof: ${label}`, () => {
      withTempRepo(makeHardenedG55Fixture(overrides), (dir) => {
        const res = checkGuard55(dir, EMPTY_BASELINE);
        assert.equal(res.ok, false, `expected failure for: ${label}`);
        assert.deepEqual(res.measured.observedGaps, [expectedGap]);
      });
    });
  }
});
