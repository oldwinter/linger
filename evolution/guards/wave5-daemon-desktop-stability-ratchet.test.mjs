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
  localServer: "apps/desktop/src/main/local-server.ts",
  deferredWiring: "apps/desktop/src/main/deferred-upgrade-wiring.ts",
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
  if p := d.lastHostMemoryPressure.Load(); p != "normal" {
    return d.sendProviderPrepared(ctx, stream, cmd, "id", "not_eligible", "host memory pressure", 0)
  }
  go func() {
    d.runProviderPrepare(ctx, stream, cmd)
  }()
  return nil
}
`,
    [G55_FILES.localServer]: `class LocalServer {
  applyDeferredSourceUpgrade(): Promise<void> {
    return executeDeferredSourceUpgrade({
      runResume: (rec) =>
        this.#resume(rec, this.#abort.signal, {
          allowDeferSourceUpdate: false,
          skipReadyNavigation: true,
          rethrowOnError: true,
        }),
    });
  }
  async #resumeInner(record: any, signal: any, options?: any): Promise<void> {
    if (!options?.skipReadyNavigation) {
      this.#ready(origin, record.origin, "resume_revived");
    }
  }
}
`,
    [G55_FILES.deferredWiring]: `export function createDeferredBackgroundUpgradeCoordinator(options: any) {
  return new DeferredBackgroundUpgradeCoordinator({
    applyDeferredBackendUpgrade: () =>
      options.localServer.applyDeferredSourceUpgrade(),
    onSwitchCompleted: async ({ components }: { components: string[] }) => {
      if (components.includes("backend")) {
        options.windows.webContents()?.reloadIgnoringCache();
      }
    },
  });
}
`,
    ...overrides,
  };
}

describe("Guard 55 live repository checks (#1621/#1622)", () => {
  test("passes live repo with current monotonic baseline and zero premature ratchet-downs", () => {
    const res = checkGuard55(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.observedGaps, ALL_G55_GAPS);
    assert.equal(res.ratchetDownCandidates.length, 0);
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
  test("hardened fixture clears both gaps and emits 2 ratchet-down candidates", () => {
    withTempRepo(makeHardenedG55Fixture(), (dir) => {
      const zeroRes = checkGuard55(dir, EMPTY_BASELINE);
      assert.equal(zeroRes.ok, true, zeroRes.violations.join("\n"));
      assert.deepEqual(zeroRes.measured.observedGaps, []);

      const legacyRes = checkGuard55(dir, LEGACY_BASELINE);
      assert.equal(legacyRes.ok, true);
      assert.equal(legacyRes.ratchetDownCandidates.length, 2);
    });
  });

  test("accepts #1621 helper-based pressure check and #1622 wiring-side single-reload removal", () => {
    withTempRepo(
      makeHardenedG55Fixture({
        [G55_FILES.providerPrepare]: `package daemon
func (d *Daemon) isHostMemoryPressured() bool {
  return d.lastHostMemoryPressure.Load() != "normal"
}
func (d *Daemon) handleProviderPrepare(ctx Context, stream Stream, cmd Command) error {
  if d.isHostMemoryPressured() {
    return d.sendProviderPrepared(ctx, stream, cmd, "id", "not_eligible", "pressure", 0)
  }
  go func() {
    d.runProviderPrepare(ctx, stream, cmd)
  }()
  return nil
}
`,
        [G55_FILES.localServer]: `class LocalServer {
  applyDeferredSourceUpgrade(): Promise<void> {
    return executeDeferredSourceUpgrade({
      runResume: (rec) =>
        this.#resume(rec, this.#abort.signal, {
          allowDeferSourceUpdate: false,
          rethrowOnError: true,
        }),
    });
  }
  async #resumeInner(record: any, signal: any, options?: any): Promise<void> {
    this.#ready(origin, record.origin, "resume_revived");
  }
}
`,
        [G55_FILES.deferredWiring]: `export function createDeferredBackgroundUpgradeCoordinator(options: any) {
  return new DeferredBackgroundUpgradeCoordinator({
    applyDeferredBackendUpgrade: () =>
      options.localServer.applyDeferredSourceUpgrade(),
    onSwitchCompleted: async () => {
      options.updater.requestDeferredCleanup();
    },
  });
}
`,
      }),
      (dir) => {
        const res = checkGuard55(dir, EMPTY_BASELINE);
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
    );
  });

  const spoofCases = [
    [
      "#1621 dead-branch pressure guard (1 + 1 == 3)",
      {
        [G55_FILES.providerPrepare]: `package daemon
func (d *Daemon) handleProviderPrepare(ctx Context, stream Stream, cmd Command) error {
  if 1 + 1 == 3 {
    if d.lastHostMemoryPressure.Load() != "normal" {
      return nil
    }
  }
  go func() { d.runProviderPrepare(ctx, stream, cmd) }()
  return nil
}
`,
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "#1621 discarded lastHostMemoryPressure read",
      {
        [G55_FILES.providerPrepare]: `package daemon
func (d *Daemon) handleProviderPrepare(ctx Context, stream Stream, cmd Command) error {
  _ = d.lastHostMemoryPressure.Load()
  go func() { d.runProviderPrepare(ctx, stream, cmd) }()
  return nil
}
`,
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "#1621 stub helper returning false",
      {
        [G55_FILES.providerPrepare]: `package daemon
func (d *Daemon) isHostMemoryPressured() bool { return false }
func (d *Daemon) handleProviderPrepare(ctx Context, stream Stream, cmd Command) error {
  if d.isHostMemoryPressured() {
    return nil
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
  if d.lastHostMemoryPressure.Load() != "normal" {
    return nil
  }
  return nil
}
`,
      },
      "daemon-memory-pressure:prepare-provider-skips-under-host-pressure",
    ],
    [
      "#1622 skipReadyNavigation flag passed but ignored by #resumeInner",
      {
        [G55_FILES.localServer]: `class LocalServer {
  applyDeferredSourceUpgrade(): Promise<void> {
    return executeDeferredSourceUpgrade({
      runResume: (rec) =>
        this.#resume(rec, this.#abort.signal, {
          skipReadyNavigation: true,
        }),
    });
  }
  async #resumeInner(record: any, signal: any, options?: any): Promise<void> {
    void options?.skipReadyNavigation;
    this.#ready(origin, record.origin, "resume_revived");
  }
}
`,
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
    [
      "#1622 inverted polarity if (options?.skipReadyNavigation) in #resumeInner",
      {
        [G55_FILES.localServer]: `class LocalServer {
  applyDeferredSourceUpgrade(): Promise<void> {
    return executeDeferredSourceUpgrade({
      runResume: (rec) =>
        this.#resume(rec, this.#abort.signal, {
          skipReadyNavigation: true,
        }),
    });
  }
  async #resumeInner(record: any, signal: any, options?: any): Promise<void> {
    if (options?.skipReadyNavigation) {
      this.#ready(origin, record.origin, "resume_revived");
    }
  }
}
`,
      },
      "desktop-deferred-upgrade:single-reload-without-double-navigation",
    ],
  ];

  for (const [label, overrides, expectedGap] of spoofCases) {
    test(`rejects spoof: ${label}`, () => {
      withTempRepo(makeHardenedG55Fixture(overrides), (dir) => {
        const res = checkGuard55(dir, EMPTY_BASELINE);
        assert.equal(res.ok, false, `expected failure for spoof: ${label}`);
        assert.deepEqual(res.measured.observedGaps, [expectedGap]);
      });
    });
  }
});
