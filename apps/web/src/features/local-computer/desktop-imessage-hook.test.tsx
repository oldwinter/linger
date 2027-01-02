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
    expect(latest?.error).toBe("failed");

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

    // Newer set2 resolves first -> applied, pending stays true while set1 is still in-flight.
    await act(async () => {
      resolvers[1]!({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: ["+15550001", "+15550002"] },
      });
      await p2;
    });
    expect(latest?.status?.handles).toEqual(["+15550001", "+15550002"]);
    expect(latest?.pending).toBe(true);

    // Older set1 resolves second -> must NOT clobber set2, pending becomes false.
    await act(async () => {
      resolvers[0]!({
        ok: true,
        status: { ...CONNECTED_STATUS, handles: ["+15550001"] },
      });
      await p1;
    });
    expect(latest?.status?.handles).toEqual(["+15550001", "+15550002"]);
    expect(latest?.pending).toBe(false);

    view.unmount();
  });
});
