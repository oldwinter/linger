import { createHash } from "node:crypto";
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
import {
  ASSISTANT_WORKSPACES_MAX_PENDING_OPS,
  ConfigStore,
  type AssistantWorkspacePendingOp,
} from "./config.js";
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
import {
  WorkspaceGrantsModule,
  validateWorkspaceGrantPath,
} from "./workspace-grants.js";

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

/**
 * Helper for pre-existing mock Daemon handlers that emulate an instanced
 * Local Daemon echoing the matching `instance_id` on 2xx JSON payloads
 * unless the mock explicitly supplies its own `instance_id`.
 */
function withHeaderInstanceId(
  fn: DaemonControlRequester,
): DaemonControlRequester {
  return async (method, urlPath, body, opts) => {
    const res = await fn(method, urlPath, body, opts);
    const reqInst = opts?.headers?.["X-Linger-Assistant-Instance-ID"];
    if (
      reqInst &&
      res.status >= 200 &&
      res.status < 300 &&
      res.body &&
      typeof res.body === "object" &&
      !Array.isArray(res.body) &&
      !("instance_id" in res.body)
    ) {
      return {
        ...res,
        body: {
          ...(res.body as Record<string, unknown>),
          instance_id: reqInst,
        },
      };
    }
    return res;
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
          if (method === "GET") {
            expect(reqPath).toBe("/v1/storage/assistant-workspaces");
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
          }
          expect(method).toBe("PUT");
          expect(reqPath).toBe("/v1/storage/assistant-workspaces/config");
          const body = payload as {
            set_default_root?: string;
            expected_revision?: number;
          };
          expect(body.expected_revision).toBe(0);
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: 1,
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
    expect(handlers.size).toBe(9);
    expect(handlers.has("assistant-workspaces.get-drop-inbox")).toBe(true);
    expect(handlers.has("assistant-workspaces.configure-drop-inbox")).toBe(
      true,
    );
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
      const liveCustomPaths = new Map<string, string>();
      const buildSummaryBody = () => {
        const defaultRoot = path.join(env.homeDir, "LingerX", "Assistants");
        return {
          scanned_at_ms: 1700000000000 + rev,
          config_revision: rev,
          default_root: defaultRoot,
          effective_default_root: defaultRoot,
          is_custom_default_root: false,
          incomplete: false,
          assistants: Array.from(liveCustomPaths.entries()).map(
            ([aid, custom]) => ({
              agent_id: aid,
              folder_name: aid,
              effective_path: custom,
              is_custom_override: true,
              custom_path: custom,
              registered: true,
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
        };
      };

      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, _reqPath, payload) => {
          if (method === "GET") {
            return { status: 200, body: buildSummaryBody() };
          }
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
          const body = (payload ?? {}) as {
            agent_id?: string;
            set_custom_path?: string;
            clear_custom_path?: boolean;
          };
          if (body.agent_id) {
            if (body.clear_custom_path) {
              liveCustomPaths.delete(body.agent_id);
            } else if (body.set_custom_path) {
              liveCustomPaths.set(body.agent_id, body.set_custom_path);
            }
          }
          return { status: 200, body: buildSummaryBody() };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
      let signalFirstPutEntered!: () => void;
      const firstPutEntered = new Promise<void>((resolve) => {
        signalFirstPutEntered = resolve;
      });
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
            signalFirstPutEntered();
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => pickQueue.shift(),
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const p1 = bridge.pickAndSetDefaultRoot();
      // Wait for p1 to enter requestDaemon before starting p2 so p1 deterministically
      // claims slot #1 while p2 queues behind it in the per-instance mutation queue.
      await firstPutEntered;
      const p2 = bridge.pickAndSetDefaultRoot();
      await Promise.resolve();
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(async (method) => {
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
        }),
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
                      registered: true,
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(
          async () =>
            new Promise((_, reject) => {
              rejectGet = () =>
                reject(
                  new DaemonControlRequestError("daemon_offline", "offline"),
                );
            }),
        ),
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

  it("converges orphaned pendingSync-without-pendingOps safely without synthesizing destructive diffs (Round 6 P2-03/P2-04)", async () => {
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
      // Corrupted/orphan record: pendingSync: true with NO pendingOps.
      // Strict modern invariant MUST NOT synthesize blind reset_default_root or
      // clear_custom_path PUTs that wipe live Daemon customizations!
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

      const daemonRev = 3;
      const putPayloads: Record<string, unknown>[] = [];

      const requestDaemon: DaemonControlRequester = withHeaderInstanceId(
        async (method, _urlPath, body) => {
          if (method === "PUT") {
            putPayloads.push((body ?? {}) as Record<string, unknown>);
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: daemonRev,
              default_root: path.join(env.homeDir, "LingerX", "Assistants"),
              effective_default_root: oldCustomRoot,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-legacy",
                  folder_name: "LegacyBot",
                  registered: true,
                  effective_path: oldCustomAgent,
                  is_custom_override: true,
                  custom_path: oldCustomAgent,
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
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const syncedSum = await bridge.getSummary();
      expect(putPayloads).toHaveLength(0);
      expect(syncedSum.hasPendingSync).toBe(false);
      expect(syncedSum.isCustomDefaultRoot).toBe(true);
      expect(syncedSum.assistants[0]?.isCustomOverride).toBe(true);
      const after = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(after.pendingSync).toBeFalsy();
      expect(after.baseRevision).toBe(3);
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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
        requestDaemon: withHeaderInstanceId(async (_method, _url, body) => {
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
                  registered: true,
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
        }),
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
              status: 503,
              body: {
                ok: false,
                error: {
                  code: "SERVICE_UNAVAILABLE",
                  message: "temporarily unavailable",
                },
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
            const shortHash = createHash("sha256")
              .update(aid)
              .digest("hex")
              .slice(0, 6);
            serverFolders.set(aid, taken ? `${base}-${shortHash}` : base);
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
                  registered: true,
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
        requestDaemon: withHeaderInstanceId(requestDaemon),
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

      // 2. Daemon reconnects, replay fails transiently (503) -> opening B MUST fall back to
      // B's persisted suffixed path instead of bypassing queue with raw ensure_agent!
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

  it("self-heals 409 replay on committed timeout or daemon restart import, while preserving genuine conflicts (Round 4 P1-01)", async () => {
    const env = await makeTempEnv();
    try {
      const rootA = path.join(env.homeDir, "R4P101RootA");
      const rootB = path.join(env.homeDir, "R4P101RootB");
      const rootConflictOther = path.join(env.homeDir, "R4P101OtherDevice");
      const rootLocalWanted = path.join(env.homeDir, "R4P101LocalWanted");
      for (const d of [rootA, rootB, rootConflictOther, rootLocalWanted]) {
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
        } as never,
        get: (() => undefined) as never,
      });

      // Stateful mock Daemon that genuinely enforces expected_revision and returns real 409!
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      let daemonRev = 0;
      let daemonRoot: string | undefined;
      let dropNextPutAndReadBack = false;
      let dropReadBackCount = 0;

      const buildDaemonBody = () => ({
        scanned_at_ms: 1700000000000 + daemonRev,
        config_revision: daemonRev,
        default_root: builtIn,
        effective_default_root: daemonRoot ?? builtIn,
        is_custom_default_root: Boolean(daemonRoot),
        incomplete: false,
        assistants: [],
      });

      const requestDaemon: DaemonControlRequester = async (
        method,
        _url,
        body,
      ) => {
        if (method === "GET") {
          if (dropReadBackCount > 0) {
            dropReadBackCount -= 1;
            throw new DaemonControlRequestError("timeout", "read-back timeout");
          }
          return { status: 200, body: buildDaemonBody() };
        }
        const p = (body ?? {}) as {
          expected_revision?: number;
          set_default_root?: string;
          reset_default_root?: boolean;
        };
        if (
          typeof p.expected_revision === "number" &&
          p.expected_revision !== daemonRev
        ) {
          return {
            status: 409,
            body: {
              ok: false,
              error: {
                code: "CONFIG_CONFLICT",
                message: `expected ${p.expected_revision}, got ${daemonRev}`,
              },
            },
          };
        }
        if (p.reset_default_root) {
          daemonRoot = undefined;
        } else if (typeof p.set_default_root === "string") {
          daemonRoot = p.set_default_root;
        }
        daemonRev += 1;
        if (dropNextPutAndReadBack) {
          dropNextPutAndReadBack = false;
          dropReadBackCount = 1;
          throw new DaemonControlRequestError(
            "timeout",
            "put response dropped after commit",
          );
        }
        return { status: 200, body: buildDaemonBody() };
      };

      let picked = rootA;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Step 1: Set rootA cleanly (rev 0 -> 1).
      expect((await bridge.pickAndSetDefaultRoot()).ok).toBe(true);
      expect(daemonRev).toBe(1);
      expect(grants.list().some((g) => g.path.includes("R4P101RootA"))).toBe(
        true,
      );

      // Step 2: Switch to rootB. Daemon COMMITS rev 1 -> 2, but PUT response AND read-back time out!
      picked = rootB;
      dropNextPutAndReadBack = true;
      const unknownRes = await bridge.pickAndSetDefaultRoot();
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.code).toBe("OUTCOME_UNKNOWN");
      expect(daemonRev).toBe(2);

      // Step 3: Next refresh replays with baseRevision=1 -> real 409 -> read-back sees rootB
      // at rev 2 -> self-heals to synced rev 2 AND reclaims old grant rootA!
      const healed = await bridge.getSummary();
      expect(healed.hasPendingSync).toBe(false);
      expect(healed.configRevision).toBe(2);
      expect(healed.effectiveDefaultRoot).toContain("R4P101RootB");
      expect(grants.list().some((g) => g.path.includes("R4P101RootA"))).toBe(
        false,
      );
      expect(grants.list().some((g) => g.path.includes("R4P101RootB"))).toBe(
        true,
      );

      // Step 3b: Offline save + Desktop & Daemon restart where Daemon imported
      // the offline rootA on boot and self-bumped rev 2 -> 3 before Desktop replayed!
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      const grantB = grants.list().find((g) => g.path.includes("R4P101RootB"))!;
      const grantAReadded = await grants.ensureAuthorizedPath(rootA, {
        managedBy: "assistant_workspaces",
      });
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              defaultRoot: rootA,
              pendingSync: true,
              baseRevision: 2,
              pendingOps: [{ kind: "set_default_root", path: rootA }],
              autoGrantRefs: {
                [grantAReadded.grant.grantId]: ["__default_root__"],
              },
              pendingRetainedGrantIds: [grantB.grantId],
            },
          },
        },
      });
      daemonRoot = rootA;
      daemonRev = 3;
      const restartAfterImport = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const healedImport = await restartAfterImport.getSummary();
      expect(healedImport.hasPendingSync).toBe(false);
      expect(healedImport.configRevision).toBe(3);
      expect(healedImport.effectiveDefaultRoot).toContain("R4P101RootA");
      expect(grants.list().some((g) => g.grantId === grantB.grantId)).toBe(
        false,
      );

      // Step 4: Genuine concurrent conflict — offline saves rootLocalWanted at baseRev=3,
      // while another device updates Daemon to rootConflictOther at rev=4.
      // Refresh MUST NOT blindly overwrite rootConflictOther!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              defaultRoot: rootLocalWanted,
              pendingSync: true,
              baseRevision: 3,
              pendingOps: [{ kind: "set_default_root", path: rootLocalWanted }],
            },
          },
        },
      });
      daemonRoot = rootConflictOther;
      daemonRev = 4;

      const restartedBridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const conflictSum = await restartedBridge.getSummary();
      expect(conflictSum.hasPendingSync).toBe(true);
      // Daemon's newer value MUST remain untouched (not overwritten)!
      expect(daemonRoot).toBe(rootConflictOther);
      expect(daemonRev).toBe(4);
    } finally {
      await env.cleanup();
    }
  });

  it("persists confirmed revision 0 across restarts and prefetches baseline before online ensure_agent (Round 4 P1-02)", async () => {
    const env = await makeTempEnv();
    try {
      const offlineRoot = path.join(env.homeDir, "R4P102Offline");
      await fs.mkdir(offlineRoot, { recursive: true });
      let daemonOnline = true;
      let daemonRev = 0;
      const putPayloads: Record<string, unknown>[] = [];
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");

      const requestDaemon: DaemonControlRequester = async (
        method,
        _url,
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
              config_revision: daemonRev,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [],
            },
          };
        }
        const p = (body ?? {}) as Record<string, unknown>;
        putPayloads.push(p);
        daemonRev += 1;
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000 + daemonRev,
            config_revision: daemonRev,
            default_root: builtIn,
            effective_default_root:
              typeof p.set_default_root === "string"
                ? p.set_default_root
                : builtIn,
            is_custom_default_root: typeof p.set_default_root === "string",
            incomplete: false,
            assistants:
              typeof p.agent_id === "string"
                ? [
                    {
                      agent_id: p.agent_id,
                      folder_name: "Bot",
                      registered: true,
                      effective_path: path.join(builtIn, "Bot"),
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
                    },
                  ]
                : [],
          },
        };
      };

      // Session 1: GET confirms revision 0 -> MUST persist baseRevision: 0 on disk!
      const session1 = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => offlineRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      expect((await session1.getSummary()).configRevision).toBe(0);
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).baseRevision,
      ).toBe(0);

      // Session 2 (restarted Desktop, Daemon offline): edits offline -> MUST carry baseRevision: 0!
      daemonOnline = false;
      const session2 = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => offlineRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      expect((await session2.pickAndSetDefaultRoot()).syncState).toBe(
        "pending_sync",
      );

      // Daemon comes back online -> replay MUST send expected_revision: 0 (NOT undefined!).
      daemonOnline = true;
      await session2.getSummary();
      expect(putPayloads[0]?.expected_revision).toBe(0);

      // Session 3 (fresh restarted bridge after sync at rev 1): direct openFolder ensure_agent
      // MUST send persisted expected_revision: 1!
      const session3 = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      await session3.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r4-ensure",
        displayName: "Bot",
      });
      expect(putPayloads[1]?.ensure_agent).toBe(true);
      expect(putPayloads[1]?.expected_revision).toBe(1);
    } finally {
      await env.cleanup();
    }
  });

  it("atomically writes write-ahead pendingOps and retained old grant BEFORE PUT leaves process (Round 4 P1-03)", async () => {
    const env = await makeTempEnv();
    try {
      const rootA = path.join(env.homeDir, "R4P103A");
      const rootB = path.join(env.homeDir, "R4P103B");
      await fs.mkdir(rootA, { recursive: true });
      await fs.mkdir(rootB, { recursive: true });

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

      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      let rev = 0;
      let pauseSecondPut = false;
      let releaseSecondPut!: () => void;
      let currentRoot = builtIn;

      const requestDaemon: DaemonControlRequester = async (
        method,
        _url,
        body,
      ) => {
        if (method === "GET") {
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: rev,
              default_root: builtIn,
              effective_default_root: currentRoot,
              is_custom_default_root: currentRoot !== builtIn,
              incomplete: false,
              assistants: [],
            },
          };
        }
        const p = (body ?? {}) as { set_default_root?: string };
        if (pauseSecondPut) {
          pauseSecondPut = false;
          await new Promise<void>((r) => {
            releaseSecondPut = r;
          });
        }
        if (p.set_default_root) currentRoot = p.set_default_root;
        rev += 1;
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000 + rev,
            config_revision: rev,
            default_root: builtIn,
            effective_default_root: currentRoot,
            is_custom_default_root: true,
            incomplete: false,
            assistants: [],
          },
        };
      };

      let picked = rootA;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      expect((await bridge.pickAndSetDefaultRoot()).ok).toBe(true);
      const grantA = grants.list().find((g) => g.path.includes("R4P103A"))!;
      expect(grantA).toBeDefined();

      // Start switching A -> B and pause MID-PUT (simulating crash before response!).
      picked = rootB;
      pauseSecondPut = true;
      const midPutPromise = bridge.pickAndSetDefaultRoot();
      await new Promise((r) => setTimeout(r, 25));

      // BEFORE PUT returns: disk MUST ALREADY hold pendingSync, pendingOps, baseRevision,
      // AND pendingRetainedGrantIds containing grantA!
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      const midScoped = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(midScoped.pendingSync).toBe(true);
      expect(midScoped.pendingOps?.length).toBe(1);
      expect(midScoped.baseRevision).toBe(1);
      expect(midScoped.pendingRetainedGrantIds).toContain(grantA.grantId);

      // Running startup reconciliation mid-PUT MUST keep BOTH grantA and grantB alive!
      await grants.reconcileOrphanedAssistantAutoGrants();
      expect(grants.list().some((g) => g.grantId === grantA.grantId)).toBe(
        true,
      );
      expect(grants.list().some((g) => g.path.includes("R4P103B"))).toBe(true);

      // Release PUT -> completes synced and NOW reclaims grantA!
      releaseSecondPut();
      expect((await midPutPromise).ok).toBe(true);
      expect(grants.list().some((g) => g.grantId === grantA.grantId)).toBe(
        false,
      );
      expect(grants.list().some((g) => g.path.includes("R4P103B"))).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it("re-checks activeHome after ensureAuthorizedPath and after migration summary refresh (Round 4 P1-04)", async () => {
    const env = await makeTempEnv();
    try {
      const homeA = path.join(env.root, "r4-p104-a");
      const homeB = path.join(env.root, "r4-p104-b");
      const dirA = path.join(env.homeDir, "R4P104DirA");
      await fs.mkdir(homeA, { recursive: true });
      await fs.mkdir(homeB, { recursive: true });
      await fs.mkdir(dirA, { recursive: true });

      let activeHome = homeA;
      let releaseGrant!: () => void;
      const revokedGrants: string[] = [];
      const putCalls: unknown[] = [];

      let migRefreshStarted = false;
      let releaseMigRefresh!: () => void;
      let markGrantEntered!: () => void;
      const grantEntered = new Promise<void>((r) => {
        markGrantEntered = r;
      });
      let markMigRefreshEntered!: () => void;
      const migRefreshEntered = new Promise<void>((r) => {
        markMigRefreshEntered = r;
      });

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method, urlPath, body) => {
          if (method === "PUT") {
            putCalls.push(body);
          }
          if (
            method === "POST" &&
            urlPath === "/v1/storage/assistant-workspaces/migrate"
          ) {
            return {
              status: 200,
              body: {
                agent_id: "mgmt-mig-a",
                status: "completed",
                destination_path: path.join(
                  env.homeDir,
                  "LingerX",
                  "Assistants",
                  "Bot",
                  "Migrated-20261222-050000",
                ),
                copied_files: 1,
                copied_bytes: 128,
                skipped_items: 0,
                error_codes: [],
                errors: [],
              },
            };
          }
          // GET during migration refresh: pause so we can switch activeHome -> homeB!
          migRefreshStarted = true;
          await new Promise<void>((r) => {
            releaseMigRefresh = r;
            markMigRefreshEntered();
          });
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
              assistants: [],
            },
          };
        }),
        config: env.config,
        workspaceGrants: {
          ensureAuthorizedPath: async (dir) => {
            await new Promise<void>((r) => {
              releaseGrant = r;
              markGrantEntered();
            });
            return {
              created: true,
              grant: {
                grantId: "grant_temp_r4",
                path: dir,
                label: "R4P104DirA",
                access: "read_write",
                createdAt: new Date().toISOString(),
                managedBy: "assistant_workspaces",
              },
            };
          },
          revokeAutoManaged: async (id) => {
            revokedGrants.push(id);
            return true;
          },
        },
        pickDirectory: async () => dirA,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: homeA,
        resolveLingerHome: () => activeHome,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Switch homeA -> homeB while ensureAuthorizedPath is awaiting -> MUST revoke
      // new grant, send 0 PUTs, and return CANCELLED!
      const pickPromise = bridge.pickAndSetDefaultRoot();
      await grantEntered;
      activeHome = homeB;
      releaseGrant();
      const pickRes = await pickPromise;
      expect(pickRes.ok).toBe(false);
      expect(pickRes.code).toBe("CANCELLED");
      expect(revokedGrants).toEqual(["grant_temp_r4"]);
      expect(putCalls).toHaveLength(0);

      // 2. Migrate on homeB, switch to homeA while summary refresh is in flight ->
      // receipt MUST NOT carry homeA's summary!
      const migPromise = bridge.migrateLegacyOutputs({ agentId: "mgmt-mig-a" });
      await migRefreshEntered;
      expect(migRefreshStarted).toBe(true);
      activeHome = homeA;
      releaseMigRefresh();
      const migRes = await migPromise;
      expect(migRes.ok).toBe(true);
      expect(migRes.destinationPath).toContain("Migrated-20261222-050000");
      expect(migRes.summary).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });

  it("restores superseded offline edit Y1 when coalesced [X, Y2] commits X and rejects Y2 with 400 (Round 4 P1-05)", async () => {
    const env = await makeTempEnv();
    try {
      const rootX = path.join(env.homeDir, "R4P105RootX");
      const dirY1 = path.join(env.homeDir, "R4P105DirY1");
      const dirY2 = path.join(env.homeDir, "R4P105DirY2");
      for (const d of [rootX, dirY1, dirY2]) {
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
        } as never,
        get: (() => undefined) as never,
      });

      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      let daemonOnline = false;
      let daemonRev = 0;
      let daemonRoot = builtIn;

      const requestDaemon: DaemonControlRequester = async (
        method,
        _url,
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
              config_revision: daemonRev,
              default_root: builtIn,
              effective_default_root: daemonRoot,
              is_custom_default_root: daemonRoot !== builtIn,
              incomplete: false,
              assistants: [],
            },
          };
        }
        const p = (body ?? {}) as {
          set_default_root?: string;
          set_custom_path?: string;
        };
        if (p.set_default_root) {
          daemonRoot = p.set_default_root;
          daemonRev += 1;
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000 + daemonRev,
              config_revision: daemonRev,
              default_root: builtIn,
              effective_default_root: daemonRoot,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [],
            },
          };
        }
        if (p.set_custom_path?.includes("R4P105DirY2")) {
          return {
            status: 400,
            body: {
              ok: false,
              error: { code: "unsafe_workspace_path", message: "Y2 rejected" },
            },
          };
        }
        daemonRev += 1;
        return {
          status: 200,
          body: {
            scanned_at_ms: 1700000000000 + daemonRev,
            config_revision: daemonRev,
            default_root: builtIn,
            effective_default_root: daemonRoot,
            is_custom_default_root: true,
            incomplete: false,
            assistants: [],
          },
        };
      };

      let picked = rootX;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => picked,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Confirm initial rev 0 online, then go offline and queue [X, Y1].
      daemonOnline = true;
      expect((await bridge.getSummary()).configRevision).toBe(0);
      daemonOnline = false;

      picked = rootX;
      expect((await bridge.pickAndSetDefaultRoot()).syncState).toBe(
        "pending_sync",
      );
      picked = dirY1;
      expect(
        (
          await bridge.pickAndSetAssistantOverride({
            agentId: "mgmt-y",
            displayName: "AgentY",
          })
        ).syncState,
      ).toBe("pending_sync");

      // Come online and pick Y2 (which coalesces to [X, Y2]). X commits (rev 1), Y2 gets 400!
      daemonOnline = true;
      picked = dirY2;
      const resY2 = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-y",
        displayName: "AgentY",
      });
      expect(resY2.ok).toBe(false);
      expect(resY2.code).toBe("UNSAFE_PATH");

      // MUST restore Y1 in pendingOps & overrides, advance baseRevision to 1 (X committed!),
      // keep grantY1 alive, and revoke rejected grantY2!
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      const persisted = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(persisted.pendingSync).toBe(true);
      expect(persisted.baseRevision).toBe(1);
      expect(persisted.defaultRoot).toContain("R4P105RootX");
      expect(persisted.overrides?.["mgmt-y"]?.customPath).toContain(
        "R4P105DirY1",
      );
      expect(persisted.pendingOps).toHaveLength(1);
      expect(persisted.pendingOps?.[0]?.kind).toBe("set_custom_path");
      expect(grants.list().some((g) => g.path.includes("R4P105DirY1"))).toBe(
        true,
      );
      expect(grants.list().some((g) => g.path.includes("R4P105DirY2"))).toBe(
        false,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("does not pop ensure_agent on 500 read-back when Daemon only returns unregistered preview row (Round 4 P1-06)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              baseRevision: 0,
              pendingSync: true,
              overrides: {
                "mgmt-a": { folderName: "Analyst" },
                "mgmt-b": { folderName: "Analyst-b12345" },
              },
              pendingOps: [
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-a",
                  displayName: "Analyst",
                  allocatedFolderName: "Analyst",
                },
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-b",
                  displayName: "Analyst",
                  allocatedFolderName: "Analyst-b12345",
                },
              ],
            },
          },
        },
      });

      const putAgentIds: string[] = [];
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method, _url, body) => {
          if (method === "PUT") {
            const p = (body ?? {}) as { agent_id?: string };
            putAgentIds.push(p.agent_id ?? "");
            // A's ensure_agent fails 500 without committing!
            return {
              status: 500,
              body: { ok: false, error: { code: "internal", message: "boom" } },
            };
          }
          // GET read-back returns preview-only row (`registered: false`, folder_name = agentId)!
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              config_revision: 0,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-a",
                  folder_name: "mgmt-a",
                  registered: false,
                  effective_path: path.join(builtIn, "mgmt-a"),
                  is_custom_override: false,
                  exists: false,
                  bytes: 0,
                  entry_count: 0,
                  incomplete: false,
                  active_task: false,
                  legacy: {
                    has_legacy_outputs: true,
                    bytes: 16,
                    file_count: 1,
                    incomplete: false,
                  },
                },
              ],
            },
          };
        }),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const sum = await bridge.getSummary();
      expect(sum.hasPendingSync).toBe(true);
      // MUST NOT have popped A or dispatched B!
      expect(putAgentIds).toEqual(["mgmt-a"]);
      const remaining = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      ).pendingOps;
      expect(remaining?.map((o) => ("agentId" in o ? o.agentId : ""))).toEqual([
        "mgmt-a",
        "mgmt-b",
      ]);
    } finally {
      await env.cleanup();
    }
  });

  it("rejects 257th pending op with PENDING_QUEUE_FULL without wiping ConfigStore across instances (Round 4 P1-07)", async () => {
    const env = await makeTempEnv();
    try {
      const instA = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      const instB = "local-other-inst";
      const otherRoot = path.join(env.homeDir, "OtherInstanceRoot");
      await fs.mkdir(otherRoot, { recursive: true });

      const fullOps: AssistantWorkspacePendingOp[] = [];
      for (let i = 0; i < ASSISTANT_WORKSPACES_MAX_PENDING_OPS; i += 1) {
        fullOps.push({
          kind: "ensure_agent",
          agentId: `mgmt-fill-${i}`,
          displayName: `Bot ${i}`,
          allocatedFolderName: `Bot ${i}`,
        });
      }
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instA]: { pendingSync: true, pendingOps: fullOps },
            [instB]: { defaultRoot: otherRoot },
          },
        },
      });

      const offlineBridge = new AssistantWorkspacesBridge({
        config: env.config,
        pickDirectory: async () => otherRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 257th distinct offline ensure_agent via openFolder MUST fail with PENDING_QUEUE_FULL!
      const openOverflow = await offlineBridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-overflow-257",
        displayName: "Overflow",
      });
      expect(openOverflow.ok).toBe(false);
      expect(openOverflow.code).toBe("PENDING_QUEUE_FULL");

      // 257th op via pickAndSetDefaultRoot MUST also fail cleanly!
      const pickOverflow = await offlineBridge.pickAndSetDefaultRoot();
      expect(pickOverflow.ok).toBe(false);
      expect(pickOverflow.code).toBe("PENDING_QUEUE_FULL");

      // ALL 256 existing ops in instA AND instB's config MUST survive intact!
      const allAfter = env.config.get().assistantWorkspaces;
      expect(allAfter?.scoped?.[instA]?.pendingOps).toHaveLength(
        ASSISTANT_WORKSPACES_MAX_PENDING_OPS,
      );
      expect(allAfter?.scoped?.[instB]?.defaultRoot).toBe(otherRoot);
    } finally {
      await env.cleanup();
    }
  });

  it("downgrades auto read_write grant to manual read_only after onboarding read_only selection and assistant reset (Round 4 P1-08)", async () => {
    const env = await makeTempEnv();
    try {
      const sharedDir = path.join(env.homeDir, "R4P108OnboardingDir");
      await fs.mkdir(sharedDir, { recursive: true });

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
        requestDaemon: withHeaderInstanceId(async (method, _url, body) => {
          if (method === "GET") {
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
          }
          rev += 1;
          const p = (body ?? {}) as { clear_custom_path?: boolean };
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
                  agent_id: "mgmt-p108",
                  folder_name: "Bot108",
                  registered: true,
                  effective_path: p.clear_custom_path
                    ? path.join(env.homeDir, "LingerX", "Assistants", "Bot108")
                    : sharedDir,
                  is_custom_override: !p.clear_custom_path,
                  ...(p.clear_custom_path ? {} : { custom_path: sharedDir }),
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
        }),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => sharedDir,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Assistant auto-grants sharedDir as read_write.
      expect(
        (
          await bridge.pickAndSetAssistantOverride({
            agentId: "mgmt-p108",
            displayName: "Bot108",
          })
        ).ok,
      ).toBe(true);
      const afterAuto = grants
        .list()
        .find((g) => g.path.includes("R4P108OnboardingDir"));
      expect(afterAuto?.access).toBe("read_write");
      expect(afterAuto?.managedBy).toBe("assistant_workspaces");

      // 2. Onboarding selects the SAME folder as read_only -> records userAccess: "read_only"
      // WITHOUT stripping managedBy or escalating to permanent manual read_write!
      await grants.add(sharedDir, { access: "read_only" });
      const whileActive = grants
        .list()
        .find((g) => g.grantId === afterAuto?.grantId);
      expect(whileActive?.access).toBe("read_write");
      expect(whileActive?.managedBy).toBe("assistant_workspaces");
      expect(whileActive?.userAccess).toBe("read_only");

      // 3. Assistant resets override -> grant is downgraded to manual read_only (NOT deleted, NOT read_write)!
      expect(
        (await bridge.clearAssistantOverride({ agentId: "mgmt-p108" })).ok,
      ).toBe(true);
      const afterReset = grants
        .list()
        .find((g) => g.grantId === afterAuto?.grantId);
      expect(afterReset?.access).toBe("read_only");
      expect(afterReset?.managedBy).toBeUndefined();
      expect(afterReset?.userAccess).toBeUndefined();

      // Startup reconciliation preserves the user's manual read_only grant.
      await grants.reconcileOrphanedAssistantAutoGrants();
      expect(
        grants.list().find((g) => g.grantId === afterAuto?.grantId)?.access,
      ).toBe("read_only");
    } finally {
      await env.cleanup();
    }
  });

  it("blocks /var/lib, /var/log, /var/run and /private/var/* identically to Daemon (Round 4 P1-09)", () => {
    const posixBlocked = [
      "/var/lib",
      "/var/lib/docker",
      "/private/var/lib",
      "/var/log",
      "/var/log/system.log",
      "/private/var/log",
      "/var/run",
      "/private/var/run",
      "/var/db",
      "/private/var/db",
      "/var/root",
      "/private/var/root",
    ];
    for (const platform of ["darwin", "linux"] as const) {
      const homeDir = platform === "darwin" ? "/Users/alice" : "/home/alice";
      for (const bad of posixBlocked) {
        expect(
          () => validateWorkspaceGrantPath(bad, { platform, homeDir }),
          `${platform}:${bad}`,
        ).toThrow(/Refusing to grant/i);
      }
      expect(() =>
        validateWorkspaceGrantPath(
          path.posix.join(homeDir, "LingerX", "Assistants", "Agent1"),
          { platform, homeDir },
        ),
      ).not.toThrow();
    }
  });

  it("avoids another assistant's customPath under effectiveDefaultRoot during offline allocation (Round 4 P1-11)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const customAnalyst = path.join(builtIn, "Analyst");
      await fs.mkdir(customAnalyst, { recursive: true });
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: {
                "mgmt-owner": {
                  folderName: "Owner",
                  customPath: customAnalyst,
                },
              },
            },
          },
        },
      });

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

      const resB = await offlineBridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-b-analyst",
        displayName: "Analyst",
      });
      expect(resB.ok).toBe(true);
      expect(path.basename(resB.path!)).toMatch(/^Analyst-[0-9a-f]{6}$/);
      expect(opened[0]).not.toBe(customAnalyst);
    } finally {
      await env.cleanup();
    }
  });

  it("preserves offline same-name folder allocation across open A -> open B -> set custom A -> replay -> clear custom A (Round 4 P1-12)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const customA = path.join(env.homeDir, "R4P112CustomA");
      await fs.mkdir(customA, { recursive: true });

      let daemonOnline = false;
      let daemonRev = 0;
      const serverAgents = new Map<
        string,
        { folderName: string; customPath?: string }
      >();

      const buildSummary = () => ({
        scanned_at_ms: 1700000000000 + daemonRev,
        config_revision: daemonRev,
        default_root: builtIn,
        effective_default_root: builtIn,
        is_custom_default_root: false,
        incomplete: false,
        assistants: Array.from(serverAgents.entries()).map(([id, a]) => ({
          agent_id: id,
          folder_name: a.folderName,
          registered: true,
          effective_path: a.customPath ?? path.join(builtIn, a.folderName),
          is_custom_override: Boolean(a.customPath),
          ...(a.customPath ? { custom_path: a.customPath } : {}),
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
        })),
      });

      const requestDaemon: DaemonControlRequester = async (
        method,
        _url,
        body,
      ) => {
        if (!daemonOnline) {
          throw new DaemonControlRequestError("daemon_offline", "offline");
        }
        if (method === "GET") {
          return { status: 200, body: buildSummary() };
        }
        const p = (body ?? {}) as {
          agent_id?: string;
          display_name?: string;
          preferred_folder_name?: string;
          set_custom_path?: string;
          clear_custom_path?: boolean;
          expected_revision?: number;
        };
        if (
          typeof p.expected_revision === "number" &&
          p.expected_revision !== daemonRev
        ) {
          return {
            status: 409,
            body: {
              ok: false,
              error: { code: "CONFIG_CONFLICT", message: "rev mismatch" },
            },
          };
        }
        const aid = p.agent_id!;
        const existing = serverAgents.get(aid);
        let folderName = existing?.folderName;
        if (!folderName) {
          const preferred = p.preferred_folder_name?.trim();
          const taken = (cand: string) =>
            Array.from(serverAgents.entries()).some(
              ([oid, oa]) =>
                oid !== aid &&
                oa.folderName.toLowerCase() === cand.toLowerCase(),
            );
          if (preferred && !taken(preferred)) {
            folderName = preferred;
          } else {
            const base = p.display_name || aid;
            folderName = taken(base) ? `${base}-server` : base;
          }
        }
        const customPath = p.clear_custom_path
          ? undefined
          : (p.set_custom_path ?? existing?.customPath);
        serverAgents.set(aid, {
          folderName,
          ...(customPath ? { customPath } : {}),
        });
        daemonRev += 1;
        return { status: 200, body: buildSummary() };
      };

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => customA,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Offline: open A ("Analyst") -> open B ("Analyst-<hashB>") -> set custom path on A.
      const offA = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-seq-a",
        displayName: "Analyst",
      });
      const offB = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-seq-b",
        displayName: "Analyst",
      });
      expect(path.basename(offA.path!)).toBe("Analyst");
      expect(path.basename(offB.path!)).toMatch(/^Analyst-[0-9a-f]{6}$/);

      expect(
        (
          await bridge.pickAndSetAssistantOverride({
            agentId: "mgmt-seq-a",
            displayName: "Analyst",
          })
        ).syncState,
      ).toBe("pending_sync");

      // 2. Daemon reconnects (without restart): replay runs B then A -> B MUST keep its
      // suffixed folder (NEVER stealing "Analyst" from A)!
      daemonOnline = true;
      const replayed = await bridge.getSummary();
      expect(replayed.hasPendingSync).toBe(false);
      expect(serverAgents.get("mgmt-seq-b")?.folderName).toBe(
        path.basename(offB.path!),
      );
      expect(serverAgents.get("mgmt-seq-a")?.folderName).toBe("Analyst");

      // 3. Clearing A's custom override returns A to "Analyst" while B remains in its own folder!
      const cleared = await bridge.clearAssistantOverride({
        agentId: "mgmt-seq-a",
      });
      expect(cleared.ok).toBe(true);
      expect(serverAgents.get("mgmt-seq-a")?.folderName).toBe("Analyst");
      expect(serverAgents.get("mgmt-seq-b")?.folderName).toBe(
        path.basename(offB.path!),
      );

      // 4. Full offline allocate -> set custom -> clear custom sequence for two
      // same-name assistants (C, D) BEFORE reconnect MUST also preserve both
      // allocated folder names on replay without Daemon restart!
      daemonOnline = false;
      const offC = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-seq-c",
        displayName: "Research",
      });
      const offD = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-seq-d",
        displayName: "Research",
      });
      expect(path.basename(offC.path!)).toBe("Research");
      expect(path.basename(offD.path!)).toMatch(/^Research-[0-9a-f]{6}$/);

      expect(
        (
          await bridge.pickAndSetAssistantOverride({
            agentId: "mgmt-seq-c",
            displayName: "Research",
          })
        ).syncState,
      ).toBe("pending_sync");
      expect(
        (
          await bridge.clearAssistantOverride({
            agentId: "mgmt-seq-c",
          })
        ).syncState,
      ).toBe("pending_sync");

      daemonOnline = true;
      const replayed2 = await bridge.getSummary();
      expect(replayed2.hasPendingSync).toBe(false);
      expect(serverAgents.get("mgmt-seq-c")?.folderName).toBe("Research");
      expect(serverAgents.get("mgmt-seq-c")?.customPath).toBeUndefined();
      expect(serverAgents.get("mgmt-seq-d")?.folderName).toBe(
        path.basename(offD.path!),
      );
    } finally {
      await env.cleanup();
    }
  });

  it("preserves top-level pre-scoped defaultRoot instance when another instance refreshes first (Round 4 P2-13)", async () => {
    const env = await makeTempEnv();
    try {
      const homeA = path.join(env.root, "p213-home-a");
      const homeB = path.join(env.root, "p213-home-b");
      const customRootA = path.join(env.homeDir, "P213CustomA");
      await fs.mkdir(homeA, { recursive: true });
      await fs.mkdir(homeB, { recursive: true });
      await fs.mkdir(customRootA, { recursive: true });

      const instA = computeAssistantWorkspacesInstanceId({
        activeHome: homeA,
        daemonStateDir: env.daemonStateDir,
      });
      // Pre-scoped top-level entry with instanceId=instA and customRootA.
      env.config.update({
        assistantWorkspaces: {
          instanceId: instA,
          defaultRoot: customRootA,
        },
      });

      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const activeHome = homeB;

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async () => ({
          status: 200,
          body: {
            scanned_at_ms: 1700000000000,
            config_revision: 0,
            default_root: builtIn,
            effective_default_root: builtIn,
            is_custom_default_root: false,
            incomplete: false,
            assistants: [],
          },
        })),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: homeA,
        resolveLingerHome: () => activeHome,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Instance B refreshes first -> MUST migrate instA into scoped[instA] intact!
      await bridge.getSummary();
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instA,
        ).defaultRoot,
      ).toBe(customRootA);
    } finally {
      await env.cleanup();
    }
  });

  it("does not overwrite concurrent tail field edit R when 409 head matches existing root X at rev r+1 (Round 5 F1)", async () => {
    const env = await makeTempEnv();
    try {
      const rootX = path.join(env.homeDir, "F1RootX");
      const customL = path.join(env.homeDir, "F1CustomL");
      const customR = path.join(env.homeDir, "F1CustomR");
      await fs.mkdir(rootX, { recursive: true });
      await fs.mkdir(customL, { recursive: true });
      await fs.mkdir(customR, { recursive: true });
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");

      let daemonRev = 3;
      let daemonRoot = rootX;
      let daemonYCustom: string | undefined;
      let online = true;
      let putCountAfterConflict = 0;

      const buildSummary = () => ({
        scanned_at_ms: 1700000000000 + daemonRev,
        config_revision: daemonRev,
        default_root: builtIn,
        effective_default_root: daemonRoot,
        is_custom_default_root: true,
        incomplete: false,
        assistants: daemonYCustom
          ? [
              {
                agent_id: "mgmt-y",
                folder_name: "AgentY",
                registered: true,
                effective_path: daemonYCustom,
                is_custom_override: true,
                custom_path: daemonYCustom,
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
      });

      let pickedPath = rootX;
      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, _url, body) => {
          if (!online) {
            throw new DaemonControlRequestError("daemon_offline", "offline");
          }
          if (method === "GET") {
            return { status: 200, body: buildSummary() };
          }
          const payload = (body ?? {}) as {
            expected_revision?: number;
            set_default_root?: string;
            agent_id?: string;
            set_custom_path?: string;
          };
          if (payload.expected_revision !== daemonRev) {
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "stale revision" },
              },
            };
          }
          putCountAfterConflict += 1;
          if (payload.set_default_root) daemonRoot = payload.set_default_root;
          if (payload.agent_id === "mgmt-y" && payload.set_custom_path) {
            daemonYCustom = payload.set_custom_path;
          }
          daemonRev += 1;
          return { status: 200, body: buildSummary() };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => pickedPath,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Sync initial baseline at rev 3 (root is already X, Y has no override).
      const init = await bridge.getSummary();
      expect(init.configRevision).toBe(3);

      // 2. Go offline: re-select root X, then set Y = L -> queue [set_root(X), set_custom(Y, L)].
      online = false;
      pickedPath = rootX;
      expect((await bridge.pickAndSetDefaultRoot()).syncState).toBe(
        "pending_sync",
      );
      pickedPath = customL;
      expect(
        (
          await bridge.pickAndSetAssistantOverride({
            agentId: "mgmt-y",
            displayName: "AgentY",
          })
        ).syncState,
      ).toBe("pending_sync");

      // 3. Another writer sets Y = R on Daemon -> rev bumps 3 -> 4!
      daemonYCustom = customR;
      daemonRev = 4;
      online = true;
      putCountAfterConflict = 0;

      // 4. Refresh replays [set_root(X), set_custom(Y, L)] with expected_revision=3.
      // 409 read-back sees root==X (delta 1), MUST detect Y drifted from baseline -> R
      // and MUST NOT advance revision or overwrite R with L!
      const after = await bridge.getSummary();
      expect(after.hasPendingSync).toBe(true);
      expect(daemonYCustom).toBe(customR);
      expect(daemonRev).toBe(4);
      expect(putCountAfterConflict).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  it("preserves concurrent R and clears pendingSync cleanly when 409 rollback confirms prefix X and leaves no prior ops (Round 5 F2)", async () => {
    const env = await makeTempEnv();
    try {
      const rootX = path.join(env.homeDir, "F2RootX");
      const customL = path.join(env.homeDir, "F2CustomL");
      const customR = path.join(env.homeDir, "F2CustomR");
      await fs.mkdir(rootX, { recursive: true });
      await fs.mkdir(customL, { recursive: true });
      await fs.mkdir(customR, { recursive: true });
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      let daemonRev = 0;
      let daemonRoot = builtIn;
      let daemonYCustom: string | undefined;
      let dropNextPut = false;
      const putPayloads: Record<string, unknown>[] = [];

      const buildSummary = () => ({
        scanned_at_ms: 1700000000000 + daemonRev,
        instance_id: instId,
        config_revision: daemonRev,
        default_root: builtIn,
        effective_default_root: daemonRoot,
        is_custom_default_root: daemonRoot !== builtIn,
        incomplete: false,
        assistants: daemonYCustom
          ? [
              {
                agent_id: "mgmt-y",
                folder_name: "AgentY",
                registered: true,
                effective_path: daemonYCustom,
                is_custom_override: true,
                custom_path: daemonYCustom,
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
      });

      let pickedPath = rootX;
      const requestDaemon = vi.fn<DaemonControlRequester>(
        async (method, _url, body) => {
          if (method === "GET") {
            if (dropNextPut) {
              throw new DaemonControlRequestError("timeout", "readback lost");
            }
            return { status: 200, body: buildSummary() };
          }
          const payload = (body ?? {}) as Record<string, unknown>;
          putPayloads.push(payload);
          if (payload.expected_revision !== daemonRev) {
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "stale revision" },
              },
            };
          }
          if (typeof payload.set_default_root === "string") {
            daemonRoot = payload.set_default_root;
          }
          if (payload.clear_custom_path && payload.agent_id === "mgmt-y") {
            daemonYCustom = undefined;
          } else if (
            typeof payload.set_custom_path === "string" &&
            payload.agent_id === "mgmt-y"
          ) {
            daemonYCustom = payload.set_custom_path;
          }
          daemonRev += 1;
          if (dropNextPut) {
            throw new DaemonControlRequestError("timeout", "put response lost");
          }
          return { status: 200, body: buildSummary() };
        },
      );

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(requestDaemon),
        config: env.config,
        pickDirectory: async () => pickedPath,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Sync baseline rev 0.
      await bridge.getSummary();

      // 2. Set root X -> commits on Daemon (rev 1), but response + readback time out.
      dropNextPut = true;
      pickedPath = rootX;
      const resX = await bridge.pickAndSetDefaultRoot();
      expect(resX.code).toBe("OUTCOME_UNKNOWN");
      dropNextPut = false;

      // 3. Another writer sets Y = R on Daemon -> rev 2.
      daemonYCustom = customR;
      daemonRev = 2;

      // 4. Before refreshing, user appends Y = L -> sends [X, Y=L] with rev 0.
      // 409 read-back confirms X, halts on conflict for Y=L; rollback has 0 remaining
      // prior ops and MUST finish cleanly as pendingSync: false with Y=R (NEVER
      // writing legacy `pendingSync: true` with empty pendingOps)!
      pickedPath = customL;
      const resY = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-y",
        displayName: "AgentY",
      });
      expect(resY.ok).toBe(false);
      expect(resY.code).toBe("CONFIG_CONFLICT");

      const persisted = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(persisted.pendingSync).toBeFalsy();
      expect(persisted.pendingOps).toBeUndefined();
      expect(persisted.overrides?.["mgmt-y"]?.customPath).toBe(customR);

      // 5. Subsequent refresh MUST NOT emit clear_custom_path(mgmt-y); R stays intact!
      const putsBeforeRefresh = putPayloads.length;
      const refreshed = await bridge.getSummary();
      expect(refreshed.hasPendingSync).toBe(false);
      expect(daemonYCustom).toBe(customR);
      expect(
        putPayloads
          .slice(putsBeforeRefresh)
          .some((p) => p.clear_custom_path === true),
      ).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  it("does not leak unconfirmed pending conflict target L into daemonConfig cold-start mirror on restart (Round 5 F3)", async () => {
    const env = await makeTempEnv();
    try {
      const rootX0 = path.join(env.homeDir, "F3RootX0");
      const rootL = path.join(env.homeDir, "F3RootL");
      const rootR = path.join(env.homeDir, "F3RootR");
      await fs.mkdir(rootX0, { recursive: true });
      await fs.mkdir(rootL, { recursive: true });
      await fs.mkdir(rootR, { recursive: true });
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const daemonDir = path.join(env.userDataDir, "computer");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: path.join(daemonDir, "state"),
      });

      let daemonRev = 1;
      let daemonRoot = rootX0;
      let online = true;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method, _url, body) => {
          if (!online) {
            throw new DaemonControlRequestError("daemon_offline", "offline");
          }
          if (method === "GET") {
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000000000 + daemonRev,
                instance_id: instId,
                config_revision: daemonRev,
                default_root: builtIn,
                effective_default_root: daemonRoot,
                is_custom_default_root: true,
                incomplete: false,
                assistants: [],
              },
            };
          }
          const payload = (body ?? {}) as { expected_revision?: number };
          if (payload.expected_revision !== daemonRev) {
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "conflict" },
              },
            };
          }
          return { status: 500, body: {} };
        }),
        config: env.config,
        pickDirectory: async () => rootL,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => path.join(daemonDir, "state"),
      });

      // 1. Confirm baseline rootX0 at rev 1.
      await bridge.getSummary();

      // 2. Offline edit to rootL; meanwhile Daemon advances to rootR at rev 2.
      online = false;
      expect((await bridge.pickAndSetDefaultRoot()).syncState).toBe(
        "pending_sync",
      );
      daemonRoot = rootR;
      daemonRev = 2;
      online = true;

      // 3. Refresh hits genuine 409 conflict and preserves pending rootL + baseline rootX0 (rev 1).
      const conflicted = await bridge.getSummary();
      expect(conflicted.hasPendingSync).toBe(true);

      // 4a. Cold-start daemonConfig WITH existing same-instance mirror (rootR) preserves rootR!
      const cfgWithExisting = daemonConfig(
        { ...env.config.get(), tenantId: "ten-1" },
        { computerId: "c1", gatewayUrl: "wss://gw/v1", token: "tok" },
        {
          directory: daemonDir,
          activeLingerHome: env.lingerHomeDir,
          existingAssistantWorkspacesMirror: {
            instanceId: instId,
            defaultRoot: rootR,
          },
        },
      );
      expect(cfgWithExisting.default_assistant_workspace_root).toBe(rootR);
      expect(cfgWithExisting.assistant_workspaces_instance_id).toBe(instId);
      expect(
        cfgWithExisting.assistant_workspaces_config_revision,
      ).toBeUndefined();

      // 4b. Cold-start daemonConfig WITHOUT existing mirror emits ONLY confirmed baseline
      // rootX0 tagged with baseRevision=1 (NEVER unconfirmed pending rootL!).
      const cfgNoExisting = daemonConfig(
        { ...env.config.get(), tenantId: "ten-1" },
        { computerId: "c1", gatewayUrl: "wss://gw/v1", token: "tok" },
        {
          directory: daemonDir,
          activeLingerHome: env.lingerHomeDir,
        },
      );
      expect(cfgNoExisting.default_assistant_workspace_root).toBe(rootX0);
      expect(cfgNoExisting.assistant_workspaces_config_revision).toBe(1);
    } finally {
      await env.cleanup();
    }
  });

  it("validates and persists modern pendingOps queue before PUT, rejects 257th op with PENDING_QUEUE_FULL, and exposes syncErrorCode on refresh failure (Round 5 F4 + Round 6 P2-03)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const newRoot = path.join(env.homeDir, "F4NewRoot");
      await fs.mkdir(newRoot, { recursive: true });
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      const bus = new EventBus();
      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir, env.daemonStateDir],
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

      // 256 queued modern pendingOps.
      const maxOverrides: Record<string, { readonly folderName: string }> = {};
      const maxOps: AssistantWorkspacePendingOp[] = [];
      for (let i = 0; i < 256; i += 1) {
        const aid = `mgmt-q-${String(i).padStart(3, "0")}`;
        const fname = `QueueFolder${i}`;
        maxOverrides[aid] = { folderName: fname };
        maxOps.push({
          kind: "ensure_agent",
          agentId: aid,
          displayName: fname,
          allocatedFolderName: fname,
        });
      }
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: maxOverrides,
              pendingSync: true,
              pendingOps: maxOps,
              baseRevision: 5,
            },
          },
        },
      });

      let putCalls = 0;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method) => {
          if (method === "PUT") {
            putCalls += 1;
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              instance_id: instId,
              config_revision: 5,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [],
            },
          };
        }),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => newRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Appending 257th op MUST fail with PENDING_QUEUE_FULL, send 0 PUTs,
      // preserve existing queue, and revoke newly auto-created grant for newRoot!
      const appendRes = await bridge.pickAndSetDefaultRoot();
      expect(appendRes.ok).toBe(false);
      expect(appendRes.code).toBe("PENDING_QUEUE_FULL");
      expect(putCalls).toBe(0);
      expect(grants.list().some((g) => g.path.includes("F4NewRoot"))).toBe(
        false,
      );
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).pendingOps,
      ).toHaveLength(256);

      // 2. Refresh encountering an unbaselined queue exceeding capacity (e.g.
      // 257 pre-existing ops loaded before baseline write) surfaces structured
      // `syncErrorCode: "PENDING_QUEUE_FULL"` with 0 PUTs (P2-03)!
      const rawCfg = JSON.parse(
        await fs.readFile(path.join(env.userDataDir, "config.json"), "utf8"),
      ) as Record<string, unknown>;
      // Directly simulate an oversized pendingOps array via mocked config get
      // (testing #replayPendingSyncLocked's preWrite.code -> summary.syncErrorCode).
      expect(rawCfg).toBeTruthy();
      const overflowConfig = {
        get: () => ({
          ...env.config.get(),
          assistantWorkspaces: {
            scoped: {
              [instId]: {
                overrides: maxOverrides,
                pendingSync: true,
                pendingOps: [
                  ...maxOps,
                  { kind: "set_default_root" as const, path: newRoot },
                ],
              },
            },
          },
        }),
        update: vi.fn(),
      } as unknown as ConfigStore;
      const bridgeOverflowRefresh = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method) => {
          if (method === "PUT") {
            putCalls += 1;
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              instance_id: instId,
              config_revision: 5,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [],
            },
          };
        }),
        config: overflowConfig,
        pickDirectory: async () => newRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const refreshSum = await bridgeOverflowRefresh.getSummary();
      expect(refreshSum.hasPendingSync).toBe(true);
      expect(refreshSum.syncErrorCode).toBe("PENDING_QUEUE_FULL");
      expect(putCalls).toBe(0);

      // 3. Smaller unbaselined modern queue (2 ops): MUST persist baseRevision
      // + confirmedBaseline BEFORE the very first PUT leaves the process!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              defaultRoot: newRoot,
              overrides: { "mgmt-small": { folderName: "SmallBot" } },
              pendingSync: true,
              pendingOps: [
                { kind: "set_default_root", path: newRoot },
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-small",
                  displayName: "SmallBot",
                  allocatedFolderName: "SmallBot",
                },
              ],
            },
          },
        },
      });
      let persistedOpsBeforeFirstPut: number | undefined;
      let persistedBaseRevBeforeFirstPut: number | undefined;
      let smallRoot = builtIn;
      let smallRev = 5;
      let smallRegistered = false;
      const bridgeSmall = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method, _url, body) => {
          if (method === "PUT") {
            if (persistedOpsBeforeFirstPut === undefined) {
              const snap = resolveScopedAssistantWorkspacesConfig(
                env.config.get().assistantWorkspaces,
                instId,
              );
              persistedOpsBeforeFirstPut = snap.pendingOps?.length;
              persistedBaseRevBeforeFirstPut = snap.baseRevision;
            }
            const p = (body ?? {}) as {
              set_default_root?: string;
              ensure_agent?: boolean;
            };
            if (p.set_default_root) smallRoot = p.set_default_root;
            if (p.ensure_agent) smallRegistered = true;
            smallRev += 1;
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000001 + smallRev,
              instance_id: instId,
              config_revision: smallRev,
              default_root: builtIn,
              effective_default_root: smallRoot,
              is_custom_default_root: smallRoot !== builtIn,
              incomplete: false,
              assistants: smallRegistered
                ? [
                    {
                      agent_id: "mgmt-small",
                      folder_name: "SmallBot",
                      registered: true,
                      effective_path: path.join(smallRoot, "SmallBot"),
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
                    },
                  ]
                : [],
            },
          };
        }),
        config: env.config,
        pickDirectory: async () => newRoot,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      await bridgeSmall.getSummary();
      expect(persistedOpsBeforeFirstPut).toBe(2);
      expect(persistedBaseRevBeforeFirstPut).toBe(5);
    } finally {
      await env.cleanup();
    }
  });

  it("rejects mismatched Daemon instance_id responses and headers across shared-state activeHome switches (Round 5 F5)", async () => {
    const env = await makeTempEnv();
    try {
      const homeA = path.join(env.root, "f5-home-a");
      const homeB = path.join(env.root, "f5-home-b");
      await fs.mkdir(homeA, { recursive: true });
      await fs.mkdir(homeB, { recursive: true });
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instA = computeAssistantWorkspacesInstanceId({
        activeHome: homeA,
        daemonStateDir: env.daemonStateDir,
      });
      const instB = computeAssistantWorkspacesInstanceId({
        activeHome: homeB,
        daemonStateDir: env.daemonStateDir,
      });

      let activeHome = homeA;
      let daemonServingInst = instA;
      const seenHeaders: string[] = [];

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (_method, _url, _body, opts) => {
          const hdr = opts?.headers?.["X-Linger-Assistant-Instance-ID"];
          if (hdr) seenHeaders.push(hdr);
          // Even if Daemon returns 200 with instA's payload while Desktop switched to instB,
          // Desktop MUST reject the foreign instance payload and keep B clean!
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              instance_id: daemonServingInst,
              config_revision: 1,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants:
                daemonServingInst === instA
                  ? [
                      {
                        agent_id: "mgmt-a-only",
                        folder_name: "AlphaOnly",
                        registered: true,
                        effective_path: path.join(builtIn, "AlphaOnly"),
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
                          last_migrated_to: path.join(
                            builtIn,
                            "AlphaOnly",
                            "Migrated-20261222-000000",
                          ),
                        },
                      },
                    ]
                  : [],
            },
          };
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: homeA,
        resolveLingerHome: () => activeHome,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Instance A syncs its assistant.
      const sumA = await bridge.getSummary();
      expect(sumA.assistants).toHaveLength(1);
      expect(seenHeaders.at(-1)).toBe(instA);

      // 2. Switch to B while Daemon is still serving instA -> MUST NOT leak A's assistant into B!
      activeHome = homeB;
      const sumBStaleDaemon = await bridge.getSummary();
      expect(seenHeaders.at(-1)).toBe(instB);
      expect(sumBStaleDaemon.assistants).toHaveLength(0);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instB,
        ).overrides,
      ).toBeUndefined();

      // 3. Daemon restarts for instB -> clean empty B; switching back to A restores A!
      daemonServingInst = instB;
      const sumB = await bridge.getSummary();
      expect(sumB.daemonStatus).toBe("online");
      expect(sumB.assistants).toHaveLength(0);

      activeHome = homeA;
      daemonServingInst = instA;
      const sumA2 = await bridge.getSummary();
      expect(sumA2.assistants[0]?.folderName).toBe("AlphaOnly");
    } finally {
      await env.cleanup();
    }
  });

  it("updates queued ensure_agent allocatedFolderName when offline root change triggers collision reconciliation (Round 5 F6)", async () => {
    const env = await makeTempEnv();
    try {
      const rootR1 = path.join(env.homeDir, "F6RootR1");
      const rootR2 = path.join(env.homeDir, "F6RootR2");
      const customAUnderR2 = path.join(rootR2, "Analyst");
      await fs.mkdir(rootR1, { recursive: true });
      await fs.mkdir(customAUnderR2, { recursive: true });
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      let daemonRev = 1;
      let daemonRoot = rootR1;
      let online = true;
      const daemonAgents = new Map<
        string,
        { folderName: string; customPath?: string }
      >([["mgmt-a", { folderName: "Alice", customPath: customAUnderR2 }]]);
      const sentPayloads: Record<string, unknown>[] = [];

      const buildSummary = () => ({
        scanned_at_ms: 1700000000000 + daemonRev,
        instance_id: instId,
        config_revision: daemonRev,
        default_root: builtIn,
        effective_default_root: daemonRoot,
        is_custom_default_root: true,
        incomplete: false,
        assistants: Array.from(daemonAgents.entries()).map(([aid, st]) => ({
          agent_id: aid,
          folder_name: st.folderName,
          registered: true,
          effective_path: st.customPath ?? path.join(daemonRoot, st.folderName),
          is_custom_override: Boolean(st.customPath),
          ...(st.customPath ? { custom_path: st.customPath } : {}),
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
        })),
      });

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method, _url, body) => {
          if (!online) {
            throw new DaemonControlRequestError("daemon_offline", "offline");
          }
          if (method === "GET") {
            return { status: 200, body: buildSummary() };
          }
          const payload = (body ?? {}) as Record<string, unknown>;
          sentPayloads.push(payload);
          if (payload.expected_revision !== daemonRev) {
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
          }
          if (typeof payload.agent_id === "string" && payload.ensure_agent) {
            daemonAgents.set(payload.agent_id, {
              folderName:
                (payload.preferred_folder_name as string | undefined) ??
                "Analyst",
            });
          }
          daemonRev += 1;
          return { status: 200, body: buildSummary() };
        }),
        config: env.config,
        pickDirectory: async () => rootR2,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Sync initial state (root R1, A custom path = R2/Analyst, folderName = Alice).
      await bridge.getSummary();

      // 2. Offline: open B ("Analyst") -> gets R1/Analyst, queues ensure_agent(B, "Analyst").
      online = false;
      const openB = await bridge.openFolder({
        target: "assistant_current",
        agentId: "mgmt-b",
        displayName: "Analyst",
      });
      expect(path.basename(openB.path!)).toBe("Analyst");

      // 3. Offline: switch default root to R2 -> collision reconciliation MUST rename
      // B AND update the queued ensure_agent(B)'s allocatedFolderName!
      const setR2 = await bridge.pickAndSetDefaultRoot();
      expect(setR2.syncState).toBe("pending_sync");
      const persisted = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      const reconciledFolderB = persisted.overrides?.["mgmt-b"]?.folderName;
      expect(reconciledFolderB).toMatch(/^Analyst-[0-9a-f]{6}$/);
      const queuedEnsureB = persisted.pendingOps?.find(
        (op) => op.kind === "ensure_agent" && op.agentId === "mgmt-b",
      );
      expect(
        queuedEnsureB?.kind === "ensure_agent"
          ? queuedEnsureB.allocatedFolderName
          : undefined,
      ).toBe(reconciledFolderB);

      // 4. Reconnect -> replays with updated preferred_folder_name and syncs cleanly!
      online = true;
      const synced = await bridge.getSummary();
      expect(synced.hasPendingSync).toBe(false);
      expect(daemonAgents.get("mgmt-b")?.folderName).toBe(reconciledFolderB);
      expect(
        sentPayloads.some(
          (p) =>
            p.agent_id === "mgmt-b" &&
            p.preferred_folder_name === reconciledFolderB,
        ),
      ).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it("enforces allocatedFolderName check on registered custom overrides and case-sensitive matching on linux (Round 5 F7)", async () => {
    const env = await makeTempEnv();
    try {
      const customPath = "/home/tester/CustomOverrideA";
      const builtIn = "/home/tester/LingerX/Assistants";
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Case A: Offline queued ensure_agent(A, "Analyst") at rev 0; Daemon already
      // registered A with folderName "Other" AND custom override at rev 1 -> 409
      // read-back MUST NOT skip folderName verification or pop ensure_agent!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: { "mgmt-a": { folderName: "Analyst" } },
              baseRevision: 0,
              hasConfirmedBaseline: true,
              pendingSync: true,
              pendingOps: [
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-a",
                  displayName: "Analyst",
                  allocatedFolderName: "Analyst",
                },
              ],
            },
          },
        },
      });

      const bridgeCustomConflict = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method) => {
          if (method === "PUT") {
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "conflict" },
              },
            };
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000001,
              instance_id: instId,
              config_revision: 1,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-a",
                  folder_name: "Other",
                  registered: true,
                  effective_path: customPath,
                  is_custom_override: true,
                  custom_path: customPath,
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
        }),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: "/home/tester/.config/lingerx",
        homeDir: "/home/tester",
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
        platform: "linux",
      });

      const sumA = await bridgeCustomConflict.getSummary();
      expect(sumA.hasPendingSync).toBe(true);
      const savedA = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedA.pendingOps).toHaveLength(1);
      expect(savedA.overrides?.["mgmt-a"]?.folderName).toBe("Analyst");

      // Case B: Linux case sensitivity — Daemon has lowercase "analyst" while
      // queued ensure_agent expects "Analyst" -> MUST NOT match or pop queue!
      const bridgeLinuxCase = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method) => {
          if (method === "PUT") {
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "conflict" },
              },
            };
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000002,
              instance_id: instId,
              config_revision: 1,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-a",
                  folder_name: "analyst",
                  registered: true,
                  effective_path: `${builtIn}/analyst`,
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
                },
              ],
            },
          };
        }),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: "/home/tester/.config/lingerx",
        homeDir: "/home/tester",
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
        platform: "linux",
      });

      const sumLinux = await bridgeLinuxCase.getSummary();
      expect(sumLinux.hasPendingSync).toBe(true);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).pendingOps,
      ).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  it("rebuilds autoGrantRefs on normal GET sync and downgrades userAccess read_only grant when another writer clears last assistant (Round 5 F8)", async () => {
    const env = await makeTempEnv();
    try {
      const sharedDir = path.join(env.homeDir, "F8ExternalClearDir");
      await fs.mkdir(sharedDir, { recursive: true });
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      const bus = new EventBus();
      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir, env.daemonStateDir],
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

      let daemonRev = 0;
      let agentACustom: string | undefined;
      const buildSummary = () => ({
        scanned_at_ms: 1700000000000 + daemonRev,
        instance_id: instId,
        config_revision: daemonRev,
        default_root: builtIn,
        effective_default_root: builtIn,
        is_custom_default_root: false,
        incomplete: false,
        assistants: agentACustom
          ? [
              {
                agent_id: "mgmt-f8-a",
                folder_name: "AgentF8",
                registered: true,
                effective_path: agentACustom,
                is_custom_override: true,
                custom_path: agentACustom,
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
      });

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: withHeaderInstanceId(async (method, _url, body) => {
          if (method === "PUT") {
            const p = (body ?? {}) as { set_custom_path?: string };
            agentACustom = p.set_custom_path;
            daemonRev += 1;
          }
          return { status: 200, body: buildSummary() };
        }),
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => sharedDir,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Assistant A auto-creates read_write grant on sharedDir.
      const setRes = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-f8-a",
        displayName: "AgentF8",
      });
      expect(setRes.ok).toBe(true);
      const grantBefore = grants
        .list()
        .find((g) => g.path.includes("F8ExternalClearDir"));
      expect(grantBefore?.managedBy).toBe("assistant_workspaces");

      // 2. User manually adds sharedDir as read_only (onboarding) -> userAccess: "read_only".
      await grants.add(sharedDir, { access: "read_only" });
      expect(
        grants.list().find((g) => g.grantId === grantBefore?.grantId)
          ?.userAccess,
      ).toBe("read_only");

      // 3. Another writer clears assistant A's custom path on Daemon (rev bumps).
      agentACustom = undefined;
      daemonRev += 1;

      // 4. Normal GET refresh MUST rebuild autoGrantRefs (removing stale ref) AND
      // downgrade the grant back to user-owned read_only!
      const synced = await bridge.getSummary();
      expect(synced.assistants).toHaveLength(0);
      const savedAfter = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedAfter.autoGrantRefs?.[grantBefore!.grantId]).toBeUndefined();
      const downgraded = grants
        .list()
        .find((g) => g.grantId === grantBefore?.grantId);
      expect(downgraded?.access).toBe("read_only");
      expect(downgraded?.managedBy).toBeUndefined();
      expect(downgraded?.userAccess).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });

  it("falls back to unclaimed sequential suffix when all 7 offline candidates collide and rejects cleanly when exhausted (Round 5 F12)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      const targetId = "mgmt-f12-target";
      const hashFor = (id: string, len: number) =>
        createHash("sha256").update(id).digest("hex").slice(0, len);
      const blockedNames = [
        "Assistant",
        ...[6, 8, 10, 12, 14, 16].map(
          (n) => `Assistant-${hashFor(targetId, n)}`,
        ),
      ];
      const overrides: Record<
        string,
        { readonly folderName: string; readonly customPath: string }
      > = {};
      for (let i = 0; i < blockedNames.length; i += 1) {
        overrides[`mgmt-block-${i}`] = {
          folderName: `Blocker${i}`,
          customPath: path.join(builtIn, blockedNames[i]!),
        };
      }
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: { overrides },
          },
        },
      });

      const bridge = new AssistantWorkspacesBridge({
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const opened = await bridge.openFolder({
        target: "assistant_current",
        agentId: targetId,
        displayName: "Assistant",
      });
      expect(opened.ok).toBe(true);
      const chosenName = path.basename(opened.path!);
      expect(chosenName).toBe("Assistant-2");
      expect(blockedNames).not.toContain(chosenName);

      // Now exhaust bounded probes (`maxFolderCollisionProbes: 2`, with Assistant-2 claimed):
      const targetId2 = "mgmt-f12-exhausted";
      const overrides2 = {
        ...resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).overrides,
      };
      for (const n of [6, 8, 10, 12, 14, 16]) {
        overrides2[`mgmt-block2-${n}`] = {
          folderName: `Blocker2_${n}`,
          customPath: path.join(builtIn, `Assistant-${hashFor(targetId2, n)}`),
        };
      }
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: { overrides: overrides2 },
          },
        },
      });
      const exhaustedBridge = new AssistantWorkspacesBridge({
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
        maxFolderCollisionProbes: 2,
      });
      const failedOpen = await exhaustedBridge.openFolder({
        target: "assistant_current",
        agentId: targetId2,
        displayName: "Assistant",
      });
      expect(failedOpen.ok).toBe(false);
      expect(failedOpen.code).toBe("FOLDER_ALLOCATION_EXHAUSTED");
    } finally {
      await env.cleanup();
    }
  });

  it("rejects uninstanced Daemon summary/migration lacking instance_id and refuses to adopt unowned legacy mirror (Round 6 P1-02)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instB = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // 1. Old/uninstanced Daemon omits `instance_id` on GET and migration responses.
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (method, urlPath) => {
          if (method === "POST" && urlPath.endsWith("/migrate")) {
            return {
              status: 200,
              body: {
                agent_id: "mgmt-a",
                status: "completed",
                destination_path: path.join(
                  builtIn,
                  "Alpha",
                  "Migrated-20261222-070000",
                ),
                copied_files: 2,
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
              // Intentionally NO instance_id!
              config_revision: 4,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-old-a",
                  folder_name: "OldAlpha",
                  registered: true,
                  effective_path: path.join(builtIn, "OldAlpha"),
                  is_custom_override: false,
                  exists: true,
                  bytes: 10,
                  entry_count: 1,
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
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const sum = await bridge.getSummary();
      expect(sum.daemonStatus).toBe("offline");
      expect(sum.syncErrorCode).toBe("INSTANCE_MISMATCH");
      expect(sum.assistants).toHaveLength(0);
      // Old Daemon's assistant MUST NOT be persisted into instB's ConfigStore!
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instB,
        ).overrides,
      ).toBeUndefined();

      // Migration lacking instance_id MUST fail with INSTANCE_MISMATCH and NOT record receipt!
      const migMissingInst = await bridge.migrateLegacyOutputs({
        agentId: "mgmt-a",
      });
      expect(migMissingInst.ok).toBe(false);
      expect(migMissingInst.code).toBe("INSTANCE_MISMATCH");
      expect(migMissingInst.migrationId).toBeUndefined();

      // 2. Migration with matching instance_id but mismatched agent_id MUST also be rejected!
      const bridgeWrongAgent = new AssistantWorkspacesBridge({
        requestDaemon: async () => ({
          status: 200,
          body: {
            instance_id: instB,
            agent_id: "mgmt-other",
            status: "completed",
            destination_path: path.join(
              builtIn,
              "Other",
              "Migrated-20261222-070001",
            ),
            copied_files: 1,
            copied_bytes: 50,
            skipped_items: 0,
            error_codes: [],
            errors: [],
          },
        }),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const migWrongAgent = await bridgeWrongAgent.migrateLegacyOutputs({
        agentId: "mgmt-a",
      });
      expect(migWrongAgent.ok).toBe(false);
      expect(migWrongAgent.code).toBe("INSTANCE_MISMATCH");
      expect(migWrongAgent.migrationId).toBeUndefined();

      // 3. daemonConfig MUST NOT adopt an unowned legacy mirror (empty instanceId) for scoped instB!
      const cfg = daemonConfig(
        {
          ...env.config.get(),
          tenantId: "t1",
          assistantWorkspaces: {
            scoped: {
              [instB]: {
                defaultRoot: path.join(env.homeDir, "PendingB"),
                hasConfirmedBaseline: true,
                confirmedDefaultRoot: path.join(env.homeDir, "ConfirmedB"),
                baseRevision: 2,
                pendingSync: true,
                pendingOps: [
                  {
                    kind: "set_default_root",
                    path: path.join(env.homeDir, "PendingB"),
                  },
                ],
              },
            },
          },
        },
        {
          computerId: "comp-1",
          gatewayUrl: "wss://gw.example/v1",
          token: "tok",
        },
        {
          directory: path.join(env.userDataDir, "computer"),
          activeLingerHome: env.lingerHomeDir,
          existingAssistantWorkspacesMirror: {
            // Unowned legacy mirror from A!
            defaultRoot: path.join(env.homeDir, "LegacyUnownedA"),
          },
        },
      );
      expect(cfg.assistant_workspaces_instance_id).toBe(instB);
      expect(cfg.default_assistant_workspace_root).toBe(
        path.join(env.homeDir, "ConfirmedB"),
      );
      expect(cfg.assistant_workspaces_config_revision).toBe(2);
    } finally {
      await env.cleanup();
    }
  });

  it("does not advance into tail Y=L when PUT 200 or timeout readback returns rev r+2 with concurrent Y=R (Round 6 P1-03)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const rootX = path.join(env.homeDir, "P103RootX");
      const customL = path.join(env.homeDir, "P103CustomL");
      const customR = path.join(env.homeDir, "P103CustomR");
      await fs.mkdir(rootX, { recursive: true });
      await fs.mkdir(customL, { recursive: true });
      await fs.mkdir(customR, { recursive: true });

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      for (const mode of [
        "put_200_rev_jump",
        "put_timeout_readback",
      ] as const) {
        env.config.update({
          assistantWorkspaces: {
            scoped: {
              [instId]: {
                defaultRoot: rootX,
                overrides: {
                  "mgmt-y": { customPath: customL, folderName: "Y" },
                },
                hasConfirmedBaseline: true,
                baseRevision: 0,
                pendingSync: true,
                pendingOps: [
                  { kind: "set_default_root", path: rootX },
                  {
                    kind: "set_custom_path",
                    agentId: "mgmt-y",
                    displayName: "Y",
                    allocatedFolderName: "Y",
                    path: customL,
                  },
                ],
              },
            },
          },
        });

        let putCount = 0;
        let yOverwritten = false;
        const makeRev2Summary = () => ({
          scanned_at_ms: 1700000000002,
          instance_id: instId,
          config_revision: 2,
          default_root: builtIn,
          effective_default_root: rootX,
          is_custom_default_root: true,
          incomplete: false,
          assistants: [
            {
              agent_id: "mgmt-y",
              folder_name: "Y",
              registered: true,
              effective_path: customR,
              is_custom_override: true,
              custom_path: customR,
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
        });

        const bridge = new AssistantWorkspacesBridge({
          requestDaemon: async (method, _url, body) => {
            if (method === "PUT") {
              putCount += 1;
              const p = (body ?? {}) as { agent_id?: string };
              if (p.agent_id === "mgmt-y") {
                yOverwritten = true;
              }
              if (mode === "put_timeout_readback") {
                throw new Error("ETIMEDOUT");
              }
              // Simulate X returning 200 carrying rev 2 with concurrent Y=R!
              return { status: 200, body: makeRev2Summary() };
            }
            return { status: 200, body: makeRev2Summary() };
          },
          config: env.config,
          pickDirectory: async () => undefined,
          openPath: async () => "",
          userDataDir: env.userDataDir,
          homeDir: env.homeDir,
          lingerHomeDir: env.lingerHomeDir,
          resolveDaemonStateDir: () => env.daemonStateDir,
        });

        const res = await bridge.getSummary();
        expect(putCount).toBe(1);
        expect(yOverwritten).toBe(false);
        expect(res.hasPendingSync).toBe(true);
        expect(res.syncErrorCode).toBe("CONFIG_CONFLICT");
        const scoped = resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        );
        expect(scoped.pendingOps).toHaveLength(1);
        expect(scoped.pendingOps?.[0]?.kind).toBe("set_custom_path");
        // Base revision MUST NOT be bumped to 2 so next retry cannot overwrite R!
        expect(scoped.baseRevision).toBe(0);
      }
    } finally {
      await env.cleanup();
    }
  });

  it("clears confirmedDefaultRoot atomically when reset_default_root commits at r+1 before tail op goes offline (Round 6 P1-04)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const oldRootX = path.join(env.homeDir, "P104OldRootX");
      const customY = path.join(env.homeDir, "P104CustomY");
      await fs.mkdir(oldRootX, { recursive: true });
      await fs.mkdir(customY, { recursive: true });

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Seed confirmed baseline at rev 0 with oldRootX, and queued [reset_default_root].
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              hasConfirmedBaseline: true,
              confirmedDefaultRoot: oldRootX,
              baseRevision: 0,
              pendingSync: true,
              pendingOps: [{ kind: "reset_default_root" }],
            },
          },
        },
      });

      let putCalls = 0;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (method, _url, body) => {
          if (method === "PUT") {
            putCalls += 1;
            const p = (body ?? {}) as { reset_default_root?: boolean };
            if (p.reset_default_root) {
              // First op reset_default_root commits to rev 1!
              return {
                status: 200,
                body: {
                  scanned_at_ms: 1700000000001,
                  instance_id: instId,
                  config_revision: 1,
                  default_root: builtIn,
                  effective_default_root: builtIn,
                  is_custom_default_root: false,
                  incomplete: false,
                  assistants: [],
                },
              };
            }
            // Second op (set_custom_path Y) hits daemon offline!
            throw new DaemonControlRequestError("daemon_offline", "offline");
          }
          throw new DaemonControlRequestError("daemon_offline", "offline");
        },
        config: env.config,
        pickDirectory: async () => customY,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const res = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-p104-y",
        displayName: "Y",
      });
      expect(putCalls).toBe(2);
      expect(res.ok).toBe(true);
      expect(res.syncState).toBe("pending_sync");

      const scoped = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(scoped.baseRevision).toBe(1);
      expect(scoped.hasConfirmedBaseline).toBe(true);
      // confirmedDefaultRoot MUST be explicitly cleared (NOT stale oldRootX)!
      expect(scoped.confirmedDefaultRoot).toBeUndefined();
      expect(scoped.pendingOps).toHaveLength(1);
      expect(scoped.pendingOps?.[0]?.kind).toBe("set_custom_path");

      // Cold-start daemonConfig MUST NOT resurrect oldRootX tagged at rev 1!
      const cfg = daemonConfig(
        { ...env.config.get(), tenantId: "t1" },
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
      expect(cfg.default_assistant_workspace_root).toBeUndefined();
      expect(cfg.assistant_workspaces_config_revision).toBe(1);
    } finally {
      await env.cleanup();
    }
  });

  it("selects fresher R@r+2 summary on 409 rollback and downgrades staging-retained userAccess read_only grant G (Round 6 P1-06)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const rootX = path.join(env.homeDir, "P106RootX");
      const dirG = path.join(env.homeDir, "P106GrantG");
      const dirL = path.join(env.homeDir, "P106CustomL");
      const dirR = path.join(env.homeDir, "P106CustomR");
      await fs.mkdir(rootX, { recursive: true });
      await fs.mkdir(dirG, { recursive: true });
      await fs.mkdir(dirL, { recursive: true });
      await fs.mkdir(dirR, { recursive: true });

      const bus = new EventBus();
      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir, env.daemonStateDir],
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

      // Grant G is an auto-managed grant that the user also selected as
      // read_only (`userAccess: "read_only"`), solely referenced by mgmt-y.
      const autoG = await grants.ensureAuthorizedPath(dirG, {
        managedBy: "assistant_workspaces",
      });
      await grants.add(dirG, { access: "read_only" });
      const upgraded = grants
        .list()
        .find((g) => g.grantId === autoG.grant.grantId)!;
      expect(upgraded.access).toBe("read_write");
      expect(upgraded.managedBy).toBe("assistant_workspaces");
      expect(upgraded.userAccess).toBe("read_only");
      const userRo = upgraded;

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });
      // Prior offline queue has ONLY [set_default_root(X)] at rev 0; mgmt-y points at dirG.
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              defaultRoot: rootX,
              overrides: {
                "mgmt-y": { customPath: dirG, folderName: "Y" },
              },
              hasConfirmedBaseline: true,
              confirmedOverrides: {
                "mgmt-y": { customPath: dirG, folderName: "Y" },
              },
              baseRevision: 0,
              pendingSync: true,
              pendingOps: [{ kind: "set_default_root", path: rootX }],
              autoGrantRefs: {
                [userRo.grantId]: ["agent:mgmt-y"],
              },
            },
          },
        },
      });

      let daemonRev = 0;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (method, _url, body) => {
          if (method === "PUT") {
            const p = (body ?? {}) as {
              expected_revision?: number;
              set_default_root?: string;
              agent_id?: string;
            };
            if (p.set_default_root) {
              // X succeeds at rev 1; immediately afterward another writer sets Y=R at rev 2!
              daemonRev = 2;
              return {
                status: 200,
                body: {
                  scanned_at_ms: 1700000000001,
                  instance_id: instId,
                  config_revision: 1,
                  default_root: builtIn,
                  effective_default_root: rootX,
                  is_custom_default_root: true,
                  incomplete: false,
                  assistants: [
                    {
                      agent_id: "mgmt-y",
                      folder_name: "Y",
                      registered: true,
                      effective_path: dirG,
                      is_custom_override: true,
                      custom_path: dirG,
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
            // Y=L arrives with expected_revision: 1 -> 409 because Daemon is at rev 2 (Y=R)!
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "stale revision" },
              },
            };
          }
          // GET returns fresher R@rev 2!
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000002,
              instance_id: instId,
              config_revision: daemonRev,
              default_root: builtIn,
              effective_default_root: rootX,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-y",
                  folder_name: "Y",
                  registered: true,
                  effective_path: dirR,
                  is_custom_override: true,
                  custom_path: dirR,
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
        pickDirectory: async () => dirL,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const res = await bridge.pickAndSetAssistantOverride({
        agentId: "mgmt-y",
        displayName: "Y",
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("CONFIG_CONFLICT");

      // Rollback MUST select fresher R@2 (NOT stale X@1) and clear pendingSync!
      const scopedAfter = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(scopedAfter.pendingSync).toBeFalsy();
      expect(scopedAfter.baseRevision).toBe(2);
      expect(scopedAfter.overrides?.["mgmt-y"]?.customPath).toBe(dirR);

      // Grant G (moved into allRetainedOnPending during staging) MUST be downgraded
      // back to user-owned read_only, and newly created dirL grant MUST be revoked!
      const grantG = grants.list().find((g) => g.grantId === userRo.grantId);
      expect(grantG).toBeDefined();
      expect(grantG?.access).toBe("read_only");
      expect(grantG?.managedBy).toBeUndefined();
      expect(grants.list().some((g) => g.path.includes("P106CustomL"))).toBe(
        false,
      );
    } finally {
      await env.cleanup();
    }
  });

  it("prevents slow GET suspended in fs.realpath from overwriting newly staged offline pendingOps or newer GET (Round 6 P1-07)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const dirInitial = path.join(env.homeDir, "P107Initial");
      const dirNewOffline = path.join(env.homeDir, "P107NewOffline");
      const dirRev2 = path.join(env.homeDir, "P107Rev2");
      await fs.mkdir(dirInitial, { recursive: true });
      await fs.mkdir(dirNewOffline, { recursive: true });
      await fs.mkdir(dirRev2, { recursive: true });

      const bus = new EventBus();
      const grants = new WorkspaceGrantsModule({
        pickDirectory: async () => undefined,
        homeDir: env.homeDir,
        protectedPaths: [env.userDataDir, env.daemonStateDir],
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
      await grants.ensureAuthorizedPath(dirInitial);

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      let daemonOnline = true;
      let getRev = 1;
      let getRoot = dirInitial;
      // Suspend the first GET mid-grant-rebuild via resolveRealPath hook.
      let releaseFirstRealpath!: () => void;
      let firstRealpathHit!: () => void;
      const firstHitPromise = new Promise<void>((resolve) => {
        firstRealpathHit = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseFirstRealpath = resolve;
      });
      let suspendedOnce = false;

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (!daemonOnline) {
            throw new DaemonControlRequestError("daemon_offline", "offline");
          }
          if (method === "GET") {
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000000000 + getRev,
                instance_id: instId,
                config_revision: getRev,
                default_root: builtIn,
                effective_default_root: getRoot,
                is_custom_default_root: true,
                incomplete: false,
                assistants: [],
              },
            };
          }
          throw new DaemonControlRequestError("daemon_offline", "offline");
        },
        resolveRealPath: async (p) => {
          if (!suspendedOnce && p.includes("P107Initial")) {
            suspendedOnce = true;
            firstRealpathHit();
            await gatePromise;
          }
          return fs.realpath(p);
        },
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => dirNewOffline,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // 1. Start GET #1 (rev 1); it suspends inside resolveRealPath during #computeAutoGrantRefsFromSummary.
      const slowGet1 = bridge.getSummary();
      await firstHitPromise;

      // 2. While GET #1 is suspended, run GET #2 at rev 2 -> commits rev 2!
      getRev = 2;
      getRoot = dirRev2;
      const fastGet2 = await bridge.getSummary();
      expect(fastGet2.configRevision).toBe(2);

      // 3. Also complete an offline PUT staging pendingOps + pendingSync: true!
      daemonOnline = false;
      const offlinePut = await bridge.pickAndSetDefaultRoot();
      expect(offlinePut.ok).toBe(true);
      expect(offlinePut.syncState).toBe("pending_sync");

      // 4. Now release slow GET #1 -> it MUST NOT overwrite pendingOps, pendingSync, or rev 2!
      releaseFirstRealpath();
      await slowGet1;

      const scopedAfter = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(scopedAfter.pendingSync).toBe(true);
      expect(scopedAfter.pendingOps).toHaveLength(1);
      expect(scopedAfter.pendingOps?.[0]).toEqual({
        kind: "set_default_root",
        path: await fs.realpath(dirNewOffline),
      });
      expect(scopedAfter.baseRevision).toBe(2);
    } finally {
      await env.cleanup();
    }
  });

  it("flags unbaselined ensure_agent conflict against different registered folder on preflight and 2xx including linux case mismatch (Round 6 P1-08)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const customOther = path.join(env.homeDir, "P108OtherCustom");
      await fs.mkdir(customOther, { recursive: true });
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // 1. Unbaselined offline open queues ensure_agent(Analyst), while Daemon
      // already has mgmt-p108 registered as "Other" (with custom override):
      // preflight MUST flag CONFIG_CONFLICT and send 0 PUTs!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: { "mgmt-p108": { folderName: "Analyst" } },
              pendingSync: true,
              pendingOps: [
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-p108",
                  displayName: "Analyst",
                  allocatedFolderName: "Analyst",
                },
              ],
            },
          },
        },
      });
      let putCount = 0;
      const openCalls: string[] = [];
      const bridgePreflight = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (method === "PUT") putCount += 1;
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              instance_id: instId,
              config_revision: 3,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-p108",
                  folder_name: "Other",
                  registered: true,
                  effective_path: customOther,
                  is_custom_override: true,
                  custom_path: customOther,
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
        pickDirectory: async () => undefined,
        openPath: async (target) => {
          openCalls.push(target);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const preRes = await bridgePreflight.getSummary();
      expect(putCount).toBe(0);
      expect(preRes.hasPendingSync).toBe(true);
      expect(preRes.syncErrorCode).toBe("CONFIG_CONFLICT");
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).overrides?.["mgmt-p108"]?.folderName,
      ).toBe("Analyst");

      // Round 7 P1-08: Calling openFolder(assistant_current) while replay
      // reports CONFIG_CONFLICT MUST immediately return CONFIG_CONFLICT without
      // creating the stale "Analyst" directory, without calling openPath, and
      // while preserving the pending queue!
      const openConflict = await bridgePreflight.openFolder({
        target: "assistant_current",
        agentId: "mgmt-p108",
        displayName: "Analyst",
      });
      expect(openConflict.ok).toBe(false);
      expect(openConflict.code).toBe("CONFIG_CONFLICT");
      expect(openCalls).toEqual([]);
      const analystCreated = await fs
        .stat(path.join(builtIn, "Analyst"))
        .then(() => true)
        .catch(() => false);
      expect(analystCreated).toBe(false);
      const afterOpenScoped = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(afterOpenScoped.pendingOps).toHaveLength(1);
      expect(afterOpenScoped.overrides?.["mgmt-p108"]?.folderName).toBe(
        "Analyst",
      );

      // 2. Linux case-mismatch on 2xx: baselined ensure_agent expects "analyst",
      // Daemon returns 200 with registered "Analyst" -> MUST NOT silently dequeue!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: { "mgmt-linux": { folderName: "analyst" } },
              hasConfirmedBaseline: true,
              baseRevision: 0,
              pendingSync: true,
              pendingOps: [
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-linux",
                  displayName: "analyst",
                  allocatedFolderName: "analyst",
                },
              ],
            },
          },
        },
      });
      const bridgeLinux = new AssistantWorkspacesBridge({
        platform: "linux",
        requestDaemon: async () => ({
          status: 200,
          body: {
            scanned_at_ms: 1700000000001,
            instance_id: instId,
            config_revision: 1,
            default_root: builtIn,
            effective_default_root: builtIn,
            is_custom_default_root: false,
            incomplete: false,
            assistants: [
              {
                agent_id: "mgmt-linux",
                folder_name: "Analyst",
                registered: true,
                effective_path: path.join(builtIn, "Analyst"),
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
              },
            ],
          },
        }),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const linuxRes = await bridgeLinux.getSummary();
      expect(linuxRes.hasPendingSync).toBe(true);
      expect(linuxRes.syncErrorCode).toBe("CONFIG_CONFLICT");
      const scopedLinux = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(scopedLinux.pendingOps).toHaveLength(1);
      expect(scopedLinux.overrides?.["mgmt-linux"]?.folderName).toBe("analyst");
    } finally {
      await env.cleanup();
    }
  });

  it("keeps later-sorted agent B bound to Analyst-2 when reconciling colliding agent A whose 6 hashes are taken (Round 6 P1-09)", () => {
    const rootT = "/Users/alice/RootT";
    const overrides: Record<
      string,
      { readonly folderName?: string; readonly customPath?: string }
    > = {
      "agent-a": { folderName: "Analyst" },
      "agent-b": { folderName: "Analyst-2" },
      "agent-c": {
        folderName: "Gamma",
        customPath: path.posix.join(rootT, "Analyst"),
      },
    };
    const fullHash = createHash("sha256").update("agent-a").digest("hex");
    for (let hashLen = 6; hashLen <= 16; hashLen += 2) {
      overrides[`agent-h-${hashLen}`] = {
        folderName: `Blocker${hashLen}`,
        customPath: path.posix.join(
          rootT,
          `Analyst-${fullHash.slice(0, hashLen)}`,
        ),
      };
    }

    const reconciled = reconcileOfflineFolderCollisions(
      overrides,
      rootT,
      "darwin",
    );
    expect(reconciled["agent-b"]?.folderName).toBe("Analyst-2");
    expect(reconciled["agent-a"]?.folderName).toBe("Analyst-3");
  });

  it("does not advance past baseline-satisfied head op on 409 even when a later op matches at r+1 (Round 6 P2-01)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const rootX = path.join(env.homeDir, "P201RootX");
      const customL = path.join(env.homeDir, "P201CustomL");
      await fs.mkdir(rootX, { recursive: true });
      await fs.mkdir(customL, { recursive: true });

      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Baseline already has root = X at rev 0. Queue is [set_root(X), ensure(B=Beta), set_custom(Y, L)].
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              defaultRoot: rootX,
              overrides: {
                "mgmt-b": { folderName: "Beta" },
                "mgmt-y": { customPath: customL, folderName: "Y" },
              },
              hasConfirmedBaseline: true,
              confirmedDefaultRoot: rootX,
              baseRevision: 0,
              pendingSync: true,
              pendingOps: [
                { kind: "set_default_root", path: rootX },
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-b",
                  displayName: "Beta",
                  allocatedFolderName: "Beta",
                },
                {
                  kind: "set_custom_path",
                  agentId: "mgmt-y",
                  displayName: "Y",
                  allocatedFolderName: "Y",
                  path: customL,
                },
              ],
            },
          },
        },
      });

      let yPutCalled = false;
      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (method, _url, body) => {
          if (method === "PUT") {
            const p = (body ?? {}) as { agent_id?: string };
            if (p.agent_id === "mgmt-y") {
              yPutCalled = true;
            }
            return {
              status: 409,
              body: {
                ok: false,
                error: { code: "CONFIG_CONFLICT", message: "stale" },
              },
            };
          }
          // Another writer only registered B=Beta at rev 1; root is still X, Y hasn't drifted.
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000001,
              instance_id: instId,
              config_revision: 1,
              default_root: builtIn,
              effective_default_root: rootX,
              is_custom_default_root: true,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-b",
                  folder_name: "Beta",
                  registered: true,
                  effective_path: path.join(rootX, "Beta"),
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
                },
              ],
            },
          };
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const res = await bridge.getSummary();
      expect(yPutCalled).toBe(false);
      expect(res.hasPendingSync).toBe(true);
      expect(res.syncErrorCode).toBe("CONFIG_CONFLICT");
      const scoped = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(scoped.pendingOps).toHaveLength(1);
      expect(scoped.pendingOps?.[0]?.kind).toBe("set_custom_path");
      expect(scoped.baseRevision).toBe(0);
    } finally {
      await env.cleanup();
    }
  });

  it("propagates dedicated FOLDER_ALLOCATION_EXHAUSTED across PUT, GET, openFolder, migrate, and offline summary without opening colliding path (Round 6 P2-06)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const customTarget = path.join(env.homeDir, "P206CustomTarget");
      await fs.mkdir(customTarget, { recursive: true });
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      let putCalls = 0;
      let getCalls = 0;
      const openedPaths: string[] = [];

      // 1. Daemon returns 409 folder_allocation_exhausted on PUT, openFolder, and migrate.
      const bridgeExhaust = new AssistantWorkspacesBridge({
        requestDaemon: async (method, urlPath) => {
          if (method === "GET") {
            getCalls += 1;
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000000000,
                instance_id: instId,
                config_revision: 1,
                default_root: builtIn,
                effective_default_root: builtIn,
                is_custom_default_root: false,
                incomplete: false,
                assistants: [],
              },
            };
          }
          if (method === "PUT") {
            putCalls += 1;
            return {
              status: 409,
              body: {
                ok: false,
                error: {
                  code: "folder_allocation_exhausted",
                  message: "exhausted",
                },
              },
            };
          }
          if (method === "POST" && urlPath.endsWith("/migrate")) {
            return {
              status: 409,
              body: {
                ok: false,
                error: {
                  code: "folder_allocation_exhausted",
                  message: "exhausted",
                },
              },
            };
          }
          return { status: 500, body: {} };
        },
        config: env.config,
        pickDirectory: async () => customTarget,
        openPath: async (p) => {
          openedPaths.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Establish baseline rev 1.
      await bridgeExhaust.getSummary();
      const getBefore = getCalls;

      // openFolder hits 409 folder_allocation_exhausted: MUST NOT retry, MUST NOT fall back
      // into offline allocation, MUST NOT open any colliding folder, and returns dedicated code!
      const openRes = await bridgeExhaust.openFolder({
        target: "assistant_current",
        agentId: "mgmt-exhaust-open",
        displayName: "Assistant",
      });
      expect(openRes.ok).toBe(false);
      expect(openRes.code).toBe("FOLDER_ALLOCATION_EXHAUSTED");
      expect(putCalls).toBe(1);
      expect(getCalls).toBe(getBefore);
      expect(openedPaths).toHaveLength(0);

      // PUT via pickAndSetAssistantOverride maps to FOLDER_ALLOCATION_EXHAUSTED (NOT CONFIG_CONFLICT)!
      const pickRes = await bridgeExhaust.pickAndSetAssistantOverride({
        agentId: "mgmt-exhaust-pick",
        displayName: "Assistant",
      });
      expect(pickRes.ok).toBe(false);
      expect(pickRes.code).toBe("FOLDER_ALLOCATION_EXHAUSTED");

      // Migrate maps to FOLDER_ALLOCATION_EXHAUSTED!
      const migRes = await bridgeExhaust.migrateLegacyOutputs({
        agentId: "mgmt-exhaust-mig",
      });
      expect(migRes.ok).toBe(false);
      expect(migRes.code).toBe("FOLDER_ALLOCATION_EXHAUSTED");

      // 2. GET returning 409 folder_allocation_exhausted propagates syncErrorCode!
      const bridgeExhaustGet = new AssistantWorkspacesBridge({
        requestDaemon: async () => ({
          status: 409,
          body: {
            ok: false,
            error: {
              code: "folder_allocation_exhausted",
              message: "exhausted on summary",
            },
          },
        }),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const exhaustSummary = await bridgeExhaustGet.getSummary();
      expect(exhaustSummary.syncErrorCode).toBe("FOLDER_ALLOCATION_EXHAUSTED");

      // 3. Offline summary when candidates are exhausted marks colliding entry
      // as allocationUnavailable: true with empty effectivePath (never returns colliding path)!
      const exhaustedTarget = "mgmt-off-exhaust";
      const targetHash = createHash("sha256")
        .update(exhaustedTarget)
        .digest("hex");
      const exhaustedOverrides: Record<
        string,
        { readonly folderName?: string; readonly customPath?: string }
      > = {
        [exhaustedTarget]: { folderName: "Assistant" },
        "mgmt-blk-base": {
          folderName: "BlkBase",
          customPath: path.join(builtIn, "Assistant"),
        },
        "mgmt-blk-seq2": {
          folderName: "BlkSeq2",
          customPath: path.join(builtIn, "Assistant-2"),
        },
      };
      for (let hashLen = 6; hashLen <= 16; hashLen += 2) {
        exhaustedOverrides[`mgmt-blk-${hashLen}`] = {
          folderName: `BlkH${hashLen}`,
          customPath: path.join(
            builtIn,
            `Assistant-${targetHash.slice(0, hashLen)}`,
          ),
        };
      }
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: exhaustedOverrides,
            },
          },
        },
      });
      const bridgeOfflineExhaust = new AssistantWorkspacesBridge({
        maxFolderCollisionProbes: 2,
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const offSum = await bridgeOfflineExhaust.getSummary();
      expect(offSum.syncErrorCode).toBe("FOLDER_ALLOCATION_EXHAUSTED");
      const targetRow = offSum.assistants.find(
        (a) => a.agentId === exhaustedTarget,
      );
      expect(targetRow?.allocationUnavailable).toBe(true);
      expect(targetRow?.effectivePath).toBe("");
      expect(targetRow?.folderName).toBe("");
    } finally {
      await env.cleanup();
    }
  });

  it("does not inherit unowned top-level assistantWorkspaces config onto a scoped instance (Round 7 P1-02)", async () => {
    const env = await makeTempEnv();
    try {
      const homeB = path.join(env.root, "p102-home-b");
      const unownedRoot = path.join(env.homeDir, "LegacyUnownedRoot");
      const unownedCustom = path.join(env.homeDir, "LegacyUnownedCustom");
      await fs.mkdir(homeB, { recursive: true });
      await fs.mkdir(unownedRoot, { recursive: true });
      await fs.mkdir(unownedCustom, { recursive: true });

      const instB = computeAssistantWorkspacesInstanceId({
        activeHome: homeB,
        daemonStateDir: env.daemonStateDir,
      });

      // Top-level config with NO instanceId and NO scoped map (unowned legacy input).
      env.config.update({
        assistantWorkspaces: {
          defaultRoot: unownedRoot,
          overrides: {
            "mgmt-legacy": {
              customPath: unownedCustom,
              folderName: "Legacy",
            },
          },
        },
      });

      const resolvedB = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instB,
      );
      expect(resolvedB).toEqual({});

      const daemonCfgB = daemonConfig(
        env.config.get(),
        { computerId: "c-b", gatewayUrl: "wss://gw.example/v1", token: "tok" },
        {
          directory: path.dirname(env.daemonStateDir),
          assistantWorkspacesInstanceId: instB,
        },
      );
      expect(daemonCfgB.assistant_workspaces_instance_id).toBe(instB);
      expect(daemonCfgB.default_assistant_workspace_root).toBeUndefined();
      expect(daemonCfgB.assistant_workspace_overrides).toBeUndefined();
      expect(daemonCfgB.assistant_workspaces_mirror_placeholder).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it("commits verifiedSummary before revoking newly created auto-grant on first-op 409 (Round 7 P1-06)", async () => {
    const env = await makeTempEnv();
    try {
      const rootX = path.join(env.homeDir, "P106RootX");
      const pathY = path.join(env.homeDir, "P106SharedY");
      const pathZ = path.join(env.homeDir, "P106UnusedZ");
      const rootW = path.join(env.homeDir, "P106OtherW");
      for (const dir of [rootX, pathY, pathZ, rootW]) {
        await fs.mkdir(dir, { recursive: true });
      }
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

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

      const realRootX = await fs.realpath(rootX);
      const realPathY = await fs.realpath(pathY);
      const realPathZ = await fs.realpath(pathZ);
      const realRootW = await fs.realpath(rootW);

      // Case A: First-op 409 where another assistant in verifiedSummary already
      // references Y -> newly created auto-grant G for Y MUST be preserved!
      const grantXRes = await grants.ensureAuthorizedPath(realRootX, {
        managedBy: "assistant_workspaces",
      });
      const grantXId = grantXRes.grant.grantId;
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              defaultRoot: realRootX,
              hasConfirmedBaseline: true,
              confirmedDefaultRoot: realRootX,
              baseRevision: 1,
              autoGrantRefs: {
                [grantXId]: ["default_root"],
              },
            },
          },
        },
      });

      let pickedDir = realPathY;
      let liveRev = 2;
      let liveDefaultRoot = realRootX;
      let liveAssistants: Array<Record<string, unknown>> = [
        {
          agent_id: "mgmt-other",
          folder_name: "Other",
          registered: true,
          effective_path: realPathY,
          is_custom_override: true,
          custom_path: realPathY,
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
      ];

      const bridge = new AssistantWorkspacesBridge({
        requestDaemon: async (method, reqPath, body) => {
          if (method === "GET") {
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000000000,
                instance_id: instId,
                config_revision: liveRev,
                default_root: path.join(env.homeDir, "LingerX", "Assistants"),
                effective_default_root: liveDefaultRoot,
                is_custom_default_root: true,
                incomplete: false,
                assistants: liveAssistants,
              },
            };
          }
          if (
            method === "PUT" &&
            reqPath === "/v1/storage/assistant-workspaces/config"
          ) {
            const payload = body as { expected_revision?: number };
            if (payload.expected_revision !== liveRev) {
              return {
                status: 409,
                body: {
                  error: {
                    code: "CONFIG_CONFLICT",
                    message: "revision mismatch",
                  },
                },
              };
            }
          }
          return { status: 500, body: {} };
        },
        config: env.config,
        workspaceGrants: grants,
        pickDirectory: async () => pickedDir,
        openPath: async () => "",
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const resA = await bridge.pickAndSetDefaultRoot();
      expect(resA.ok).toBe(false);
      expect(resA.code).toBe("CONFIG_CONFLICT");
      // Auto-grant for pathY MUST still exist because mgmt-other uses pathY!
      const grantForY = grants
        .list()
        .find(
          (g) => g.path === realPathY && g.managedBy === "assistant_workspaces",
        );
      expect(grantForY).toBeDefined();
      const scopedAfterA = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(scopedAfterA.autoGrantRefs?.[grantForY!.grantId]).toContain(
        "agent:mgmt-other",
      );
      expect(scopedAfterA.baseRevision).toBe(2);

      // Case B: First-op 409 where NOBODY in verifiedSummary references Z ->
      // newly created auto-grant for Z MUST be revoked!
      pickedDir = realPathZ;
      liveRev = 3;
      liveDefaultRoot = realRootW;
      liveAssistants = [];
      const resB = await bridge.pickAndSetDefaultRoot();
      expect(resB.ok).toBe(false);
      expect(resB.code).toBe("CONFIG_CONFLICT");
      const grantForZ = grants
        .list()
        .find(
          (g) => g.path === realPathZ && g.managedBy === "assistant_workspaces",
        );
      expect(grantForZ).toBeUndefined();
      // Grant for Y is also no longer referenced in rev 3, so it was cleanly reclaimed too!
      const grantForYAfterB = grants
        .list()
        .find(
          (g) => g.path === realPathY && g.managedBy === "assistant_workspaces",
        );
      expect(grantForYAfterB).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });

  it("handles persisted registered-only folderName collision exhaustion without throwing across resolveScoped, getSummary, openFolder, and daemonConfig (Round 7 P2-06)", async () => {
    const env = await makeTempEnv();
    try {
      const confirmedRoot = path.join(env.homeDir, "P206ConfirmedRoot");
      await fs.mkdir(confirmedRoot, { recursive: true });
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Pure registered folderNames ONLY (ZERO customPath entries!) saturating
      // all 6 hash candidates + full default 1024 sequential probes (-2..-1024).
      const exhaustedTarget = "mgmt-z-exhausted";
      const targetHash = createHash("sha256")
        .update(exhaustedTarget)
        .digest("hex");
      const pureRegisteredOverrides: Record<
        string,
        { readonly folderName?: string }
      > = {
        "mgmt-a-winner": { folderName: "Analyst" },
        [exhaustedTarget]: { folderName: "Analyst" },
      };
      for (let hashLen = 6; hashLen <= 16; hashLen += 2) {
        pureRegisteredOverrides[`mgmt-h-${hashLen}`] = {
          folderName: `Analyst-${targetHash.slice(0, hashLen)}`,
        };
      }
      for (let seq = 2; seq <= 1024; seq += 1) {
        pureRegisteredOverrides[`mgmt-s-${String(seq).padStart(4, "0")}`] = {
          folderName: `Analyst-${seq}`,
        };
      }

      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: pureRegisteredOverrides,
              hasConfirmedBaseline: true,
              confirmedDefaultRoot: confirmedRoot,
              confirmedOverrides: {
                "mgmt-a-winner": { folderName: "Analyst" },
              },
              baseRevision: 4,
            },
          },
        },
      });

      // 1. resolveScopedAssistantWorkspacesConfig MUST NOT throw!
      expect(() =>
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ),
      ).not.toThrow();

      // 2. Cold-start daemonConfig MUST NOT throw and MUST retain confirmed baseline!
      const coldCfg = daemonConfig(
        env.config.get(),
        { computerId: "c-1", gatewayUrl: "wss://gw.example/v1", token: "tok" },
        {
          directory: path.dirname(env.daemonStateDir),
          assistantWorkspacesInstanceId: instId,
        },
      );
      expect(coldCfg.default_assistant_workspace_root).toBe(confirmedRoot);
      expect(coldCfg.assistant_workspaces_config_revision).toBe(4);
      expect(coldCfg.assistant_workspace_overrides).toEqual({
        "mgmt-a-winner": { folder_name: "Analyst" },
      });

      // 3. Offline getSummary() and openFolder() MUST NOT throw and MUST surface
      // FOLDER_ALLOCATION_EXHAUSTED + allocationUnavailable cleanly!
      const openCalls: string[] = [];
      const bridge = new AssistantWorkspacesBridge({
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCalls.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const summary = await bridge.getSummary();
      expect(summary.syncErrorCode).toBe("FOLDER_ALLOCATION_EXHAUSTED");
      const exhaustedRow = summary.assistants.find(
        (item) => item.agentId === exhaustedTarget,
      );
      expect(exhaustedRow?.allocationUnavailable).toBe(true);
      expect(exhaustedRow?.effectivePath).toBe("");
      expect(exhaustedRow?.folderName).toBe("");

      const openRes = await bridge.openFolder({
        target: "assistant_current",
        agentId: exhaustedTarget,
        displayName: "Analyst",
      });
      expect(openRes.ok).toBe(false);
      expect(openRes.code).toBe("FOLDER_ALLOCATION_EXHAUSTED");
      expect(openCalls).toEqual([]);
    } finally {
      await env.cleanup();
    }
  });

  it("blocks openFolder(assistant_current) with CONFIG_CONFLICT when direct 409 refresh disconnects or after queued conflict disconnects, while keeping normal offline open working (Round 8 R8-2)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Case A: Direct open (no pendingOps) receives 409 CONFIG_CONFLICT on
      // first tryEnsure, then refreshing summary disconnects (ECONNREFUSED).
      // MUST return CONFIG_CONFLICT, NOT create OldDirect, NOT call openPath,
      // stay blocked on a subsequent offline retry, and recover once online!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: { "mgmt-r8-direct": { folderName: "OldDirect" } },
              hasConfirmedBaseline: true,
              baseRevision: 1,
            },
          },
        },
      });
      let directPhase: "conflict_then_drop" | "still_down" | "recovered" =
        "conflict_then_drop";
      const directOpenCalls: string[] = [];
      const newServerDir = path.join(builtIn, "ServerRenamed");
      const bridgeDirect = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (directPhase === "conflict_then_drop") {
            if (method === "PUT") {
              return {
                status: 409,
                body: {
                  error: {
                    code: "CONFIG_CONFLICT",
                    message: "revision mismatch",
                  },
                },
              };
            }
            // Refresh GET immediately disconnects!
            throw new DaemonControlRequestError(
              "daemon_offline",
              "connect ECONNREFUSED",
            );
          }
          if (directPhase === "still_down") {
            throw new DaemonControlRequestError(
              "daemon_offline",
              "connect ECONNREFUSED",
            );
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              instance_id: instId,
              config_revision: 2,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-r8-direct",
                  folder_name: "ServerRenamed",
                  registered: true,
                  effective_path: newServerDir,
                  is_custom_override: false,
                  exists: false,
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
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          directOpenCalls.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const directRes1 = await bridgeDirect.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r8-direct",
        displayName: "OldDirect",
      });
      expect(directRes1.ok).toBe(false);
      expect(directRes1.code).toBe("CONFIG_CONFLICT");
      expect(directOpenCalls).toEqual([]);
      expect(
        await fs
          .stat(path.join(builtIn, "OldDirect"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);

      // Still disconnected on second click -> STILL blocked with CONFIG_CONFLICT!
      directPhase = "still_down";
      const directRes2 = await bridgeDirect.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r8-direct",
        displayName: "OldDirect",
      });
      expect(directRes2.ok).toBe(false);
      expect(directRes2.code).toBe("CONFIG_CONFLICT");
      expect(directOpenCalls).toEqual([]);
      expect(
        await fs
          .stat(path.join(builtIn, "OldDirect"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);

      // Daemon reconnects -> authoritative sync clears conflict and opens ServerRenamed!
      directPhase = "recovered";
      const directRes3 = await bridgeDirect.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r8-direct",
        displayName: "OldDirect",
      });
      expect(directRes3.ok).toBe(true);
      expect(path.basename(directRes3.path!)).toBe("ServerRenamed");
      expect(directOpenCalls).toEqual([directRes3.path!]);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).hasConfirmedConflict,
      ).toBeUndefined();

      // Case B: Queued ensure_agent(Analyst) vs server registered "Other":
      // 1) First getSummary() online confirms CONFIG_CONFLICT & preserves queue.
      // 2) Daemon disconnects (ECONNREFUSED).
      // 3) openFolder("assistant_current") MUST STILL return CONFIG_CONFLICT,
      //    NOT create Analyst, NOT call openPath, and preserve queue intact!
      const customOther = path.join(env.homeDir, "R8OtherCustom");
      await fs.mkdir(customOther, { recursive: true });
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: { "mgmt-r8-queued": { folderName: "Analyst" } },
              pendingSync: true,
              pendingOps: [
                {
                  kind: "ensure_agent",
                  agentId: "mgmt-r8-queued",
                  displayName: "Analyst",
                  allocatedFolderName: "Analyst",
                },
              ],
            },
          },
        },
      });
      let queuedOnline = true;
      const queuedOpenCalls: string[] = [];
      const bridgeQueued = new AssistantWorkspacesBridge({
        requestDaemon: async () => {
          if (!queuedOnline) {
            throw new DaemonControlRequestError(
              "daemon_offline",
              "connect ECONNREFUSED",
            );
          }
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              instance_id: instId,
              config_revision: 3,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-r8-queued",
                  folder_name: "Other",
                  registered: true,
                  effective_path: customOther,
                  is_custom_override: true,
                  custom_path: customOther,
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
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          queuedOpenCalls.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const conflictSum = await bridgeQueued.getSummary();
      expect(conflictSum.syncErrorCode).toBe("CONFIG_CONFLICT");
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).hasConfirmedConflict,
      ).toBe(true);

      // Disconnect Daemon now!
      queuedOnline = false;
      const queuedOpenAfterDisconnect = await bridgeQueued.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r8-queued",
        displayName: "Analyst",
      });
      expect(queuedOpenAfterDisconnect.ok).toBe(false);
      expect(queuedOpenAfterDisconnect.code).toBe("CONFIG_CONFLICT");
      expect(queuedOpenCalls).toEqual([]);
      expect(
        await fs
          .stat(path.join(builtIn, "Analyst"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      const afterDisconnectScoped = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(afterDisconnectScoped.hasConfirmedConflict).toBe(true);
      expect(afterDisconnectScoped.pendingOps).toHaveLength(1);
      expect(
        afterDisconnectScoped.overrides?.["mgmt-r8-queued"]?.folderName,
      ).toBe("Analyst");

      // Case C: Normal offline open with NO prior confirmed conflict still works!
      env.config.update({
        assistantWorkspaces: {
          scoped: {},
        },
      });
      const normalOpenCalls: string[] = [];
      const bridgeNormalOffline = new AssistantWorkspacesBridge({
        requestDaemon: async () => {
          throw new DaemonControlRequestError(
            "daemon_offline",
            "connect ECONNREFUSED",
          );
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          normalOpenCalls.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const normalRes = await bridgeNormalOffline.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r8-normal",
        displayName: "Friendly",
      });
      expect(normalRes.ok).toBe(true);
      expect(path.basename(normalRes.path!)).toBe("Friendly");
      expect(normalOpenCalls).toEqual([normalRes.path!]);
    } finally {
      await env.cleanup();
    }
  });

  it("persists hasConfirmedConflict across bridge restart after second 409 retry or ECONNRESET refresh and blocks subsequent offline open (Round 9 R9-2)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Case A: 409 -> GET 200 (unregistered at rev 2) -> retry PUT 409 ->
      // rebuild bridge instance -> Daemon offline -> openFolder MUST see
      // persisted hasConfirmedConflict === true, return CONFIG_CONFLICT,
      // create 0 directories, call openPath 0 times -> recover once online!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: { "mgmt-r9-a": { folderName: "StaleA" } },
              hasConfirmedBaseline: true,
              baseRevision: 1,
            },
          },
        },
      });
      let putAttemptsA = 0;
      const openCallsA: string[] = [];
      const bridgeA1 = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (method === "PUT") {
            putAttemptsA += 1;
            return {
              status: 409,
              body: {
                error: {
                  code: "CONFIG_CONFLICT",
                  message: `revision conflict #${putAttemptsA}`,
                },
              },
            };
          }
          // GET 200 at rev 2 where mgmt-r9-a is not yet registered.
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000000,
              instance_id: instId,
              config_revision: 2,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [],
            },
          };
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCallsA.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const resA1 = await bridgeA1.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r9-a",
        displayName: "StaleA",
      });
      expect(putAttemptsA).toBe(2);
      expect(resA1.ok).toBe(false);
      expect(resA1.code).toBe("CONFIG_CONFLICT");
      expect(openCallsA).toEqual([]);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).hasConfirmedConflict,
      ).toBe(true);

      // Rebuild brand-new bridge for the same instance while Daemon is offline!
      const bridgeA2Offline = new AssistantWorkspacesBridge({
        requestDaemon: async () => {
          throw new DaemonControlRequestError(
            "daemon_offline",
            "connect ECONNREFUSED",
          );
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCallsA.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const resA2 = await bridgeA2Offline.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r9-a",
        displayName: "StaleA",
      });
      expect(resA2.ok).toBe(false);
      expect(resA2.code).toBe("CONFIG_CONFLICT");
      expect(openCallsA).toEqual([]);
      expect(
        await fs
          .stat(path.join(builtIn, "StaleA"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);

      // Authoritative online sync clears hasConfirmedConflict and opens real folder!
      const serverADir = path.join(builtIn, "AuthoritativeA");
      const bridgeA3Online = new AssistantWorkspacesBridge({
        requestDaemon: async () => ({
          status: 200,
          body: {
            scanned_at_ms: 1700000000001,
            instance_id: instId,
            config_revision: 3,
            default_root: builtIn,
            effective_default_root: builtIn,
            is_custom_default_root: false,
            incomplete: false,
            assistants: [
              {
                agent_id: "mgmt-r9-a",
                folder_name: "AuthoritativeA",
                registered: true,
                effective_path: serverADir,
                is_custom_override: false,
                exists: false,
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
        }),
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCallsA.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const resA3 = await bridgeA3Online.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r9-a",
        displayName: "StaleA",
      });
      expect(resA3.ok).toBe(true);
      expect(path.basename(resA3.path!)).toBe("AuthoritativeA");
      expect(openCallsA).toEqual([resA3.path!]);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).hasConfirmedConflict,
      ).toBeUndefined();

      // Case B: 409 -> refresh GET hits ECONNRESET (connection_reset ->
      // OUTCOME_UNKNOWN with daemonStatus "online"): MUST NOT blindly retry
      // with stale local revision, MUST persist hasConfirmedConflict === true,
      // and rebuilt bridge while disconnected MUST return CONFIG_CONFLICT!
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              overrides: { "mgmt-r9-b": { folderName: "StaleB" } },
              hasConfirmedBaseline: true,
              baseRevision: 1,
            },
          },
        },
      });
      let putAttemptsB = 0;
      const openCallsB: string[] = [];
      const bridgeB1 = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (method === "PUT") {
            putAttemptsB += 1;
            return {
              status: 409,
              body: {
                error: {
                  code: "CONFIG_CONFLICT",
                  message: "revision conflict",
                },
              },
            };
          }
          throw new DaemonControlRequestError(
            "connection_reset",
            "read ECONNRESET",
          );
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCallsB.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const resB1 = await bridgeB1.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r9-b",
        displayName: "StaleB",
      });
      // Must NOT retry PUT using local fallback summary after ECONNRESET!
      expect(putAttemptsB).toBe(1);
      expect(resB1.ok).toBe(false);
      expect(resB1.code).toBe("CONFIG_CONFLICT");
      expect(openCallsB).toEqual([]);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).hasConfirmedConflict,
      ).toBe(true);

      const bridgeB2Offline = new AssistantWorkspacesBridge({
        requestDaemon: async () => {
          throw new DaemonControlRequestError(
            "daemon_offline",
            "connect ECONNREFUSED",
          );
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCallsB.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });
      const resB2 = await bridgeB2Offline.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r9-b",
        displayName: "StaleB",
      });
      expect(resB2.ok).toBe(false);
      expect(resB2.code).toBe("CONFIG_CONFLICT");
      expect(openCallsB).toEqual([]);
      expect(
        await fs
          .stat(path.join(builtIn, "StaleB"))
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
    } finally {
      await env.cleanup();
    }
  });

  it("persists hasConfirmedConflict immediately on first 409 even when refresh returns INSTANCE_MISMATCH or FOLDER_ALLOCATION_EXHAUSTED, and rejects regressed lower-revision refresh without reusing stale cache (Round 10 R10-1)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      // Case A: First 409 -> refresh GET returns INSTANCE_MISMATCH (and then
      // FOLDER_ALLOCATION_EXHAUSTED) -> rebuild bridge + disconnect ->
      // openFolder MUST return CONFIG_CONFLICT, NOT create/open OldCustom,
      // and recover only after an authoritative online sync!
      for (const refreshErr of [
        {
          status: 409,
          code: "INSTANCE_MISMATCH",
          expectedCode: "INSTANCE_MISMATCH",
        },
        {
          status: 409,
          code: "folder_allocation_exhausted",
          expectedCode: "FOLDER_ALLOCATION_EXHAUSTED",
        },
      ] as const) {
        const oldCustom = path.join(
          env.homeDir,
          `R10OldCustom_${refreshErr.expectedCode}`,
        );
        env.config.update({
          assistantWorkspaces: {
            scoped: {
              [instId]: {
                overrides: {
                  "mgmt-r10-a": {
                    folderName: "OldA",
                    customPath: oldCustom,
                  },
                },
                hasConfirmedBaseline: true,
                baseRevision: 1,
              },
            },
          },
        });
        const openCallsA: string[] = [];
        const bridgeA1 = new AssistantWorkspacesBridge({
          requestDaemon: async (method) => {
            if (method === "PUT") {
              return {
                status: 409,
                body: {
                  error: {
                    code: "CONFIG_CONFLICT",
                    message: "revision conflict",
                  },
                },
              };
            }
            return {
              status: refreshErr.status,
              body: {
                error: {
                  code: refreshErr.code,
                  message: `refresh ${refreshErr.code}`,
                },
              },
            };
          },
          config: env.config,
          pickDirectory: async () => undefined,
          openPath: async (p) => {
            openCallsA.push(p);
            return "";
          },
          userDataDir: env.userDataDir,
          homeDir: env.homeDir,
          lingerHomeDir: env.lingerHomeDir,
          resolveDaemonStateDir: () => env.daemonStateDir,
        });

        const firstRes = await bridgeA1.openFolder({
          target: "assistant_current",
          agentId: "mgmt-r10-a",
          displayName: "OldA",
        });
        expect(firstRes.ok).toBe(false);
        expect(firstRes.code).toBe(refreshErr.expectedCode);
        expect(openCallsA).toEqual([]);
        expect(
          resolveScopedAssistantWorkspacesConfig(
            env.config.get().assistantWorkspaces,
            instId,
          ).hasConfirmedConflict,
        ).toBe(true);

        // Rebuild bridge + disconnect: MUST return CONFIG_CONFLICT, 0 mkdir, 0 openPath!
        const bridgeA2Offline = new AssistantWorkspacesBridge({
          requestDaemon: async () => {
            throw new DaemonControlRequestError(
              "daemon_offline",
              "connect ECONNREFUSED",
            );
          },
          config: env.config,
          pickDirectory: async () => undefined,
          openPath: async (p) => {
            openCallsA.push(p);
            return "";
          },
          userDataDir: env.userDataDir,
          homeDir: env.homeDir,
          lingerHomeDir: env.lingerHomeDir,
          resolveDaemonStateDir: () => env.daemonStateDir,
        });
        const offlineRes = await bridgeA2Offline.openFolder({
          target: "assistant_current",
          agentId: "mgmt-r10-a",
          displayName: "OldA",
        });
        expect(offlineRes.ok).toBe(false);
        expect(offlineRes.code).toBe("CONFIG_CONFLICT");
        expect(openCallsA).toEqual([]);
        expect(
          await fs
            .stat(oldCustom)
            .then(() => true)
            .catch(() => false),
        ).toBe(false);

        // Authoritative online sync clears conflict & opens fresh path!
        const newAuthoritative = path.join(
          builtIn,
          `Auth_${refreshErr.expectedCode}`,
        );
        const bridgeA3Online = new AssistantWorkspacesBridge({
          requestDaemon: async () => ({
            status: 200,
            body: {
              scanned_at_ms: 1700000000010,
              instance_id: instId,
              config_revision: 2,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-r10-a",
                  folder_name: `Auth_${refreshErr.expectedCode}`,
                  registered: true,
                  effective_path: newAuthoritative,
                  is_custom_override: false,
                  exists: false,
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
          }),
          config: env.config,
          pickDirectory: async () => undefined,
          openPath: async (p) => {
            openCallsA.push(p);
            return "";
          },
          userDataDir: env.userDataDir,
          homeDir: env.homeDir,
          lingerHomeDir: env.lingerHomeDir,
          resolveDaemonStateDir: () => env.daemonStateDir,
        });
        const recoveredRes = await bridgeA3Online.openFolder({
          target: "assistant_current",
          agentId: "mgmt-r10-a",
          displayName: "OldA",
        });
        expect(recoveredRes.ok).toBe(true);
        expect(path.basename(recoveredRes.path!)).toBe(
          `Auth_${refreshErr.expectedCode}`,
        );
        expect(openCallsA).toEqual([recoveredRes.path!]);
        expect(
          resolveScopedAssistantWorkspacesConfig(
            env.config.get().assistantWorkspaces,
            instId,
          ).hasConfirmedConflict,
        ).toBeUndefined();
      }

      // Case B: Bridge already cached rev 4 with registered path OldPath ->
      // first PUT at rev 4 gets 409 -> refresh GET returns same-instance
      // LOWER revision 3 with NewPath (rejected by rev guard!) -> MUST NOT
      // treat cached rev 4 summary as accepted, MUST NOT open OldPath, MUST NOT
      // retry PUT with rev 4, MUST persist hasConfirmedConflict === true, and
      // recovers once authoritative rev 5 summary is accepted!
      env.config.update({ assistantWorkspaces: { scoped: {} } });
      const oldPathB = path.join(builtIn, "CachedOldB");
      const newPathRegressed = path.join(builtIn, "RegressedNewB");
      const authPathRev5 = path.join(builtIn, "AuthoritativeRev5B");
      let phaseB: "warm_rev4" | "conflict_then_rev3" | "authoritative_rev5" =
        "warm_rev4";
      let putCountB = 0;
      const openCallsB: string[] = [];
      const bridgeB = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (phaseB === "warm_rev4") {
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000000100,
                instance_id: instId,
                config_revision: 4,
                default_root: builtIn,
                effective_default_root: builtIn,
                is_custom_default_root: false,
                incomplete: false,
                assistants: [
                  {
                    agent_id: "mgmt-r10-b",
                    folder_name: "CachedOldB",
                    registered: true,
                    effective_path: oldPathB,
                    is_custom_override: false,
                    exists: false,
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
          if (phaseB === "conflict_then_rev3") {
            if (method === "PUT") {
              putCountB += 1;
              return {
                status: 409,
                body: {
                  error: {
                    code: "CONFIG_CONFLICT",
                    message: "expected 4, got 3",
                  },
                },
              };
            }
            // Refresh GET returns same-instance LOWER revision 3!
            return {
              status: 200,
              body: {
                scanned_at_ms: 1700000000101,
                instance_id: instId,
                config_revision: 3,
                default_root: builtIn,
                effective_default_root: builtIn,
                is_custom_default_root: false,
                incomplete: false,
                assistants: [
                  {
                    agent_id: "mgmt-r10-b",
                    folder_name: "RegressedNewB",
                    registered: true,
                    effective_path: newPathRegressed,
                    is_custom_override: false,
                    exists: false,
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
          // Authoritative rev 5 summary!
          return {
            status: 200,
            body: {
              scanned_at_ms: 1700000000102,
              instance_id: instId,
              config_revision: 5,
              default_root: builtIn,
              effective_default_root: builtIn,
              is_custom_default_root: false,
              incomplete: false,
              assistants: [
                {
                  agent_id: "mgmt-r10-b",
                  folder_name: "AuthoritativeRev5B",
                  registered: true,
                  effective_path: authPathRev5,
                  is_custom_override: false,
                  exists: false,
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
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCallsB.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      const warmSum = await bridgeB.getSummary();
      expect(warmSum.configRevision).toBe(4);

      phaseB = "conflict_then_rev3";
      const regressedRes = await bridgeB.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r10-b",
        displayName: "CachedOldB",
      });
      expect(regressedRes.ok).toBe(false);
      expect(regressedRes.code).toBe("CONFIG_CONFLICT");
      expect(putCountB).toBe(1);
      expect(openCallsB).toEqual([]);
      expect(
        await fs
          .stat(oldPathB)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).hasConfirmedConflict,
      ).toBe(true);

      // Authoritative rev 5 clears conflict and opens AuthoritativeRev5B!
      phaseB = "authoritative_rev5";
      const recoveredB = await bridgeB.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r10-b",
        displayName: "CachedOldB",
      });
      expect(recoveredB.ok).toBe(true);
      expect(path.basename(recoveredB.path!)).toBe("AuthoritativeRev5B");
      expect(openCallsB).toEqual([recoveredB.path!]);
      expect(
        resolveScopedAssistantWorkspacesConfig(
          env.config.get().assistantWorkspaces,
          instId,
        ).hasConfirmedConflict,
      ).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });

  it("enforces persisted baseRevision floor on unprimed rebuilt bridge across 409 refresh, preflight, and public getSummary, and requires HTTP 200 with confirmed write for acceptedFresh (Round 11 R11-1)", async () => {
    const env = await makeTempEnv();
    try {
      const builtIn = path.join(env.homeDir, "LingerX", "Assistants");
      const instId = computeAssistantWorkspacesInstanceId({
        activeHome: env.lingerHomeDir,
        daemonStateDir: env.daemonStateDir,
      });

      const makeBody = (
        rev: number,
        assistants: Array<{
          readonly agent_id: string;
          readonly folder_name: string;
          readonly effective_path: string;
          readonly is_custom_override?: boolean;
          readonly custom_path?: string;
        }>,
      ) => ({
        scanned_at_ms: 1700000001000 + rev,
        instance_id: instId,
        config_revision: rev,
        default_root: builtIn,
        effective_default_root: builtIn,
        is_custom_default_root: false,
        incomplete: false,
        assistants: assistants.map((a) => ({
          agent_id: a.agent_id,
          folder_name: a.folder_name,
          registered: true,
          effective_path: a.effective_path,
          is_custom_override: a.is_custom_override ?? false,
          ...(a.custom_path ? { custom_path: a.custom_path } : {}),
          exists: false,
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
        })),
      });

      // Case 1: Persisted confirmed baseline rev 4 on disk (no pendingOps),
      // brand-new UNPRIMED bridge (never called getSummary before openFolder).
      // First PUT sends expected_revision=4 -> 409 -> refresh GET returns
      // regressed rev 3 -> must reject, preserve baseRevision=4 & conflict,
      // expose CONFIG_CONFLICT via public getSummary(), reject non-200 (202),
      // and recover only on HTTP 200 rev 5.
      const cachedOldPathA = path.join(env.homeDir, "R12CachedOldA");
      const regressedPathA = path.join(builtIn, "RegressedRev3A");
      const authPathRev5A = path.join(builtIn, "AuthoritativeRev5A");
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              hasConfirmedBaseline: true,
              baseRevision: 4,
              overrides: {
                "mgmt-r11-a": {
                  customPath: cachedOldPathA,
                  folderName: "R12CachedOldA",
                },
              },
            },
          },
        },
      });

      let phase1:
        | "rev3"
        | "non200_202"
        | "http_500"
        | "instance_mismatch"
        | "rev5" = "rev3";
      let putCount1 = 0;
      const putExpectedRevs1: Array<number | undefined> = [];
      const openCalls1: string[] = [];

      const unprimedBridge1 = new AssistantWorkspacesBridge({
        requestDaemon: async (method, _url, body) => {
          if (method === "PUT") {
            putCount1 += 1;
            const payload = body as { expected_revision?: number } | undefined;
            putExpectedRevs1.push(payload?.expected_revision);
            return {
              status: 409,
              body: {
                error: {
                  code: "CONFIG_CONFLICT",
                  message: "revision mismatch",
                },
              },
            };
          }
          if (phase1 === "rev3") {
            return {
              status: 200,
              body: makeBody(3, [
                {
                  agent_id: "mgmt-r11-a",
                  folder_name: "RegressedRev3A",
                  effective_path: regressedPathA,
                },
              ]),
            };
          }
          if (phase1 === "non200_202") {
            return {
              status: 202,
              body: makeBody(5, [
                {
                  agent_id: "mgmt-r11-a",
                  folder_name: "AuthoritativeRev5A",
                  effective_path: authPathRev5A,
                },
              ]),
            };
          }
          if (phase1 === "http_500") {
            return {
              status: 500,
              body: {
                error: {
                  code: "assistant_workspaces_summary_failed",
                  message: "summary failed",
                },
              },
            };
          }
          if (phase1 === "instance_mismatch") {
            return {
              status: 409,
              body: {
                error: {
                  code: "INSTANCE_MISMATCH",
                  message: "instance mismatch",
                },
              },
            };
          }
          return {
            status: 200,
            body: makeBody(5, [
              {
                agent_id: "mgmt-r11-a",
                folder_name: "AuthoritativeRev5A",
                effective_path: authPathRev5A,
              },
            ]),
          };
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCalls1.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
      });

      // Do NOT warm up unprimedBridge1 with getSummary(); call openFolder directly!
      const openRev3Res = await unprimedBridge1.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r11-a",
        displayName: "Alpha",
      });
      expect(openRev3Res.ok).toBe(false);
      expect(openRev3Res.code).toBe("CONFIG_CONFLICT");
      expect(putCount1).toBe(1);
      expect(putExpectedRevs1).toEqual([4]);
      expect(openCalls1).toEqual([]);
      expect(
        await fs
          .stat(regressedPathA)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      const savedAfterRev3 = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedAfterRev3.hasConfirmedBaseline).toBe(true);
      expect(savedAfterRev3.baseRevision).toBe(4);
      expect(savedAfterRev3.hasConfirmedConflict).toBe(true);

      // Public getSummary() while Daemon still returns rev 3 MUST surface
      // CONFIG_CONFLICT and NEVER return a seemingly healthy summary.
      const publicSummaryRev3 = await unprimedBridge1.getSummary();
      expect(publicSummaryRev3.syncErrorCode).toBe("CONFIG_CONFLICT");
      const savedAfterPublicRev3 = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedAfterPublicRev3.baseRevision).toBe(4);
      expect(savedAfterPublicRev3.hasConfirmedConflict).toBe(true);

      // Non-200 2xx (HTTP 202) with rev 5 MUST NOT be accepted as fresh, and
      // public getSummary() MUST keep CONFIG_CONFLICT priority (Round 12 R12-1).
      phase1 = "non200_202";
      const publicSummary202 = await unprimedBridge1.getSummary();
      expect(publicSummary202.syncErrorCode).toBe("CONFIG_CONFLICT");
      const open202Res = await unprimedBridge1.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r11-a",
        displayName: "Alpha",
      });
      expect(open202Res.ok).toBe(false);
      expect(open202Res.code).toBe("CONFIG_CONFLICT");
      expect(putCount1).toBe(1);
      expect(openCalls1).toEqual([]);
      const savedAfter202 = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedAfter202.baseRevision).toBe(4);
      expect(savedAfter202.hasConfirmedConflict).toBe(true);

      // Generic HTTP 500 (assistant_workspaces_summary_failed) with cached
      // non-empty path MUST keep CONFIG_CONFLICT priority on public getSummary()
      // instead of downgrading to FAILED (Round 12 R12-1).
      phase1 = "http_500";
      const publicSummary500 = await unprimedBridge1.getSummary();
      expect(publicSummary500.syncErrorCode).toBe("CONFIG_CONFLICT");
      expect(
        publicSummary500.assistants.find((a) => a.agentId === "mgmt-r11-a")
          ?.effectivePath,
      ).toBe(cachedOldPathA);
      const savedAfter500 = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedAfter500.baseRevision).toBe(4);
      expect(savedAfter500.hasConfirmedConflict).toBe(true);

      // More specific blocking codes (e.g., INSTANCE_MISMATCH) keep priority!
      phase1 = "instance_mismatch";
      const publicSummaryMismatch = await unprimedBridge1.getSummary();
      expect(publicSummaryMismatch.syncErrorCode).toBe("INSTANCE_MISMATCH");
      const savedAfterMismatch = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedAfterMismatch.baseRevision).toBe(4);
      expect(savedAfterMismatch.hasConfirmedConflict).toBe(true);

      // HTTP 200 rev 5 recovers cleanly, clears conflict, and opens rev 5 path.
      phase1 = "rev5";
      const recovered1 = await unprimedBridge1.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r11-a",
        displayName: "Alpha",
      });
      expect(recovered1.ok).toBe(true);
      expect(path.basename(recovered1.path!)).toBe("AuthoritativeRev5A");
      expect(openCalls1).toEqual([recovered1.path!]);
      const savedAfterRev5 = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedAfterRev5.baseRevision).toBe(5);
      expect(savedAfterRev5.hasConfirmedConflict).toBeUndefined();

      // Case 2: Persisted confirmed baseline rev 4 + hasConfirmedConflict: true
      // on disk -> brand-new UNPRIMED bridge -> openFolder enters preflight GET
      // -> Daemon returns regressed rev 3 (rejected with 0 PUT/mkdir/openPath)
      // -> Daemon returns rev 5 whose ConfigStore write fails (rejected, disk
      // keeps rev 4 & conflict) -> clean HTTP 200 rev 5 recovers!
      const regressedPathB = path.join(builtIn, "RegressedRev3B");
      const authPathRev5B = path.join(builtIn, "AuthoritativeRev5B");
      env.config.update({
        assistantWorkspaces: {
          scoped: {
            [instId]: {
              hasConfirmedBaseline: true,
              baseRevision: 4,
              hasConfirmedConflict: true,
            },
          },
        },
      });

      let phase2: "rev3" | "write_fail_rev5" | "rev5" = "rev3";
      let putCount2 = 0;
      const openCalls2: string[] = [];

      const unprimedBridge2 = new AssistantWorkspacesBridge({
        requestDaemon: async (method) => {
          if (method === "PUT") {
            putCount2 += 1;
            return {
              status: 409,
              body: { error: { code: "CONFIG_CONFLICT", message: "conflict" } },
            };
          }
          if (phase2 === "rev3") {
            return {
              status: 200,
              body: makeBody(3, [
                {
                  agent_id: "mgmt-r11-b",
                  folder_name: "RegressedRev3B",
                  effective_path: regressedPathB,
                },
              ]),
            };
          }
          if (phase2 === "write_fail_rev5") {
            // Exhaust every hash suffix candidate for mgmt-r11-c with
            // maxFolderCollisionProbes: 1 so #tryWriteScopedConfig returns
            // { ok: false, code: "FOLDER_ALLOCATION_EXHAUSTED" }.
            const hashHex = createHash("sha256")
              .update("mgmt-r11-c")
              .digest("hex");
            const occupiedHashAssistants = [6, 8, 10, 12, 14, 16].map(
              (len) => ({
                agent_id: `mgmt-r11-occ-${len}`,
                folder_name: `Same-${hashHex.slice(0, len)}`,
                effective_path: path.join(
                  builtIn,
                  `Same-${hashHex.slice(0, len)}`,
                ),
              }),
            );
            return {
              status: 200,
              body: makeBody(5, [
                {
                  agent_id: "mgmt-r11-b",
                  folder_name: "Same",
                  effective_path: path.join(builtIn, "Same"),
                },
                {
                  agent_id: "mgmt-r11-c",
                  folder_name: "Same",
                  effective_path: path.join(builtIn, "Same"),
                },
                ...occupiedHashAssistants,
              ]),
            };
          }
          return {
            status: 200,
            body: makeBody(5, [
              {
                agent_id: "mgmt-r11-b",
                folder_name: "AuthoritativeRev5B",
                effective_path: authPathRev5B,
              },
            ]),
          };
        },
        config: env.config,
        pickDirectory: async () => undefined,
        openPath: async (p) => {
          openCalls2.push(p);
          return "";
        },
        userDataDir: env.userDataDir,
        homeDir: env.homeDir,
        lingerHomeDir: env.lingerHomeDir,
        resolveDaemonStateDir: () => env.daemonStateDir,
        maxFolderCollisionProbes: 1,
      });

      const preflightRev3 = await unprimedBridge2.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r11-b",
        displayName: "Beta",
      });
      expect(preflightRev3.ok).toBe(false);
      expect(preflightRev3.code).toBe("CONFIG_CONFLICT");
      expect(putCount2).toBe(0);
      expect(openCalls2).toEqual([]);
      expect(
        await fs
          .stat(regressedPathB)
          .then(() => true)
          .catch(() => false),
      ).toBe(false);
      const savedCase2Rev3 = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedCase2Rev3.baseRevision).toBe(4);
      expect(savedCase2Rev3.hasConfirmedConflict).toBe(true);

      // Failed persistence inside #commitConfirmedSummarySync MUST NOT return
      // acceptedFresh: true or clear the disk baseline/conflict.
      phase2 = "write_fail_rev5";
      const writeFailRes = await unprimedBridge2.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r11-b",
        displayName: "Beta",
      });
      expect(writeFailRes.ok).toBe(false);
      expect(writeFailRes.code).toBe("FOLDER_ALLOCATION_EXHAUSTED");
      expect(putCount2).toBe(0);
      expect(openCalls2).toEqual([]);
      const savedCase2WriteFail = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedCase2WriteFail.baseRevision).toBe(4);
      expect(savedCase2WriteFail.hasConfirmedConflict).toBe(true);

      // Clean HTTP 200 rev 5 with successful write recovers completely!
      phase2 = "rev5";
      const recovered2 = await unprimedBridge2.openFolder({
        target: "assistant_current",
        agentId: "mgmt-r11-b",
        displayName: "Beta",
      });
      expect(recovered2.ok).toBe(true);
      expect(path.basename(recovered2.path!)).toBe("AuthoritativeRev5B");
      expect(openCalls2).toEqual([recovered2.path!]);
      const savedCase2Rev5 = resolveScopedAssistantWorkspacesConfig(
        env.config.get().assistantWorkspaces,
        instId,
      );
      expect(savedCase2Rev5.baseRevision).toBe(5);
      expect(savedCase2Rev5.hasConfirmedConflict).toBeUndefined();
    } finally {
      await env.cleanup();
    }
  });
});
