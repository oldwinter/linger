import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  AssistantWorkspacesBridge,
  computeAssistantWorkspacesInstanceId,
  isValidOpaqueAgentId,
  reconcileOfflineFolderCollisions,
  resolveScopedAssistantWorkspacesConfig,
  sanitizeOfflineFolderName,
} from "./assistant-workspaces.js";
import { daemonConfig } from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import {
  parseAssistantWorkspaceMigrateRequest,
  parseAssistantWorkspaceOpenFolderRequest,
  parseAssistantWorkspacePickOverrideRequest,
  registerAssistantWorkspacesIpcHandlers,
} from "./desktop-ipc-assistant-workspaces.js";
import {
  DaemonControlRequestError,
  type DaemonControlRequester,
} from "./local-vaults.js";
import { EventBus } from "./modules.js";
import { WorkspaceGrantsModule } from "./workspace-grants.js";

async function makeTempEnv() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-aw-test-"));
  const homeDir = path.join(root, "home");
  const userDataDir = path.join(root, "user-data");
  const lingerHomeDir = path.join(root, "linger-home");
  const daemonStateDir = path.join(userDataDir, "computer", "state");
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.mkdir(lingerHomeDir, { recursive: true });
  await fs.mkdir(daemonStateDir, { recursive: true });
  const configFile = path.join(userDataDir, "config.json");
  const config = new ConfigStore(configFile);
  return {
    root,
    homeDir,
    userDataDir,
    lingerHomeDir,
    daemonStateDir,
    config,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

describe("AssistantWorkspacesBridge", () => {
  it("validates opaque assistant IDs and rejects path traversal and control chars", () => {
    expect(isValidOpaqueAgentId("actor-research-1")).toBe(true);
    expect(isValidOpaqueAgentId("a_b.c")).toBe(true);
    expect(isValidOpaqueAgentId("")).toBe(false);
    expect(isValidOpaqueAgentId(".")).toBe(false);
    expect(isValidOpaqueAgentId("..")).toBe(false);
    expect(isValidOpaqueAgentId("../escape")).toBe(false);
    expect(isValidOpaqueAgentId("a/b")).toBe(false);
    expect(isValidOpaqueAgentId("a\\b")).toBe(false);
    expect(isValidOpaqueAgentId("bad\x00id")).toBe(false);
    expect(isValidOpaqueAgentId("x".repeat(129))).toBe(false);
  });

  it("rejects unsafe picked directories (home root, ~/.ssh, protected state dir, symlink ancestor)", async () => {
    const env = await makeTempEnv();
    try {
      const outside = path.join(env.root, "outside");
      await fs.mkdir(outside, { recursive: true });
      const symlinkDir = path.join(env.homeDir, "linked-work");
      if (process.platform !== "win32") {
        await fs.symlink(outside, symlinkDir);
      }

      const requestDaemon = vi.fn<DaemonControlRequester>();
      let picked: string | undefined;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const forbidden = [
        env.homeDir,
        path.join(env.homeDir, ".ssh"),
        env.daemonStateDir,
        env.lingerHomeDir,
        ...(process.platform !== "win32" ? [symlinkDir] : []),
      ];

      for (const bad of forbidden) {
        picked = bad;
        const res = await bridge.pickAndSetDefaultRoot();
        expect(res.ok).toBe(false);
        expect(res.code).toBe("UNSAFE_PATH");
      }
      expect(requestDaemon).not.toHaveBeenCalled();
    } finally {
      await env.cleanup();
    }
  });

  it("picks default root, authorizes via WorkspaceGrantsModule, syncs Desktop config & Daemon", async () => {
    const env = await makeTempEnv();
    try {
      const customRoot = path.join(env.homeDir, "Documents", "MyAssistants");
      await fs.mkdir(customRoot, { recursive: true });

      const bus = new EventBus();
      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir, env.lingerHomeDir],
      });
      await grants.start({
        bus,
        config: env.config,
        get: () => {
          throw new Error("unused");
        },
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        } as never,
      });

      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, reqPath, payload) => {
          expect(method).toBe("PUT");
          expect(reqPath).toBe("/v1/storage/assistant-workspaces/config");
          const body = payload as { set_default_root?: string };
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: body.set_default_root,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [],
            },
          };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => customRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const res = await bridge.pickAndSetDefaultRoot();
      expect(res.ok).toBe(true);
      expect(res.summary?.isCustomDefaultRoot).toBe(true);
      expect(res.summary?.effectiveDefaultRoot).toContain("MyAssistants");

      // WorkspaceGrantsModule granted writable access to the selected folder.
      expect(grants.list().length).toBe(1);
      expect(grants.list()[0]?.access).toBe("read_write");

      // Calling ensureAuthorizedPath for a child folder reuses existing grant without duplicating.
      const subDir = path.join(customRoot, "Research");
      await fs.mkdir(subDir, { recursive: true });
      const reused = await grants.ensureAuthorizedPath(subDir);
      expect(reused.grant.grantId).toBe(grants.list()[0]?.grantId);
      expect(reused.created).toBe(false);
      expect(grants.list().length).toBe(1);

      // Desktop scoped config and daemonConfig serialization reflect default_assistant_workspace_root.
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).defaultRoot,
      ).toBe(res.summary?.effectiveDefaultRoot);
      const renderedDaemonCfg = daemonConfig(
        {
          ...env.config.get(),
          tenantId: "ten-1",
        },
        {
          computerId: "comp-1",
          gatewayUrl: "wss://gw.example/v1",
          token: "tok",
        },
        {
          directory: path.join(env.userDataDir, "computer"),
          activeLingerHome: env.lingerHomeDir,
        },
      );
      expect(renderedDaemonCfg.default_assistant_workspace_root).toBe(
        res.summary?.effectiveDefaultRoot,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("opens only server-resolved allowlisted folders and blocks symlinks or escaped legacy paths", async () => {
    const env = await makeTempEnv();
    try {
      const visibleDir = path.join(
        env.homeDir,
        "LingerX",
        "Assistants",
        "Research",
      );
      const legacyDir = path.join(
        env.daemonStateDir,
        "context-views",
        "ctx001",
        "workspace",
        "playground",
      );
      await fs.mkdir(visibleDir, { recursive: true });
      await fs.mkdir(legacyDir, { recursive: true });

      const opened: string[] = [];
      let reportedLegacyPath = legacyDir;

      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, reqPath) => {
          if (
            method === "PUT" &&
            reqPath === "/v1/storage/assistant-workspaces/config"
          ) {
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000000000,
                default_root: path.join(env.homeDir, "LingerX", "Assistants"),
                effective_default_root: path.join(
                  env.homeDir,
                  "LingerX",
                  "Assistants",
                ),
                is_custom_default_root: false,
                incomplete: false,
                assistants: [
                  {
                    agent_id: "actor-research",
                    folder_name: "Research",
                    effective_path: visibleDir,
                    is_custom_override: false,
                    exists: true,
                    bytes: 100,
                    entry_count: 1,
                    incomplete: false,
                    active_task: false,
                    legacy: {
                      has_legacy_outputs: true,
                      bytes: 64,
                      file_count: 1,
                      incomplete: false,
                      legacy_path: reportedLegacyPath,
                    },
                  },
                ],
              },
            };
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "actor-research",
                  folder_name: "Research",
                  effective_path: visibleDir,
                  is_custom_override: false,
                  exists: true,
                  bytes: 100,
                  entry_count: 1,
                  incomplete: false,
                  active_task: false,
                  legacy: {
                    has_legacy_outputs: true,
                    bytes: 64,
                    file_count: 1,
                    incomplete: false,
                    legacy_path: reportedLegacyPath,
                  },
                },
              ],
            },
          };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (dir) => {
          opened.push(dir);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const openCur = await bridge.openFolder({
        target: "assistant_current",
        agentId: "actor-research",
      });
      expect(openCur.ok).toBe(true);
      expect(opened).toHaveLength(1);

      const openLegacy = await bridge.openFolder({
        target: "assistant_legacy",
        agentId: "actor-research",
      });
      expect(openLegacy.ok).toBe(true);
      expect(opened).toHaveLength(2);

      // Escaped legacy path outside <state>/context-views must be blocked!
      const outside = path.join(env.root, "not-in-context-views");
      await fs.mkdir(outside, { recursive: true });
      reportedLegacyPath = outside;
      const blockedEscape = await bridge.openFolder({
        target: "assistant_legacy",
        agentId: "actor-research",
      });
      expect(blockedEscape.ok).toBe(false);
      expect(blockedEscape.code).toBe("UNSAFE_PATH");
      expect(opened).toHaveLength(2);
    } finally {
      await env.cleanup();
    }
  });

  it("classifies migrate 409 ASSISTANT_ACTIVE, daemon offline, and success receipts accurately", async () => {
    const env = await makeTempEnv();
    try {
      let mode: "active" | "offline" | "ok" = "active";
      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, reqPath) => {
          if (mode === "offline") {
            throw new DaemonControlRequestError(
              "daemon_offline",
              "Daemon socket unavailable",
            );
          }
          if (
            method === "POST" &&
            reqPath === "/v1/storage/assistant-workspaces/migrate"
          ) {
            if (mode === "active") {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: {
                    code: "ASSISTANT_ACTIVE",
                    message: "Assistant is busy",
                  },
                },
              };
            }
            return {
              status: 200,
              body: {
                agent_id: "actor-1",
                destination_path: path.join(
                  env.homeDir,
                  "LingerX",
                  "Assistants",
                  "Research",
                  "Migrated-20261222-030000",
                ),
                copied_files: 4,
                copied_bytes: 2048,
                skipped_items: 2,
                errors: [],
              },
            };
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: [],
            },
          };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const activeRes = await bridge.migrateLegacyOutputs({
        agentId: "actor-1",
      });
      expect(activeRes.ok).toBe(false);
      expect(activeRes.code).toBe("ASSISTANT_ACTIVE");

      mode = "offline";
      const offlineRes = await bridge.migrateLegacyOutputs({
        agentId: "actor-1",
      });
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.code).toBe("DAEMON_OFFLINE");

      mode = "ok";
      const okRes = await bridge.migrateLegacyOutputs({ agentId: "actor-1" });
      expect(okRes.ok).toBe(true);
      expect(okRes.copiedFiles).toBe(4);
      expect(okRes.copiedBytes).toBe(2048);
      expect(okRes.destinationPath).toContain("Migrated-20261222-030000");
    } finally {
      await env.cleanup();
    }
  });

  it("enforces strict IPC schemas rejecting arbitrary paths and malformed agent IDs", () => {
    expect(() =>
      parseAssistantWorkspaceOpenFolderRequest({
        target: "assistant_current",
        agentId: "actor-1",
        path: "/etc/passwd",
      }),
    ).toThrow();
    expect(() =>
      parseAssistantWorkspaceOpenFolderRequest({
        target: "assistant_current",
      }),
    ).toThrow();
    expect(() =>
      parseAssistantWorkspacePickOverrideRequest({
        agentId: "../evil",
      }),
    ).toThrow();
    expect(() =>
      parseAssistantWorkspaceMigrateRequest({
        agentId: "actor-1",
        sourcePath: "/etc",
      }),
    ).toThrow();

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const fakeBridge = {
      getSummary: vi.fn(),
      pickAndSetDefaultRoot: vi.fn(),
      resetDefaultRoot: vi.fn(),
      pickAndSetAssistantOverride: vi.fn(),
      clearAssistantOverride: vi.fn(),
      openFolder: vi.fn(),
      migrateLegacyOutputs: vi.fn(),
    } as unknown as AssistantWorkspacesBridge;
    registerAssistantWorkspacesIpcHandlers(
      (ch, h) => handlers.set(ch, h),
      (v) => v,
      fakeBridge,
    );
    expect(handlers.size).toBe(7);
    expect(() =>
      handlers.get("assistant-workspaces.pick-and-set-default-root")!({
        path: "/tmp",
      }),
    ).toThrow();
  });

  it("prevents stale out-of-order GET from clobbering newer PUT and isolates caches across activeHome switches (P1-5)", async () => {
    const env = await makeTempEnv();
    try {
      const homeA = path.join(env.root, "linger-home-a");
      const homeB = path.join(env.root, "linger-home-b");
      const customRootA = path.join(env.homeDir, "HomeACustom");
      await fs.mkdir(homeA, { recursive: true });
      await fs.mkdir(homeB, { recursive: true });
      await fs.mkdir(customRootA, { recursive: true });

      let activeHome = homeA;
      let resolveSlowGet!: (val: { status: number; body: unknown }) => void;
      let getCallCount = 0;

      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, reqPath, payload) => {
          if (
            method === "GET" &&
            reqPath === "/v1/storage/assistant-workspaces"
          ) {
            getCallCount += 1;
            if (getCallCount === 1) {
              return new Promise((resolve) => {
                resolveSlowGet = resolve;
              });
            }
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000005000,
                config_revision: 0,
                default_root: path.join(env.homeDir, "LingerX", "Assistants"),
                effective_default_root: path.join(
                  env.homeDir,
                  "LingerX",
                  "Assistants",
                ),
                is_custom_default_root: false,
                incomplete: false,
                assistants: [],
              },
            };
          }
          const body = payload as { set_default_root?: string };
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000002000,
              config_revision: 2,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: body.set_default_root,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [],
            },
          };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => customRootA,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: homeA,
        resolveLingerHome: () => activeHome,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Start slow GET (revision 0), then complete PUT (revision 2) before slow GET finishes.
      const slowGetPromise = bridge.getSummary();
      const putRes = await bridge.pickAndSetDefaultRoot();
      expect(putRes.ok).toBe(true);
      expect(putRes.syncState).toBe("synced");
      expect(putRes.summary?.effectiveDefaultRoot).toContain("HomeACustom");

      // Now let the earlier stale GET resolve with old revision 0 / built-in root.
      resolveSlowGet({
        status: 200,
        body: {
          scanned_at_ms: 1700000000100,
          config_revision: 0,
          default_root: path.join(env.homeDir, "LingerX", "Assistants"),
          effective_default_root: path.join(
            env.homeDir,
            "LingerX",
            "Assistants",
          ),
          is_custom_default_root: false,
          incomplete: false,
          assistants: [],
        },
      });
      const lateGetRes = await slowGetPromise;
      // Late GET must NOT overwrite the newer confirmed setting!
      expect(lateGetRes.effectiveDefaultRoot).toContain("HomeACustom");
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          putRes.summary?.instanceId,
        ).defaultRoot,
      ).toContain("HomeACustom");

      // Switching activeHome to homeB must NOT leak homeA's custom root into homeB.
      activeHome = homeB;
      const homeBSummary = await bridge.getSummary();
      expect(homeBSummary.isCustomDefaultRoot).toBe(false);
      expect(homeBSummary.effectiveDefaultRoot).toBe(
        path.join(env.homeDir, "LingerX", "Assistants"),
      );
      expect(homeBSummary.instanceId).not.toBe(putRes.summary?.instanceId);
    } finally {
      await env.cleanup();
    }
  });

  it("rejects read-only grant conflicts, rolls back auto-grants on failure, refcounts shared paths, and preserves user grants (P1-6)", async () => {
    const env = await makeTempEnv();
    try {
      const readOnlyDir = path.join(env.homeDir, "ReadOnlyVault");
      const sharedAutoDir = path.join(env.homeDir, "SharedAuto");
      const userManualDir = path.join(env.homeDir, "UserManual");
      const failingDir = path.join(env.homeDir, "FailingTarget");
      for (const dir of [
        readOnlyDir,
        sharedAutoDir,
        userManualDir,
        failingDir,
      ]) {
        await fs.mkdir(dir, { recursive: true });
      }

      const bus = new EventBus();
      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir, env.lingerHomeDir],
      });
      await grants.start({
        bus,
        config: env.config,
        get: () => {
          throw new Error("unused");
        },
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        } as never,
      });

      // Add a user read_only grant and a user manual read_write grant.
      await grants.add(readOnlyDir, { access: "read_only" });
      const userRwGrant = await grants.add(userManualDir, {
        access: "read_write",
      });

      let picked: string | undefined;
      let failDaemon = false;
      let rev = 0;

      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (_method, _reqPath, payload) => {
          if (failDaemon) {
            return {
              status: 400,
              body: {
                ok: false,
                error: { code: "unsafe_workspace_path", message: "rejected" },
              },
            };
          }
          rev += 1;
          const body = payload as {
            agent_id?: string;
            set_custom_path?: string;
            clear_custom_path?: boolean;
          };
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000 + rev,
              config_revision: rev,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: body.agent_id
                ? [
                    {
                      agent_id: body.agent_id,
                      folder_name: body.agent_id,
                      effective_path: body.clear_custom_path
                        ? path.join(
                            env.homeDir,
                            "LingerX",
                            "Assistants",
                            body.agent_id,
                          )
                        : (body.set_custom_path ?? ""),
                      is_custom_override: !body.clear_custom_path,
                      ...(body.clear_custom_path
                        ? {}
                        : { custom_path: body.set_custom_path }),
                      exists: true,
                      bytes: 0,
                      entry_count: 0,
                      incomplete: false,
                      active_task: false,
                      legacy: {
                        has_legacy_outputs: false,
                        bytes: 0,
                        file_count: 0,
                        incomplete: false,
                      },
                    },
                  ]
                : [],
            },
          };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Existing read_only grant MUST be rejected with READ_ONLY_GRANT (not falsely treated as writable).
      picked = readOnlyDir;
      const roRes = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-ro",
        displayName: "RO",
      });
      expect(roRes.ok).toBe(false);
      expect(roRes.code).toBe("READ_ONLY_GRANT");

      // 2. Daemon rejection rolls back newly auto-created grant so zero stale grants remain!
      picked = failingDir;
      failDaemon = true;
      const failRes = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-fail",
        displayName: "Fail",
      });
      expect(failRes.ok).toBe(false);
      expect(grants.list().some((g) => g.path.endsWith("FailingTarget"))).toBe(
        false,
      );
      failDaemon = false;

      // 3. Two assistants share SharedAuto -> clearing A keeps grant; clearing B revokes auto-grant!
      picked = sharedAutoDir;
      const setA = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-a",
        displayName: "A",
      });
      expect(setA.ok).toBe(true);
      const setB = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-b",
        displayName: "B",
      });
      expect(setB.ok).toBe(true);
      const sharedGrant = grants
        .list()
        .find((g) => g.path.endsWith("SharedAuto"));
      expect(sharedGrant?.managedBy).toBe("assistant_workspaces");

      await bridge.clearAssistantOverride({ agentId: "mgmt-a" });
      expect(
        grants.list().some((g) => g.grantId === sharedGrant?.grantId),
      ).toBe(true);

      await bridge.clearAssistantOverride({ agentId: "mgmt-b" });
      expect(
        grants.list().some((g) => g.grantId === sharedGrant?.grantId),
      ).toBe(false);

      // 4. Using & clearing a user-created manual read_write grant MUST NEVER revoke the user's grant!
      picked = userManualDir;
      const setUser = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-user",
        displayName: "U",
      });
      expect(setUser.ok).toBe(true);
      await bridge.clearAssistantOverride({ agentId: "mgmt-user" });
      expect(grants.list().some((g) => g.grantId === userRwGrant.grantId)).toBe(
        true,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("handles failed migration as ok:false, forwards frozen conflict revision, opens exact Migrated subfolder, and distinguishes pending_sync (P1-8/10/12, P2-3)", async () => {
    const env = await makeTempEnv();
    try {
      const migratedSubdir = path.join(
        env.homeDir,
        "LingerX",
        "Assistants",
        "Codex",
        "Migrated-20261222-041000",
      );
      await fs.mkdir(migratedSubdir, { recursive: true });

      let migMode: "failed" | "conflict" | "ok" = "failed";
      const opened: string[] = [];

      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, reqPath, payload) => {
          if (
            method === "POST" &&
            reqPath === "/v1/storage/assistant-workspaces/migrate"
          ) {
            if (migMode === "failed") {
              return {
                status: 200,
                body: {
                  agent_id: "mgmt-codex",
                  status: "failed",
                  copied_files: 0,
                  copied_bytes: 0,
                  skipped_items: 2,
                  error_codes: ["PERMISSION_DENIED"],
                  errors: ["PERMISSION_DENIED"],
                },
              };
            }
            if (migMode === "conflict") {
              const body = payload as {
                expected_config_revision?: number;
                expected_target_path?: string;
              };
              expect(body.expected_config_revision).toBe(3);
              expect(body.expected_target_path).toContain("Codex");
              return {
                status: 409,
                body: {
                  ok: false,
                  error: {
                    code: "CONFIG_CONFLICT",
                    message: "Target drifted",
                  },
                },
              };
            }
            return {
              status: 200,
              body: {
                agent_id: "mgmt-codex",
                status: "completed",
                destination_path: migratedSubdir,
                copied_files: 3,
                copied_bytes: 512,
                skipped_items: 0,
                error_codes: [],
                errors: [],
              },
            };
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: 3,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: [],
            },
          };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (dir) => {
          opened.push(dir);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. 0 copied + errors => ok:false, status:"failed", code:"PERMISSION_DENIED".
      const failedRes = await bridge.migrateLegacyOutputs({
        agentId: "mgmt-codex",
      });
      expect(failedRes.ok).toBe(false);
      expect(failedRes.status).toBe("failed");
      expect(failedRes.code).toBe("PERMISSION_DENIED");

      // 2. Frozen target drift => ok:false, code:"CONFIG_CONFLICT".
      migMode = "conflict";
      const conflictRes = await bridge.migrateLegacyOutputs({
        agentId: "mgmt-codex",
        expectedConfigRevision: 3,
        expectedTargetPath: path.join(
          env.homeDir,
          "LingerX",
          "Assistants",
          "Codex",
        ),
      });
      expect(conflictRes.ok).toBe(false);
      expect(conflictRes.code).toBe("CONFIG_CONFLICT");

      // 3. Successful migration records exact Migrated-* destination and assistant_migrated opens it!
      migMode = "ok";
      const okRes = await bridge.migrateLegacyOutputs({
        agentId: "mgmt-codex",
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.destinationPath).toBe(migratedSubdir);

      const openMig = await bridge.openFolder({
        target: "assistant_migrated",
        agentId: "mgmt-codex",
      });
      expect(openMig.ok).toBe(true);
      expect(opened[0]).toContain("Migrated-20261222-041000");

      // 4. Offline config update reports syncState: "pending_sync" + hasPendingSync: true.
      const offlineDir = path.join(env.homeDir, "OfflineRoot");
      await fs.mkdir(offlineDir, { recursive: true });
      const offlineBridge = new AssistantWorkspacesBridge({
        config: env.config,
        pickDirectory: async () => offlineDir,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const pendingRes = await offlineBridge.pickAndSetDefaultRoot();
      expect(pendingRes.ok).toBe(true);
      expect(pendingRes.syncState).toBe("pending_sync");
      expect(pendingRes.summary?.hasPendingSync).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it("sanitizes Windows reserved device stems and deduplicates offline same-name assistants (P1-11, P2-1)", async () => {
    expect(sanitizeOfflineFolderName("CON.txt")).toBe("CON_1.txt");
    expect(sanitizeOfflineFolderName("NUL.md")).toBe("NUL_1.md");
    expect(sanitizeOfflineFolderName("lpt1.tar.gz")).toBe("lpt1_1.tar.gz");
    expect(sanitizeOfflineFolderName("aux.")).toBe("aux_1");

    const deduped = reconcileOfflineFolderCollisions({
      "mgmt-1": { folderName: "Research" },
      "mgmt-2": { folderName: "research" },
    });
    expect(deduped["mgmt-1"]?.folderName).toBe("Research");
    expect(deduped["mgmt-2"]?.folderName).toMatch(/^research-[0-9a-f]{6}$/);
    expect(deduped["mgmt-1"]?.folderName?.toLowerCase()).not.toBe(
      deduped["mgmt-2"]?.folderName?.toLowerCase(),
    );

    // Offline bridge persisting two same-name assistants also gives distinct folder names.
    const env = await makeTempEnv();
    try {
      const dirA = path.join(env.homeDir, "OutA");
      const dirB = path.join(env.homeDir, "OutB");
      await fs.mkdir(dirA, { recursive: true });
      await fs.mkdir(dirB, { recursive: true });
      let picked = dirA;
      const offlineBridge = new AssistantWorkspacesBridge({
        config: env.config,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      await offlineBridge.pickAndSetAssistantOverride({
        agentId: "mgmt-same-1",
        displayName: "Analyst",
      });
      picked = dirB;
      const res2 = await offlineBridge.pickAndSetAssistantOverride({
        agentId: "mgmt-same-2",
        displayName: "Analyst",
      });
      const folders = (res2.summary?.assistants ?? []).map((a) =>
        a.folderName.toLowerCase(),
      );
      expect(new Set(folders).size).toBe(2);
    } finally {
      await env.cleanup();
    }
  });

  it("serializes concurrent PUT mutations per instance so earlier slow success/failure never clobbers or rolls back newer config (P1-4)", async () => {
    const env = await makeTempEnv();
    try {
      const dir1 = path.join(env.homeDir, "ConcurrentOne");
      const dir2 = path.join(env.homeDir, "ConcurrentTwo");
      const dir3 = path.join(env.homeDir, "ConcurrentThree");
      for (const d of [dir1, dir2, dir3]) {
        await fs.mkdir(d, { recursive: true });
      }

      const pickQueue = [dir1, dir2, dir3];
      const receivedPayloads: Record<string, unknown>[] = [];
      let releaseFirstPut!: () => void;
      let firstPutInFlight = false;
      let callCount = 0;

      const requestDaemon: DaemonControlRequester = async (
        method,
        _urlPath,
        body,
      ) => {
        if (method === "PUT") {
          callCount += 1;
          const payload = (body ?? {}) as Record<string, unknown>;
          receivedPayloads.push(payload);
          if (callCount === 1) {
            firstPutInFlight = true;
            await new Promise<void>((resolve) => {
              releaseFirstPut = resolve;
            });
            firstPutInFlight = false;
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000001000,
                config_revision: 1,
                default_root: path.join(env.homeDir, "LingerX", "Assistants"),
                effective_default_root: String(payload.set_default_root),
                is_custom_default_root: true,
                incomplete: false,
                assistants: [],
              },
            };
          }
          if (callCount === 2) {
            // Confirm PUT #1 already finished before PUT #2 started!
            expect(firstPutInFlight).toBe(false);
            expect(payload.expected_revision).toBe(1);
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000002000,
                config_revision: 2,
                default_root: path.join(env.homeDir, "LingerX", "Assistants"),
                effective_default_root: String(payload.set_default_root),
                is_custom_default_root: true,
                incomplete: false,
                assistants: [],
              },
            };
          }
          // Call #3 fails 400; must roll back to dir2 (NOT dir1!)
          expect(payload.expected_revision).toBe(2);
          return {
            status: 400,
            body: {
              ok: false,
              error: { code: "unsafe_workspace_path", message: "bad path" },
            },
          };
        }
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000,
            config_revision: 0,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: path.join(
              env.homeDir,
              "LingerX",
              "Assistants",
            ),
            is_custom_default_root: false,
            incomplete: false,
            assistants: [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => pickQueue.shift(),
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const p1 = bridge.pickAndSetDefaultRoot();
      const p2 = bridge.pickAndSetDefaultRoot();
      // Give p1 a tick to enter requestDaemon while p2 waits in the per-instance queue.
      await new Promise((r) => setTimeout(r, 20));
      expect(receivedPayloads.length).toBe(1);
      releaseFirstPut();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r2.summary?.effectiveDefaultRoot).toContain("ConcurrentTwo");
      expect(receivedPayloads[1]?.expected_revision).toBe(1);

      const r3 = await bridge.pickAndSetDefaultRoot();
      expect(r3.ok).toBe(false);
      expect(r3.code).toBe("UNSAFE_PATH");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).defaultRoot,
      ).toContain("ConcurrentTwo");
    } finally {
      await env.cleanup();
    }
  });

  it("reads daemonConfig strictly from scoped[activeHome] and discards late responses after activeHome switch (P1-5)", async () => {
    const env = await makeTempEnv();
    try {
      const homeA = path.join(env.root, "linger-home-a");
      const homeB = path.join(env.root, "linger-home-b");
      const customA = path.join(env.homeDir, "ScopedOnlyA");
      const customLateA = path.join(env.homeDir, "LatePutA");
      for (const d of [homeA, homeB, customA, customLateA]) {
        await fs.mkdir(d, { recursive: true });
      }
      let activeHome = homeA;
      let pickNext = customA;
      let resolveLatePut!: (val: { status: number; body: unknown }) => void;
      let putCount = 0;

      const requestDaemon: DaemonControlRequester = async (
        method,
        _urlPath,
        body,
      ) => {
        if (method === "PUT") {
          putCount += 1;
          const payload = (body ?? {}) as Record<string, unknown>;
          if (putCount === 1) {
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000001000,
                config_revision: 1,
                default_root: path.join(env.homeDir, "LingerX", "Assistants"),
                effective_default_root: String(payload.set_default_root),
                is_custom_default_root: true,
                incomplete: false,
                assistants: [],
              },
            };
          }
          return new Promise((resolve) => {
            resolveLatePut = resolve;
          });
        }
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000002000,
            config_revision: 0,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: path.join(
              env.homeDir,
              "LingerX",
              "Assistants",
            ),
            is_custom_default_root: false,
            incomplete: false,
            assistants: [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => pickNext,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: homeA,
        resolveLingerHome: () => activeHome,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const resA = await bridge.pickAndSetDefaultRoot();
      expect(resA.ok).toBe(true);

      // daemonConfig for homeA sees customA; daemonConfig for homeB sees NO custom root!
      const daemonDir = path.join(env.userDataDir, "computer");
      const cfgA = daemonConfig(
        { ...env.config.get(), tenantId: "ten-1" },
        { computerId: "c1", gatewayUrl: "wss://gw/v1", token: "t" },
        { directory: daemonDir, activeLingerHome: homeA },
      );
      const cfgB = daemonConfig(
        { ...env.config.get(), tenantId: "ten-1" },
        { computerId: "c1", gatewayUrl: "wss://gw/v1", token: "t" },
        { directory: daemonDir, activeLingerHome: homeB },
      );
      expect(cfgA.default_assistant_workspace_root).toContain("ScopedOnlyA");
      expect(cfgB.default_assistant_workspace_root).toBeUndefined();

      // Start PUT #2 on homeA, switch activeHome -> homeB before PUT #2 resolves.
      pickNext = customLateA;
      const latePutPromise = bridge.pickAndSetDefaultRoot();
      await new Promise((r) => setTimeout(r, 20));
      activeHome = homeB;
      resolveLatePut({
        status: 200,
        body: {
          scanned_at_ms: 1700000003000,
          config_revision: 2,
          default_root: path.join(env.homeDir, "LingerX", "Assistants"),
          effective_default_root: customLateA,
          is_custom_default_root: true,
          incomplete: false,
          assistants: [],
        },
      });
      const lateRes = await latePutPromise;
      expect(lateRes.ok).toBe(false);

      // Home B must remain completely clean!
      const summaryB = await bridge.getSummary();
      expect(summaryB.isCustomDefaultRoot).toBe(false);
      expect(summaryB.effectiveDefaultRoot).toBe(
        path.join(env.homeDir, "LingerX", "Assistants"),
      );
    } finally {
      await env.cleanup();
    }
  });

  it("replays offline pending_sync changes on first online GET and preserves local edits if replay fails (P1-6)", async () => {
    const env = await makeTempEnv();
    try {
      const offlineRoot = path.join(env.homeDir, "OfflineCustomRoot");
      await fs.mkdir(offlineRoot, { recursive: true });

      let daemonOnline = false;
      let rejectReplay = false;
      let daemonRoot = path.join(env.homeDir, "LingerX", "Assistants");
      let daemonRev = 1;
      const replayedPuts: Record<string, unknown>[] = [];

      const requestDaemon: DaemonControlRequester = async (
        method,
        _urlPath,
        body,
      ) => {
        if (!daemonOnline) {
          throw new DaemonControlRequestError("daemon_offline", "offline");
        }
        if (method === "PUT") {
          const payload = (body ?? {}) as Record<string, unknown>;
          replayedPuts.push(payload);
          if (rejectReplay) {
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "conflict" },
              },
            };
          }
          if (typeof payload.set_default_root === "string") {
            daemonRoot = payload.set_default_root;
            daemonRev += 1;
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000005000,
              config_revision: daemonRev,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: daemonRoot,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [],
            },
          };
        }
        // GET returns stale pre-offline root if replay didn't happen!
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000004000,
            config_revision: daemonRev,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: daemonRoot,
            is_custom_default_root: daemonRoot.includes("OfflineCustomRoot"),
            incomplete: false,
            assistants: [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => offlineRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. User saves change while Daemon is offline -> pending_sync.
      const offlineRes = await bridge.pickAndSetDefaultRoot();
      expect(offlineRes.ok).toBe(true);
      expect(offlineRes.syncState).toBe("pending_sync");
      expect(offlineRes.summary?.hasPendingSync).toBe(true);

      // 2. Daemon comes online, but first replay fails with 409 -> MUST preserve offline root & pending_sync!
      daemonOnline = true;
      rejectReplay = true;
      const failedReplaySum = await bridge.getSummary();
      expect(failedReplaySum.hasPendingSync).toBe(true);
      expect(failedReplaySum.effectiveDefaultRoot).toContain(
        "OfflineCustomRoot",
      );

      // 3. Replay succeeds on next getSummary -> replays PUT first, updates Daemon, and clears pending_sync!
      rejectReplay = false;
      const syncedSum = await bridge.getSummary();
      expect(syncedSum.daemonStatus).toBe("online");
      expect(syncedSum.hasPendingSync).toBe(false);
      expect(syncedSum.effectiveDefaultRoot).toContain("OfflineCustomRoot");
      expect(replayedPuts.length).toBeGreaterThanOrEqual(2);
    } finally {
      await env.cleanup();
    }
  });

  it("protects cross-instance shared auto-grants on revoke and reclaims crash-orphaned auto-grants at startup while preserving user grants (P1-7)", async () => {
    const env = await makeTempEnv();
    try {
      const homeA = path.join(env.root, "home-a");
      const homeB = path.join(env.root, "home-b");
      const sharedDir = path.join(env.homeDir, "CrossInstanceShared");
      const crashOrphanDir = path.join(env.homeDir, "CrashOrphanDir");
      const userGrantDir = path.join(env.homeDir, "UserKeptDir");
      for (const d of [homeA, homeB, sharedDir, crashOrphanDir, userGrantDir]) {
        await fs.mkdir(d, { recursive: true });
      }

      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir],
      });
      const noopLog = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      } as unknown as Parameters<WorkspaceGrantsModule["start"]>[0]["log"];
      await grants.start({
        config: env.config,
        bus: new EventBus(),
        log: noopLog,
        get: (() => undefined) as never,
      });

      // Add a user manual grant that must NEVER be touched.
      const userGrant = await grants.add(userGrantDir, {
        access: "read_write",
      });

      let activeHome = homeA;
      let rev = 0;
      const requestDaemon: DaemonControlRequester = async (
        _method,
        _urlPath,
        body,
      ) => {
        rev += 1;
        const p = (body ?? {}) as Record<string, unknown>;
        const root =
          typeof p.set_default_root === "string"
            ? p.set_default_root
            : path.join(env.homeDir, "LingerX", "Assistants");
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000 + rev,
            config_revision: rev,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: root,
            is_custom_default_root: typeof p.set_default_root === "string",
            incomplete: false,
            assistants: [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => sharedDir,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: homeA,
        resolveLingerHome: () => activeHome,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Both Home A and Home B select CrossInstanceShared.
      expect((await bridge.pickAndSetDefaultRoot()).ok).toBe(true);
      activeHome = homeB;
      expect((await bridge.pickAndSetDefaultRoot()).ok).toBe(true);
      const sharedGrant = grants
        .list()
        .find((g) => g.path.includes("CrossInstanceShared"));
      expect(sharedGrant?.managedBy).toBe("assistant_workspaces");

      // Home A resets default root -> CrossInstanceShared MUST STAY because Home B still uses it!
      activeHome = homeA;
      expect((await bridge.resetDefaultRoot()).ok).toBe(true);
      expect(
        grants.list().some((g) => g.grantId === sharedGrant!.grantId),
      ).toBe(true);

      // Now Home B also resets -> total cross-instance refs hit 0 -> reclaimed!
      activeHome = homeB;
      expect((await bridge.resetDefaultRoot()).ok).toBe(true);
      expect(
        grants.list().some((g) => g.grantId === sharedGrant!.grantId),
      ).toBe(false);

      // Simulate a crash after creating an auto-grant but before writing scoped config.
      const orphan = await grants.ensureAuthorizedPath(crashOrphanDir, {
        managedBy: "assistant_workspaces",
      });
      expect(orphan.created).toBe(true);
      expect(
        grants.list().some((g) => g.grantId === orphan.grant.grantId),
      ).toBe(true);

      // Restarting WorkspaceGrantsModule runs startup reconciliation: reclaims orphan, keeps user grant!
      const restartedGrants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir],
      });
      await restartedGrants.start({
        config: env.config,
        bus: new EventBus(),
        log: noopLog,
        get: (() => undefined) as never,
      });
      expect(
        restartedGrants.list().some((g) => g.grantId === orphan.grant.grantId),
      ).toBe(false);
      expect(
        restartedGrants.list().some((g) => g.grantId === userGrant.grantId),
      ).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it("verifies uncertain PUT timeout or 500 by reading back Daemon before rolling back or revoking new grant (P1-8)", async () => {
    const env = await makeTempEnv();
    try {
      const committedDir = path.join(env.homeDir, "CommittedButTimedOut");
      const unknownDir = path.join(env.homeDir, "BothTimedOut");
      const notLandedDir = path.join(env.homeDir, "ConfirmedNotLanded");
      for (const d of [committedDir, unknownDir, notLandedDir]) {
        await fs.mkdir(d, { recursive: true });
      }

      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir],
      });
      await grants.start({
        config: env.config,
        bus: new EventBus(),
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        } as unknown as Parameters<WorkspaceGrantsModule["start"]>[0]["log"],
        get: (() => undefined) as never,
      });

      let mode: "timeout_landed" | "timeout_both" | "500_not_landed" =
        "timeout_landed";
      let picked = committedDir;

      const requestDaemon: DaemonControlRequester = async (method) => {
        if (method === "PUT") {
          if (mode === "500_not_landed") {
            return {
              status: 500,
              body: {
                ok: false,
                error: { code: "internal", message: "boom" },
              },
            };
          }
          throw new DaemonControlRequestError("timeout", "request timed out");
        }
        // GET read-back verification
        if (mode === "timeout_landed") {
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000009000,
              config_revision: 3,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: committedDir,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [],
            },
          };
        }
        if (mode === "500_not_landed") {
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000010000,
              config_revision: 3,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: committedDir,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [],
            },
          };
        }
        throw new DaemonControlRequestError("timeout", "read-back timed out");
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. PUT timed out, but read-back confirms committedDir landed -> adopt synced state & KEEP grant!
      const landedRes = await bridge.pickAndSetDefaultRoot();
      expect(landedRes.ok).toBe(true);
      expect(landedRes.syncState).toBe("synced");
      expect(landedRes.summary?.effectiveDefaultRoot).toContain(
        "CommittedButTimedOut",
      );
      expect(
        grants.list().some((g) => g.path.includes("CommittedButTimedOut")),
      ).toBe(true);

      // 2. PUT returned 500 AND read-back confirms notLandedDir did NOT land -> roll back & revoke auto-grant!
      mode = "500_not_landed";
      picked = notLandedDir;
      const notLandedRes = await bridge.pickAndSetDefaultRoot();
      expect(notLandedRes.ok).toBe(false);
      expect(
        grants.list().some((g) => g.path.includes("ConfirmedNotLanded")),
      ).toBe(false);

      // 3. PUT timed out AND read-back timed out -> OUTCOME_UNKNOWN, do NOT blindly revoke new grant!
      mode = "timeout_both";
      picked = unknownDir;
      const unknownRes = await bridge.pickAndSetDefaultRoot();
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.code).toBe("OUTCOME_UNKNOWN");
      expect(unknownRes.syncState).toBe("pending_sync");
      expect(grants.list().some((g) => g.path.includes("BothTimedOut"))).toBe(
        true,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("persists deduplicated folder allocation for unregistered same-name assistants opened offline (P1-12)", async () => {
    const env = await makeTempEnv();
    try {
      const opened: string[] = [];
      const offlineBridge = new AssistantWorkspacesBridge({
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (dir) => {
          opened.push(dir);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const res1 = await offlineBridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-off-a",
        displayName: "Analyst",
      });
      const res2 = await offlineBridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-off-b",
        displayName: "Analyst",
      });

      expect(res1.ok).toBe(true);
      expect(res2.ok).toBe(true);
      expect(opened.length).toBe(2);
      expect(opened[0]!.toLowerCase()).not.toBe(opened[1]!.toLowerCase());

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      const persisted = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(persisted.overrides?.["mgmt-off-a"]?.folderName).toBe("Analyst");
      expect(persisted.overrides?.["mgmt-off-b"]?.folderName).toMatch(
        /^Analyst-[0-9a-f]{6}$/,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("tracks unique migrationId per receipt so opening an earlier receipt opens its exact Migrated subfolder (P2-2)", async () => {
    const env = await makeTempEnv();
    try {
      const folderRoot = path.join(
        env.homeDir,
        "LingerX",
        "Assistants",
        "Research",
      );
      const mig1 = path.join(folderRoot, "Migrated-20261221-100000");
      const mig2 = path.join(folderRoot, "Migrated-20261221-110000");
      await fs.mkdir(mig1, { recursive: true });
      await fs.mkdir(mig2, { recursive: true });

      let migCount = 0;
      const opened: string[] = [];
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (method === "POST") {
            migCount += 1;
            const dest = migCount === 1 ? mig1 : mig2;
            return {
              status: 200,
              body: {
                agent_id: "mgmt-mig",
                status: "completed",
                destination_path: dest,
                copied_files: 1,
                copied_bytes: 100,
                skipped_items: 0,
                error_codes: [],
                errors: [],
              },
            };
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: 1,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-mig",
                  folder_name: "Research",
                  effective_path: folderRoot,
                  is_custom_override: false,
                  exists: true,
                  bytes: 200,
                  entry_count: 2,
                  incomplete: false,
                  active_task: false,
                  legacy: {
                    has_legacy_outputs: false,
                    bytes: 0,
                    file_count: 0,
                    incomplete: false,
                    last_migrated_to: mig2,
                  },
                },
              ],
            },
          };
        },
        pickDirectory: async () => undefined,
        openPath: async (dir) => {
          opened.push(dir);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const r1 = await bridge.migrateLegacyOutputs({ agentId: "mgmt-mig" });
      const r2 = await bridge.migrateLegacyOutputs({ agentId: "mgmt-mig" });
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r1.migrationId).toBeTruthy();
      expect(r2.migrationId).toBeTruthy();
      expect(r1.migrationId).not.toBe(r2.migrationId);

      // Opening the EARLIER receipt by migrationId MUST open mig1 (not mig2)!
      const openEarlier = await bridge.openFolder({
        target: "assistant_migrated",
        agentId: "mgmt-mig",
        migrationId: r1.migrationId,
      });
      expect(openEarlier.ok).toBe(true);
      expect(opened[0]).toContain("Migrated-20261221-100000");

      // Mismatched agentId or unknown migrationId fails closed with NOT_FOUND.
      const wrongAgent = await bridge.openFolder({
        target: "assistant_migrated",
        agentId: "mgmt-other",
        migrationId: r1.migrationId,
      });
      expect(wrongAgent.ok).toBe(false);
      expect(wrongAgent.code).toBe("NOT_FOUND");
    } finally {
      await env.cleanup();
    }
  });

  it("sends expected_revision including 0, chains revisions across offline replay, and sends expected_revision on ensure_agent (Round 3 P1-4)", async () => {
    const env = await makeTempEnv();
    try {
      const root1 = path.join(env.homeDir, "Rev0Root1");
      const customA = path.join(env.homeDir, "Rev0CustomA");
      await fs.mkdir(root1, { recursive: true });
      await fs.mkdir(customA, { recursive: true });

      let daemonOnline = true;
      let serverRev = 0;
      const putPayloads: Record<string, unknown>[] = [];
      let picked = root1;

      const requestDaemon: DaemonControlRequester = async (
        method,
        _urlPath,
        body,
      ) => {
        if (!daemonOnline) {
          throw new DaemonControlRequestError("daemon_offline", "offline");
        }
        if (method === "GET") {
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: serverRev,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: [],
            },
          };
        }
        const payload = (body ?? {}) as Record<string, unknown>;
        putPayloads.push(payload);
        serverRev += 1;
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000 + serverRev,
            config_revision: serverRev,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root:
              typeof payload.set_default_root === "string"
                ? payload.set_default_root
                : root1,
            is_custom_default_root: true,
            incomplete: false,
            assistants:
              typeof payload.agent_id === "string"
                ? [
                    {
                      agent_id: payload.agent_id,
                      folder_name: "EnsureBot",
                      effective_path: path.join(root1, "EnsureBot"),
                      is_custom_override: Boolean(payload.set_custom_path),
                      ...(typeof payload.set_custom_path === "string"
                        ? { custom_path: payload.set_custom_path }
                        : {}),
                      exists: true,
                      bytes: 0,
                      entry_count: 0,
                      incomplete: false,
                      active_task: false,
                      legacy: {
                        has_legacy_outputs: false,
                        bytes: 0,
                        file_count: 0,
                        incomplete: false,
                      },
                    },
                  ]
                : [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Initial GET confirms revision 0 -> offline mutations record baseRevision: 0.
      const sum0 = await bridge.getSummary();
      expect(sum0.configRevision).toBe(0);

      daemonOnline = false;
      expect((await bridge.pickAndSetDefaultRoot()).syncState).toBe(
        "pending_sync",
      );
      picked = customA;
      expect(
        (
          await bridge.pickAndSetAssistantOverride({
            agentId: "mgmt-rev0-a",
            displayName: "Alpha",
          })
        ).syncState,
      ).toBe("pending_sync");

      // 2. Restart bridge (fresh scope!) while Daemon is online -> replay MUST chain
      // expected_revision: 0 on op1 and expected_revision: 1 on op2!
      daemonOnline = true;
      const restarted = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const synced = await restarted.getSummary();
      expect(synced.hasPendingSync).toBe(false);
      expect(putPayloads.length).toBe(2);
      expect(putPayloads[0]?.expected_revision).toBe(0);
      expect(putPayloads[1]?.expected_revision).toBe(1);

      // 3. openFolder(assistant_current) ensure_agent MUST also send expected_revision: 2!
      await restarted.openFolder({
        target: "assistant_current",
        agentId: "mgmt-ensure-1",
        displayName: "EnsureBot",
      });
      expect(putPayloads.length).toBe(3);
      expect(putPayloads[2]?.ensure_agent).toBe(true);
      expect(putPayloads[2]?.expected_revision).toBe(2);
    } finally {
      await env.cleanup();
    }
  });

  it("prevents concurrent GET during in-flight PUT from clobbering staged offline fallback (Round 3 P1-5)", async () => {
    const env = await makeTempEnv();
    try {
      const stagedRoot = path.join(env.homeDir, "StagedOfflineRoot");
      await fs.mkdir(stagedRoot, { recursive: true });

      let rejectPutOffline!: () => void;
      const requestDaemon: DaemonControlRequester = async (method) => {
        if (method === "PUT") {
          await new Promise<void>((resolve) => {
            rejectPutOffline = resolve;
          });
          throw new DaemonControlRequestError("daemon_offline", "dropped");
        }
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000001000,
            config_revision: 0,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: path.join(
              env.homeDir,
              "LingerX",
              "Assistants",
            ),
            is_custom_default_root: false,
            incomplete: false,
            assistants: [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => stagedRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Start PUT (stages stagedRoot to config and blocks in requestDaemon).
      const putPromise = bridge.pickAndSetDefaultRoot();
      await new Promise((r) => setTimeout(r, 20));

      // Fire a concurrent GET while PUT is still in flight; it returns stale built-in root.
      await bridge.getSummary();

      // Now PUT fails offline -> persisted pending config MUST still contain stagedRoot!
      rejectPutOffline();
      const putRes = await putPromise;
      expect(putRes.ok).toBe(true);
      expect(putRes.syncState).toBe("pending_sync");
      expect(putRes.summary?.effectiveDefaultRoot).toContain(
        "StagedOfflineRoot",
      );
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).defaultRoot,
      ).toContain("StagedOfflineRoot");
    } finally {
      await env.cleanup();
    }
  });

  it("isolates activeHome switches across failing GET catch branches and open directory pickers (Round 3 P1-6)", async () => {
    const env = await makeTempEnv();
    try {
      const homeA = path.join(env.root, "switch-home-a");
      const homeB = path.join(env.root, "switch-home-b");
      const rootA = path.join(env.homeDir, "OnlyHomeA");
      const pickedDir = path.join(env.homeDir, "PickedDuringSwitch");
      for (const d of [homeA, homeB, rootA, pickedDir]) {
        await fs.mkdir(d, { recursive: true });
      }
      const instA = computeAssistantWorkspacesInstanceId({
        activeHome: homeA,
        daemonStateDir: env.daemonStateDir,
      });
      const instB = computeAssistantWorkspacesInstanceId({
        activeHome: homeB,
        daemonStateDir: env.daemonStateDir,
      });
      env.config.update({
        assistantWorkspaces: {
          scoped: { [instA]: { defaultRoot: rootA } },
        },
      });

      let activeHome = homeA;
      let rejectGet!: () => void;
      let resolvePicker!: (val: string | undefined) => void;
      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir],
      });
      await grants.start({
        config: env.config,
        bus: new EventBus(),
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        } as never,
        get: (() => undefined) as never,
      });

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async () =>
          new Promise((_, reject) => {
            rejectGet = () =>
              reject(
                new DaemonControlRequestError("daemon_offline", "offline"),
              );
          }),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: () =>
          new Promise((resolve) => {
            resolvePicker = resolve;
          }),
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: homeA,
        resolveLingerHome: () => activeHome,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Failing GET started on homeA, switched to homeB before catch -> MUST return homeB, never homeA's rootA!
      const failingGetPromise = bridge.getSummary();
      await new Promise((r) => setTimeout(r, 15));
      activeHome = homeB;
      rejectGet();
      const caughtSum = await failingGetPromise;
      expect(caughtSum.instanceId).toBe(instB);
      expect(caughtSum.effectiveDefaultRoot).not.toContain("OnlyHomeA");

      // 2. Directory picker opened on homeB, switched to homeA before picker closes -> cancelled, 0 grants created!
      const pickPromise = bridge.pickAndSetDefaultRoot();
      await new Promise((r) => setTimeout(r, 15));
      activeHome = homeA;
      resolvePicker(pickedDir);
      const pickRes = await pickPromise;
      expect(pickRes.ok).toBe(false);
      expect(pickRes.code).toBe("CANCELLED");
      expect(grants.list()).toHaveLength(0);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instA,
        ).defaultRoot,
      ).toBe(rootA);
    } finally {
      await env.cleanup();
    }
  });

  it("synthesizes reset_default_root and clear_custom_path for legacy pendingSync without pendingOps (Round 3 P1-7)", async () => {
    const env = await makeTempEnv();
    try {
      const oldCustomRoot = path.join(env.homeDir, "OldDaemonRoot");
      const oldCustomAgent = path.join(env.homeDir, "OldAgentOverride");
      await fs.mkdir(oldCustomRoot, { recursive: true });
      await fs.mkdir(oldCustomAgent, { recursive: true });

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      // Legacy persisted config: pendingSync: true, NO pendingOps, defaultRoot cleared,
      // and mgmt-legacy's customPath cleared!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              pendingSync: true,
              overrides: {
                "mgmt-legacy": { folderName: "LegacyBot" },
              },
            },
          },
        },
      });

      let daemonHasCustomRoot = true;
      let daemonHasCustomAgent = true;
      let daemonRev = 3;
      let getFails = true;
      const putPayloads: Record<string, unknown>[] = [];

      const requestDaemon: DaemonControlRequester = async (
        method,
        _urlPath,
        body,
      ) => {
        if (method === "GET") {
          if (getFails) {
            throw new DaemonControlRequestError("daemon_offline", "offline");
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: daemonRev,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: daemonHasCustomRoot
                ? oldCustomRoot
                : path.join(env.homeDir, "LingerX", "Assistants"),
              is_custom_default_root: daemonHasCustomRoot,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-legacy",
                  folder_name: "LegacyBot",
                  effective_path: daemonHasCustomAgent
                    ? oldCustomAgent
                    : path.join(
                        env.homeDir,
                        "LingerX",
                        "Assistants",
                        "LegacyBot",
                      ),
                  is_custom_override: daemonHasCustomAgent,
                  ...(daemonHasCustomAgent
                    ? { custom_path: oldCustomAgent }
                    : {}),
                  exists: true,
                  bytes: 0,
                  entry_count: 0,
                  incomplete: false,
                  active_task: false,
                  legacy: {
                    has_legacy_outputs: false,
                    bytes: 0,
                    file_count: 0,
                    incomplete: false,
                  },
                },
              ],
            },
          };
        }
        const payload = (body ?? {}) as Record<string, unknown>;
        putPayloads.push(payload);
        if (payload.reset_default_root) daemonHasCustomRoot = false;
        if (payload.clear_custom_path) daemonHasCustomAgent = false;
        daemonRev += 1;
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000 + daemonRev,
            config_revision: daemonRev,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: daemonHasCustomRoot
              ? oldCustomRoot
              : path.join(env.homeDir, "LingerX", "Assistants"),
            is_custom_default_root: daemonHasCustomRoot,
            incomplete: false,
            assistants: [
              {
                agent_id: "mgmt-legacy",
                folder_name: "LegacyBot",
                effective_path: daemonHasCustomAgent
                  ? oldCustomAgent
                  : path.join(
                      env.homeDir,
                      "LingerX",
                      "Assistants",
                      "LegacyBot",
                    ),
                is_custom_override: daemonHasCustomAgent,
                ...(daemonHasCustomAgent
                  ? { custom_path: oldCustomAgent }
                  : {}),
                exists: true,
                bytes: 0,
                entry_count: 0,
                incomplete: false,
                active_task: false,
                legacy: {
                  has_legacy_outputs: false,
                  bytes: 0,
                  file_count: 0,
                  incomplete: false,
                },
              },
            ],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // While Daemon GET fails, pendingSync MUST remain true (never silently cleared).
      const offlineSum = await bridge.getSummary();
      expect(offlineSum.hasPendingSync).toBe(true);

      // Once Daemon GET succeeds, diff synthesizes BOTH reset_default_root AND clear_custom_path!
      getFails = false;
      const syncedSum = await bridge.getSummary();
      expect(syncedSum.hasPendingSync).toBe(false);
      expect(syncedSum.isCustomDefaultRoot).toBe(false);
      expect(syncedSum.assistants[0]?.isCustomOverride).toBe(false);
      expect(putPayloads.some((p) => p.reset_default_root === true)).toBe(true);
      expect(
        putPayloads.some(
          (p) => p.agent_id === "mgmt-legacy" && p.clear_custom_path === true,
        ),
      ).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it("verifies exact timed-out op instead of tail op and runs read-back verification during pure replay (Round 3 P1-8)", async () => {
    const env = await makeTempEnv();
    try {
      const rootX = path.join(env.homeDir, "BacklogRootX");
      await fs.mkdir(rootX, { recursive: true });
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Seed an offline pending op: set_default_root X.
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              defaultRoot: rootX,
              pendingSync: true,
              baseRevision: 1,
              pendingOps: [{ kind: "set_default_root", path: rootX }],
            },
          },
        },
      });

      let daemonHasRootX = false;
      const requestDaemon: DaemonControlRequester = async (method) => {
        if (method === "PUT") {
          throw new DaemonControlRequestError("timeout", "put timed out");
        }
        // GET shows Y already has no custom override, while rootX did NOT land yet!
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000001000,
            config_revision: daemonHasRootX ? 2 : 1,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: daemonHasRootX
              ? rootX
              : path.join(env.homeDir, "LingerX", "Assistants"),
            is_custom_default_root: daemonHasRootX,
            incomplete: false,
            assistants: [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. User now calls clearAssistantOverride(Y) (tail op Y already matches Daemon).
      // First op `set_default_root X` times out -> read-back MUST verify X (NOT Y!),
      // see X did NOT land, and KEEP X pending instead of clearing it!
      const clearRes = await bridge.clearAssistantOverride({
        agentId: "mgmt-y-no-override",
      });
      expect(clearRes.ok).toBe(false);
      const afterClear = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(afterClear.pendingSync).toBe(true);
      expect(afterClear.pendingOps).toEqual([
        { kind: "set_default_root", path: rootX },
      ]);

      // 2. Pure replay (`getSummary`): PUT for X times out AGAIN, but THIS time X DID
      // land on Daemon -> read-back confirms X landed and clears pendingSync!
      daemonHasRootX = true;
      const replayedSum = await bridge.getSummary();
      expect(replayedSum.hasPendingSync).toBe(false);
      expect(replayedSum.effectiveDefaultRoot).toContain("BacklogRootX");
    } finally {
      await env.cleanup();
    }
  });

  it("retains BOTH old and new auto-grants during OUTCOME_UNKNOWN across startup reconciliation until confirmed sync (Round 3 P1-9)", async () => {
    const env = await makeTempEnv();
    try {
      const rootA = path.join(env.homeDir, "RetainGrantA");
      const rootB = path.join(env.homeDir, "RetainGrantB");
      await fs.mkdir(rootA, { recursive: true });
      await fs.mkdir(rootB, { recursive: true });

      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir],
      });
      const noopLog = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      } as never;
      await grants.start({
        config: env.config,
        bus: new EventBus(),
        log: noopLog,
        get: (() => undefined) as never,
      });

      let mode: "ok_a" | "timeout_both" | "ok_b" = "ok_a";
      let picked = rootA;
      const requestDaemon: DaemonControlRequester = async (
        method,
        _urlPath,
        body,
      ) => {
        if (mode === "timeout_both") {
          throw new DaemonControlRequestError("timeout", "timed out");
        }
        const p = (body ?? {}) as Record<string, unknown>;
        const eff =
          typeof p.set_default_root === "string"
            ? p.set_default_root
            : mode === "ok_b"
              ? rootB
              : rootA;
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000,
            config_revision: mode === "ok_b" ? 2 : 1,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: eff,
            is_custom_default_root: true,
            incomplete: false,
            assistants: [],
          },
        };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Step 1: Set rootA (synced).
      expect((await bridge.pickAndSetDefaultRoot()).ok).toBe(true);
      expect(grants.list().some((g) => g.path.includes("RetainGrantA"))).toBe(
        true,
      );

      // Step 2: Switch to rootB -> PUT & read-back both time out (OUTCOME_UNKNOWN).
      // BOTH old rootA AND new rootB grants MUST stay intact!
      mode = "timeout_both";
      picked = rootB;
      const unknownRes = await bridge.pickAndSetDefaultRoot();
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.code).toBe("OUTCOME_UNKNOWN");
      expect(grants.list().some((g) => g.path.includes("RetainGrantA"))).toBe(
        true,
      );
      expect(grants.list().some((g) => g.path.includes("RetainGrantB"))).toBe(
        true,
      );

      // Even after startup reconciliation, BOTH rootA and rootB stay protected!
      await grants.reconcileOrphanedAssistantAutoGrants();
      expect(grants.list().some((g) => g.path.includes("RetainGrantA"))).toBe(
        true,
      );
      expect(grants.list().some((g) => g.path.includes("RetainGrantB"))).toBe(
        true,
      );

      // Step 3: Daemon recovers and confirms rootB -> NOW old rootA is reclaimed and rootB stays!
      mode = "ok_b";
      const syncedSum = await bridge.getSummary();
      expect(syncedSum.hasPendingSync).toBe(false);
      expect(grants.list().some((g) => g.path.includes("RetainGrantA"))).toBe(
        false,
      );
      expect(grants.list().some((g) => g.path.includes("RetainGrantB"))).toBe(
        true,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("promotes auto-managed grant to user-owned when user manually adds the same directory (Round 3 P1-10)", async () => {
    const env = await makeTempEnv();
    try {
      const promotedDir = path.join(env.homeDir, "PromotedToManual");
      await fs.mkdir(promotedDir, { recursive: true });

      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir],
      });
      await grants.start({
        config: env.config,
        bus: new EventBus(),
        log: {
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        } as never,
        get: (() => undefined) as never,
      });

      let rev = 0;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (_method, _url, body) => {
          rev += 1;
          const p = (body ?? {}) as Record<string, unknown>;
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000 + rev,
              config_revision: rev,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-promo",
                  folder_name: "Promo",
                  effective_path: p.clear_custom_path
                    ? path.join(env.homeDir, "LingerX", "Assistants", "Promo")
                    : promotedDir,
                  is_custom_override: !p.clear_custom_path,
                  ...(p.clear_custom_path ? {} : { custom_path: promotedDir }),
                  exists: true,
                  bytes: 0,
                  entry_count: 0,
                  incomplete: false,
                  active_task: false,
                  legacy: {
                    has_legacy_outputs: false,
                    bytes: 0,
                    file_count: 0,
                    incomplete: false,
                  },
                },
              ],
            },
          };
        },
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => promotedDir,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Assistant override auto-creates a grant with managedBy: "assistant_workspaces".
      expect(
        (
          await bridge.pickAndSetAssistantOverride({
            agentId: "mgmt-promo",
            displayName: "Promo",
          })
        ).ok,
      ).toBe(true);
      const autoGrant = grants
        .list()
        .find((g) => g.path.includes("PromotedToManual"));
      expect(autoGrant?.managedBy).toBe("assistant_workspaces");

      // 2. User explicitly adds the SAME directory manually -> ownership promotes to user-owned!
      const manualGrant = await grants.add(promotedDir, {
        access: "read_write",
      });
      expect(manualGrant.grantId).toBe(autoGrant?.grantId);
      expect(manualGrant.managedBy).toBeUndefined();

      // 3. Clearing the assistant override + running startup reconciliation MUST NEVER revoke it!
      expect(
        (await bridge.clearAssistantOverride({ agentId: "mgmt-promo" })).ok,
      ).toBe(true);
      await grants.reconcileOrphanedAssistantAutoGrants();
      expect(grants.list().some((g) => g.grantId === manualGrant.grantId)).toBe(
        true,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("replays pending offline deduplicated allocations before opening assistant_current after reconnect (Round 3 P1-12)", async () => {
    const env = await makeTempEnv();
    try {
      let daemonOnline = false;
      let replayRejects = false;
      const serverFolders = new Map<string, string>();
      const putOrder: string[] = [];
      let rev = 0;

      const requestDaemon: DaemonControlRequester = async (
        method,
        _urlPath,
        body,
      ) => {
        if (!daemonOnline) {
          throw new DaemonControlRequestError("daemon_offline", "offline");
        }
        if (method === "PUT") {
          const p = (body ?? {}) as {
            agent_id?: string;
            display_name?: string;
          };
          if (replayRejects) {
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "conflict" },
              },
            };
          }
          const aid = p.agent_id ?? "";
          putOrder.push(aid);
          if (!serverFolders.has(aid)) {
            const base = p.display_name || aid;
            const taken = Array.from(serverFolders.values()).some(
              (f) => f.toLowerCase() === base.toLowerCase(),
            );
            serverFolders.set(aid, taken ? `${base}-dedup` : base);
          }
          rev += 1;
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000 + rev,
              config_revision: rev,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: path.join(
                env.homeDir,
                "LingerX",
                "Assistants",
              ),
              is_custom_default_root: false,
              incomplete: false,
              assistants: Array.from(serverFolders.entries()).map(
                ([id, folder]) => ({
                  agent_id: id,
                  folder_name: folder,
                  effective_path: path.join(
                    env.homeDir,
                    "LingerX",
                    "Assistants",
                    folder,
                  ),
                  is_custom_override: false,
                  exists: true,
                  bytes: 0,
                  entry_count: 0,
                  incomplete: false,
                  active_task: false,
                  legacy: {
                    has_legacy_outputs: false,
                    bytes: 0,
                    file_count: 0,
                    incomplete: false,
                  },
                }),
              ),
            },
          };
        }
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000,
            config_revision: rev,
            default_root: path.join(env.homeDir, "LingerX", "Assistants"),
            effective_default_root: path.join(
              env.homeDir,
              "LingerX",
              "Assistants",
            ),
            is_custom_default_root: false,
            incomplete: false,
            assistants: [],
          },
        };
      };

      const opened: string[] = [];
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon,
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (dir) => {
          opened.push(dir);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Offline: open same-name assistants A then B -> A gets "Analyst", B gets "Analyst-<hash>".
      const offA = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-dup-a",
        displayName: "Analyst",
      });
      const offB = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-dup-b",
        displayName: "Analyst",
      });
      expect(offA.ok && offB.ok).toBe(true);
      expect(path.basename(offA.path!)).toBe("Analyst");
      expect(path.basename(offB.path!)).toMatch(/^Analyst-[0-9a-f]{6}$/);

      // 2. Daemon reconnects, replay fails 409 -> opening B MUST fall back to B's persisted
      // suffixed path instead of bypassing queue with raw ensure_agent!
      daemonOnline = true;
      replayRejects = true;
      const openBWhenReplayBlocked = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-dup-b",
        displayName: "Analyst",
      });
      expect(openBWhenReplayBlocked.ok).toBe(true);
      expect(path.basename(openBWhenReplayBlocked.path!)).toBe(
        path.basename(offB.path!),
      );

      // 3. Replay now succeeds -> opening B first replays A then B in order so A gets
      // "Analyst" and B gets its deduplicated folder (never colliding with A)!
      replayRejects = false;
      const openBAfterReplay = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-dup-b",
        displayName: "Analyst",
      });
      expect(openBAfterReplay.ok).toBe(true);
      expect(putOrder).toEqual(["mgmt-dup-a", "mgmt-dup-b"]);
      expect(path.basename(openBAfterReplay.path!)).not.toBe("Analyst");
    } finally {
      await env.cleanup();
    }
  });
});
