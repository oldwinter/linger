import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SOUL_GROWTH_IPC } from "../shared/soul-growth-lingerx.js";
import {
  clampDesktopSoulGrowthEveryDays,
  DesktopSoulGrowthController,
  registerSoulGrowthIpc,
} from "./desktop-ipc-soul-growth-lingerx.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "desktop-soul-growth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("desktop-ipc-soul-growth-lingerx", () => {
  it("validates zod.strict schemas, rejects prototype pollution keys and path traversal", async () => {
    const dir = await makeTempDir();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const controller = new DesktopSoulGrowthController({
      storageDir: path.join(dir, "soul-growth"),
      isAirgapEnabled: () => false,
    });

    registerSoulGrowthIpc(
      (channel, handler) => handlers.set(channel, handler),
      () => dir,
      undefined,
      controller,
    );

    expect([...handlers.keys()].sort()).toEqual(
      Object.values(SOUL_GROWTH_IPC).sort(),
    );

    const getStatus = handlers.get(SOUL_GROWTH_IPC.getStatus)!;
    const updateConfig = handlers.get(SOUL_GROWTH_IPC.updateConfig)!;
    const deleteTrait = handlers.get(SOUL_GROWTH_IPC.deleteTrait)!;
    const toggleLock = handlers.get(SOUL_GROWTH_IPC.toggleLockTrait)!;
    const restoreReplaced = handlers.get(SOUL_GROWTH_IPC.restoreReplacedTrait)!;

    // Path traversal & prototype-key agent IDs rejected.
    for (const badId of [
      "../escape",
      "a/b",
      "a\\b",
      "agent\0null",
      "__proto__",
      "constructor",
      "prototype",
      "CON",
    ]) {
      await expect(getStatus(badId)).rejects.toThrow();
    }

    // Strict object schemas reject unexpected keys and prototype pollution payloads.
    await expect(
      updateConfig({ enabled: true, extraKey: "nope" }),
    ).rejects.toThrow();
    await expect(
      updateConfig(
        JSON.parse('{"__proto__":{"polluted":true},"enabled":true}'),
      ),
    ).rejects.toThrow();
    await expect(
      deleteTrait({ agentId: "anotherme", traitId: "tr_1", extra: 1 }),
    ).rejects.toThrow();
    await expect(
      toggleLock({ agentId: "anotherme", traitId: "../bad" }),
    ).rejects.toThrow();
    await expect(
      restoreReplaced({ agentId: "anotherme", constructor: {} }),
    ).rejects.toThrow();
  });

  it("clamps everyDays strictly to 1..60 and defaults to enabled=true, everyDays=3", async () => {
    expect(clampDesktopSoulGrowthEveryDays(0)).toBe(1);
    expect(clampDesktopSoulGrowthEveryDays(-99)).toBe(1);
    expect(clampDesktopSoulGrowthEveryDays(999)).toBe(60);
    expect(clampDesktopSoulGrowthEveryDays(7.4)).toBe(7);
    expect(clampDesktopSoulGrowthEveryDays(Number.NaN)).toBe(3);

    const dir = await makeTempDir();
    const soulDir = path.join(dir, "soul-growth");
    const controller = new DesktopSoulGrowthController({
      storageDir: soulDir,
      isAirgapEnabled: () => false,
    });

    const initial = await controller.getStatus("anotherme");
    expect(initial.config).toEqual({ enabled: true, everyDays: 3 });

    const clampedHigh = await controller.updateConfig({
      everyDays: 365,
    });
    expect(clampedHigh).toEqual({ enabled: true, everyDays: 60 });

    const clampedLow = await controller.updateConfig({
      enabled: false,
      everyDays: -10,
    });
    expect(clampedLow).toEqual({ enabled: false, everyDays: 1 });

    if (process.platform !== "win32") {
      expect((await stat(soulDir)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(soulDir, "state.json"))).mode & 0o777).toBe(
        0o600,
      );
    }
  });

  it("supports lock/unlock, delete, restoreReplacedTrait, and manual runNow airgap/insufficient feedback", async () => {
    const dir = await makeTempDir();
    const soulDir = path.join(dir, "soul-growth");
    let airgap = false;
    const controller = new DesktopSoulGrowthController({
      storageDir: soulDir,
      isAirgapEnabled: () => airgap,
      hasReadyLocalModel: () => false,
    });

    // Seed initial file with user prefix + two traits + replaced state.
    await controller.updateConfig({ enabled: true, everyDays: 3 });
    const userPrefix = "# Custom header kept verbatim\n\n";
    await writeFile(
      path.join(soulDir, "helper-1.md"),
      `${userPrefix}## Evolved Traits\n\n- [2026-12-20] Keep replies concise\n- [2026-12-22] Ask one clarifying question at a time\n`,
      "utf8",
    );
    await writeFile(
      path.join(soulDir, "state.json"),
      JSON.stringify(
        {
          version: 1,
          config: { enabled: true, everyDays: 3 },
          agents: {
            "helper-1": {
              lastRunAt: "2026-12-22T10:00:00.000Z",
              outcome: "replaced",
              trait: "Ask one clarifying question at a time",
              traitAt: "2026-12-22T10:00:00.000Z",
              replacedTrait: "Always confirm scope before writing",
              replacedAt: "2026-12-10",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const status = await controller.getStatus("helper-1");
    expect(status.traits).toHaveLength(2);
    const firstId = status.traits[0]!.id;
    const secondId = status.traits[1]!.id;

    // Lock first trait.
    const locked = await controller.toggleLockTrait({
      agentId: "helper-1",
      traitId: firstId,
    });
    expect(locked.locked).toBe(true);
    expect(locked.status.traits[0]?.locked).toBe(true);

    const afterLockMd = await readFile(
      path.join(soulDir, "helper-1.md"),
      "utf8",
    );
    expect(afterLockMd.startsWith(userPrefix)).toBe(true);
    expect(afterLockMd).toContain(
      "- [2026-12-20] [LOCKED] Keep replies concise",
    );

    // Restore replaced trait swaps out the replacement trait cleanly.
    const restored = await controller.restoreReplacedTrait({
      agentId: "helper-1",
    });
    expect(restored.restored).toBe(true);
    expect(restored.status.traits.map((t) => t.text)).toEqual([
      "Keep replies concise",
      "Always confirm scope before writing",
    ]);
    expect(restored.status.state.replacedTrait).toBeUndefined();

    // Delete first trait (even when locked, human explicit action succeeds).
    const deleted = await controller.deleteTrait({
      agentId: "helper-1",
      traitId: firstId,
    });
    expect(deleted.removed).toBe(true);
    expect(deleted.status.traits).toHaveLength(1);
    expect(deleted.status.traits[0]?.id).not.toBe(secondId);

    // Manual runNow with < 12 messages -> insufficient_messages.
    const insufficient = await controller.runNow("helper-1");
    expect(insufficient.outcome).toBe("insufficient_messages");

    // Airgap enabled with no local model -> airgap_no_local_model.
    airgap = true;
    const airgapResult = await controller.runNow("helper-1");
    expect(airgapResult.outcome).toBe("airgap_no_local_model");
  });

  it("proxies to loopback node-services when reachable and authenticated", async () => {
    const dir = await makeTempDir();
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        Response.json({
          outcome: "added",
          trait: "Prefers concise tables for comparisons",
          status: {
            agentId: "anotherme",
            config: { enabled: true, everyDays: 7 },
            traits: [
              {
                id: "tr_mock1",
                date: "2026-12-26",
                text: "Prefers concise tables for comparisons",
                locked: false,
              },
            ],
            state: {
              lastRunAt: "2026-12-26T12:00:00.000Z",
              outcome: "added",
              trait: "Prefers concise tables for comparisons",
            },
            pendingDirectMessages: 0,
          },
        }),
    );

    const controller = new DesktopSoulGrowthController({
      storageDir: path.join(dir, "soul-growth"),
      resolveNodeServicesEndpoint: () => ({
        baseUrl: "http://127.0.0.1:41234",
        token: "loopback-token",
      }),
      fetchImpl: fetchMock,
    });

    const result = await controller.runNow("anotherme");
    expect(result.outcome).toBe("added");
    expect(result.status.traits).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:41234/internal/v1/soul-growth/agents/anotherme/run",
    );
  });
});
