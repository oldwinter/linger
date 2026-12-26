import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { atomicPrivate } from "@linger/local-installation/instance";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SOUL_GROWTH_IPC } from "../shared/soul-growth-lingerx.js";
import {
  clampDesktopSoulGrowthEveryDays,
  DesktopSoulGrowthController,
  registerSoulGrowthIpc,
  resolveDesktopReflectionEndpoint,
} from "./desktop-ipc-soul-growth-lingerx.js";

const TENANT_ID = "tenant-1";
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
  it("validates zod.strict schemas, rejects prototype pollution keys, path traversal, and missing tenantId", async () => {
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

    // Bare string or missing tenantId (without active Desktop tenant) rejected fail-closed.
    await expect(getStatus("anotherme")).rejects.toThrow();
    await expect(getStatus({ agentId: "anotherme" })).rejects.toThrow();
    await expect(updateConfig({ enabled: true })).rejects.toThrow();

    // Path traversal & prototype-key agent/tenant IDs rejected.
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
      await expect(
        getStatus({ tenantId: TENANT_ID, agentId: badId }),
      ).rejects.toThrow();
      await expect(
        getStatus({ tenantId: badId, agentId: "anotherme" }),
      ).rejects.toThrow();
    }

    // Strict object schemas reject unexpected keys and prototype pollution payloads.
    await expect(
      updateConfig({ tenantId: TENANT_ID, enabled: true, extraKey: "nope" }),
    ).rejects.toThrow();
    await expect(
      updateConfig(
        JSON.parse(
          '{"__proto__":{"polluted":true},"tenantId":"tenant-1","enabled":true}',
        ),
      ),
    ).rejects.toThrow();
    await expect(
      deleteTrait({
        tenantId: TENANT_ID,
        agentId: "anotherme",
        traitId: "tr_1",
        extra: 1,
      }),
    ).rejects.toThrow();
    await expect(
      toggleLock({
        tenantId: TENANT_ID,
        agentId: "anotherme",
        traitId: "../bad",
      }),
    ).rejects.toThrow();
    await expect(
      restoreReplaced({
        tenantId: TENANT_ID,
        agentId: "anotherme",
        constructor: {},
      }),
    ).rejects.toThrow();
  });

  it("enforces active Desktop tenant isolation and fails closed on cross-tenant IPC or proxy 403/404", async () => {
    const dir = await makeTempDir();
    const soulDir = path.join(dir, "soul-growth");

    // Authenticated Desktop session bound to tenant-a rejects tenant-b fail-closed.
    const tenantBoundController = new DesktopSoulGrowthController({
      storageDir: soulDir,
      getActiveTenantId: () => "tenant-a",
      isAirgapEnabled: () => false,
    });

    const allowed = await tenantBoundController.getStatus({
      tenantId: "tenant-a",
      agentId: "anotherme",
    });
    expect(allowed.tenantId).toBe("tenant-a");

    await expect(
      tenantBoundController.getStatus({
        tenantId: "tenant-b",
        agentId: "anotherme",
      }),
    ).rejects.toThrow(/Cross-tenant/i);
    await expect(
      tenantBoundController.updateConfig({
        tenantId: "tenant-b",
        enabled: false,
      }),
    ).rejects.toThrow(/Cross-tenant/i);
    await expect(
      tenantBoundController.runNow({
        tenantId: "tenant-b",
        agentId: "helper-1",
      }),
    ).rejects.toThrow(/Cross-tenant/i);

    // Loopback node-services returning 403/404 MUST fail closed instead of falling back to local files!
    const deniedFetch = vi.fn(async () =>
      Response.json(
        { error: { code: "forbidden", message: "Cross-tenant access denied" } },
        { status: 403 },
      ),
    );
    const proxyController = new DesktopSoulGrowthController({
      storageDir: soulDir,
      resolveNodeServicesEndpoint: () => ({
        baseUrl: "http://127.0.0.1:41234",
        token: "loopback-token",
      }),
      fetchImpl: deniedFetch,
    });
    await expect(
      proxyController.getStatus({
        tenantId: "tenant-b",
        agentId: "helper-a",
      }),
    ).rejects.toThrow(/Cross-tenant access denied/);
  });

  it("clamps everyDays strictly to 1..60, isolates tenants on disk, and defaults to enabled=true, everyDays=3", async () => {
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

    const initial = await controller.getStatus({
      tenantId: TENANT_ID,
      agentId: "anotherme",
    });
    expect(initial.config).toEqual({ enabled: true, everyDays: 3 });

    const clampedHigh = await controller.updateConfig({
      tenantId: TENANT_ID,
      everyDays: 365,
    });
    expect(clampedHigh).toEqual({ enabled: true, everyDays: 60 });

    const clampedLow = await controller.updateConfig({
      tenantId: TENANT_ID,
      enabled: false,
      everyDays: -10,
    });
    expect(clampedLow).toEqual({ enabled: false, everyDays: 1 });

    // Tenant 2 stays at defaults (100% isolated from Tenant 1 config).
    const tenant2Initial = await controller.getStatus({
      tenantId: "tenant-2",
      agentId: "anotherme",
    });
    expect(tenant2Initial.config).toEqual({ enabled: true, everyDays: 3 });

    if (process.platform !== "win32") {
      expect((await stat(soulDir)).mode & 0o777).toBe(0o700);
      expect(
        (await stat(path.join(soulDir, "tenants", TENANT_ID, "state.json")))
          .mode & 0o777,
      ).toBe(0o600);
    }
  });

  it("supports lock/unlock, delete, restoreReplacedTrait, and manual runNow airgap/insufficient feedback", async () => {
    const dir = await makeTempDir();
    const soulDir = path.join(dir, "soul-growth");
    const tenantDir = path.join(soulDir, "tenants", TENANT_ID);
    let airgap = false;
    const controller = new DesktopSoulGrowthController({
      storageDir: soulDir,
      isAirgapEnabled: () => airgap,
      hasReadyLocalModel: () => false,
    });

    // Seed initial file with user prefix + two traits + replaced state.
    await controller.updateConfig({
      tenantId: TENANT_ID,
      enabled: true,
      everyDays: 3,
    });
    await mkdir(tenantDir, { recursive: true, mode: 0o700 });
    const userPrefix = "# Custom header kept verbatim\n\n";
    await writeFile(
      path.join(tenantDir, "helper-1.md"),
      `${userPrefix}## Evolved Traits\n\n- [2026-12-20] Keep replies concise\n- [2026-12-22] Ask one clarifying question at a time\n`,
      "utf8",
    );
    await writeFile(
      path.join(tenantDir, "state.json"),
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

    const status = await controller.getStatus({
      tenantId: TENANT_ID,
      agentId: "helper-1",
    });
    expect(status.traits).toHaveLength(2);
    const firstId = status.traits[0]!.id;
    const secondId = status.traits[1]!.id;

    // Lock first trait.
    const locked = await controller.toggleLockTrait({
      tenantId: TENANT_ID,
      agentId: "helper-1",
      traitId: firstId,
    });
    expect(locked.locked).toBe(true);
    expect(locked.status.traits[0]?.locked).toBe(true);

    const afterLockMd = await readFile(
      path.join(tenantDir, "helper-1.md"),
      "utf8",
    );
    expect(afterLockMd.startsWith(userPrefix)).toBe(true);
    expect(afterLockMd).toContain(
      "- [2026-12-20] [LOCKED] Keep replies concise",
    );

    // Restore replaced trait swaps out the replacement trait cleanly.
    const restored = await controller.restoreReplacedTrait({
      tenantId: TENANT_ID,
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
      tenantId: TENANT_ID,
      agentId: "helper-1",
      traitId: firstId,
    });
    expect(deleted.removed).toBe(true);
    expect(deleted.status.traits).toHaveLength(1);
    expect(deleted.status.traits[0]?.id).not.toBe(secondId);

    // Manual runNow with < 12 messages -> insufficient_messages.
    const insufficient = await controller.runNow({
      tenantId: TENANT_ID,
      agentId: "helper-1",
    });
    expect(insufficient.outcome).toBe("insufficient_messages");

    // Airgap enabled with no local model -> airgap_no_local_model.
    airgap = true;
    const airgapResult = await controller.runNow({
      tenantId: TENANT_ID,
      agentId: "helper-1",
    });
    expect(airgapResult.outcome).toBe("airgap_no_local_model");
  });

  it("proxies tenant-scoped requests to loopback node-services when reachable and authenticated", async () => {
    const dir = await makeTempDir();
    const fetchMock = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        Response.json({
          outcome: "added",
          trait: "Prefers concise tables for comparisons",
          status: {
            tenantId: TENANT_ID,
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

    const result = await controller.runNow({
      tenantId: TENANT_ID,
      agentId: "anotherme",
    });
    expect(result.outcome).toBe("added");
    expect(result.status.traits).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://127.0.0.1:41234/internal/v1/soul-growth/tenants/${TENANT_ID}/agents/anotherme/run`,
    );
  });
});

it("surfaces lost loopback responses without replaying an uncertain write against standalone files", async () => {
  const storageDir = await makeTempDir();
  const controller = new DesktopSoulGrowthController({
    storageDir,
    resolveNodeServicesEndpoint: () => ({
      baseUrl: "http://127.0.0.1:41234",
      token: "mock",
    }),
    fetchImpl: vi
      .fn()
      .mockRejectedValueOnce(new Error("connection interrupted"))
      .mockResolvedValueOnce(
        Response.json({ config: { enabled: false, everyDays: 3 } }),
      ),
  });
  const patch = { tenantId: TENANT_ID, enabled: false };
  await expect(controller.updateConfig(patch)).rejects.toThrow();
  await expect(stat(path.join(storageDir, "tenants"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(controller.updateConfig(patch)).resolves.toEqual({
    enabled: false,
    everyDays: 3,
  });
});

it("uses the active desktop installation and its current service port", async () => {
  const home = await makeTempDir();
  const dir = path.join(home, "instances", "desktop");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await atomicPrivate(
    path.join(dir, "services.env"),
    "LINGER_SECRET_SEED=" + "x".repeat(32) + "\n",
  );
  const host = {
    ownsWindow: async () => true,
    servesWindow: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
    activeHome: async () => home,
    localPorts: async () => ({
      web: 4100,
      teamhub: 4101,
      postgres: 4102,
      document: 4103,
      nodeServices: 4104,
    }),
  };
  const resolve = () =>
    resolveDesktopReflectionEndpoint(host, "http://127.0.0.1:4100");
  await expect(resolve()).rejects.toThrow("not ready");
  expect((await resolve())?.baseUrl).toBe("http://127.0.0.1:4104");
});
