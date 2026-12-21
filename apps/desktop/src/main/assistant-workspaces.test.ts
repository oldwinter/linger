import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  AssistantWorkspacesBridge,
  isValidOpaqueAgentId,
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
      expect(reused.grantId).toBe(grants.list()[0]?.grantId);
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
});
