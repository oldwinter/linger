import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { pinnedNativeComponentKeys } from "@linger/local-installation/native-dependencies";

import { tempDirectory } from "./test-support.js";
import {
  pruneStaleToolArtifacts,
  readDistributionArtifactKeys,
} from "./tool-prune.js";

const hex = (char: string, len = 64) => char.repeat(len);

describe("tool-prune", () => {
  it("prunes stale localmodels and native component caches while preserving active, staged, pinned, referenced, and in-use folders", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const distFile = path.join(dir, "distribution.json");

    const activeTool = hex("a");
    const stagedTool = hex("b");
    const deployedTool = hex("c");
    const inUseTool = hex("d");
    const staleTool = hex("e");
    const orphanStampTool = hex("f");

    const activePg = hex("1");
    const activeVoice = hex("2");
    const stagedPg = hex("3");
    const recordedProcessPg = hex("4");
    const inUseComponent = hex("5");
    const staleComponent = hex("6");
    const staleWinPg = `${hex("7")}-utf8`;
    const pinnedGo = pinnedNativeComponentKeys()[0]!;

    writeFileSync(
      distFile,
      JSON.stringify({
        localmodelsTool: { sha256: activeTool },
        nativeSources: [{ target: "darwin-arm64", sha256: activePg }],
        voiceTools: [{ target: "darwin-arm64", sha256: activeVoice }],
      }),
    );

    const lmRoot = path.join(home, "tools", "localmodels");
    for (const key of [
      activeTool,
      stagedTool,
      deployedTool,
      inUseTool,
      staleTool,
    ]) {
      mkdirSync(path.join(lmRoot, key), { recursive: true });
      writeFileSync(path.join(lmRoot, `${key}.verified.json`), "{}");
    }
    writeFileSync(path.join(lmRoot, `${orphanStampTool}.verified.json`), "{}");
    mkdirSync(path.join(lmRoot, "lock"), { recursive: true });
    mkdirSync(path.join(lmRoot, `${hex("9")}.partial`), { recursive: true });

    // Record a deployment referencing `deployedTool` so it is preserved.
    const deployDir = path.join(
      home,
      "runtime",
      "localmodels",
      "state",
      "deployments",
      "local",
    );
    mkdirSync(deployDir, { recursive: true });
    writeFileSync(
      path.join(deployDir, "default.json"),
      JSON.stringify({
        command: [
          path.join(lmRoot, deployedTool, "python", "bin", "python3"),
          "slot_cache.py",
        ],
      }),
    );

    const compRoot = path.join(home, "tools", "native", "components");
    for (const key of [
      activePg,
      `${activePg}-utf8`,
      activeVoice,
      stagedPg,
      recordedProcessPg,
      inUseComponent,
      staleComponent,
      staleWinPg,
      pinnedGo,
    ]) {
      mkdirSync(path.join(compRoot, key), { recursive: true });
      writeFileSync(path.join(compRoot, `${key}.verified.json`), "{}");
    }
    mkdirSync(path.join(compRoot, ".locks", staleComponent), {
      recursive: true,
    });

    // Record a live native process referencing `recordedProcessPg`.
    const procDir = path.join(home, "native", "processes");
    mkdirSync(procDir, { recursive: true });
    writeFileSync(
      path.join(procDir, "postgres.json"),
      JSON.stringify({
        executable: path.join(compRoot, recordedProcessPg, "bin", "postgres"),
      }),
    );

    const inUseToolDir = path.join(lmRoot, inUseTool);
    const inUseCompDir = path.join(compRoot, inUseComponent);
    const findFoldersInUse = vi.fn(async (folders: readonly string[]) => {
      const result = new Set<string>();
      for (const folder of folders) {
        if (folder === inUseToolDir || folder === inUseCompDir) {
          result.add(folder);
        }
      }
      return result;
    });
    const info = vi.fn();

    const result = await pruneStaleToolArtifacts({
      home,
      distributionFile: distFile,
      stagedLocalmodelsKeys: [stagedTool],
      stagedNativeComponentKeys: [stagedPg],
      environment: {},
      findFoldersInUse,
      log: { info },
    });

    expect(result.removedLocalmodels).toEqual([staleTool]);
    expect([...result.removedNativeComponents].sort()).toEqual(
      [staleComponent, staleWinPg].sort(),
    );

    // Removed dirs and their `.verified.json` stamps + orphan stamp are gone.
    expect(existsSync(path.join(lmRoot, staleTool))).toBe(false);
    expect(existsSync(path.join(lmRoot, `${staleTool}.verified.json`))).toBe(
      false,
    );
    expect(
      existsSync(path.join(lmRoot, `${orphanStampTool}.verified.json`)),
    ).toBe(false);
    expect(existsSync(path.join(compRoot, staleComponent))).toBe(false);
    expect(
      existsSync(path.join(compRoot, `${staleComponent}.verified.json`)),
    ).toBe(false);
    expect(existsSync(path.join(compRoot, staleWinPg))).toBe(false);

    // All protected entries, locks, and partials stay intact.
    for (const kept of [
      activeTool,
      stagedTool,
      deployedTool,
      inUseTool,
      "lock",
      `${hex("9")}.partial`,
    ]) {
      expect(existsSync(path.join(lmRoot, kept))).toBe(true);
    }
    for (const kept of [
      activePg,
      `${activePg}-utf8`,
      activeVoice,
      stagedPg,
      recordedProcessPg,
      inUseComponent,
      pinnedGo,
      ".locks",
    ]) {
      expect(existsSync(path.join(compRoot, kept))).toBe(true);
    }

    expect(info).toHaveBeenCalledWith("local_server.tool_in_use", {
      area: "localmodels",
      key: inUseTool.slice(0, 12),
    });
    expect(info).toHaveBeenCalledWith("local_server.tool_in_use", {
      area: "native_components",
      key: inUseComponent.slice(0, 12),
    });
  });

  it("fails safe without pruning when distribution.json is missing or invalid", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const stale = hex("a");
    const lmDir = path.join(home, "tools", "localmodels", stale);
    mkdirSync(lmDir, { recursive: true });

    expect(
      await readDistributionArtifactKeys(path.join(dir, "missing.json")),
    ).toBeUndefined();

    const result = await pruneStaleToolArtifacts({
      home,
      distributionFile: path.join(dir, "missing.json"),
      findFoldersInUse: async () => new Set(),
    });
    expect(result).toEqual({
      removedLocalmodels: [],
      removedNativeComponents: [],
    });
    expect(existsSync(lmDir)).toBe(true);
  });

  it("preserves component hashes declared in environment overrides", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const distFile = path.join(dir, "distribution.json");
    const distPg = hex("1");
    const envPg = hex("2");
    const stale = hex("3");

    writeFileSync(
      distFile,
      JSON.stringify({
        nativeSources: [{ target: "darwin-arm64", sha256: distPg }],
      }),
    );
    const compRoot = path.join(home, "tools", "native", "components");
    for (const key of [distPg, envPg, stale]) {
      mkdirSync(path.join(compRoot, key), { recursive: true });
    }

    const result = await pruneStaleToolArtifacts({
      home,
      distributionFile: distFile,
      environment: {
        LINGER_NATIVE_DEPENDENCIES_JSON: JSON.stringify([
          { target: "darwin-arm64", sha256: envPg },
        ]),
      },
      findFoldersInUse: async () => new Set(),
    });
    expect(result.removedNativeComponents).toEqual([stale]);
    expect(existsSync(path.join(compRoot, envPg))).toBe(true);
    expect(existsSync(path.join(compRoot, stale))).toBe(false);
  });

  it("prunes real read-only sealed localmodels kits (0o500 dirs / 0o400 files)", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const distFile = path.join(dir, "distribution.json");
    const activeTool = hex("a");
    const sealedStale = hex("b");

    writeFileSync(
      distFile,
      JSON.stringify({ localmodelsTool: { sha256: activeTool } }),
    );

    const lmRoot = path.join(home, "tools", "localmodels");
    mkdirSync(path.join(lmRoot, activeTool), { recursive: true });

    const staleDir = path.join(lmRoot, sealedStale);
    const nestedDir = path.join(staleDir, "python", "bin");
    const nestedFile = path.join(nestedDir, "python3");
    const stampFile = path.join(lmRoot, `${sealedStale}.verified.json`);
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(nestedFile, "#!/bin/sh\n");
    writeFileSync(stampFile, "{}");

    // Seal bottom-up identically to localmodels-tool.ts (0o400 files, 0o500 dirs).
    chmodSync(nestedFile, 0o400);
    if (process.platform !== "win32") {
      chmodSync(nestedDir, 0o500);
      chmodSync(path.join(staleDir, "python"), 0o500);
      chmodSync(staleDir, 0o500);
    }

    const info = vi.fn();
    const warn = vi.fn();
    try {
      const result = await pruneStaleToolArtifacts({
        home,
        distributionFile: distFile,
        environment: {},
        findFoldersInUse: async () => new Set(),
        log: { info, warn },
      });

      expect(result.removedLocalmodels).toEqual([sealedStale]);
      expect(existsSync(staleDir)).toBe(false);
      expect(existsSync(stampFile)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith("local_server.tools_pruned", {
        area: "localmodels",
        count: 1,
      });
    } finally {
      if (existsSync(staleDir) && process.platform !== "win32") {
        chmodSync(staleDir, 0o700);
        if (existsSync(path.join(staleDir, "python")))
          chmodSync(path.join(staleDir, "python"), 0o700);
        if (existsSync(nestedDir)) chmodSync(nestedDir, 0o700);
        if (existsSync(nestedFile)) chmodSync(nestedFile, 0o600);
      }
    }
  });

  it("preserves .verified.json, logs a warning, and omits failed removals from results", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const distFile = path.join(dir, "distribution.json");
    const activeTool = hex("a");
    const failingTool = hex("b");

    writeFileSync(
      distFile,
      JSON.stringify({ localmodelsTool: { sha256: activeTool } }),
    );
    const lmRoot = path.join(home, "tools", "localmodels");
    const failingDir = path.join(lmRoot, failingTool);
    const stampFile = path.join(lmRoot, `${failingTool}.verified.json`);
    mkdirSync(path.join(lmRoot, activeTool), { recursive: true });
    mkdirSync(failingDir, { recursive: true });
    writeFileSync(stampFile, '{"verified":true}');

    const info = vi.fn();
    const warn = vi.fn();
    const result = await pruneStaleToolArtifacts({
      home,
      distributionFile: distFile,
      environment: {},
      findFoldersInUse: async () => new Set(),
      removeDirectory: async () => {
        throw Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        });
      },
      log: { info, warn },
    });

    expect(result.removedLocalmodels).toEqual([]);
    expect(existsSync(failingDir)).toBe(true);
    expect(existsSync(stampFile)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "local_server.tool_prune_failed",
      expect.objectContaining({
        area: "localmodels",
        key: failingTool.slice(0, 12),
      }),
    );
    expect(info).not.toHaveBeenCalledWith(
      "local_server.tools_pruned",
      expect.anything(),
    );
  });

  it.skipIf(process.platform === "win32")(
    "never follows or chmods symlink targets inside or replacing a candidate kit",
    async () => {
      const dir = tempDirectory();
      const home = path.join(dir, "home");
      const distFile = path.join(dir, "distribution.json");
      const activeTool = hex("a");
      const kitWithInnerLinks = hex("b");
      const racedTargetKit = hex("c");

      writeFileSync(
        distFile,
        JSON.stringify({ localmodelsTool: { sha256: activeTool } }),
      );

      const outsideDir = path.join(dir, "outside-readonly-dir");
      const outsideInnerFile = path.join(outsideDir, "secret.txt");
      const outsideFile = path.join(dir, "outside-readonly-file.txt");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(outsideInnerFile, "keep-dir");
      writeFileSync(outsideFile, "keep-file");
      chmodSync(outsideInnerFile, 0o400);
      chmodSync(outsideDir, 0o500);
      chmodSync(outsideFile, 0o400);

      const lmRoot = path.join(home, "tools", "localmodels");
      mkdirSync(path.join(lmRoot, activeTool), { recursive: true });

      const innerKitDir = path.join(lmRoot, kitWithInnerLinks);
      mkdirSync(innerKitDir, { recursive: true });
      symlinkSync(outsideFile, path.join(innerKitDir, "link-file"));
      symlinkSync(outsideDir, path.join(innerKitDir, "link-dir"));
      writeFileSync(
        path.join(lmRoot, `${kitWithInnerLinks}.verified.json`),
        "{}",
      );
      chmodSync(innerKitDir, 0o500);

      const racedDir = path.join(lmRoot, racedTargetKit);
      const racedStamp = path.join(lmRoot, `${racedTargetKit}.verified.json`);
      mkdirSync(racedDir, { recursive: true });
      writeFileSync(racedStamp, "{}");

      const warn = vi.fn();
      const info = vi.fn();
      try {
        const result = await pruneStaleToolArtifacts({
          home,
          distributionFile: distFile,
          environment: {},
          findFoldersInUse: async () => {
            // Simulate TOCTOU replacement of candidate directory with a symlink.
            rmSync(racedDir, { recursive: true, force: true });
            symlinkSync(outsideDir, racedDir);
            return new Set();
          },
          log: { info, warn },
        });

        // Kit containing internal symlinks is deleted cleanly without altering targets.
        expect(result.removedLocalmodels).toEqual([kitWithInnerLinks]);
        expect(existsSync(innerKitDir)).toBe(false);
        expect(statSync(outsideFile).mode & 0o777).toBe(0o400);
        expect(readFileSync(outsideFile, "utf8")).toBe("keep-file");
        expect(statSync(outsideDir).mode & 0o777).toBe(0o500);
        expect(statSync(outsideInnerFile).mode & 0o777).toBe(0o400);

        // Candidate replaced with a top-level symlink is refused, warned, and preserved.
        expect(lstatSync(racedDir).isSymbolicLink()).toBe(true);
        expect(existsSync(racedStamp)).toBe(true);
        expect(warn).toHaveBeenCalledWith(
          "local_server.tool_prune_failed",
          expect.objectContaining({
            area: "localmodels",
            key: racedTargetKit.slice(0, 12),
          }),
        );
      } finally {
        chmodSync(outsideDir, 0o700);
        chmodSync(outsideInnerFile, 0o600);
        chmodSync(outsideFile, 0o600);
      }
    },
  );

  it("protects localmodels hash declared in LINGER_LOCALMODELS_TOOL_JSON and fails safe when malformed", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const distFile = path.join(dir, "distribution.json");
    const activeTool = hex("a");
    const envTool = hex("b");
    const staleTool = hex("c");

    writeFileSync(
      distFile,
      JSON.stringify({ localmodelsTool: { sha256: activeTool } }),
    );
    const lmRoot = path.join(home, "tools", "localmodels");
    for (const key of [activeTool, envTool, staleTool]) {
      mkdirSync(path.join(lmRoot, key), { recursive: true });
      writeFileSync(path.join(lmRoot, `${key}.verified.json`), "{}");
    }

    // Malformed override fails safe without pruning anything under tools/localmodels.
    const unsafeResult = await pruneStaleToolArtifacts({
      home,
      distributionFile: distFile,
      environment: { LINGER_LOCALMODELS_TOOL_JSON: "{not-json" },
      findFoldersInUse: async () => new Set(),
    });
    expect(unsafeResult.removedLocalmodels).toEqual([]);
    expect(existsSync(path.join(lmRoot, staleTool))).toBe(true);

    // Valid override protects envTool while pruning staleTool.
    const result = await pruneStaleToolArtifacts({
      home,
      distributionFile: distFile,
      environment: {
        LINGER_LOCALMODELS_TOOL_JSON: JSON.stringify({
          url: "https://example.com/tool.tgz",
          sha256: envTool,
          bytes: 123,
          sourceCommit: hex("d", 40),
          manifestSha256: hex("e"),
        }),
      },
      findFoldersInUse: async () => new Set(),
    });
    expect(result.removedLocalmodels).toEqual([staleTool]);
    expect(existsSync(path.join(lmRoot, envTool))).toBe(true);
    expect(existsSync(path.join(lmRoot, staleTool))).toBe(false);
  });

  it("scans instance-level instances/<instance>/native/processes records to protect active components", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const distFile = path.join(dir, "distribution.json");
    const activePg = hex("1");
    const instanceProcessPg = hex("2");
    const stalePg = hex("3");

    writeFileSync(
      distFile,
      JSON.stringify({
        nativeSources: [{ target: "darwin-arm64", sha256: activePg }],
      }),
    );

    const compRoot = path.join(home, "tools", "native", "components");
    for (const key of [activePg, instanceProcessPg, stalePg]) {
      mkdirSync(path.join(compRoot, key), { recursive: true });
    }

    const instanceProcDir = path.join(
      home,
      "instances",
      "desktop",
      "native",
      "processes",
    );
    mkdirSync(instanceProcDir, { recursive: true });
    writeFileSync(
      path.join(instanceProcDir, "postgres.json"),
      JSON.stringify({
        executable: path.join(compRoot, instanceProcessPg, "bin", "postgres"),
      }),
    );

    const result = await pruneStaleToolArtifacts({
      home,
      distributionFile: distFile,
      environment: {},
      findFoldersInUse: async () => new Set(),
    });
    expect(result.removedNativeComponents).toEqual([stalePg]);
    expect(existsSync(path.join(compRoot, instanceProcessPg))).toBe(true);
    expect(existsSync(path.join(compRoot, stalePg))).toBe(false);
  });

  it("re-verifies staged keys after findFoldersInUse so concurrent pre-staging is never pruned", async () => {
    const dir = tempDirectory();
    const home = path.join(dir, "home");
    const distFile = path.join(dir, "distribution.json");
    const activeTool = hex("a");
    const newlyStagedTool = hex("b");
    const staleTool = hex("c");
    const activePg = hex("1");
    const newlyStagedPg = hex("2");
    const stalePg = hex("3");

    writeFileSync(
      distFile,
      JSON.stringify({
        localmodelsTool: { sha256: activeTool },
        nativeSources: [{ target: "darwin-arm64", sha256: activePg }],
      }),
    );

    const lmRoot = path.join(home, "tools", "localmodels");
    for (const key of [activeTool, newlyStagedTool, staleTool]) {
      mkdirSync(path.join(lmRoot, key), { recursive: true });
      writeFileSync(path.join(lmRoot, `${key}.verified.json`), "{}");
    }
    const compRoot = path.join(home, "tools", "native", "components");
    for (const key of [activePg, newlyStagedPg, stalePg]) {
      mkdirSync(path.join(compRoot, key), { recursive: true });
      writeFileSync(path.join(compRoot, `${key}.verified.json`), "{}");
    }

    const stagedLocalmodels = new Set<string>();
    const stagedComponents = new Set<string>();

    const result = await pruneStaleToolArtifacts({
      home,
      distributionFile: distFile,
      stagedLocalmodelsKeys: () => stagedLocalmodels,
      stagedNativeComponentKeys: () => stagedComponents,
      environment: {},
      findFoldersInUse: async () => {
        // Simulate prepareUpdateTool registering newly staged keys while
        // the async foldersInUse scan is in flight.
        stagedLocalmodels.add(newlyStagedTool);
        stagedComponents.add(newlyStagedPg);
        return new Set();
      },
    });

    expect(result.removedLocalmodels).toEqual([staleTool]);
    expect(result.removedNativeComponents).toEqual([stalePg]);
    expect(existsSync(path.join(lmRoot, newlyStagedTool))).toBe(true);
    expect(
      existsSync(path.join(lmRoot, `${newlyStagedTool}.verified.json`)),
    ).toBe(true);
    expect(existsSync(path.join(compRoot, newlyStagedPg))).toBe(true);
    expect(
      existsSync(path.join(compRoot, `${newlyStagedPg}.verified.json`)),
    ).toBe(true);
  });
});
