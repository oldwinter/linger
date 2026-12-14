import { describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";
import { registerOpenKitchenIpcHandlers } from "./desktop-ipc-open-kitchen.js";
import {
  OpenKitchenBridge,
  normalizeOpenKitchenSnapshot,
  normalizeProfileSitesSnapshot,
} from "./open-kitchen.js";
import type { DaemonControlRequester } from "./local-vaults.js";

describe("OpenKitchenBridge & Desktop IPC", () => {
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

    cleanup();
  });
});
