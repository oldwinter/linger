import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopIMessage,
  DesktopIMessageStatus,
} from "./desktop-imessage";
import { useDesktopIMessage } from "./desktop-imessage-hook";

const CONNECTED_STATUS: DesktopIMessageStatus = {
  enabled: true,
  handles: ["+14155550100"],
  runtime: "ready",
  fullDisk: "granted",
  messagesAutomation: "granted",
  iMessageSignedIn: "yes",
  iMessageAccount: "bot@icloud.com",
  ready: true,
  bridge: "running",
};

function HookHarness({
  onValue,
}: {
  readonly onValue: (value: DesktopIMessage | undefined) => void;
}) {
  const imessage = useDesktopIMessage();
  onValue(imessage);
  return (
    <div data-testid="state">
      {imessage
        ? JSON.stringify({
            enabled: imessage.status?.enabled,
            bridge: imessage.status?.bridge,
            account: imessage.status?.iMessageAccount,
            handles: imessage.status?.handles,
            error: imessage.error,
          })
        : "no-bridge"}
    </div>
  );
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("useDesktopIMessage bridge and snapshot resilience", () => {
  it("returns undefined when window.lingerDesktop.imessage is missing required methods", () => {
    const partialBridges: readonly unknown[] = [
      {},
      null,
      "bad",
      [],
      { getStatus: vi.fn() },
      { getStatus: vi.fn(), onStatus: vi.fn(), set: vi.fn() },
      {
        getStatus: "not-a-fn",
        onStatus: vi.fn(),
        set: vi.fn(),
        act: vi.fn(),
      },
    ];

    for (const candidate of partialBridges) {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        imessage: candidate,
      };
      let latest: DesktopIMessage | undefined;
      const view = render(<HookHarness onValue={(v) => (latest = v)} />);
      expect(latest).toBeUndefined();
      expect(screen.getByTestId("state")).toHaveTextContent("no-bridge");
      view.unmount();
    }
  });

  it("survives onStatus returning undefined, non-function, or throwing, and sync throws in getStatus/set/act", async () => {
    for (const onStatusImpl of [
      () => undefined,
      () => ({ notCallable: true }),
      () => {
        throw new Error("subscribe failed");
      },
      () => () => {
        throw new Error("unsubscribe failed");
      },
    ]) {
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        imessage: {
          getStatus: vi.fn(() => {
            throw new Error("sync getStatus boom");
          }),
          onStatus: vi.fn(onStatusImpl),
          set: vi.fn(() => {
            throw new Error("sync set boom");
          }),
          act: vi.fn(() => {
            throw new Error("sync act boom");
          }),
        },
      };

      let latest: DesktopIMessage | undefined;
      const view = render(<HookHarness onValue={(v) => (latest = v)} />);
      expect(latest).toBeDefined();

      let setResult = true;
      await act(async () => {
        setResult = await latest!.set({ enabled: true });
      });
      expect(setResult).toBe(false);
      expect(latest!.error).toBe("failed");

      await act(async () => {
        latest!.clearError();
        await latest!.act("retry_install");
      });
      expect(latest!.error).toBe("failed");

      expect(() => view.unmount()).not.toThrow();
    }
  });

  it("survives non-thenable returns from getStatus, set, and act", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      imessage: {
        getStatus: vi.fn(() => undefined),
        onStatus: vi.fn(() => undefined),
        set: vi.fn(() => undefined),
        act: vi.fn(() => ({ error: "ipc_timeout" })),
      },
    };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    expect(latest).toBeDefined();

    await act(async () => {
      const ok = await latest!.set({ enabled: true });
      expect(ok).toBe(false);
    });
    expect(latest!.error).toBe("failed");

    await act(async () => {
      latest!.clearError();
      await latest!.act("start_pairing");
    });
    expect(latest!.error).toBe("failed");
    expect(() => view.unmount()).not.toThrow();
  });

  it("preserves connected status when onStatus, getStatus, or act emit empty or error objects", async () => {
    let push: ((next: unknown) => void) | undefined;
    const api = {
      getStatus: vi.fn<() => Promise<unknown>>(async () => CONNECTED_STATUS),
      onStatus: vi.fn((cb: (next: unknown) => void) => {
        push = cb;
        return undefined;
      }),
      set: vi.fn(async () => ({ ok: true, status: CONNECTED_STATUS })),
      act: vi.fn<() => Promise<unknown>>(async () => ({})),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);

    await waitFor(() => expect(latest?.status?.bridge).toBe("running"));
    expect(latest?.status?.enabled).toBe(true);
    expect(latest?.status?.handles).toEqual(["+14155550100"]);
    expect(latest?.status?.iMessageAccount).toBe("bot@icloud.com");

    // Malformed onStatus events must be ignored and keep connected state intact.
    act(() => {
      push?.({});
      push?.({ error: "ipc_timeout" });
      push?.({ bad: true });
    });
    expect(latest?.status).toEqual(CONNECTED_STATUS);

    // Malformed getStatus on window focus must not wipe connected state.
    api.getStatus.mockResolvedValueOnce({});
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(latest?.status).toEqual(CONNECTED_STATUS);

    // Malformed act() response sets error="failed" while keeping connected status.
    await act(async () => {
      await latest!.act("start_pairing");
    });
    expect(latest?.error).toBe("failed");
    expect(latest?.status).toEqual(CONNECTED_STATUS);

    api.act.mockResolvedValueOnce({ error: "ipc_timeout" });
    await act(async () => {
      latest!.clearError();
      await latest!.act("retry_install");
    });
    expect(latest?.error).toBe("failed");
    expect(latest?.status).toEqual(CONNECTED_STATUS);

    expect(() => view.unmount()).not.toThrow();
  });

  it("discards stale out-of-order getStatus() snapshots after set(), act(), and onStatus()", async () => {
    let push: ((next: unknown) => void) | undefined;
    const pendingGetStatus: Array<(value: DesktopIMessageStatus) => void> = [];
    const api = {
      getStatus: vi.fn(
        () =>
          new Promise<DesktopIMessageStatus>((resolve) => {
            pendingGetStatus.push(resolve);
          }),
      ),
      onStatus: vi.fn((cb: (next: unknown) => void) => {
        push = cb;
        return () => {
          push = undefined;
        };
      }),
      set: vi.fn(
        async (patch: { enabled?: boolean; handles?: readonly string[] }) => ({
          ok: true as const,
          status: {
            ...CONNECTED_STATUS,
            ...(typeof patch.enabled === "boolean"
              ? {
                  enabled: patch.enabled,
                  bridge: patch.enabled
                    ? ("running" as const)
                    : ("stopped" as const),
                }
              : {}),
            ...(Array.isArray(patch.handles) ? { handles: patch.handles } : {}),
          },
        }),
      ),
      act: vi.fn(async () => ({
        ...CONNECTED_STATUS,
        pairing: { code: "7788", expiresAt: "2027-01-02T00:00:00Z" },
      })),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    expect(pendingGetStatus).toHaveLength(1);

    // Resolve initial getStatus cleanly.
    await act(async () => {
      pendingGetStatus.shift()!(CONNECTED_STATUS);
      await Promise.resolve();
    });
    expect(latest?.status?.enabled).toBe(true);
    expect(latest?.status?.handles).toEqual(["+14155550100"]);

    // 1. Focus starts a slow getStatus(); user disables iMessage via set({ enabled: false }).
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(pendingGetStatus).toHaveLength(1);
    const staleBeforeDisable = pendingGetStatus.shift()!;

    await act(async () => {
      const ok = await latest!.set({ enabled: false });
      expect(ok).toBe(true);
    });
    expect(latest?.status?.enabled).toBe(false);

    // Resolving the earlier getStatus() MUST NOT flip enabled back to true.
    await act(async () => {
      staleBeforeDisable(CONNECTED_STATUS);
      await Promise.resolve();
    });
    expect(latest?.status?.enabled).toBe(false);

    // 2. Focus starts a slow getStatus(); user deletes handle via set({ handles: [] }).
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const staleBeforeDelete = pendingGetStatus.shift()!;

    await act(async () => {
      const ok = await latest!.set({ handles: [] });
      expect(ok).toBe(true);
    });
    expect(latest?.status?.handles).toEqual([]);

    // Earlier getStatus() MUST NOT resurrect "+14155550100".
    await act(async () => {
      staleBeforeDelete(CONNECTED_STATUS);
      await Promise.resolve();
    });
    expect(latest?.status?.handles).toEqual([]);

    // 3. Focus starts a slow getStatus(); act("start_pairing") completes with pairing code.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const staleBeforeAct = pendingGetStatus.shift()!;

    await act(async () => {
      await latest!.act("start_pairing");
    });
    expect(latest?.status?.pairing?.code).toBe("7788");

    await act(async () => {
      staleBeforeAct(CONNECTED_STATUS);
      await Promise.resolve();
    });
    expect(latest?.status?.pairing?.code).toBe("7788");

    // 4. Focus starts a slow getStatus(); onStatus pushes signed_out.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const staleBeforePush = pendingGetStatus.shift()!;

    act(() => {
      push?.({
        ...CONNECTED_STATUS,
        bridge: "signed_out",
        iMessageSignedIn: "no",
        ready: false,
      });
    });
    expect(latest?.status?.bridge).toBe("signed_out");

    await act(async () => {
      staleBeforePush(CONNECTED_STATUS);
      await Promise.resolve();
    });
    expect(latest?.status?.bridge).toBe("signed_out");

    view.unmount();
  });

  it("applies authoritative set() result when onStatus arrives mid-flight and honors subsequent onStatus pushes", async () => {
    let push: ((next: unknown) => void) | undefined;
    let resolveSet!: (value: {
      ok: true;
      status: DesktopIMessageStatus;
    }) => void;
    const api = {
      getStatus: vi.fn(async () => CONNECTED_STATUS),
      onStatus: vi.fn((cb: (next: unknown) => void) => {
        push = cb;
        return () => {
          push = undefined;
        };
      }),
      set: vi.fn(
        () =>
          new Promise<{ ok: true; status: DesktopIMessageStatus }>(
            (resolve) => {
              resolveSet = resolve;
            },
          ),
      ),
      act: vi.fn(async () => CONNECTED_STATUS),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    await waitFor(() => expect(latest?.status?.enabled).toBe(true));

    let setPromise!: Promise<boolean>;
    act(() => {
      setPromise = latest!.set({ enabled: false });
    });
    expect(latest?.pending).toBe(true);

    // Earlier queued onStatus push arrives while set({ enabled: false }) is pending.
    act(() => {
      push?.({
        ...CONNECTED_STATUS,
        enabled: true,
        bridge: "starting",
        ready: false,
      });
    });
    expect(latest?.status?.bridge).toBe("starting");

    // Authoritative set() result MUST still be applied.
    let setOk = false;
    await act(async () => {
      resolveSet({
        ok: true,
        status: {
          ...CONNECTED_STATUS,
          enabled: false,
          bridge: "stopped",
          ready: false,
        },
      });
      setOk = await setPromise;
    });
    expect(setOk).toBe(true);
    expect(latest?.pending).toBe(false);
    expect(latest?.status?.enabled).toBe(false);
    expect(latest?.status?.bridge).toBe("stopped");

    // A later onStatus push after set() settles applies normally.
    act(() => {
      push?.({
        ...CONNECTED_STATUS,
        enabled: true,
        bridge: "running",
        ready: true,
      });
    });
    expect(latest?.status?.enabled).toBe(true);
    expect(latest?.status?.bridge).toBe("running");

    view.unmount();
  });

  it("applies authoritative set() result when a concurrent act() rejects or returns malformed data", async () => {
    let resolveSet!: (value: {
      ok: true;
      status: DesktopIMessageStatus;
    }) => void;
    let rejectAct!: (reason?: unknown) => void;
    const api = {
      getStatus: vi.fn(async () => CONNECTED_STATUS),
      onStatus: vi.fn(() => () => {}),
      set: vi.fn(
        () =>
          new Promise<{ ok: true; status: DesktopIMessageStatus }>(
            (resolve) => {
              resolveSet = resolve;
            },
          ),
      ),
      act: vi.fn(
        () =>
          new Promise<unknown>((_resolve, reject) => {
            rejectAct = reject;
          }),
      ),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    await waitFor(() =>
      expect(latest?.status?.handles).toEqual(["+14155550100"]),
    );

    let setPromise!: Promise<boolean>;
    let actPromise!: Promise<void>;
    act(() => {
      setPromise = latest!.set({ handles: [] });
      actPromise = latest!.act("retry_install");
    });

    await act(async () => {
      rejectAct(new Error("retry failed"));
      await actPromise;
    });
    expect(latest?.error).toBeUndefined();

    let setOk = false;
    await act(async () => {
      resolveSet({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: [] },
      });
      setOk = await setPromise;
    });
    expect(setOk).toBe(true);
    expect(latest?.status?.handles).toEqual([]);
    expect(latest?.error).toBeUndefined();

    view.unmount();
  });

  it("keeps pending true across overlapping set() calls and honors the newer set() when responses arrive out of order", async () => {
    const resolvers: Array<
      (value: { ok: true; status: DesktopIMessageStatus }) => void
    > = [];
    const api = {
      getStatus: vi.fn(async () => CONNECTED_STATUS),
      onStatus: vi.fn(() => () => {}),
      set: vi.fn(
        () =>
          new Promise<{ ok: true; status: DesktopIMessageStatus }>(
            (resolve) => {
              resolvers.push(resolve);
            },
          ),
      ),
      act: vi.fn(async () => CONNECTED_STATUS),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    await waitFor(() => expect(latest?.status?.enabled).toBe(true));

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = latest!.set({ handles: ["+15550001"] });
      p2 = latest!.set({ handles: ["+15550001", "+15550002"] });
    });
    expect(resolvers).toHaveLength(2);
    expect(latest?.pending).toBe(true);

    // Newer set2 resolves first -> applied (returns true), pending stays true while set1 is still in-flight.
    let p2Ok = false;
    await act(async () => {
      resolvers[1]!({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: ["+15550001", "+15550002"] },
      });
      p2Ok = await p2;
    });
    expect(p2Ok).toBe(true);
    expect(latest?.status?.handles).toEqual(["+15550001", "+15550002"]);
    expect(latest?.pending).toBe(true);

    // Older set1 resolves second -> skipped (returns false), must NOT clobber set2, pending becomes false.
    let p1Ok = true;
    await act(async () => {
      resolvers[0]!({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: ["+15550001"] },
      });
      p1Ok = await p1;
    });
    expect(p1Ok).toBe(false);
    expect(latest?.status?.handles).toEqual(["+15550001", "+15550002"]);
    expect(latest?.pending).toBe(false);

    view.unmount();
  });

  it("returns false from set() when unmounted before resolution", async () => {
    let resolveSet!: (value: {
      ok: true;
      status: DesktopIMessageStatus;
    }) => void;
    const api = {
      getStatus: vi.fn(async () => CONNECTED_STATUS),
      onStatus: vi.fn(() => () => {}),
      set: vi.fn(
        () =>
          new Promise<{ ok: true; status: DesktopIMessageStatus }>(
            (resolve) => {
              resolveSet = resolve;
            },
          ),
      ),
      act: vi.fn(async () => CONNECTED_STATUS),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    await waitFor(() => expect(latest?.status?.enabled).toBe(true));

    let setPromise!: Promise<boolean>;
    act(() => {
      setPromise = latest!.set({ handles: ["+15550100"] });
    });

    view.unmount();

    let setOk = true;
    await act(async () => {
      resolveSet({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: ["+15550100"] },
      });
      setOk = await setPromise;
    });
    expect(setOk).toBe(false);
  });

  it("applies authoritative set() result and returns true when a concurrent succeeding act() resolves first with a stale snapshot", async () => {
    let resolveSet!: (value: {
      ok: true;
      status: DesktopIMessageStatus;
    }) => void;
    const actResolvers: Array<(value: DesktopIMessageStatus) => void> = [];
    const api = {
      getStatus: vi.fn(async () => CONNECTED_STATUS),
      onStatus: vi.fn(() => () => {}),
      set: vi.fn(
        () =>
          new Promise<{ ok: true; status: DesktopIMessageStatus }>(
            (resolve) => {
              resolveSet = resolve;
            },
          ),
      ),
      act: vi.fn(
        () =>
          new Promise<DesktopIMessageStatus>((resolve) => {
            actResolvers.push(resolve);
          }),
      ),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    await waitFor(() =>
      expect(latest?.status?.handles).toEqual(["+14155550100"]),
    );

    let setPromise!: Promise<boolean>;
    let actPromise!: Promise<void>;
    act(() => {
      setPromise = latest!.set({ handles: ["+15550100"] });
      actPromise = latest!.act("start_pairing");
    });

    // Concurrent succeeding act() resolves first with an older pre-write snapshot.
    await act(async () => {
      actResolvers.shift()!({
        ...CONNECTED_STATUS,
        handles: ["+14155550100"],
        pairing: { code: "9999", expiresAt: "2027-01-02T00:00:00Z" },
      });
      await actPromise;
    });
    // Must not flash stale pairing snapshot over in-flight set().
    expect(latest?.status?.pairing).toBeUndefined();

    // Authoritative set() resolves next -> must apply and return true.
    let setOk = false;
    await act(async () => {
      resolveSet({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: ["+15550100"] },
      });
      setOk = await setPromise;
    });
    expect(setOk).toBe(true);
    expect(latest?.status?.handles).toEqual(["+15550100"]);

    // A later standalone act() when no set() is in-flight applies normally.
    let followUpAct!: Promise<void>;
    act(() => {
      followUpAct = latest!.act("start_pairing");
    });
    await act(async () => {
      actResolvers.shift()!({
        ...CONNECTED_STATUS,
        handles: ["+15550100"],
        pairing: { code: "4321", expiresAt: "2027-01-02T00:00:00Z" },
      });
      await followUpAct;
    });
    expect(latest?.status?.pairing?.code).toBe("4321");

    view.unmount();
  });

  it("suppresses stale errors from an older overlapping set() after a newer set() succeeds", async () => {
    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly settleStale: (
        resolve: (value: unknown) => void,
        reject: (reason?: unknown) => void,
      ) => void;
    }> = [
      {
        name: "error payload",
        settleStale: (resolve) =>
          resolve({ ok: false, code: "invalid_handle" }),
      },
      {
        name: "malformed status",
        settleStale: (resolve) => resolve({ ok: true, status: {} }),
      },
      {
        name: "rejected promise",
        settleStale: (_resolve, reject) => reject(new Error("stale set boom")),
      },
    ];

    for (const scenario of scenarios) {
      const deferreds: Array<{
        resolve: (value: unknown) => void;
        reject: (reason?: unknown) => void;
      }> = [];
      const api = {
        getStatus: vi.fn(async () => CONNECTED_STATUS),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(
          () =>
            new Promise<unknown>((resolve, reject) => {
              deferreds.push({ resolve, reject });
            }),
        ),
        act: vi.fn(async () => CONNECTED_STATUS),
      };
      (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

      let latest: DesktopIMessage | undefined;
      const view = render(<HookHarness onValue={(v) => (latest = v)} />);
      await waitFor(() => expect(latest?.status?.enabled).toBe(true));

      let p1!: Promise<boolean>;
      let p2!: Promise<boolean>;
      act(() => {
        p1 = latest!.set({ handles: ["+15550001"] });
        p2 = latest!.set({ handles: ["+15550001", "+15550002"] });
      });
      expect(deferreds).toHaveLength(2);

      let p2Ok = false;
      await act(async () => {
        deferreds[1]!.resolve({
          ok: true,
          status: {
            ...CONNECTED_STATUS,
            handles: ["+15550001", "+15550002"],
          },
        });
        p2Ok = await p2;
      });
      expect(p2Ok).toBe(true);
      expect(latest?.status?.handles).toEqual(["+15550001", "+15550002"]);
      expect(latest?.error).toBeUndefined();

      let p1Ok = true;
      await act(async () => {
        scenario.settleStale(deferreds[0]!.resolve, deferreds[0]!.reject);
        p1Ok = await p1;
      });
      expect(p1Ok, scenario.name).toBe(false);
      expect(latest?.status?.handles, scenario.name).toEqual([
        "+15550001",
        "+15550002",
      ]);
      expect(latest?.error, scenario.name).toBeUndefined();
      expect(latest?.pending, scenario.name).toBe(false);

      view.unmount();
    }
  });

  it("keeps a newer set() error intact when an older overlapping set() succeeds later", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const api = {
      getStatus: vi.fn(async () => CONNECTED_STATUS),
      onStatus: vi.fn(() => () => {}),
      set: vi.fn(
        () =>
          new Promise<unknown>((resolve) => {
            resolvers.push(resolve);
          }),
      ),
      act: vi.fn(async () => CONNECTED_STATUS),
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

    let latest: DesktopIMessage | undefined;
    const view = render(<HookHarness onValue={(v) => (latest = v)} />);
    await waitFor(() => expect(latest?.status?.enabled).toBe(true));

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = latest!.set({ handles: ["+15550001"] });
      p2 = latest!.set({ handles: ["bad-handle"] });
    });

    let p2Ok = true;
    await act(async () => {
      resolvers[1]!({ ok: false, code: "invalid_handle" });
      p2Ok = await p2;
    });
    expect(p2Ok).toBe(false);
    expect(latest?.error).toBe("invalid_handle");

    let p1Ok = false;
    await act(async () => {
      resolvers[0]!({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: ["+15550001"] },
      });
      p1Ok = await p1;
    });
    expect(p1Ok).toBe(true);
    expect(latest?.status?.handles).toEqual(["+15550001"]);
    expect(latest?.error).toBe("invalid_handle");

    view.unmount();
  });

  it("suppresses stale errors when auto start_pairing races with user toggling iMessage off", async () => {
    const failureModes: ReadonlyArray<{
      readonly name: string;
      readonly settleAct: (
        resolve: (value: unknown) => void,
        reject: (reason?: unknown) => void,
      ) => void;
    }> = [
      {
        name: "rejected act",
        settleAct: (_resolve, reject) =>
          reject(new Error("pairing cancelled on disable")),
      },
      {
        name: "ok:false act",
        settleAct: (resolve) => resolve({ ok: false, code: "failed" }),
      },
      {
        name: "malformed act",
        settleAct: (resolve) => resolve({}),
      },
    ];

    const disabledStatus: DesktopIMessageStatus = {
      ...CONNECTED_STATUS,
      enabled: false,
      bridge: "stopped",
      ready: false,
    };

    for (const mode of failureModes) {
      // Variant A: act("start_pairing") fails while set({ enabled: false }) is in-flight, then set succeeds.
      {
        let resolveSet!: (value: unknown) => void;
        let resolveAct!: (value: unknown) => void;
        let rejectAct!: (reason?: unknown) => void;
        const api = {
          getStatus: vi.fn(async () => CONNECTED_STATUS),
          onStatus: vi.fn(() => () => {}),
          set: vi.fn(
            () =>
              new Promise<unknown>((resolve) => {
                resolveSet = resolve;
              }),
          ),
          act: vi.fn(
            () =>
              new Promise<unknown>((resolve, reject) => {
                resolveAct = resolve;
                rejectAct = reject;
              }),
          ),
        };
        (window as { lingerDesktop?: unknown }).lingerDesktop = {
          imessage: api,
        };

        let latest: DesktopIMessage | undefined;
        const view = render(<HookHarness onValue={(v) => (latest = v)} />);
        await waitFor(() => expect(latest?.status?.enabled).toBe(true));

        let actPromise!: Promise<void>;
        let setPromise!: Promise<boolean>;
        act(() => {
          actPromise = latest!.act("start_pairing");
          setPromise = latest!.set({ enabled: false });
        });

        await act(async () => {
          mode.settleAct(resolveAct, rejectAct);
          await actPromise;
        });
        expect(
          latest?.error,
          `Variant A (${mode.name}) mid-flight`,
        ).toBeUndefined();

        let setOk = false;
        await act(async () => {
          resolveSet({ ok: true, status: disabledStatus });
          setOk = await setPromise;
        });
        expect(setOk, `Variant A (${mode.name})`).toBe(true);
        expect(latest?.status?.enabled, `Variant A (${mode.name})`).toBe(false);
        expect(latest?.error, `Variant A (${mode.name})`).toBeUndefined();

        view.unmount();
      }

      // Variant B: set({ enabled: false }) succeeds first, then in-flight act("start_pairing") fails.
      {
        let resolveSet!: (value: unknown) => void;
        let resolveAct!: (value: unknown) => void;
        let rejectAct!: (reason?: unknown) => void;
        const api = {
          getStatus: vi.fn(async () => CONNECTED_STATUS),
          onStatus: vi.fn(() => () => {}),
          set: vi.fn(
            () =>
              new Promise<unknown>((resolve) => {
                resolveSet = resolve;
              }),
          ),
          act: vi.fn(
            () =>
              new Promise<unknown>((resolve, reject) => {
                resolveAct = resolve;
                rejectAct = reject;
              }),
          ),
        };
        (window as { lingerDesktop?: unknown }).lingerDesktop = {
          imessage: api,
        };

        let latest: DesktopIMessage | undefined;
        const view = render(<HookHarness onValue={(v) => (latest = v)} />);
        await waitFor(() => expect(latest?.status?.enabled).toBe(true));

        let actPromise!: Promise<void>;
        let setPromise!: Promise<boolean>;
        act(() => {
          actPromise = latest!.act("start_pairing");
          setPromise = latest!.set({ enabled: false });
        });

        let setOk = false;
        await act(async () => {
          resolveSet({ ok: true, status: disabledStatus });
          setOk = await setPromise;
        });
        expect(setOk, `Variant B (${mode.name})`).toBe(true);
        expect(latest?.status?.enabled, `Variant B (${mode.name})`).toBe(false);
        expect(latest?.error, `Variant B (${mode.name})`).toBeUndefined();

        await act(async () => {
          mode.settleAct(resolveAct, rejectAct);
          await actPromise;
        });
        expect(
          latest?.status?.enabled,
          `Variant B (${mode.name}) after act`,
        ).toBe(false);
        expect(
          latest?.error,
          `Variant B (${mode.name}) after act`,
        ).toBeUndefined();

        view.unmount();
      }
    }

    // Variant C: act("start_pairing") fails before set({ enabled: false }) starts, then set clears error cleanly.
    {
      const api = {
        getStatus: vi.fn(async () => CONNECTED_STATUS),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(async () => ({ ok: true, status: disabledStatus })),
        act: vi.fn(async () => {
          throw new Error("pairing failed");
        }),
      };
      (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

      let latest: DesktopIMessage | undefined;
      const view = render(<HookHarness onValue={(v) => (latest = v)} />);
      await waitFor(() => expect(latest?.status?.enabled).toBe(true));

      await act(async () => {
        await latest!.act("start_pairing");
      });
      expect(latest?.error).toBe("failed");

      let setOk = false;
      await act(async () => {
        setOk = await latest!.set({ enabled: false });
      });
      expect(setOk).toBe(true);
      expect(latest?.status?.enabled).toBe(false);
      expect(latest?.error).toBeUndefined();

      view.unmount();
    }
  });

  it("ignores an act() started during an in-flight set() when it settles after set() finishes", async () => {
    const disabledStatus: DesktopIMessageStatus = {
      ...CONNECTED_STATUS,
      enabled: false,
      bridge: "stopped",
      ready: false,
    };

    const outcomes: ReadonlyArray<{
      readonly name: string;
      readonly settleAct: (
        resolve: (value: unknown) => void,
        reject: (reason?: unknown) => void,
      ) => void;
    }> = [
      {
        name: "stale success snapshot",
        settleAct: (resolve) =>
          resolve({
            ...CONNECTED_STATUS,
            enabled: true,
            pairing: { code: "8888", expiresAt: "2027-01-02T00:00:00Z" },
          }),
      },
      {
        name: "rejected failure",
        settleAct: (_resolve, reject) =>
          reject(new Error("late pairing failure")),
      },
      {
        name: "ok:false failure",
        settleAct: (resolve) => resolve({ ok: false, code: "failed" }),
      },
    ];

    for (const outcome of outcomes) {
      let resolveSet!: (value: unknown) => void;
      let resolveAct!: (value: unknown) => void;
      let rejectAct!: (reason?: unknown) => void;
      const api = {
        getStatus: vi.fn(async () => CONNECTED_STATUS),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(
          () =>
            new Promise<unknown>((resolve) => {
              resolveSet = resolve;
            }),
        ),
        act: vi.fn(
          () =>
            new Promise<unknown>((resolve, reject) => {
              resolveAct = resolve;
              rejectAct = reject;
            }),
        ),
      };
      (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

      let latest: DesktopIMessage | undefined;
      const view = render(<HookHarness onValue={(v) => (latest = v)} />);
      await waitFor(() => expect(latest?.status?.enabled).toBe(true));

      let setPromise!: Promise<boolean>;
      let actPromise!: Promise<void>;
      act(() => {
        setPromise = latest!.set({ enabled: false });
        actPromise = latest!.act("start_pairing");
      });

      let setOk = false;
      await act(async () => {
        resolveSet({ ok: true, status: disabledStatus });
        setOk = await setPromise;
      });
      expect(setOk, outcome.name).toBe(true);
      expect(latest?.status?.enabled, outcome.name).toBe(false);
      expect(latest?.error, outcome.name).toBeUndefined();

      await act(async () => {
        outcome.settleAct(resolveAct, rejectAct);
        await actPromise;
      });
      expect(latest?.status?.enabled, outcome.name).toBe(false);
      expect(latest?.status?.pairing, outcome.name).toBeUndefined();
      expect(latest?.error, outcome.name).toBeUndefined();

      view.unmount();
    }

    // Sync throw in act() during an in-flight set() also must not surface a stale error.
    {
      let resolveSet!: (value: unknown) => void;
      const api = {
        getStatus: vi.fn(async () => CONNECTED_STATUS),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(
          () =>
            new Promise<unknown>((resolve) => {
              resolveSet = resolve;
            }),
        ),
        act: vi.fn(() => {
          throw new Error("sync boom during set");
        }),
      };
      (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

      let latest: DesktopIMessage | undefined;
      const view = render(<HookHarness onValue={(v) => (latest = v)} />);
      await waitFor(() => expect(latest?.status?.enabled).toBe(true));

      let setPromise!: Promise<boolean>;
      await act(async () => {
        setPromise = latest!.set({ enabled: false });
        await latest!.act("start_pairing");
      });
      expect(latest?.error).toBeUndefined();

      let setOk = false;
      await act(async () => {
        resolveSet({ ok: true, status: disabledStatus });
        setOk = await setPromise;
      });
      expect(setOk).toBe(true);
      expect(latest?.status?.enabled).toBe(false);
      expect(latest?.error).toBeUndefined();

      view.unmount();
    }
  });

  it("suppresses stale errors from an older overlapping act() after a newer act() succeeds", async () => {
    const failureModes: ReadonlyArray<{
      readonly name: string;
      readonly settleAct1: (
        resolve: (value: unknown) => void,
        reject: (reason?: unknown) => void,
      ) => void;
    }> = [
      {
        name: "rejected act1",
        settleAct1: (_resolve, reject) =>
          reject(new Error("stale pairing failed")),
      },
      {
        name: "ok:false act1",
        settleAct1: (resolve) => resolve({ ok: false, code: "failed" }),
      },
      {
        name: "malformed act1",
        settleAct1: (resolve) => resolve({}),
      },
    ];

    for (const mode of failureModes) {
      const deferreds: Array<{
        resolve: (value: unknown) => void;
        reject: (reason?: unknown) => void;
      }> = [];
      const api = {
        getStatus: vi.fn(async () => CONNECTED_STATUS),
        onStatus: vi.fn(() => () => {}),
        set: vi.fn(async () => ({ ok: true, status: CONNECTED_STATUS })),
        act: vi.fn(
          () =>
            new Promise<unknown>((resolve, reject) => {
              deferreds.push({ resolve, reject });
            }),
        ),
      };
      (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };

      let latest: DesktopIMessage | undefined;
      const view = render(<HookHarness onValue={(v) => (latest = v)} />);
      await waitFor(() => expect(latest?.status?.enabled).toBe(true));

      let act1!: Promise<void>;
      let act2!: Promise<void>;
      act(() => {
        act1 = latest!.act("start_pairing");
        act2 = latest!.act("open_messages");
      });
      expect(deferreds).toHaveLength(2);

      // Newer act2 succeeds first.
      await act(async () => {
        deferreds[1]!.resolve({
          ...CONNECTED_STATUS,
          pairing: { code: "5555", expiresAt: "2027-01-02T00:00:00Z" },
        });
        await act2;
      });
      expect(latest?.status?.pairing?.code).toBe("5555");
      expect(latest?.error).toBeUndefined();

      // Older act1 fails late -> must not overwrite error or status.
      await act(async () => {
        mode.settleAct1(deferreds[0]!.resolve, deferreds[0]!.reject);
        await act1;
      });
      expect(latest?.status?.pairing?.code, mode.name).toBe("5555");
      expect(latest?.error, mode.name).toBeUndefined();

      view.unmount();
    }
  });
});
