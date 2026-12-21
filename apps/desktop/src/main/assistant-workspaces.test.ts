import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  AssistantWorkspacesBridge,
  isValidOpaqueAgentId,
  reconcileOfflineFolderCollisions,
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

      // Desktop config and daemonConfig serialization reflect default_assistant_workspace_root.
      expect(env.config.get().assistantWorkspaces?.defaultRoot).toBe(
        res.summary?.effectiveDefaultRoot,
      );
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
        { directory: path.join(env.userDataDir, "computer") },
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
      expect(env.config.get().assistantWorkspaces?.defaultRoot).toContain(
        "HomeACustom",
      );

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
});
