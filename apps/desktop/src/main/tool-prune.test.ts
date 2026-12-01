import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
});
