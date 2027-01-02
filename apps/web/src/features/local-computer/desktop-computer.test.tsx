// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ComputerDetail } from "./computer-detail";
import {
  type DesktopComputerStatus,
  useDesktopComputer,
} from "./desktop-computer";
import { DesktopComputerSetup } from "./desktop-computer-setup";

const RAW_LEAKY_IPC_ERROR =
  "Error invoking remote method 'desktop.computer.enroll': open /Users/demo/.lingerx/daemon.key http://127.0.0.1:48220/?token=Bearer%20sk-demo-secret123";
const LEAK_PATTERN =
  /\/Users\/demo|daemon\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123|Error invoking remote method/;

function renderWithProviders(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = createTestTeamHubRuntime();
  return render(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>{children}</MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    ),
  });
}

function DesktopSetupHarness() {
  const desktop = useDesktopComputer();
  if (!desktop) return null;
  return (
    <div>
      <span data-testid="settled">{String(desktop.settled)}</span>
      <button onClick={() => void desktop.recheckRuntimeHealth()} type="button">
        Recheck health
      </button>
      <DesktopComputerSetup desktop={desktop} />
    </div>
  );
}

const OFFLINE_COMPUTER: TeamHubLocalComputerPage["items"][number] = {
  active_operations: 0,
  computer_id: "this-mac",
  display_name: "Studio Mac",
  platform: "darwin",
  runtimes: [{ models: [], status: "ready", type: "codex" }],
  status: "offline",
  upgrade_required: false,
  workspace_grants: [],
};

afterEach(async () => {
  cleanup();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  await setLanguage("en");
  vi.restoreAllMocks();
});

describe("useDesktopComputer resilience and redaction (#3689)", () => {
  it("redacts raw Electron IPC errors in connect, refreshStatus, and recheckRuntimeHealth across en and zh-CN (P1-1)", async () => {
    const getStatus = vi
      .fn<() => Promise<DesktopComputerStatus>>()
      .mockResolvedValueOnce({
        activeOperations: 0,
        bridge: "disconnected",
        computerId: "this-mac",
        runtime: "ready",
      })
      .mockRejectedValueOnce(
        Object.assign(new Error(RAW_LEAKY_IPC_ERROR), { code: "toString" }),
      );
    const enroll = vi.fn(async () => {
      throw Object.assign(new Error(RAW_LEAKY_IPC_ERROR), {
        code: "constructor",
      });
    });

    Object.assign(window, {
      lingerDesktop: {
        computer: {
          enroll,
          getStatus,
          onStatus: vi.fn(() => () => {}),
        },
      },
    });

    const { unmount } = renderWithProviders(
      <ComputerDetail
        agents={[]}
        computer={OFFLINE_COMPUTER}
        tenantId="tenant-1"
      />,
    );

    expect(await screen.findByText("This computer")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Reconnect this computer" }),
    );
    const connectAlert = await screen.findByRole("alert");
    expect(connectAlert).toHaveTextContent("Could not connect");
    expect(connectAlert.textContent).not.toMatch(LEAK_PATTERN);

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      zhCN.computers.couldNotConnect,
    );
    expect(screen.getByRole("alert").textContent).not.toMatch(LEAK_PATTERN);

    fireEvent.click(
      screen.getByRole("button", { name: zhCN.computers.checkStatus }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        zhCN.computers.couldNotCheck,
      );
    });
    expect(screen.getByRole("alert").textContent).not.toMatch(LEAK_PATTERN);

    await act(async () => {
      await setLanguage("en");
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check");
    expect(screen.getByRole("alert").textContent).not.toMatch(LEAK_PATTERN);
    unmount();

    // Verify DesktopComputerSetup + recheckRuntimeHealth also redact raw IPC messages.
    const recheckRuntimeHealth = vi.fn(async () => {
      throw new Error(RAW_LEAKY_IPC_ERROR);
    });
    Object.assign(window, {
      lingerDesktop: {
        computer: {
          enroll: vi.fn(async () => {
            throw new Error(RAW_LEAKY_IPC_ERROR);
          }),
          getStatus: vi.fn(async () => ({
            activeOperations: 0,
            bridge: "disconnected",
            runtime: "ready",
          })),
          onStatus: vi.fn(() => () => {}),
          recheckRuntimeHealth,
        },
      },
    });

    renderWithProviders(<DesktopSetupHarness />);
    const connectBtn = await screen.findByRole("button", {
      name: "Connect this computer",
    });
    fireEvent.click(connectBtn);
    const setupAlert = await screen.findByRole("alert");
    expect(setupAlert).toHaveTextContent("Could not connect");
    expect(setupAlert.textContent).not.toMatch(LEAK_PATTERN);

    fireEvent.click(screen.getByRole("button", { name: "Recheck health" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check");
    });
    expect(screen.getByRole("alert").textContent).not.toMatch(LEAK_PATTERN);
  });

  it("enforces synchronous ref concurrency locks on connect, refreshStatus, and recheckRuntimeHealth and unlocks after resolve, reject, and sync throw (P1-2)", async () => {
    let resolveEnroll!: (value: { computerId: string }) => void;
    let rejectEnroll!: (reason: Error) => void;
    let enrollAttempt = 0;

    let resolveRefresh!: (value: DesktopComputerStatus) => void;
    let rejectRefresh!: (reason: Error) => void;
    let getStatusAttempt = 0;

    let resolveRecheck!: (value: {
      queued: boolean;
      outboundMessages: boolean;
    }) => void;
    let recheckAttempt = 0;

    const initialStatus: DesktopComputerStatus = {
      activeOperations: 0,
      bridge: "disconnected",
      computerId: "this-mac",
      runtime: "ready",
    };

    const enroll = vi.fn(() => {
      enrollAttempt += 1;
      if (enrollAttempt === 1) {
        return new Promise<{ computerId: string }>((resolve) => {
          resolveEnroll = resolve;
        });
      }
      if (enrollAttempt === 2) {
        return new Promise<{ computerId: string }>((_resolve, reject) => {
          rejectEnroll = reject;
        });
      }
      if (enrollAttempt === 3) {
        throw new Error(RAW_LEAKY_IPC_ERROR);
      }
      return Promise.resolve({ computerId: "this-mac" });
    });

    const getStatus = vi.fn(() => {
      getStatusAttempt += 1;
      if (getStatusAttempt === 1) return Promise.resolve(initialStatus);
      if (getStatusAttempt === 2) {
        return new Promise<DesktopComputerStatus>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      if (getStatusAttempt === 3) {
        return new Promise<DesktopComputerStatus>((_resolve, reject) => {
          rejectRefresh = reject;
        });
      }
      if (getStatusAttempt === 4) {
        throw new Error(RAW_LEAKY_IPC_ERROR);
      }
      return Promise.resolve({
        ...initialStatus,
        bridge: "online",
      });
    });

    const recheckRuntimeHealth = vi.fn(() => {
      recheckAttempt += 1;
      if (recheckAttempt === 1) {
        return new Promise<{ queued: boolean; outboundMessages: boolean }>(
          (resolve) => {
            resolveRecheck = resolve;
          },
        );
      }
      if (recheckAttempt === 2) {
        throw new Error(RAW_LEAKY_IPC_ERROR);
      }
      return Promise.resolve({ queued: true, outboundMessages: true });
    });

    Object.assign(window, {
      lingerDesktop: {
        computer: {
          enroll,
          getStatus,
          onStatus: vi.fn(() => () => {}),
          recheckRuntimeHealth,
        },
      },
    });

    const { unmount } = renderWithProviders(
      <ComputerDetail
        agents={[]}
        computer={OFFLINE_COMPUTER}
        tenantId="tenant-1"
      />,
    );

    expect(await screen.findByText("This computer")).toBeVisible();
    const checkBtn = screen.getByRole("button", { name: "Check status" });
    const reconnectBtn = screen.getByRole("button", {
      name: "Reconnect this computer",
    });

    // Same-frame double-click on Check status emits strictly 1x getStatus IPC call.
    act(() => {
      checkBtn.click();
      checkBtn.click();
    });
    expect(getStatus).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveRefresh(initialStatus);
      await Promise.resolve();
    });
    await waitFor(() => expect(checkBtn).toBeEnabled());

    // Async rejection unlocks refreshStatus.
    act(() => {
      checkBtn.click();
      checkBtn.click();
    });
    expect(getStatus).toHaveBeenCalledTimes(3);
    await act(async () => {
      rejectRefresh(new Error(RAW_LEAKY_IPC_ERROR));
      await Promise.resolve();
    });
    await waitFor(() => expect(checkBtn).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check");

    // Synchronous throw unlocks refreshStatus cleanly.
    fireEvent.click(checkBtn);
    await waitFor(() => expect(checkBtn).toBeEnabled());
    expect(getStatus).toHaveBeenCalledTimes(4);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check");
    expect(screen.getByRole("alert").textContent).not.toMatch(LEAK_PATTERN);

    // Same-frame double-click on Reconnect emits strictly 1x enroll IPC call.
    act(() => {
      reconnectBtn.click();
      reconnectBtn.click();
    });
    expect(enroll).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveEnroll({ computerId: "this-mac" });
      await Promise.resolve();
    });
    await waitFor(() => expect(reconnectBtn).toBeEnabled());

    // Async rejection unlocks connect.
    act(() => {
      reconnectBtn.click();
      reconnectBtn.click();
    });
    expect(enroll).toHaveBeenCalledTimes(2);
    await act(async () => {
      rejectEnroll(new Error(RAW_LEAKY_IPC_ERROR));
      await Promise.resolve();
    });
    await waitFor(() => expect(reconnectBtn).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent("Could not connect");

    // Synchronous throw unlocks connect and allows a retry.
    fireEvent.click(reconnectBtn);
    await waitFor(() => expect(reconnectBtn).toBeEnabled());
    expect(enroll).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not connect");
    expect(screen.getByRole("alert").textContent).not.toMatch(LEAK_PATTERN);

    fireEvent.click(reconnectBtn);
    await waitFor(() => expect(enroll).toHaveBeenCalledTimes(4));
    unmount();

    // Verify recheckRuntimeHealth synchronous lock + sync throw unlock.
    renderWithProviders(<DesktopSetupHarness />);
    const recheckBtn = await screen.findByRole("button", {
      name: "Recheck health",
    });
    act(() => {
      recheckBtn.click();
      recheckBtn.click();
    });
    expect(recheckRuntimeHealth).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRecheck({ queued: true, outboundMessages: true });
      await Promise.resolve();
    });

    // Synchronous throw unlocks recheckRuntimeHealth.
    fireEvent.click(recheckBtn);
    await waitFor(() => expect(recheckRuntimeHealth).toHaveBeenCalledTimes(2));

    // Subsequent recheck succeeds.
    fireEvent.click(recheckBtn);
    await waitFor(() => expect(recheckRuntimeHealth).toHaveBeenCalledTimes(3));
  });

  it("degrades cleanly when getStatus or onStatus throws synchronously or returns non-function unsubscribes (P1-4)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const offReturn of [
      undefined,
      {},
      () => {
        throw new Error("unsubscribe boom");
      },
    ]) {
      Object.assign(window, {
        lingerDesktop: {
          computer: {
            enroll: vi.fn(),
            getStatus: vi.fn(() => {
              throw new Error(RAW_LEAKY_IPC_ERROR);
            }),
            onStatus: vi.fn(() => offReturn),
          },
        },
      });
      const { unmount } = renderWithProviders(<DesktopSetupHarness />);
      expect(await screen.findByTestId("settled")).toHaveTextContent("true");
      expect(() => unmount()).not.toThrow();
    }

    // Also handle synchronous throw inside onStatus itself.
    Object.assign(window, {
      lingerDesktop: {
        computer: {
          enroll: vi.fn(),
          getStatus: vi.fn(async () => ({
            activeOperations: 0,
            bridge: "online",
            runtime: "ready",
          })),
          onStatus: vi.fn(() => {
            throw new Error("onStatus boom");
          }),
        },
      },
    });
    const { unmount } = renderWithProviders(<DesktopSetupHarness />);
    expect(await screen.findByTestId("settled")).toHaveTextContent("true");
    expect(() => unmount()).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("ignores stale initial getStatus(), stale refreshStatus(), and array payloads after live onStatus() or enroll() in en and zh-CN (#3748 P1-B)", async () => {
    let resolveInitialGetStatus!: (status: DesktopComputerStatus) => void;
    let resolveRefreshStatus!: (status: DesktopComputerStatus) => void;
    let getStatusCalls = 0;
    const listeners = new Set<(status: DesktopComputerStatus) => void>();

    const getStatus = vi.fn(() => {
      getStatusCalls += 1;
      if (getStatusCalls === 1) {
        return new Promise<DesktopComputerStatus>((resolve) => {
          resolveInitialGetStatus = resolve;
        });
      }
      return new Promise<DesktopComputerStatus>((resolve) => {
        resolveRefreshStatus = resolve;
      });
    });

    Object.assign(window, {
      lingerDesktop: {
        computer: {
          enroll: vi.fn(async () => ({ computerId: "this-mac" })),
          getStatus,
          onStatus: vi.fn((cb: (status: DesktopComputerStatus) => void) => {
            listeners.add(cb);
            return () => listeners.delete(cb);
          }),
        },
      },
    });

    renderWithProviders(
      <ComputerDetail
        agents={[]}
        computer={OFFLINE_COMPUTER}
        tenantId="tenant-1"
      />,
    );

    await waitFor(() => expect(listeners.size).toBe(1));

    // Live onStatus pushes computerId before initial getStatus resolves.
    act(() => {
      for (const listener of listeners) {
        listener({
          activeOperations: 0,
          bridge: "disconnected",
          computerId: "this-mac",
          runtime: "ready",
        });
      }
    });
    expect(await screen.findByText("This computer")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Reconnect this computer" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Check status" })).toBeVisible();

    // Out-of-order stale initial getStatus missing computerId must NOT wipe controls.
    await act(async () => {
      resolveInitialGetStatus({
        activeOperations: 0,
        bridge: "disconnected",
        runtime: "ready",
      });
      await Promise.resolve();
    });
    expect(screen.getByText("This computer")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Reconnect this computer" }),
    ).toBeVisible();

    // Malformed array payload on onStatus must be rejected.
    act(() => {
      for (const listener of listeners) {
        listener([] as unknown as DesktopComputerStatus);
      }
    });
    expect(screen.getByText("This computer")).toBeVisible();

    // Trigger refreshStatus(), push live onStatus with computerId before refreshStatus resolves,
    // then resolve stale refreshStatus without computerId -> live computerId remains intact.
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    act(() => {
      for (const listener of listeners) {
        listener({
          activeOperations: 0,
          bridge: "disconnected",
          computerId: "this-mac",
          runtime: "ready",
        });
      }
    });
    await act(async () => {
      resolveRefreshStatus({
        activeOperations: 0,
        bridge: "disconnected",
        runtime: "ready",
      });
      await Promise.resolve();
    });
    expect(screen.getByText("This computer")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Reconnect this computer" }),
    ).toBeVisible();

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByText(zhCN.computers.thisComputerBadge)).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: zhCN.computers.reconnectThisComputer,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: zhCN.computers.checkStatus }),
    ).toBeVisible();
  });
});
