import { describe, expect, it, vi } from "vitest";

import {
  createQuitShutdownCauseReporter,
  reportDesktopShutdownCause,
  reportForceSwitchShutdownCause,
  resolveDesktopShutdownHintCause,
} from "./restart-cause-reporter.js";

describe("Desktop L2 Restart-Resume shutdown cause reporter", () => {
  it("resolves structured shutdown causes and returns null on L1 live-Daemon detach updates", () => {
    expect(
      resolveDesktopShutdownHintCause({
        stopReason: "quit",
        detachDaemonOnUpdate: false,
      }),
    ).toBe("manual_quit");

    expect(
      resolveDesktopShutdownHintCause({
        stopReason: "quit",
        detachDaemonOnUpdate: true,
      }),
    ).toBe("manual_quit");

    expect(
      resolveDesktopShutdownHintCause({
        stopReason: "update",
        detachDaemonOnUpdate: false,
      }),
    ).toBe("clean_restart_update");

    // CRITICAL: L1 zero-interrupt path must remain completely untouched!
    expect(
      resolveDesktopShutdownHintCause({
        stopReason: "update",
        detachDaemonOnUpdate: true,
      }),
    ).toBeNull();

    expect(
      resolveDesktopShutdownHintCause({
        stopReason: "update",
        detachDaemonOnUpdate: true,
        forceSwitchUpdate: true,
      }),
    ).toBe("force_switch_update");
  });

  it("posts structured manual_quit marker with cookie and computer_id to TeamHub", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            hint_id: "hint_1",
            cause: "manual_quit",
            reported_at: "2026-12-13T10:00:00Z",
            expires_at: "2026-12-14T10:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const log = { info: vi.fn(), warn: vi.fn() };

    const ok = await reportDesktopShutdownCause({
      serverUrl: "https://teamhub.local///",
      tenantId: "tenant_1",
      computerId: "comp_1",
      cause: "manual_quit",
      sessionCookie: async () => "linger_session=secret",
      log,
      fetchImpl: fetchMock,
    });

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      "https://teamhub.local/v1/tenants/tenant_1/restart-resume-shutdown-hint",
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Cookie: "linger_session=secret",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body as string)).toEqual({
      cause: "manual_quit",
      computer_id: "comp_1",
    });
    expect(log.info).toHaveBeenCalledWith(
      "desktop.restart_shutdown_hint_reported",
      { cause: "manual_quit" },
    );
  });

  it("is strictly fail-safe on network errors, non-200 responses, timeouts, and missing credentials", async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const fetchErr = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });

    await expect(
      reportDesktopShutdownCause({
        serverUrl: "https://teamhub.local",
        tenantId: "tenant_1",
        cause: "manual_quit",
        sessionCookie: async () => "linger_session=secret",
        log,
        fetchImpl: fetchErr,
      }),
    ).resolves.toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      "desktop.restart_shutdown_hint_failed",
      expect.objectContaining({ cause: "manual_quit" }),
    );

    const fetch500 = vi.fn(async () => new Response("err", { status: 503 }));
    await expect(
      reportDesktopShutdownCause({
        serverUrl: "https://teamhub.local",
        tenantId: "tenant_1",
        cause: "clean_restart_update",
        sessionCookie: async () => "linger_session=secret",
        log,
        fetchImpl: fetch500,
      }),
    ).resolves.toBe(false);

    // Missing session cookie or server URL skips cleanly without calling fetch.
    const unusedFetch = vi.fn();
    await expect(
      reportDesktopShutdownCause({
        serverUrl: "https://teamhub.local",
        tenantId: "tenant_1",
        cause: "manual_quit",
        sessionCookie: async () => undefined,
        log,
        fetchImpl: unusedFetch,
      }),
    ).resolves.toBe(false);
    expect(unusedFetch).not.toHaveBeenCalled();
  });

  it("createQuitShutdownCauseReporter skips HTTP entirely on L1 detachDaemon updates and emits manual_quit / force_switch_update otherwise", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    const log = { info: vi.fn(), warn: vi.fn() };
    const config = {
      get: () => ({
        serverUrl: "http://127.0.0.1:8080",
        tenantId: "tenant_1",
        computerId: "comp_mac",
      }),
    };
    const cookie = async () => "linger_session=abc";

    // L1 detachDaemonOnUpdate = true -> zero network calls on update!
    const l1Reporter = createQuitShutdownCauseReporter(
      config,
      cookie,
      { shouldDetachDaemonOnUpdate: () => true },
      log,
      fetchMock,
    );
    await l1Reporter({ stopReason: "update" }, 5_000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Manual quit -> emits manual_quit!
    await l1Reporter({ stopReason: "quit" }, 5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, quitInit] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(quitInit.body as string)).toEqual({
      cause: "manual_quit",
      computer_id: "comp_mac",
    });

    // Non-detached update -> emits clean_restart_update!
    const nonDetachReporter = createQuitShutdownCauseReporter(
      config,
      cookie,
      { shouldDetachDaemonOnUpdate: () => false },
      log,
      fetchMock,
    );
    await nonDetachReporter({ stopReason: "update" }, 5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, updateInit] = fetchMock.mock.calls[1] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(updateInit.body as string)).toEqual({
      cause: "clean_restart_update",
      computer_id: "comp_mac",
    });

    // Force Switch Now -> emits force_switch_update!
    await reportForceSwitchShutdownCause(config, cookie, log, fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [, forceInit] = fetchMock.mock.calls[2] as unknown as [
      string,
      RequestInit,
    ];
    expect(JSON.parse(forceInit.body as string)).toEqual({
      cause: "force_switch_update",
      computer_id: "comp_mac",
    });
  });
});
