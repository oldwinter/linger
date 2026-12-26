import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  mountSoulGrowthRoutes,
  SOUL_GROWTH_HTTP_PREFIX,
  SoulGrowthService,
  SoulGrowthStore,
} from "../../../src/agent/agent-features/soul-growth-lingerx/index.js";
import { startHttpHost, type HttpHost } from "../../../src/http-host.js";
import type {
  ModelCall,
  ModelCallRequest,
  ModelCallResult,
} from "../../../src/runtime-model-call.js";

const INTERNAL_TOKEN = "cold-start-test-internal-token";
const silentLogger = { log: () => undefined };
const tempDirs: string[] = [];
const activeHosts: HttpHost[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "soul-growth-cold-start-"));
  tempDirs.push(dir);
  return dir;
}

function makeMockModelCall(
  handler: (
    request: ModelCallRequest,
  ) => Promise<ModelCallResult<Record<string, unknown>>>,
): {
  readonly modelCall: ModelCall;
  readonly calls: ModelCallRequest[];
} {
  const calls: ModelCallRequest[] = [];
  const modelCall: ModelCall = {
    call: async (request) => {
      calls.push(request);
      return handler(request);
    },
    text: async () => ({ output: "", model: "mock" }),
    workspace: async () => ({ output: [], model: "mock" }),
    chain: async () => {
      throw new Error("not implemented");
    },
  };
  return { modelCall, calls };
}

async function seedDirectMessages(
  service: SoulGrowthService,
  tenantId: string,
  agentId: string,
  count: number,
  baseMs: number,
): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await service.recordDirectUserMessage(tenantId, agentId, {
      id: `msg-${agentId}-${String(i + 1)}`,
      text: `Please keep explanations concise #${String(i + 1)}`,
      at: new Date(baseMs + i * 60_000).toISOString(),
    });
  }
}

async function mountService(service: SoulGrowthService): Promise<{
  readonly host: HttpHost;
  readonly unmount: () => void;
  readonly headers: Record<string, string>;
}> {
  const host = await startHttpHost({ host: "127.0.0.1", port: 0 });
  activeHosts.push(host);
  const unmount = mountSoulGrowthRoutes({
    http: host,
    service,
    serviceToken: INTERNAL_TOKEN,
    logger: silentLogger,
  });
  host.finishStartup();
  return {
    host,
    unmount,
    headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
  };
}

afterEach(async () => {
  await Promise.all(
    activeHosts.splice(0).map((host) => host.close().catch(() => undefined)),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("soul-growth-lingerx cold-start authorization and persistence", () => {
  it("allows GET /status, PATCH /config, trait mutations, restore-replaced, and POST /run after cold restart without registerAgent", async () => {
    const storageDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 11, 20, 10, 0, 0);

    // Instance 1: warm process registers anotherme + helper-alpha and persists traits & config.
    const { modelCall: replaceCall } = makeMockModelCall(async () => ({
      model: "mock-reflection",
      output: {
        trait: "Cites exact file paths before explaining fixes",
        replaces: 1,
      },
    }));
    const instance1 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      modelCall: replaceCall,
      isAirgapEnabled: () => false,
      now: () => baseMs,
    });
    instance1.registerAgent({
      tenantId: "tenant-a",
      agentId: "anotherme",
      rawAgentId: "am-alpha-raw",
      agentName: "Another Me",
      agentType: "anotherme",
      ownerActorId: "actor-a",
      computerId: "comp-a",
    });
    instance1.registerAgent({
      tenantId: "tenant-a",
      agentId: "helper-alpha",
      rawAgentId: "helper-alpha",
      agentName: "Research Helper",
      agentType: "general",
      ownerActorId: "actor-a",
      computerId: "comp-a",
    });
    await instance1.updateConfig("tenant-a", { enabled: true, everyDays: 7 });

    const store = new SoulGrowthStore(storageDir);
    await store.applyReflectionTrait("tenant-a", "anotherme", {
      trait: "Leads with concise bullet summaries",
      date: "2026-12-18",
    });
    await store.applyReflectionTrait("tenant-a", "helper-alpha", {
      trait: "Summarizes findings before code snippets",
      date: "2026-12-18",
    });
    await seedDirectMessages(
      instance1,
      "tenant-a",
      "helper-alpha",
      12,
      baseMs - 3 * 60 * 60_000,
    );
    // Run one replacement so restore-replaced state is also persisted across restart.
    const replacedRun = await instance1.runNow("tenant-a", "helper-alpha");
    expect(replacedRun.outcome).toBe("replaced");

    // Seed 12 fresh messages for a cold-start runNow after restart.
    for (let i = 0; i < 12; i += 1) {
      await instance1.recordDirectUserMessage("tenant-a", "helper-alpha", {
        id: `msg-after-replace-${String(i + 1)}`,
        text: `Verify test evidence before concluding #${String(i + 1)}`,
        at: new Date(baseMs + (i + 1) * 60_000).toISOString(),
      });
    }
    await instance1.stop();

    // Instance 2: brand-new cold-started process with ZERO registerAgent() calls.
    const { modelCall, calls } = makeMockModelCall(async () => ({
      model: "mock-reflection",
      output: {
        trait: "Confirms test results before summarizing",
        replaces: null,
      },
    }));
    const instance2 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      modelCall,
      isAirgapEnabled: () => false,
      now: () => baseMs + 4 * 24 * 60 * 60_000,
    });

    const { host, unmount, headers } = await mountService(instance2);
    try {
      const anotherMeRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/anotherme`,
        { headers },
      );
      expect(anotherMeRes.status).toBe(200);
      const anotherMeBody = (await anotherMeRes.json()) as {
        readonly tenantId: string;
        readonly agentId: string;
        readonly config: {
          readonly enabled: boolean;
          readonly everyDays: number;
        };
        readonly traits: readonly {
          readonly id: string;
          readonly text: string;
          readonly locked: boolean;
        }[];
      };
      expect(anotherMeBody.tenantId).toBe("tenant-a");
      expect(anotherMeBody.agentId).toBe("anotherme");
      expect(anotherMeBody.config).toEqual({ enabled: true, everyDays: 7 });
      expect(anotherMeBody.traits.map((t) => t.text)).toEqual([
        "Leads with concise bullet summaries",
      ]);

      const helperRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-alpha`,
        { headers },
      );
      expect(helperRes.status).toBe(200);
      const helperBody = (await helperRes.json()) as {
        readonly traits: readonly {
          readonly id: string;
          readonly text: string;
          readonly locked: boolean;
        }[];
        readonly state: { readonly replacedTrait?: string };
        readonly pendingDirectMessages: number;
      };
      expect(helperBody.traits.map((t) => t.text)).toEqual([
        "Cites exact file paths before explaining fixes",
      ]);
      expect(helperBody.state.replacedTrait).toBe(
        "Summarizes findings before code snippets",
      );
      expect(helperBody.pendingDirectMessages).toBe(12);

      // Restore replaced trait on cold start.
      const restoreRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-alpha/restore-replaced`,
        { method: "POST", headers },
      );
      expect(restoreRes.status).toBe(200);
      const restoreBody = (await restoreRes.json()) as {
        readonly restored: boolean;
        readonly status: {
          readonly traits: readonly {
            readonly id: string;
            readonly text: string;
          }[];
        };
      };
      expect(restoreBody.restored).toBe(true);
      expect(restoreBody.status.traits.map((t) => t.text)).toEqual([
        "Summarizes findings before code snippets",
      ]);

      // PATCH /config works on cold start.
      const patchRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/config`,
        {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ enabled: true, everyDays: 14 }),
        },
      );
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toEqual({
        config: { enabled: true, everyDays: 14 },
      });

      // Lock trait on cold start.
      const traitId = restoreBody.status.traits[0]!.id;
      const lockRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-alpha/traits/${encodeURIComponent(traitId)}/lock`,
        { method: "POST", headers },
      );
      expect(lockRes.status).toBe(200);
      const lockBody = (await lockRes.json()) as { readonly locked?: boolean };
      expect(lockBody.locked).toBe(true);

      // POST /run works on cold start and preserves owner metadata from persisted registry.
      const runRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-alpha/run`,
        { method: "POST", headers },
      );
      expect(runRes.status).toBe(200);
      const runBody = (await runRes.json()) as {
        readonly outcome: string;
        readonly trait?: string;
      };
      expect(runBody.outcome).toBe("added");
      expect(runBody.trait).toBe("Confirms test results before summarizing");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.owner).toEqual({
        tenantId: "tenant-a",
        ownerActorId: "actor-a",
      });

      // DELETE trait on cold start.
      const deleteId = anotherMeBody.traits[0]!.id;
      const deleteRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/anotherme/traits/${encodeURIComponent(deleteId)}`,
        { method: "DELETE", headers },
      );
      expect(deleteRes.status).toBe(200);
      const deleteBody = (await deleteRes.json()) as {
        readonly removed: boolean;
      };
      expect(deleteBody.removed).toBe(true);

      // Verify registry.json permissions and absence of leftover temp files.
      const tenantDir = path.join(storageDir, "tenants", "tenant-a");
      const files = await readdir(tenantDir);
      expect(files).toContain("registry.json");
      expect(files.filter((name) => name.endsWith(".tmp"))).toEqual([]);
      if (process.platform !== "win32") {
        expect((await stat(tenantDir)).mode & 0o777).toBe(0o700);
        expect(
          (await stat(path.join(tenantDir, "registry.json"))).mode & 0o777,
        ).toBe(0o600);
      }
      const persistedRaw = await readFile(
        path.join(tenantDir, "registry.json"),
        "utf8",
      );
      expect(JSON.parse(persistedRaw)).toMatchObject({
        version: 1,
        agents: {
          anotherme: { rawAgentId: "am-alpha-raw", agentType: "anotherme" },
          "helper-alpha": { agentType: "general", ownerActorId: "actor-a" },
        },
      });
    } finally {
      unmount();
      await instance2.stop();
    }
  });

  it("authorizes registered-only helpers with no trait files yet and tenant-known anotherme on cold start", async () => {
    const storageDir = await makeTempDir();

    const instance1 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
    });
    // Only register helper-empty without writing traits, messages, or state.json.
    instance1.registerAgent({
      tenantId: "tenant-a",
      agentId: "helper-empty",
      agentType: "general",
    });
    await instance1.stop();

    const instance2 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
    });
    const { host, unmount, headers } = await mountService(instance2);
    try {
      const helperRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-empty`,
        { headers },
      );
      expect(helperRes.status).toBe(200);
      const helperBody = (await helperRes.json()) as {
        readonly traits: readonly unknown[];
        readonly pendingDirectMessages: number;
      };
      expect(helperBody.traits).toEqual([]);
      expect(helperBody.pendingDirectMessages).toBe(0);

      // Tenant-a is known on disk, so its singleton anotherme succeeds even before first turn.
      const anotherMeRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/anotherme`,
        { headers },
      );
      expect(anotherMeRes.status).toBe(200);

      // Manual run with zero messages returns structured insufficient_messages.
      const runRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-empty/run`,
        { method: "POST", headers },
      );
      expect(runRes.status).toBe(200);
      const runBody = (await runRes.json()) as { readonly outcome: string };
      expect(runBody.outcome).toBe("insufficient_messages");

      // Unregistered helper in the same tenant still fails closed with 404.
      const unknownRes = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/forged-helper`,
        { headers },
      );
      expect(unknownRes.status).toBe(404);
    } finally {
      unmount();
      await instance2.stop();
    }
  });

  it("supports legacy persisted state.json and markdown files with no registry.json on cold start", async () => {
    const storageDir = await makeTempDir();
    const tenantDir = path.join(storageDir, "tenants", "tenant-legacy");
    await mkdir(tenantDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(tenantDir, "helper-legacy.md"),
      "## Evolved Traits\n\n- [2026-12-19] Keeps status updates brief\n",
      { encoding: "utf8", mode: 0o600 },
    );
    await writeFile(
      path.join(tenantDir, "state.json"),
      JSON.stringify(
        {
          version: 1,
          config: { enabled: true, everyDays: 5 },
          agents: {
            "helper-legacy": {
              lastRunAt: "2026-12-19T08:00:00.000Z",
              outcome: "added",
            },
          },
        },
        null,
        2,
      ),
      { encoding: "utf8", mode: 0o600 },
    );

    const instance = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
    });
    const { host, unmount, headers } = await mountService(instance);
    try {
      const legacyHelper = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-legacy/agents/helper-legacy`,
        { headers },
      );
      expect(legacyHelper.status).toBe(200);
      const body = (await legacyHelper.json()) as {
        readonly traits: readonly { readonly text: string }[];
        readonly config: { readonly everyDays: number };
      };
      expect(body.config.everyDays).toBe(5);
      expect(body.traits.map((t) => t.text)).toEqual([
        "Keeps status updates brief",
      ]);

      const legacyAnotherMe = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-legacy/agents/anotherme`,
        { headers },
      );
      expect(legacyAnotherMe.status).toBe(200);

      // Cross-tenant attempt against legacy persisted helper is denied with 403.
      const crossLegacy = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-other/agents/helper-legacy`,
        { headers },
      );
      expect(crossLegacy.status).toBe(403);
    } finally {
      unmount();
      await instance.stop();
    }
  });

  it("supports fresh-install reads via an injectable read-only authorizationResolver while remaining fail-closed", async () => {
    const storageDir = await makeTempDir();
    const knownTenants = new Set(["tenant-fresh"]);
    const tenantHelpers = new Map<string, Set<string>>([
      ["tenant-fresh", new Set(["helper-configured"])],
      ["tenant-other", new Set(["helper-belongs-elsewhere"])],
    ]);

    // Also create a symlinked tenant directory to prove resolver never overrides symlink rejection.
    const outsideDir = await makeTempDir();
    await mkdir(path.join(storageDir, "tenants"), {
      recursive: true,
      mode: 0o700,
    });
    await symlink(outsideDir, path.join(storageDir, "tenants", "tenant-sym"));
    knownTenants.add("tenant-sym");

    const instance = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
      authorizationResolver: {
        hasTenant: async (tenantId) => knownTenants.has(tenantId),
        checkTenantAgent: async (tenantId, agentId) => {
          if (tenantId === "tenant-throws") {
            throw new Error("simulated resolver outage");
          }
          if (tenantHelpers.get(tenantId)?.has(agentId)) {
            return "authorized";
          }
          for (const [ownerTenant, helpers] of tenantHelpers.entries()) {
            if (ownerTenant !== tenantId && helpers.has(agentId)) {
              return "forbidden";
            }
          }
          return "not_found";
        },
      },
    });
    const { host, unmount, headers } = await mountService(instance);
    try {
      // Fresh-install anotherme on empty storageDir -> 200.
      const freshAnotherMe = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-fresh/agents/anotherme`,
        { headers },
      );
      expect(freshAnotherMe.status).toBe(200);

      // Fresh-install configured helper before first run -> 200.
      const freshHelper = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-fresh/agents/helper-configured`,
        { headers },
      );
      expect(freshHelper.status).toBe(200);

      // Fresh-install config PATCH -> 200.
      const freshConfig = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-fresh/config`,
        {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ everyDays: 7 }),
        },
      );
      expect(freshConfig.status).toBe(200);

      // Cross-tenant helper -> 403.
      const forbiddenHelper = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-fresh/agents/helper-belongs-elsewhere`,
        { headers },
      );
      expect(forbiddenHelper.status).toBe(403);

      // Unknown helper -> 404.
      const unknownHelper = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-fresh/agents/forged-id`,
        { headers },
      );
      expect(unknownHelper.status).toBe(404);

      // Unlisted tenant -> 404.
      const unknownTenant = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-unlisted/agents/anotherme`,
        { headers },
      );
      expect(unknownTenant.status).toBe(404);

      // Resolver exception fails closed -> 404.
      const throwingTenant = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-throws/agents/helper-x`,
        { headers },
      );
      expect(throwingTenant.status).toBe(404);

      // Symlinked tenant dir fails closed even though knownTenants includes it.
      const symlinkTenant = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-sym/agents/anotherme`,
        { headers },
      );
      expect(symlinkTenant.status).toBe(404);
    } finally {
      unmount();
      await instance.stop();
    }
  });

  it("enforces strict cross-tenant isolation, rejects unknown agents, symlinks, and corrupted JSON on cold start", async () => {
    const storageDir = await makeTempDir();
    const instance1 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
    });
    instance1.registerAgent({
      tenantId: "tenant-a",
      agentId: "anotherme",
      rawAgentId: "am-a-secret",
      agentType: "anotherme",
    });
    instance1.registerAgent({
      tenantId: "tenant-a",
      agentId: "helper-only-a",
      agentType: "general",
    });
    instance1.registerAgent({
      tenantId: "tenant-b",
      agentId: "anotherme",
      rawAgentId: "am-b-secret",
      agentType: "anotherme",
    });
    await instance1.stop();

    // Seed a corrupted tenant directory, a symlinked registry.json, and a symlinked tenant directory.
    const corruptDir = path.join(storageDir, "tenants", "tenant-corrupt");
    await mkdir(corruptDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(corruptDir, "registry.json"), "{broken json", {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(path.join(corruptDir, "state.json"), "not-json!", {
      encoding: "utf8",
      mode: 0o600,
    });

    const outsideDir = await makeTempDir();
    const outsideRegistry = path.join(outsideDir, "registry.json");
    await writeFile(
      outsideRegistry,
      JSON.stringify({
        version: 1,
        agents: {
          "helper-evil": {
            agentType: "general",
            registeredAt: "2026-12-20T00:00:00.000Z",
          },
        },
      }),
      "utf8",
    );
    await symlink(outsideDir, path.join(storageDir, "tenants", "tenant-sym"));

    const symFileTenantDir = path.join(storageDir, "tenants", "tenant-symfile");
    await mkdir(symFileTenantDir, { recursive: true, mode: 0o700 });
    await symlink(
      outsideRegistry,
      path.join(symFileTenantDir, "registry.json"),
    );

    const instance2 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
    });
    const { host, unmount, headers } = await mountService(instance2);
    try {
      // Cross-tenant helper access -> 403 forbidden across GET, POST /run, POST /lock, DELETE.
      for (const req of [
        {
          url: `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-b/agents/helper-only-a`,
          method: "GET",
        },
        {
          url: `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-b/agents/helper-only-a/run`,
          method: "POST",
        },
        {
          url: `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-b/agents/helper-only-a/traits/tr_1/lock`,
          method: "POST",
        },
        {
          url: `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-b/agents/helper-only-a/traits/tr_1`,
          method: "DELETE",
        },
      ]) {
        const res = await fetch(req.url, { method: req.method, headers });
        expect(res.status).toBe(403);
      }

      // Cross-tenant rawAgentId access -> 403 forbidden.
      const crossRaw = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-b/agents/am-a-secret`,
        { headers },
      );
      expect(crossRaw.status).toBe(403);

      // Unknown tenant requesting anotherme -> denied (403/404), never 200.
      const unknownTenantAnotherMe = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-c/agents/anotherme`,
        { headers },
      );
      expect([403, 404]).toContain(unknownTenantAnotherMe.status);

      // Unknown tenant config -> 404.
      const unknownTenantConfig = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-c/config`,
        {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        },
      );
      expect(unknownTenantConfig.status).toBe(404);

      // Known tenant requesting forged unknown helper -> 404.
      const unknownHelper = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/forged-helper`,
        { headers },
      );
      expect(unknownHelper.status).toBe(404);

      // Corrupted JSON tenant fails closed -> never 200.
      const corruptAgent = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-corrupt/agents/anotherme`,
        { headers },
      );
      expect([403, 404]).toContain(corruptAgent.status);
      const corruptConfig = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-corrupt/config`,
        {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        },
      );
      expect(corruptConfig.status).toBe(404);

      // Symlinked tenant dir and symlinked registry.json fail closed -> never 200.
      const symDirAgent = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-sym/agents/helper-evil`,
        { headers },
      );
      expect([403, 404]).toContain(symDirAgent.status);
      const symFileAgent = await fetch(
        `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-symfile/agents/helper-evil`,
        { headers },
      );
      expect([403, 404]).toContain(symFileAgent.status);

      // Path traversal / control chars / prototype keys -> 400.
      for (const bad of ["..%2Fetc", "a%00b", "bad%0Aid", "__proto__"]) {
        const badTenantRes = await fetch(
          `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/${bad}/agents/anotherme`,
          { headers },
        );
        expect(badTenantRes.status).toBe(400);
        const badAgentRes = await fetch(
          `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/${bad}`,
          { headers },
        );
        expect(badAgentRes.status).toBe(400);
      }
    } finally {
      unmount();
      await instance2.stop();
    }
  });

  it("merges live registerAgent seamlessly after cold start without overwriting config or rewriting unchanged registry.json", async () => {
    const storageDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 11, 21, 9, 0, 0);

    const instance1 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
      now: () => baseMs,
    });
    instance1.registerAgent({
      tenantId: "tenant-a",
      agentId: "helper-merge",
      rawAgentId: "helper-merge",
      agentName: "Merge Helper",
      agentType: "general",
      ownerActorId: "actor-merge",
      computerId: "comp-merge",
    });
    const store = new SoulGrowthStore(storageDir);
    await store.applyReflectionTrait("tenant-a", "helper-merge", {
      trait: "Prefers short checklists for release steps",
      date: "2026-12-21",
    });
    await instance1.stop();

    const registryPath = path.join(
      storageDir,
      "tenants",
      "tenant-a",
      "registry.json",
    );
    const statBefore = await stat(registryPath);

    // Cold-start Instance 2 performs concurrent reads and config/lock writes before live bind.
    const instance2 = new SoulGrowthService({
      storageDir,
      logger: silentLogger,
      isAirgapEnabled: () => false,
      now: () => baseMs + 60_000,
    });
    const { host, unmount, headers } = await mountService(instance2);
    try {
      const initial = (await (
        await fetch(
          `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-merge`,
          { headers },
        )
      ).json()) as {
        readonly traits: readonly { readonly id: string }[];
      };
      const traitId = initial.traits[0]!.id;

      const [r1, r2, r3] = await Promise.all([
        fetch(`${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/config`, {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ enabled: false, everyDays: 21 }),
        }),
        fetch(
          `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-merge/traits/${encodeURIComponent(traitId)}/lock`,
          { method: "POST", headers },
        ),
        fetch(
          `${host.url}${SOUL_GROWTH_HTTP_PREFIX}/tenants/tenant-a/agents/helper-merge`,
          { headers },
        ),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);

      // Live ExecutionContext bind arrives later with unchanged persisted metadata plus instructions.
      instance2.registerAgent({
        tenantId: "tenant-a",
        agentId: "helper-merge",
        rawAgentId: "helper-merge",
        agentName: "Merge Helper",
        agentInstructions: "## Never\n- Never auto-deploy without approval\n",
        agentType: "general",
        ownerActorId: "actor-merge",
        computerId: "comp-merge",
      });
      // Repeat registration with partial activation metadata (should not overwrite or rewrite disk).
      instance2.registerAgent({
        tenantId: "tenant-a",
        agentId: "helper-merge",
        rawAgentId: "helper-merge",
        agentType: "general",
      });

      const statAfter = await stat(registryPath);
      expect(statAfter.ino).toBe(statBefore.ino);
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);

      // Updated config and locked trait remain completely intact after live registration.
      const finalStatus = await instance2.getStatus("tenant-a", "helper-merge");
      expect(finalStatus.config).toEqual({ enabled: false, everyDays: 21 });
      expect(finalStatus.traits[0]?.locked).toBe(true);
    } finally {
      unmount();
      await instance2.stop();
    }
  });
});
