import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import type { PointChatPrivacyExclusion } from "../shared/point-chat.js";
import type { OpenKitchenSnapshot } from "../shared/open-kitchen-api.js";
import type { OptionalPackState } from "../shared/optional-packs-api.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";
import { registerOpenKitchenIpcHandlers } from "./desktop-ipc-open-kitchen.js";
import { createDesktopOptionalPacks } from "./optional-packs/host.js";
import {
  OpenKitchenBridge,
  normalizeOpenKitchenSnapshot,
  normalizeProfileSitesSnapshot,
} from "./open-kitchen.js";
import {
  resolveDaemonControlSocketPath,
  type DaemonControlRequester,
} from "./local-vaults.js";

const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";

function createTestDaemonControlFixture(
  prefix: string,
  platform: NodeJS.Platform = process.platform,
): {
  readonly stateDir: string;
  readonly sockPath: string;
  readonly cleanup: () => void;
} {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (platform === "win32") {
    const lockDir = path.join(stateDir, "daemon.lock");
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ nonce: randomUUID() }),
      "utf8",
    );
  }
  const sockPath = resolveDaemonControlSocketPath(stateDir, platform);
  const isNamedPipe = sockPath.startsWith(WINDOWS_NAMED_PIPE_PREFIX);
  if (!isNamedPipe) {
    fs.mkdirSync(path.dirname(sockPath), { recursive: true });
  }
  return {
    stateDir,
    sockPath,
    cleanup: () => {
      fs.rmSync(stateDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 20,
      });
      if (!isNamedPipe && path.dirname(sockPath) !== stateDir) {
        fs.rmSync(path.dirname(sockPath), {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 20,
        });
      }
    },
  };
}

async function listenControlServer(
  server: http.Server,
  sockPath: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      reject(err);
    };
    server.once("error", onError);
    server.listen(sockPath, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

async function closeControlServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("OpenKitchenBridge & Desktop IPC", () => {
  it("keeps a shared session live until both PiP and the renderer release it", async () => {
    const calls: unknown[] = [];
    const bridge = new OpenKitchenBridge({
      isAirgapEnabled: () => false,
      requestDaemon: async (_, path, payload) => {
        calls.push([path, payload]);
        return { status: 200, body: { ok: true, data: {} } };
      },
    });
    const path = "/open-kitchen/sessions/demo/watch";
    await bridge.setWatching("demo", true);
    await bridge.setWatching("demo", true, "pip");
    await bridge.setWatching("demo", true, "pip");
    await bridge.setWatching("demo", false);
    expect(calls).toEqual(Array(3).fill([path, { watching: true }]));
    await bridge.setWatching("demo", false, "pip");
    expect(calls.at(-1)).toEqual([path, { watching: false }]);

    await bridge.setWatching("demo", true, "pip");
    await bridge.setWatching("demo", true);
    await bridge.setWatching("demo", false, "pip");
    expect(calls.at(-1)).toEqual([path, { watching: true }]);
    bridge.stopEventStream();
    await vi.waitFor(() => {
      expect(calls.at(-1)).toEqual([path, { watching: false }]);
    });
  });

  it("ignores late disconnects and destruction from a replaced renderer", async () => {
    const bridge = new OpenKitchenBridge({
      isAirgapEnabled: () => false,
      requestDaemon: async () => ({
        status: 200,
        body: { ok: true, data: {} },
      }),
    });
    const start = vi
      .spyOn(bridge, "startEventStream")
      .mockImplementation(() => {});
    const stop = vi.spyOn(bridge, "stopEventStream");
    const old = new EventEmitter();
    let current = old;
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const cleanup = registerOpenKitchenIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      () => true,
      rejectForbiddenKeys,
      bridge,
      () => current,
    );
    handlers.get(IPC.openKitchenSubscribe)!();
    await bridge.setWatching("demo", true);
    await bridge.setWatching("demo", true, "pip");
    current = new EventEmitter();
    handlers.get(IPC.openKitchenSubscribe)!();
    await bridge.setWatching("demo", true);
    expect(start).toHaveBeenCalledTimes(2);
    stop.mockClear();
    old.emit("render-process-gone");
    old.emit("destroyed");
    expect(stop).not.toHaveBeenCalled();
    expect(old.listenerCount("destroyed")).toBe(0);
    handlers.get(IPC.openKitchenUnsubscribe)!();
    expect(stop).toHaveBeenCalledTimes(1);
    await bridge.setWatching("demo", false, "pip");
    cleanup();
    expect(current.listenerCount("destroyed")).toBe(0);
  });

  it("orders rapid reopens per session without stalling another session", async () => {
    const calls: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bridge = new OpenKitchenBridge({
      isAirgapEnabled: () => false,
      requestDaemon: async (_, path, payload) => {
        if (!(payload as { watching: boolean }).watching) await pending;
        calls.push(path);
        return { status: 200, body: { ok: true, data: {} } };
      },
    });
    await bridge.setWatching("a", true);
    const closing = bridge.setWatching("a", false);
    const reopening = bridge.setWatching("a", true, "pip");
    await bridge.setWatching("b", true);
    release();
    await Promise.all([closing, reopening]);
    expect(calls).toEqual(
      ["a", "b", "a", "a"].map((id) => `/open-kitchen/sessions/${id}/watch`),
    );
  });

  it("normalizes daemon snake_case snapshots with optional-pack and Flight Mode enrichment", () => {
    const snapshot = normalizeOpenKitchenSnapshot(
      {
        available: true,
        pack_installed: false,
        airgap_enabled: false,
        active_session_id: "op-1",
        updated_at: "2026-12-15T00:00:00Z",
        sessions: [
          {
            session_id: "op-1",
            agent_id: "agent-1",
            room_id: "room-1",
            state: "needs_takeover",
            page_title: "Sign in",
            display_url: "https://github.com/login",
            domain: "github.com",
            step_kind: "takeover",
            step_summary: "Needs you to sign in on github.com",
            cursor: {
              x: 320,
              y: 180,
              viewport_width: 1280,
              viewport_height: 800,
              action: "click",
              seq: 4,
            },
            blocker: {
              kind: "login_form",
              domain: "github.com",
              display_url: "https://github.com/login",
              reason_code: "login_password_field",
              detected_at: "2026-12-15T00:00:00Z",
            },
            frame_seq: 3,
            frame_data_url: "data:image/jpeg;base64,/9j/2Q==",
            frame_width: 1280,
            frame_height: 800,
            can_take_over: true,
            interactive: false,
            isolated: true,
            updated_at: "2026-12-15T00:00:00Z",
          },
        ],
      },
      { packState: "not-installed", airgapEnabled: true },
    );

    expect(snapshot.available).toBe(true);
    expect(snapshot.packInstalled).toBe(false);
    expect(snapshot.packState).toBe("not-installed");
    expect(snapshot.airgapEnabled).toBe(true);
    expect(snapshot.activeSessionId).toBe("op-1");
    expect(snapshot.sessions).toHaveLength(1);
    expect(snapshot.sessions[0]).toMatchObject({
      sessionId: "op-1",
      state: "needs_takeover",
      displayUrl: "https://github.com/login",
      domain: "github.com",
      canTakeOver: true,
      blocker: {
        kind: "login_form",
        domain: "github.com",
      },
      cursor: {
        x: 320,
        y: 180,
        viewportWidth: 1280,
        viewportHeight: 800,
      },
    });
  });

  it("carries browser environment colors into PiP without overriding explicit legacy fields", () => {
    const work = {
      state: "browsing",
      isolated: true,
      browser_env_name: "Work",
      browser_env_color: "purple",
    };
    const snap = normalizeOpenKitchenSnapshot(
      {
        available: true,
        sessions: [
          { ...work, session_id: "work" },
          {
            ...work,
            session_id: "legacy",
            env_color: "#112233",
            env_label: "Legacy",
          },
          { ...work, session_id: "default", browser_env_color: "neutral" },
        ],
      },
      { packState: "installed", airgapEnabled: false },
    );
    expect(snap.sessions[0]).toMatchObject({
      envColor: "#a855f7",
      envLabel: "Work",
    });
    expect(snap.sessions[1]).toMatchObject({
      envColor: "#112233",
      envLabel: "Legacy",
    });
    expect(snap.sessions[2]?.envColor).toBeUndefined();
  });

  it("normalizes isolated profile site lists without exposing cookie values", () => {
    const sites = normalizeProfileSitesSnapshot({
      profile_isolated: true,
      sites: [
        {
          domain: "github.com",
          origin: "https://github.com",
          last_visited_at: "2026-12-15T00:00:00Z",
          cookie_count: 5,
          active_session: true,
        },
      ],
    });
    expect(sites.profileIsolated).toBe(true);
    expect(sites.sites).toEqual([
      {
        domain: "github.com",
        origin: "https://github.com",
        lastVisitedAt: "2026-12-15T00:00:00Z",
        cookieCount: 5,
        activeSession: true,
      },
    ]);
  });

  it("handles graceful slim fallback when daemon is unreachable", async () => {
    const failingRequester: DaemonControlRequester = vi.fn(() =>
      Promise.reject(new Error("ENOENT")),
    );
    const bridge = new OpenKitchenBridge({
      requestDaemon: failingRequester,
      resolveComputerUsePackState: async () => "not-installed",
      isAirgapEnabled: () => false,
    });
    const state = await bridge.getState();
    expect(state.available).toBe(false);
    expect(state.packInstalled).toBe(false);
    expect(state.packState).toBe("not-installed");
    expect(state.sessions).toEqual([]);
  });

  it("validates IPC arguments strictly and routes takeover, stop, and session-clear calls", async () => {
    const calls: Array<{ method: string; path: string; payload?: unknown }> =
      [];
    const requester: DaemonControlRequester = async (method, path, payload) => {
      calls.push({ method, path, payload });
      if (path.startsWith("/open-kitchen/profiles/sites")) {
        return {
          status: 200,
          body: { ok: true, data: { profile_isolated: true, sites: [] } },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            available: true,
            pack_installed: true,
            airgap_enabled: false,
            sessions: [],
            ...(path === "/open-kitchen/human-takeover/prefs" &&
            payload &&
            typeof payload === "object"
              ? {
                  human_takeover_prefs: {
                    enabled: (payload as { enabled?: boolean }).enabled ?? true,
                    resume_delay_seconds:
                      (payload as { resume_delay_seconds?: number })
                        .resume_delay_seconds ?? 3,
                  },
                }
              : {}),
            updated_at: "2026-12-15T00:00:00Z",
          },
        },
      };
    };

    const bridge = new OpenKitchenBridge({
      requestDaemon: requester,
      resolveComputerUsePackState: async () => "installed",
      isAirgapEnabled: () => false,
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const cleanup = registerOpenKitchenIpcHandlers(
      (channel, handler) => {
        handlers.set(channel, handler);
      },
      () => true,
      rejectForbiddenKeys,
      bridge,
    );

    const startRes = (await handlers.get(IPC.openKitchenStartTakeover)!(
      "op-99",
    )) as { ok: boolean };
    expect(startRes.ok).toBe(true);

    const inputRes = (await handlers.get(IPC.openKitchenSendInput)!({
      sessionId: "op-99",
      input: { type: "click", x: 100, y: 200 },
    })) as { ok: boolean };
    expect(inputRes.ok).toBe(true);

    const resumeRes = (await handlers.get(IPC.openKitchenResumeTakeover)!(
      "op-99",
    )) as { ok: boolean };
    expect(resumeRes.ok).toBe(true);

    const stopRes = (await handlers.get(IPC.openKitchenStopSession)!(
      "op-99",
    )) as { ok: boolean };
    expect(stopRes.ok).toBe(true);

    const clearOne = (await handlers.get(IPC.openKitchenClearSiteSession)!(
      "github.com",
    )) as { ok: boolean };
    expect(clearOne.ok).toBe(true);

    const clearAll = (await handlers.get(
      IPC.openKitchenClearAllSessions,
    )!()) as {
      ok: boolean;
    };
    expect(clearAll.ok).toBe(true);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /open-kitchen/sessions/op-99/takeover/start",
      "POST /open-kitchen/sessions/op-99/takeover/input",
      "POST /open-kitchen/sessions/op-99/takeover/resume",
      "POST /open-kitchen/sessions/op-99/stop",
      "POST /open-kitchen/profiles/sites/clear",
      "POST /open-kitchen/profiles/sites/clear",
    ]);

    // Reject path traversal / invalid coordinates / invalid domain.
    expect(() =>
      handlers.get(IPC.openKitchenStopSession)!("../../etc/passwd"),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "op-99",
        input: { type: "click", x: 99999, y: 10 },
      }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenClearSiteSession)!("https://bad/path"),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenStopSession)!("foo%00bar"),
    ).toThrow();
    expect(() => handlers.get(IPC.openKitchenStopSession)!("..")).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenStopSession)!("foo..bar"),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenClearSiteSession)!("______.com"),
    ).toThrow();

    // Human takeover prefs & control routing through openKitchenSendInput.
    const prefsRes = (await handlers.get(IPC.openKitchenSendInput)!({
      sessionId: "cua:human-takeover",
      input: {
        type: "human_takeover_prefs",
        enabled: true,
        resumeDelaySeconds: 5,
      },
    })) as { ok: boolean };
    expect(prefsRes.ok).toBe(true);

    const ctrlRes = (await handlers.get(IPC.openKitchenSendInput)!({
      sessionId: "cua:human-takeover",
      input: {
        type: "human_takeover_control",
        action: "keep_control",
        pauseId: "pause-dev-1",
        scope: "device",
      },
    })) as { ok: boolean };
    expect(ctrlRes.ok).toBe(true);

    expect(calls.slice(-2)).toEqual([
      {
        method: "PUT",
        path: "/open-kitchen/human-takeover/prefs",
        payload: { enabled: true, resume_delay_seconds: 5 },
      },
      {
        method: "POST",
        path: "/open-kitchen/human-takeover/control",
        payload: {
          action: "keep_control",
          pause_id: "pause-dev-1",
          scope: "device",
        },
      },
    ]);

    // Reject unsupported delay presets, empty prefs patches, unknown control
    // actions, incomplete room/device scopes, and mutually exclusive targets (P1-09).
    expect(() =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input: { type: "human_takeover_prefs", resumeDelaySeconds: 7 },
      }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input: { type: "human_takeover_prefs" },
      }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input: { type: "human_takeover_control", action: "unknown" },
      }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input: {
          type: "human_takeover_control",
          action: "resume_now",
          scope: "room",
        },
      }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input: {
          type: "human_takeover_control",
          action: "resume_now",
          roomId: "room-A",
          scope: "room",
        },
      }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input: {
          type: "human_takeover_control",
          action: "stop_control",
          roomId: "room-A",
          scope: "device",
        },
      }),
    ).toThrow();

    // Scoped control forwards pause_id, room_id, scope, and non-alias session_id.
    const scopedRes = (await handlers.get(IPC.openKitchenSendInput)!({
      sessionId: "op-room-a",
      input: {
        type: "human_takeover_control",
        action: "stop_control",
        pauseId: "pause-inst-1",
        roomId: "room-A",
        scope: "room",
      },
    })) as { ok: boolean };
    expect(scopedRes.ok).toBe(true);
    expect(calls.at(-1)).toEqual({
      method: "POST",
      path: "/open-kitchen/human-takeover/control",
      payload: {
        action: "stop_control",
        pause_id: "pause-inst-1",
        room_id: "room-A",
        scope: "room",
        session_id: "op-room-a",
      },
    });

    cleanup();
  });

  it("dispatches human takeover controls and SSE immediately with zero outbound pack fetches when pack lookup never resolves (P1-11)", async () => {
    const fixture = createTestDaemonControlFixture("ok-p1-11-");
    const { stateDir, sockPath } = fixture;

    let sseResponse: http.ServerResponse | undefined;
    const server = http.createServer((req, res) => {
      if (req.url === "/open-kitchen/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.flushHeaders();
        sseResponse = res;
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await listenControlServer(server, sockPath);
      let packLookupCount = 0;
      const daemonCalls: string[] = [];
      const bridge = new OpenKitchenBridge({
        requestDaemon: async (method, reqPath) => {
          daemonCalls.push(`${method} ${reqPath}`);
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                daemon_instance_id: "inst-fast",
                state_seq: daemonCalls.length,
                available: true,
                pack_installed: true,
                airgap_enabled: false,
                sessions: [],
                human_takeover: {
                  daemon_instance_id: "inst-fast",
                  state_seq: daemonCalls.length,
                  status: "paused_manual",
                  paused: true,
                  manual_hold: true,
                  remaining_ms: 0,
                  resume_delay_ms: 3000,
                  active_operations: 1,
                  active_room_ids: ["room-A"],
                  pause_id: "pause-fast-1",
                  updated_at: "2026-12-22T08:00:00Z",
                },
                updated_at: "2026-12-22T08:00:00Z",
              },
            },
          };
        },
        resolveStateDirectory: () => stateDir,
        platform: process.platform,
        // Never resolves: simulates a slow/hung slim-pack manifest fetch.
        resolveComputerUsePackState: () => {
          packLookupCount += 1;
          return new Promise<OptionalPackState>(() => {});
        },
        isAirgapEnabled: () => false,
      });

      const keepRes = await bridge.sendTakeoverInput("cua:human-takeover", {
        type: "human_takeover_control",
        action: "keep_control",
        pauseId: "pause-fast-1",
        roomId: "room-A",
        scope: "room",
      });
      expect(keepRes.ok).toBe(true);

      const stopRes = await bridge.sendTakeoverInput("cua:human-takeover", {
        type: "human_takeover_control",
        action: "stop_control",
        pauseId: "pause-fast-1",
        roomId: "room-A",
        scope: "room",
      });
      expect(stopRes.ok).toBe(true);

      const delivered: OpenKitchenSnapshot[] = [];
      bridge.startEventStream((snap) => {
        delivered.push(snap);
        return true;
      });
      await vi.waitFor(() => expect(sseResponse).toBeDefined());

      sseResponse!.write(
        `event: snapshot\ndata: ${JSON.stringify({
          daemon_instance_id: "inst-fast",
          state_seq: 10,
          available: true,
          pack_installed: true,
          sessions: [],
          human_takeover: {
            daemon_instance_id: "inst-fast",
            state_seq: 10,
            status: "paused_countdown",
            paused: true,
            manual_hold: false,
            remaining_ms: 2500,
            resume_delay_ms: 3000,
            active_operations: 1,
            active_room_ids: ["room-A"],
            pause_id: "pause-fast-2",
            listener_health: "active",
            updated_at: "2026-12-22T08:00:02Z",
          },
          updated_at: "2026-12-22T08:00:02Z",
        })}\n\n`,
      );
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered[0]!.humanTakeover?.pauseId).toBe("pause-fast-2");
      // Live mount getState also avoids awaiting optional-pack manifest lookups!
      const mountSnap = await bridge.getState();
      expect(mountSnap.available).toBe(true);
      expect(packLookupCount).toBe(0);
      expect(daemonCalls).toEqual([
        "POST /open-kitchen/human-takeover/control",
        "POST /open-kitchen/human-takeover/control",
        "GET /open-kitchen/state",
      ]);

      // Out-of-order older state_seq for same daemon instance is dropped.
      sseResponse!.write(
        `event: snapshot\ndata: ${JSON.stringify({
          daemon_instance_id: "inst-fast",
          state_seq: 5,
          available: true,
          pack_installed: true,
          sessions: [],
          human_takeover: {
            status: "idle",
            paused: false,
            manual_hold: false,
            remaining_ms: 0,
            resume_delay_ms: 3000,
            active_operations: 0,
            updated_at: "2026-12-22T08:00:01Z",
          },
          updated_at: "2026-12-22T08:00:01Z",
        })}\n\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(delivered).toHaveLength(1);

      bridge.stopEventStream();
    } finally {
      sseResponse?.end();
      await closeControlServer(server);
      fixture.cleanup();
    }
  });

  it("rejects malformed or unconfirmed prefs readbacks and drops retired daemon snapshots (N-P2-02, P1-10)", async () => {
    const bridge = new OpenKitchenBridge({
      requestDaemon: async () => ({
        status: 200,
        body: {
          ok: true,
          data: {
            daemon_instance_id: "inst-1",
            state_seq: 4,
            available: true,
            sessions: [],
            human_takeover_prefs: {},
            updated_at: "2026-12-22T08:00:00Z",
          },
        },
      }),
      isAirgapEnabled: () => false,
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const remove = registerOpenKitchenIpcHandlers(
      (channel, handler) => {
        handlers.set(channel, handler);
      },
      () => true,
      rejectForbiddenKeys,
      bridge,
    );
    try {
      const result = (await handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input: { type: "human_takeover_prefs", enabled: false },
      })) as { ok: boolean; code?: string };
      expect(result.ok).toBe(false);
      expect(result.code).toBe("INVALID_PREFS_READBACK");
    } finally {
      remove();
    }

    // Retired daemon instance snapshots must never overwrite a newer instance.
    let seqCall = 0;
    const orderBridge = new OpenKitchenBridge({
      requestDaemon: async () => {
        seqCall += 1;
        if (seqCall === 1) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                daemon_instance_id: "inst-old",
                state_seq: 8,
                available: true,
                sessions: [],
                updated_at: "2026-12-22T08:00:00Z",
              },
            },
          };
        }
        if (seqCall === 2) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                daemon_instance_id: "inst-new",
                state_seq: 1,
                available: true,
                sessions: [],
                updated_at: "2026-12-22T08:00:05Z",
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              daemon_instance_id: "inst-old",
              state_seq: 9,
              available: true,
              sessions: [],
              updated_at: "2026-12-22T08:00:06Z",
            },
          },
        };
      },
      isAirgapEnabled: () => false,
    });
    const s1 = await orderBridge.getState();
    expect(s1.daemonInstanceId).toBe("inst-old");
    const s2 = await orderBridge.getState();
    expect(s2.daemonInstanceId).toBe("inst-new");
    const s3 = await orderBridge.getState();
    expect(s3.daemonInstanceId).toBe("inst-new");
  });

  it("normalizes human_takeover live state and preferences from daemon snapshots", () => {
    const snapshot = normalizeOpenKitchenSnapshot({
      available: true,
      pack_installed: true,
      airgap_enabled: false,
      sessions: [],
      human_takeover: {
        status: "paused_countdown",
        paused: true,
        manual_hold: false,
        remaining_ms: 2400,
        resume_delay_ms: 3000,
        last_input_kind: "pointer",
        active_operations: 1,
        paused_at: "2026-12-22T08:00:00Z",
        updated_at: "2026-12-22T08:00:01Z",
      },
      human_takeover_prefs: {
        enabled: true,
        resume_delay_seconds: 3,
      },
      updated_at: "2026-12-22T08:00:01Z",
    });

    expect(snapshot.humanTakeover).toEqual({
      status: "paused_countdown",
      paused: true,
      manualHold: false,
      remainingMs: 2400,
      resumeDelayMs: 3000,
      lastInputKind: "pointer",
      activeOperations: 1,
      pausedAt: "2026-12-22T08:00:00Z",
      updatedAt: "2026-12-22T08:00:01Z",
    });
    expect(snapshot.humanTakeoverPrefs).toEqual({
      enabled: true,
      resumeDelaySeconds: 3,
    });
  });

  it("delivers >1 MiB multi-session SSE snapshots, drops out-of-order enrichment, and resets subscriptions on navigation/destroy (#1526)", async () => {
    const fixture = createTestDaemonControlFixture("ok-sse-");
    const { stateDir, sockPath } = fixture;

    let sseResponse: http.ServerResponse | undefined;
    const server = http.createServer((req, res) => {
      if (req.url === "/open-kitchen/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.flushHeaders();
        sseResponse = res;
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await listenControlServer(server, sockPath);
      const pendingPackResolvers: Array<(val: OptionalPackState) => void> = [];
      let enrichCall = 0;
      const bridge = new OpenKitchenBridge({
        requestDaemon: async () => ({ status: 200, body: { ok: true } }),
        resolveStateDirectory: () => stateDir,
        platform: process.platform,
        resolveComputerUsePackState: () => {
          enrichCall += 1;
          if (enrichCall === 2 || enrichCall === 3) {
            return new Promise<OptionalPackState>((resolve) => {
              pendingPackResolvers.push(resolve);
            });
          }
          return Promise.resolve("installed");
        },
        isAirgapEnabled: () => false,
      });

      const delivered: OpenKitchenSnapshot[] = [];
      bridge.startEventStream((snap) => {
        delivered.push(snap);
        return true;
      });

      await vi.waitFor(() => {
        expect(sseResponse).toBeDefined();
      });

      // 1) Multi-session >1.5 MiB snapshot (3 concurrent sessions with ~520 KiB frames each) must NOT be dropped.
      const bigFrame = `data:image/jpeg;base64,${"A".repeat(520 * 1024)}`;
      const multiSessionPayload = JSON.stringify({
        available: true,
        pack_installed: true,
        airgap_enabled: false,
        active_session_id: "op-1",
        updated_at: "2026-12-15T00:00:00Z",
        sessions: [
          {
            session_id: "op-1",
            state: "browsing",
            frame_seq: 1,
            frame_data_url: bigFrame,
          },
          {
            session_id: "op-2",
            state: "browsing",
            frame_seq: 1,
            frame_data_url: bigFrame,
          },
          {
            session_id: "op-3",
            state: "browsing",
            frame_seq: 1,
            frame_data_url: bigFrame,
          },
        ],
      });
      expect(multiSessionPayload.length).toBeGreaterThan(1_500_000);
      sseResponse!.write(`event: snapshot\ndata: ${multiSessionPayload}\n\n`);

      await vi.waitFor(() => {
        expect(delivered).toHaveLength(1);
      });
      expect(delivered[0]!.sessions).toHaveLength(3);

      // 2) Out-of-order async enrichment: event #2 ("stopped") finishes before event #1 ("browsing").
      sseResponse!.write(
        `event: snapshot\ndata: ${JSON.stringify({
          available: true,
          pack_installed: true,
          active_session_id: "op-1",
          updated_at: "2026-12-15T00:00:01Z",
          sessions: [{ session_id: "op-1", state: "browsing", frame_seq: 2 }],
        })}\n\n`,
      );
      sseResponse!.write(
        `event: snapshot\ndata: ${JSON.stringify({
          available: true,
          pack_installed: true,
          active_session_id: "op-1",
          updated_at: "2026-12-15T00:00:02Z",
          sessions: [{ session_id: "op-1", state: "stopped", frame_seq: 3 }],
        })}\n\n`,
      );

      await vi.waitFor(() => {
        expect(pendingPackResolvers).toHaveLength(2);
      });

      // Resolve newer event (#2: stopped) FIRST, then stale event (#1: browsing).
      pendingPackResolvers[1]!("installed");
      await vi.waitFor(() => {
        expect(delivered).toHaveLength(2);
      });
      pendingPackResolvers[0]!("installed");
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(delivered).toHaveLength(2);
      expect(delivered[1]!.sessions[0]!.state).toBe("stopped");

      bridge.stopEventStream();

      // 3) subscriberCount must reset on main-frame did-start-navigation and destroyed.
      const wcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
      const fakeWebContents = {
        on(event: string, listener: (...args: unknown[]) => void) {
          let set = wcListeners.get(event);
          if (!set) {
            set = new Set();
            wcListeners.set(event, set);
          }
          set.add(listener);
        },
        removeListener(event: string, listener: (...args: unknown[]) => void) {
          wcListeners.get(event)?.delete(listener);
        },
      };
      const emitWc = (event: string, ...args: unknown[]) => {
        for (const fn of wcListeners.get(event) ?? []) fn(...args);
      };

      const startSpy = vi.spyOn(bridge, "startEventStream");
      const stopSpy = vi.spyOn(bridge, "stopEventStream");
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const cleanup = registerOpenKitchenIpcHandlers(
        (channel, handler) => handlers.set(channel, handler),
        () => true,
        rejectForbiddenKeys,
        bridge,
        () => fakeWebContents,
      );

      handlers.get(IPC.openKitchenSubscribe)!();
      handlers.get(IPC.openKitchenSubscribe)!();
      expect(startSpy).toHaveBeenCalledTimes(2);

      // In-place SPA hash navigation must NOT drop subscriptions.
      emitWc("did-start-navigation", {}, "https://app/room", true, true);
      expect(stopSpy).not.toHaveBeenCalled();

      // Full page reload resets subscriberCount to 0 and stops stream immediately.
      emitWc("did-start-navigation", {}, "https://app/room", false, true);
      expect(stopSpy).toHaveBeenCalledTimes(1);

      // Re-subscribe once, then destroy resets again.
      handlers.get(IPC.openKitchenSubscribe)!();
      emitWc("destroyed");
      expect(stopSpy).toHaveBeenCalledTimes(2);

      // After reset, a single subscribe + single unsubscribe stops cleanly (no leaked count).
      handlers.get(IPC.openKitchenSubscribe)!();
      handlers.get(IPC.openKitchenUnsubscribe)!();
      expect(stopSpy).toHaveBeenCalledTimes(3);

      cleanup();
    } finally {
      sseResponse?.end();
      await closeControlServer(server);
      fixture.cleanup();
    }
  });

  it("rejects unseen late GET A/98 after live SSE B/1 without retiring B and enforces zero-fetch cold GET (P1-10, P1-11)", async () => {
    const fixture = createTestDaemonControlFixture("linger-ok-r3-order-");
    const { stateDir, sockPath } = fixture;
    let sseResponse: http.ServerResponse | undefined;
    const server = http.createServer((req, res) => {
      if (req.url === "/open-kitchen/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders();
        sseResponse = res;
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const makeSnap = (id: string, seq: number, paused: boolean) => ({
      available: true,
      daemon_instance_id: id,
      state_seq: seq,
      sessions: [],
      human_takeover: {
        paused,
        status: paused ? "paused_manual" : "monitoring",
        active_room_ids: ["A"],
        active_operations: 1,
        monitor_generation: 3,
        room_states: {
          A: {
            status: paused ? "paused_manual" : "monitoring",
            paused,
            manual_hold: paused,
            remaining_ms: 0,
            active_operations: 1,
          },
        },
        updated_at: "2026-12-22T09:00:00Z",
      },
      updated_at: "2026-12-22T09:00:00Z",
    });

    try {
      await listenControlServer(server, sockPath);
      let releaseFirstGet:
        | ((val: { status: number; body: unknown }) => void)
        | undefined;
      let reqCount = 0;
      const delivered: OpenKitchenSnapshot[] = [];
      const bridge = new OpenKitchenBridge({
        requestDaemon: async () => {
          reqCount += 1;
          if (reqCount === 1) {
            return await new Promise((resolve) => {
              releaseFirstGet = resolve;
            });
          }
          return {
            status: 200,
            body: { ok: true, data: makeSnap("B", 3, false) },
          };
        },
        resolveStateDirectory: () => stateDir,
        platform: process.platform,
      });

      const pendingGet = bridge.getState();
      bridge.startEventStream((snap) => {
        delivered.push(snap);
        return true;
      });
      await vi.waitFor(() => expect(sseResponse).toBeDefined());

      sseResponse!.write(
        `event: snapshot\ndata: ${JSON.stringify(makeSnap("B", 1, false))}\n\n`,
      );
      await vi.waitFor(() => expect(delivered).toHaveLength(1));

      // Late GET resolves with unseen instance A/98 paused: MUST be rejected
      // BEFORE touching cache or retiring active instance B!
      releaseFirstGet!({
        status: 200,
        body: { ok: true, data: makeSnap("A", 98, true) },
      });
      const lateResult = await pendingGet;
      expect(lateResult.daemonInstanceId).toBe("B");
      expect(lateResult.stateSeq).toBe(1);
      expect(lateResult.humanTakeover?.paused).toBe(false);
      expect(lateResult.humanTakeover?.monitorGeneration).toBe(3);
      expect(lateResult.humanTakeover?.roomStates?.A?.status).toBe(
        "monitoring",
      );

      // Subsequent B/2 SSE and B/3 GET continue cleanly (B was NOT retired).
      sseResponse!.write(
        `event: snapshot\ndata: ${JSON.stringify(makeSnap("B", 2, false))}\n\n`,
      );
      await vi.waitFor(() => expect(delivered).toHaveLength(2));
      expect(delivered[1]!.daemonInstanceId).toBe("B");
      expect(delivered[1]!.stateSeq).toBe(2);

      const latest = await bridge.getState();
      expect(latest.daemonInstanceId).toBe("B");
      expect(latest.stateSeq).toBe(3);
      expect(latest.humanTakeover?.paused).toBe(false);
      bridge.stopEventStream();

      // Cold GET on BOTH online and offline paths MUST do 0 optional-pack lookups & 0 fetches.
      for (const offline of [false, true]) {
        let fetches = 0;
        let lookups = 0;
        const packs = createDesktopOptionalPacks(
          true,
          async () => {
            fetches += 1;
            throw new Error("offline fixture");
          },
          {
            homeDir: stateDir,
            resourcesPath: stateDir,
            feedUrl: "https://updates.example.com/",
            profile: "slim",
          },
        );
        const coldBridge = new OpenKitchenBridge({
          requestDaemon: async () => {
            if (offline) throw new Error("offline");
            return {
              status: 200,
              body: { ok: true, data: makeSnap("B", 1, false) },
            };
          },
          resolveStateDirectory: () => stateDir,
          platform: process.platform,
          resolveComputerUsePackState: async () => {
            lookups += 1;
            return (await packs.manager.snapshot()).packs.find(
              (p) => p.id === "computer-use",
            )?.state;
          },
          isAirgapEnabled: () => false,
        });
        await coldBridge.getState({ includeFrame: true });
        expect(lookups).toBe(0);
        expect(fetches).toBe(0);
      }
    } finally {
      sseResponse?.end();
      await closeControlServer(server);
      fixture.cleanup();
    }
  });

  it("normalizes pending takeover hint capsules fail-closed and forwards hint actions over IPC", async () => {
    const cleanSnap = normalizeOpenKitchenSnapshot({
      available: true,
      updated_at: "2026-12-25T14:00:00Z",
      sessions: [],
      human_takeover: {
        status: "monitoring",
        paused: false,
        manual_hold: false,
        remaining_ms: 0,
        resume_delay_ms: 3000,
        active_operations: 1,
        updated_at: "2026-12-25T14:00:00Z",
        pending_capsule: {
          capsule_id: "cap-1",
          pause_id: "pause-1",
          room_id: "room-bi",
          app_bundle_id: "com.acme.bi",
          app_name: "BI Studio",
          window_title_pattern: "Quarterly*",
          summary: "In BI Studio: opened Last Month",
          sensitive_skipped: false,
        },
        last_capsule_outcome: {
          pause_id: "pause-1",
          room_id: "room-bi",
          sensitive_skipped: false,
          has_capsule: true,
        },
      },
    });
    expect(cleanSnap.humanTakeover?.pendingCapsule).toMatchObject({
      capsuleId: "cap-1",
      roomId: "room-bi",
      appBundleId: "com.acme.bi",
      summary: "In BI Studio: opened Last Month",
      sensitiveSkipped: false,
    });

    // Fail-closed: if daemon marks sensitive_skipped=true, pendingCapsule is dropped.
    const sensitiveSnap = normalizeOpenKitchenSnapshot({
      available: true,
      updated_at: "2026-12-25T14:00:00Z",
      sessions: [],
      human_takeover: {
        status: "monitoring",
        paused: false,
        manual_hold: false,
        remaining_ms: 0,
        resume_delay_ms: 3000,
        active_operations: 1,
        updated_at: "2026-12-25T14:00:00Z",
        pending_capsule: {
          capsule_id: "cap-secret",
          summary: "Should never pass",
          sensitive_skipped: true,
        },
        last_capsule_outcome: {
          pause_id: "pause-2",
          room_id: "room-sec",
          sensitive_skipped: true,
          has_capsule: false,
        },
      },
    });
    expect(sensitiveSnap.humanTakeover?.pendingCapsule).toBeUndefined();
    expect(
      sensitiveSnap.humanTakeover?.lastCapsuleOutcome?.sensitiveSkipped,
    ).toBe(true);

    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const bridge = new OpenKitchenBridge({
      requestDaemon: async (method, reqPath, body) => {
        calls.push({ method, path: reqPath, body });
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              hint: {
                id: "hint-1",
                app_bundle_id: "com.acme.bi",
                window_title_pattern: "Quarterly*",
                concise_hint: "In BI Studio: opened Last Month",
                created_at: "2026-12-25T14:00:00Z",
                last_used_at: "2026-12-25T14:00:00Z",
                use_count: 1,
              },
              snapshot: {
                available: true,
                updated_at: "2026-12-25T14:00:01Z",
                sessions: [],
              },
            },
          },
        };
      },
    });

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const cleanup = registerOpenKitchenIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      () => true,
      rejectForbiddenKeys,
      bridge,
    );
    try {
      const sendInput = handlers.get(IPC.openKitchenSendInput);
      expect(sendInput).toBeDefined();
      const res = (await sendInput!({
        sessionId: "cua:human-takeover",
        input: {
          type: "human_takeover_hint_action",
          action: "remember",
          capsuleId: "cap-1",
          roomId: "room-bi",
        },
      })) as { ok: boolean; hint?: { id: string } };
      expect(res.ok).toBe(true);
      expect(res.hint?.id).toBe("hint-1");
      expect(calls).toEqual([
        {
          method: "POST",
          path: "/open-kitchen/human-takeover/hints/remember",
          body: { capsule_id: "cap-1", room_id: "room-bi" },
        },
      ]);
    } finally {
      cleanup();
    }
  });

  it("reapplies the original rules when edits are reverted during a pending sync", async () => {
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sending = new Promise<void>((resolve) => {
      started = resolve;
    });
    const writes: unknown[] = [];
    const bridge = new OpenKitchenBridge({
      requestDaemon: async (_method, _path, body) => {
        writes.push(body);
        if (writes.length === 2) {
          started();
          await pending;
        }
        return { status: 200, body: { ok: true } };
      },
    });
    const initial = [
      { id: "one", pattern: "com.example.mail", policy: "block_all" },
    ] as const;
    await bridge.syncPrivacyExclusions(initial);
    const clearing = bridge.syncPrivacyExclusions([]);
    await sending;
    const reverted = bridge.syncPrivacyExclusions(initial);
    release();
    await Promise.all([clearing, reverted]);
    expect(writes).toEqual([
      { exclusions: initial },
      { exclusions: [] },
      { exclusions: initial },
    ]);
  });

  it("drops a delayed hint list from a previous daemon", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let daemon = "first";
    const bridge = new OpenKitchenBridge({
      requestDaemon: async (_method, path) => {
        if (path.endsWith("/hints")) {
          await pending;
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                hints: [
                  {
                    id: "old",
                    app_bundle_id: "com.example.mail",
                    concise_hint: "Open folder",
                  },
                ],
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              available: true,
              daemon_instance_id: daemon,
              state_seq: 1,
              sessions: [],
            },
          },
        };
      },
    });
    await bridge.getState();
    const result = bridge.sendTakeoverInput("cua:human-takeover", {
      type: "human_takeover_hint_action",
      action: "list",
    });
    daemon = "second";
    await bridge.getState();
    release();
    expect(await result).toEqual({ ok: false, code: "DAEMON_REPLACED" });
  });

  it("syncs #1952 Point & Chat Privacy Shield exclusions on startup, live edits, failure retry, and daemon restart", async () => {
    let rules: PointChatPrivacyExclusion[] = [
      { id: "r1", pattern: "com.corp.payroll", policy: "block_all" },
    ];
    let daemonInstanceId = "ht-daemon-1";
    let stateSeq = 1;
    let failNextPut = false;
    const putPayloads: unknown[] = [];

    const bridge = new OpenKitchenBridge({
      getPrivacyExclusions: () => rules,
      requestDaemon: async (method, reqPath, body) => {
        if (
          method === "PUT" &&
          reqPath === "/open-kitchen/human-takeover/privacy-exclusions"
        ) {
          if (failNextPut) {
            failNextPut = false;
            throw new Error("daemon restarting");
          }
          putPayloads.push(body);
          return {
            status: 200,
            body: { ok: true, data: { count: rules.length } },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              available: true,
              daemon_instance_id: daemonInstanceId,
              state_seq: stateSeq++,
              sessions: [],
              updated_at: "2026-12-25T14:10:00Z",
            },
          },
        };
      },
    });

    // 1. Initial getState triggers automatic startup sync to daemon.
    await bridge.getState();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(putPayloads).toEqual([
      {
        exclusions: [
          { id: "r1", pattern: "com.corp.payroll", policy: "block_all" },
        ],
      },
    ]);

    // 2. Repeated getState with unchanged rules is deduplicated.
    await bridge.getState();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(putPayloads).toHaveLength(1);

    // 3. Transient failure does not poison cache and retries cleanly.
    rules = [
      { id: "r1", pattern: "com.corp.payroll", policy: "block_all" },
      { id: "r2", pattern: "*Salary*", policy: "no_screenshot" },
    ];
    failNextPut = true;
    expect(await bridge.syncPrivacyExclusions()).toBe(false);
    expect(putPayloads).toHaveLength(1);

    expect(await bridge.syncPrivacyExclusions()).toBe(true);
    expect(putPayloads).toHaveLength(2);
    expect(putPayloads[1]).toEqual({
      exclusions: [
        { id: "r1", pattern: "com.corp.payroll", policy: "block_all" },
        { id: "r2", pattern: "*Salary*", policy: "no_screenshot" },
      ],
    });

    // 4. Daemon restart (new daemonInstanceId) invalidates cached sync and
    // re-pushes active Privacy Shield rules automatically.
    daemonInstanceId = "ht-daemon-2";
    stateSeq = 1;
    await bridge.getState();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(putPayloads).toHaveLength(3);
    expect(putPayloads[2]).toEqual(putPayloads[1]);

    // 5. Clearing all exclusions pushes an empty list so daemon drops stale rules.
    rules = [];
    expect(await bridge.syncPrivacyExclusions()).toBe(true);
    expect(putPayloads).toHaveLength(4);
    expect(putPayloads[3]).toEqual({ exclusions: [] });
  });

  it("forwards roomId for list, delete, and clear_all takeover hint actions (P2-4)", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const bridge = new OpenKitchenBridge({
      requestDaemon: async (method, reqPath, body) => {
        calls.push({ method, path: reqPath, body });
        return { status: 200, body: { ok: true, data: { hints: [] } } };
      },
    });

    await bridge.sendTakeoverInput("cua:human-takeover", {
      type: "human_takeover_hint_action",
      action: "list",
      roomId: "room-A",
    });
    await bridge.sendTakeoverInput("cua:human-takeover", {
      type: "human_takeover_hint_action",
      action: "list",
      agentId: "agent-1",
      roomId: "room-A",
    });
    await bridge.sendTakeoverInput("cua:human-takeover", {
      type: "human_takeover_hint_action",
      action: "delete",
      hintId: "hint-42",
      roomId: "room-A",
    });
    await bridge.sendTakeoverInput("cua:human-takeover", {
      type: "human_takeover_hint_action",
      action: "clear_all",
      roomId: "room-A",
    });

    expect(calls).toEqual([
      {
        method: "GET",
        path: "/open-kitchen/human-takeover/hints?room_id=room-A",
        body: undefined,
      },
      {
        method: "GET",
        path: "/open-kitchen/human-takeover/hints?agent_id=agent-1&room_id=room-A",
        body: undefined,
      },
      {
        method: "POST",
        path: "/open-kitchen/human-takeover/hints/delete",
        body: { hint_id: "hint-42", room_id: "room-A" },
      },
      {
        method: "POST",
        path: "/open-kitchen/human-takeover/hints/delete",
        body: { clear_all: true, room_id: "room-A" },
      },
    ]);
  });

  it("syncs explicit fail_closed=true when Point & Chat privacyExclusions config is corrupted (P2-5)", async () => {
    let corrupted = true;
    let rules: PointChatPrivacyExclusion[] = [];
    const putPayloads: unknown[] = [];

    const bridge = new OpenKitchenBridge({
      getPrivacyExclusions: () => rules,
      isPrivacyExclusionsCorrupted: () => corrupted,
      requestDaemon: async (method, reqPath, body) => {
        if (
          method === "PUT" &&
          reqPath === "/open-kitchen/human-takeover/privacy-exclusions"
        ) {
          putPayloads.push(body);
          return {
            status: 200,
            body: { ok: true, data: { count: 0, fail_closed: corrupted } },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              available: true,
              daemon_instance_id: "ht-corrupt-1",
              state_seq: 1,
              sessions: [],
              updated_at: "2026-12-26T14:00:00Z",
            },
          },
        };
      },
    });

    await bridge.getState();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(putPayloads).toEqual([{ exclusions: [], fail_closed: true }]);

    // Once user saves a clean exclusion list and corruption clears, bridge
    // re-syncs normal exclusions without fail_closed.
    corrupted = false;
    rules = [{ id: "r1", pattern: "com.corp.payroll", policy: "block_all" }];
    expect(await bridge.syncPrivacyExclusions()).toBe(true);
    expect(putPayloads).toEqual([
      { exclusions: [], fail_closed: true },
      {
        exclusions: [
          { id: "r1", pattern: "com.corp.payroll", policy: "block_all" },
        ],
      },
    ]);
  });

  it("rejects stop_control without pauseId at IPC unless reason is listener_unavailable with faultStopToken (P1-09)", async () => {
    const sentPayloads: unknown[] = [];
    const bridge = new OpenKitchenBridge({
      requestDaemon: async (_method, _path, payload) => {
        sentPayloads.push(payload);
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              available: true,
              daemon_instance_id: "B",
              state_seq: sentPayloads.length,
              sessions: [],
              human_takeover: {
                daemon_instance_id: "B",
                state_seq: sentPayloads.length,
                status: "monitoring",
                paused: false,
                manual_hold: false,
                remaining_ms: 0,
                resume_delay_ms: 3000,
                active_operations: 1,
                fault_stop_token: "ft-device-1",
                room_states: {
                  A: {
                    status: "monitoring",
                    paused: false,
                    manual_hold: false,
                    fault_stop_token: "ft-room-a-1",
                    remaining_ms: 0,
                    active_operations: 1,
                  },
                },
                updated_at: "2026-12-22T09:00:00Z",
              },
              updated_at: "2026-12-22T09:00:00Z",
            },
          },
        };
      },
    });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const cleanup = registerOpenKitchenIpcHandlers(
      (ch, h) => handlers.set(ch, h),
      () => true,
      rejectForbiddenKeys,
      bridge,
    );
    const send = (input: unknown) =>
      handlers.get(IPC.openKitchenSendInput)!({
        sessionId: "cua:human-takeover",
        input,
      });

    try {
      for (const action of [
        "keep_control",
        "resume_now",
        "stop_control",
      ] as const) {
        expect(() =>
          send({
            type: "human_takeover_control",
            action,
            scope: "room",
            roomId: "A",
          }),
        ).toThrow();
      }
      expect(sentPayloads).toHaveLength(0);

      // Mixing pauseId and listener_unavailable is rejected.
      expect(() =>
        send({
          type: "human_takeover_control",
          action: "stop_control",
          scope: "room",
          roomId: "A",
          pauseId: "p-1",
          reason: "listener_unavailable",
          faultStopToken: "ft-room-a-1",
        }),
      ).toThrow();

      // listener_unavailable WITHOUT faultStopToken is rejected at IPC.
      expect(() =>
        send({
          type: "human_takeover_control",
          action: "stop_control",
          scope: "room",
          roomId: "A",
          reason: "listener_unavailable",
          monitorGeneration: 4,
        }),
      ).toThrow();

      // faultStopToken on non-fault actions is rejected at IPC.
      expect(() =>
        send({
          type: "human_takeover_control",
          action: "resume_now",
          scope: "room",
          roomId: "A",
          pauseId: "p-1",
          faultStopToken: "ft-room-a-1",
        }),
      ).toThrow();
      expect(sentPayloads).toHaveLength(0);

      // Explicit unpaused listener_unavailable fault stop WITH faultStopToken IS accepted
      // and forwards fault_stop_token on the wire while normalizing readback tokens.
      const faultRes = (await send({
        type: "human_takeover_control",
        action: "stop_control",
        scope: "room",
        roomId: "A",
        reason: "listener_unavailable",
        faultStopToken: "ft-room-a-1",
        monitorGeneration: 4,
      })) as {
        ok: boolean;
        snapshot?: {
          humanTakeover?: {
            faultStopToken?: string;
            roomStates?: Record<string, { faultStopToken?: string }>;
          };
        };
      };
      expect(faultRes.ok).toBe(true);
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]).toEqual({
        action: "stop_control",
        scope: "room",
        room_id: "A",
        reason: "listener_unavailable",
        fault_stop_token: "ft-room-a-1",
        monitor_generation: 4,
      });
      expect(faultRes.snapshot?.humanTakeover?.faultStopToken).toBe(
        "ft-device-1",
      );
      expect(
        faultRes.snapshot?.humanTakeover?.roomStates?.A?.faultStopToken,
      ).toBe("ft-room-a-1");
    } finally {
      cleanup();
    }
  });

  it("fans out SSE snapshots to in-process listeners independently of renderer unsubscribe and normalizes optional Watch PiP metadata", async () => {
    const normalized = normalizeOpenKitchenSnapshot({
      available: true,
      pack_installed: true,
      airgap_enabled: false,
      sessions: [
        {
          session_id: "ok-meta-1",
          state: "browsing",
          domain: "github.com",
          frame_seq: 3,
          can_take_over: true,
          interactive: false,
          isolated: true,
          updated_at: "2026-12-26T00:00:00Z",
          env_color: "#3b82f6",
          env_label: "Work",
          vault_fill_active: true,
        },
      ],
      updated_at: "2026-12-26T00:00:00Z",
    });
    expect(normalized.sessions[0]?.envColor).toBe("#3b82f6");
    expect(normalized.sessions[0]?.envLabel).toBe("Work");
    expect(normalized.sessions[0]?.vaultFillActive).toBe(true);

    const fixture = createTestDaemonControlFixture("ok-multi-sse-");
    const { stateDir: tmpDir, sockPath } = fixture;
    let sseConnections = 0;
    let sseResponse: http.ServerResponse | undefined;
    const server = http.createServer((req, res) => {
      if (req.url === "/open-kitchen/events") {
        sseConnections += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        sseResponse = res;
        res.write(
          `data: ${JSON.stringify({
            daemon_instance_id: "ok-multi",
            state_seq: 1,
            available: true,
            pack_installed: true,
            airgap_enabled: false,
            sessions: [],
            human_takeover: {
              status: "idle",
              paused: false,
              manual_hold: false,
              remaining_ms: 0,
              resume_delay_ms: 3000,
              active_operations: 0,
              updated_at: "2026-12-26T00:00:00Z",
            },
            updated_at: "2026-12-26T00:00:00Z",
          })}\n\n`,
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await listenControlServer(server, sockPath);
      const bridge = new OpenKitchenBridge({
        requestDaemon: async () => ({
          status: 200,
          body: { ok: true, data: {} },
        }),
        resolveStateDirectory: () => tmpDir,
        platform: process.platform,
        isAirgapEnabled: () => false,
      });

      const rendererEvents: number[] = [];
      const pipEvents: number[] = [];
      bridge.startEventStream((snap) => {
        if (snap.stateSeq !== undefined) rendererEvents.push(snap.stateSeq);
        return true;
      });
      const detachPip = bridge.addSnapshotListener((snap) => {
        if (snap.stateSeq !== undefined) pipEvents.push(snap.stateSeq);
      });

      await vi.waitFor(() => {
        expect(rendererEvents).toContain(1);
        expect(pipEvents).toContain(1);
      });
      expect(sseConnections).toBe(1);

      bridge.stopEventStream();
      sseResponse?.write(
        `data: ${JSON.stringify({
          daemon_instance_id: "ok-multi",
          state_seq: 2,
          available: true,
          pack_installed: true,
          airgap_enabled: false,
          sessions: [],
          human_takeover: {
            status: "idle",
            paused: false,
            manual_hold: false,
            remaining_ms: 0,
            resume_delay_ms: 3000,
            active_operations: 0,
            updated_at: "2026-12-26T00:00:01Z",
          },
          updated_at: "2026-12-26T00:00:01Z",
        })}\n\n`,
      );
      await vi.waitFor(() => {
        expect(pipEvents).toContain(2);
      });
      expect(rendererEvents).not.toContain(2);

      detachPip();
    } finally {
      sseResponse?.end();
      await closeControlServer(server);
      fixture.cleanup();
    }
  });

  it("normalizes native_cua_pip bounds and cross-platform CUA session metadata and forwards watch-pip policy PUT", async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const bridge = new OpenKitchenBridge({
      requestDaemon: async (method, reqPath, body) => {
        calls.push({ method, path: reqPath, body });
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              available: true,
              pack_installed: true,
              airgap_enabled: false,
              native_cua_pip: {
                supported: true,
                active: true,
                visible: true,
                task_count: 2,
                corner: 3,
                bounds: { x: 1080, y: 650, width: 340, height: 226 },
              },
              sessions: [
                {
                  session_id: "cua-watch:win-1",
                  source_kind: "cua",
                  app_name: "Calculator",
                  bundle_id: "com.apple.calculator",
                  state: "browsing",
                  frame_seq: 4,
                  can_take_over: true,
                  interactive: false,
                  isolated: false,
                  feed_status: "input_yield",
                  feed_degraded: false,
                  input_yield_until: "2026-12-26T12:00:02Z",
                  updated_at: "2026-12-26T12:00:00Z",
                },
              ],
              updated_at: "2026-12-26T12:00:00Z",
            },
          },
        };
      },
      isAirgapEnabled: () => false,
    });

    const snap = await bridge.getState();
    expect(snap.nativeCuaPip).toEqual({
      supported: true,
      active: true,
      visible: true,
      taskCount: 2,
      corner: 3,
      bounds: { x: 1080, y: 650, width: 340, height: 226 },
    });
    expect(snap.sessions[0]).toMatchObject({
      sessionId: "cua-watch:win-1",
      sourceKind: "cua",
      appName: "Calculator",
      feedStatus: "input_yield",
      feedDegraded: false,
      inputYieldUntil: "2026-12-26T12:00:02Z",
    });

    const synced = await bridge.syncWatchPipPolicy({
      autoShow: true,
      alwaysOnTop: false,
      hideInFullscreen: true,
      contentProtection: true,
      locked: true,
      privacyVeil: true,
      privacyReason: "locked",
      airgapPaused: false,
      watchPipVisible: true,
      avoidRect: { x: 960, y: 500, width: 380, height: 250 },
      nativePipCapable: true,
    });
    expect(synced).toBe(true);
    expect(calls.at(-1)).toEqual({
      method: "PUT",
      path: "/open-kitchen/watch-pip/policy",
      body: {
        auto_show: true,
        always_on_top: false,
        hide_in_fullscreen: true,
        content_protection: true,
        locked: true,
        privacy_veil: true,
        privacy_reason: "locked",
        airgap_paused: false,
        watch_pip_visible: true,
        avoid_rect: { x: 960, y: 500, width: 380, height: 250 },
        native_pip_capable: true,
      },
    });
  });

  it("returns false from syncWatchPipPolicy on non-2xx or daemon error so policy syncer replays on reconnect", async () => {
    let mode: "offline" | "error" | "ok" = "offline";
    const bridge = new OpenKitchenBridge({
      requestDaemon: async () => {
        if (mode === "offline") {
          throw new Error("ENOENT");
        }
        if (mode === "error") {
          return { status: 503, body: { ok: false } };
        }
        return { status: 200, body: { ok: true, data: {} } };
      },
      isAirgapEnabled: () => false,
    });

    expect(await bridge.syncWatchPipPolicy({ locked: true })).toBe(false);
    mode = "error";
    expect(await bridge.syncWatchPipPolicy({ locked: true })).toBe(false);
    mode = "ok";
    expect(await bridge.syncWatchPipPolicy({ locked: true })).toBe(true);
  });
});
