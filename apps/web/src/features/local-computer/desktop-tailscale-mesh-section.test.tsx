// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  buildMeshPeerCandidateUrl,
  type DesktopTailscaleMeshBridge,
  type DesktopTailscaleMeshCommand,
  type DesktopTailscaleMeshState,
} from "./desktop-tailscale-mesh";
import { DesktopTailscaleMeshSection } from "./desktop-tailscale-mesh-section";

function makeState(
  overrides: Partial<DesktopTailscaleMeshState> = {},
): DesktopTailscaleMeshState {
  return {
    mode: "local_hub",
    hubRunning: false,
    hubUrls: [
      "http://mac-mini.tail1234.ts.net:48220",
      "http://100.64.10.1:48220",
      "http://192.168.1.10:48220",
    ],
    hubEndpoints: [
      { url: "http://mac-mini.tail1234.ts.net:48220", kind: "tailscale" },
      { url: "http://100.64.10.1:48220", kind: "tailscale" },
      { url: "http://192.168.1.10:48220", kind: "lan" },
    ],
    lanAddresses: ["192.168.1.10"],
    currentServerUrl: "http://127.0.0.1:3000",
    hostName: "Mac Mini",
    hasLocalInstance: true,
    tailscale: {
      cliAvailable: true,
      running: true,
      selfIp: "100.64.10.1",
      dnsName: "mac-mini.tail1234.ts.net",
      addresses: ["100.64.10.1"],
      peers: [
        {
          id: "peer-1",
          hostName: "macbook-pro",
          dnsName: "macbook-pro.tail1234.ts.net",
          ip: "100.64.10.2",
          os: "macOS",
          online: true,
          self: false,
        },
      ],
    },
    config: { enabled: false, port: 48220, allowLan: true },
    activeConnections: 0,
    ...overrides,
  };
}

function makeBridge(initial: DesktopTailscaleMeshState) {
  let current = initial;
  const listeners = new Set<(state: DesktopTailscaleMeshState) => void>();
  const run = vi.fn(async (command: DesktopTailscaleMeshCommand) => {
    if (command.op === "config.update") {
      const nextAllowLan =
        command.patch.allowLan ?? current.config.allowLan ?? false;
      const nextEndpoints = (current.hubEndpoints ?? []).filter(
        (endpoint) => nextAllowLan || endpoint.kind !== "lan",
      );
      current = {
        ...current,
        hubRunning: command.patch.enabled ?? current.hubRunning,
        hubEndpoints: nextEndpoints,
        hubUrls: nextEndpoints.map((endpoint) => endpoint.url),
        config: {
          ...current.config,
          enabled: command.patch.enabled ?? current.config.enabled,
          port: command.patch.port ?? current.config.port,
          allowLan: nextAllowLan,
        },
      };
    } else if (command.op === "invite.create") {
      current = {
        ...current,
        invite: {
          inviteToken: "linger-mesh-v1.demoToken123",
          hubUrl:
            command.hubUrl ?? current.hubUrls[0] ?? "http://100.64.10.1:48220",
          expiresAt: Date.now() + 300_000,
        },
      };
    } else if (command.op === "invite.revoke") {
      current = { ...current, invite: undefined };
    } else if (command.op === "hub.join") {
      current = {
        ...current,
        mode: "remote_spoke",
        hubRunning: false,
        currentServerUrl: "http://macbook-pro.tail1234.ts.net:48220",
      };
    } else if (command.op === "hub.leaveToLocal") {
      current = {
        ...current,
        mode: "local_hub",
        currentServerUrl: "http://127.0.0.1:3000",
      };
    }
    for (const listener of listeners) listener(current);
    return current;
  });

  const bridge: DesktopTailscaleMeshBridge = {
    getState: vi.fn(async () => current),
    onState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    run,
  };
  return { bridge, run };
}

describe("DesktopTailscaleMeshSection", () => {
  afterEach(async () => {
    cleanup();
    await setLanguage("en");
  });

  it("enables Hub mode, supports LAN endpoint selection & allowLan toggle, creates/revokes an invite, and joins a peer", async () => {
    const { bridge, run } = makeBridge(makeState());
    render(<DesktopTailscaleMeshSection bridge={bridge} />);

    expect(await screen.findByText("Multi-Device Network")).toBeTruthy();
    expect(screen.getByText("LAN 192.168.1.10")).toBeTruthy();
    expect(screen.getByText("Tailscale Online")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Enable Multi-Device Hub" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "config.update",
        patch: { enabled: true },
      });
    });

    expect(
      await screen.findByText("http://mac-mini.tail1234.ts.net:48220"),
    ).toBeTruthy();
    expect(screen.getByText("http://192.168.1.10:48220")).toBeTruthy();

    // Select the LAN endpoint and generate an invite targeting that LAN address.
    const lanRadio = screen.getByLabelText(/http:\/\/192\.168\.1\.10:48220/);
    fireEvent.click(lanRadio);
    fireEvent.click(
      screen.getByRole("button", { name: "Generate Join Invite" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "invite.create",
        hubUrl: "http://192.168.1.10:48220",
      });
    });
    expect(await screen.findByText("linger-mesh-v1.demoToken123")).toBeTruthy();
    expect(
      screen.getByText("Target address: http://192.168.1.10:48220"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Revoke Invite" }));
    await waitFor(() => {
      expect(screen.queryByText("linger-mesh-v1.demoToken123")).toBeNull();
    });

    // Toggling off Allow LAN updates config.
    const allowLanCheckbox = screen.getByRole("checkbox", {
      name: /Allow local network \(LAN\) devices/,
    });
    fireEvent.click(allowLanCheckbox);
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "config.update",
        patch: { allowLan: false },
      });
    });

    // Click discovered peer button to prefill the Join input, then join.
    fireEvent.click(screen.getByRole("button", { name: "Use macbook-pro" }));
    fireEvent.click(screen.getByRole("button", { name: "Join Hub" }));
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "hub.join",
        target: "http://macbook-pro.tail1234.ts.net:48220",
      });
    });

    // Now in remote spoke mode, user can switch back to local server.
    expect(await screen.findByText("Connected to Remote Hub")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Switch Back to Local Server" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({ op: "hub.leaveToLocal" });
    });
  });

  it("works in pure LAN mode without Tailscale installed", async () => {
    const { bridge, run } = makeBridge(
      makeState({
        hubRunning: true,
        hubUrls: ["http://192.168.1.10:48220"],
        hubEndpoints: [{ url: "http://192.168.1.10:48220", kind: "lan" }],
        lanAddresses: ["192.168.1.10"],
        tailscale: {
          cliAvailable: false,
          running: false,
          addresses: [],
          peers: [],
        },
        config: { enabled: true, port: 48220, allowLan: true },
      }),
    );

    render(<DesktopTailscaleMeshSection bridge={bridge} />);

    expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
    expect(screen.getByText("http://192.168.1.10:48220")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Generate Join Invite" }),
    );
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "invite.create",
        hubUrl: "http://192.168.1.10:48220",
      });
    });
  });

  it("handles malformed null bridge fields without crashing and renders error + retry when getState fails (#741)", async () => {
    const partialPayload = {
      mode: "local_hub",
      hubRunning: true,
      hubUrls: null,
      tailscale: null,
      config: null,
      hostName: "Mac",
      hasLocalInstance: true,
      activeConnections: 0,
    } as unknown as DesktopTailscaleMeshState;

    const { bridge } = makeBridge(partialPayload);
    render(<DesktopTailscaleMeshSection bridge={bridge} />);
    expect(await screen.findByText("Multi-Device Network")).toBeTruthy();
    expect(screen.getByText("Hub Live")).toBeTruthy();
    cleanup();

    const failingBridge: DesktopTailscaleMeshBridge = {
      getState: vi
        .fn<() => Promise<DesktopTailscaleMeshState>>()
        .mockRejectedValueOnce(new Error("IPC timeout"))
        .mockResolvedValueOnce(makeState()),
      onState: () => () => undefined,
      run: vi.fn(async () => makeState()),
    };
    render(<DesktopTailscaleMeshSection bridge={failingBridge} />);
    const loadAlert = await screen.findByRole("alert");
    expect(loadAlert).toHaveTextContent(
      "Could not load multi-device network status.",
    );
    expect(loadAlert.textContent).not.toContain("IPC timeout");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
  });

  it("formats IPv6 and blank-dnsName peer URLs safely, disables empty peers, submits via Enter, and stops expired invite timers (#741)", async () => {
    expect(
      buildMeshPeerCandidateUrl({ dnsName: "", ip: "100.88.12.77" }, 48220),
    ).toBe("http://100.88.12.77:48220");
    expect(buildMeshPeerCandidateUrl({ ip: "fd7a:115c:a1e0::99" }, 48220)).toBe(
      "http://[fd7a:115c:a1e0::99]:48220",
    );
    expect(
      buildMeshPeerCandidateUrl({ dnsName: " ", ip: "" }, 48220),
    ).toBeNull();

    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const { bridge, run } = makeBridge(
      makeState({
        hubRunning: true,
        invite: {
          inviteToken: "linger-mesh-v1.expiredToken",
          hubUrl: "http://100.64.10.1:48220",
          expiresAt: Date.now() - 5_000,
        },
        tailscale: {
          cliAvailable: true,
          running: true,
          selfIp: "100.64.10.1",
          addresses: ["100.64.10.1"],
          peers: [
            {
              id: "peer-empty-dns",
              hostName: "blank-dns-box",
              dnsName: "",
              ip: "100.88.12.77",
              online: true,
              self: false,
            },
            {
              id: "peer-ipv6",
              hostName: "ipv6-box",
              ip: "fd7a:115c:a1e0::99",
              online: true,
              self: false,
            },
            {
              id: "peer-no-addr",
              hostName: "ghost-box",
              dnsName: "",
              ip: "",
              online: true,
              self: false,
            },
          ],
        },
      }),
    );

    render(<DesktopTailscaleMeshSection bridge={bridge} />);
    expect(await screen.findByText("Invite expired")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Copy Invite Token" }),
    ).toBeDisabled();
    // Already-expired invite does not start a 1-second countdown interval.
    const countdownIntervals = setIntervalSpy.mock.calls.filter(
      ([, delay]) => delay === 1_000,
    );
    expect(countdownIntervals).toHaveLength(0);

    // Blank dnsName falls back to IPv4; IPv6 gets bracketed; empty peer button is disabled.
    const joinInput = screen.getByLabelText<HTMLInputElement>(
      "Invite Token or Hub URL",
    );
    fireEvent.click(screen.getByRole("button", { name: "Use blank-dns-box" }));
    expect(joinInput.value).toBe("http://100.88.12.77:48220");

    fireEvent.click(screen.getByRole("button", { name: "Use ipv6-box" }));
    expect(joinInput.value).toBe("http://[fd7a:115c:a1e0::99]:48220");

    expect(
      screen.getByRole("button", { name: "Use ghost-box" }),
    ).toBeDisabled();

    // Pressing Enter inside the Join form submits hub.join.
    fireEvent.submit(joinInput.closest("form")!);
    await waitFor(() => {
      expect(run).toHaveBeenCalledWith({
        op: "hub.join",
        target: "http://[fd7a:115c:a1e0::99]:48220",
      });
    });

    setIntervalSpy.mockRestore();
  });

  it("displays Virtual LAN status pill and vpn endpoint labels when virtual LAN addresses are discovered", async () => {
    const { bridge } = makeBridge(
      makeState({
        hubRunning: true,
        hubUrls: ["http://10.126.126.2:48220", "http://192.168.1.10:48220"],
        hubEndpoints: [
          { url: "http://10.126.126.2:48220", kind: "vpn" },
          { url: "http://192.168.1.10:48220", kind: "lan" },
        ],
        lanAddresses: ["192.168.1.10"],
        vpnAddresses: ["10.126.126.2"],
        tailscale: {
          cliAvailable: false,
          running: false,
          addresses: [],
          peers: [],
        },
      }),
    );

    render(<DesktopTailscaleMeshSection bridge={bridge} />);

    expect(await screen.findByText("Virtual LAN: 10.126.126.2")).toBeTruthy();
    expect(screen.getByText("http://10.126.126.2:48220")).toBeTruthy();
  });

  it("blocks same-tick double-clicks on invite.create and releases the lock after success, rejection, and synchronous throw", async () => {
    let resolveFirst!: (state: DesktopTailscaleMeshState) => void;
    let rejectSecond!: (error: Error) => void;
    let callCount = 0;

    const baseState = makeState({
      hubRunning: true,
      hubUrls: ["http://192.168.1.10:48220"],
      hubEndpoints: [{ url: "http://192.168.1.10:48220", kind: "lan" }],
      config: { enabled: true, port: 48220, allowLan: true },
    });

    const run = vi.fn((command: DesktopTailscaleMeshCommand) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<DesktopTailscaleMeshState>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (callCount === 2) {
        return new Promise<DesktopTailscaleMeshState>((_resolve, reject) => {
          rejectSecond = reject;
        });
      }
      if (callCount === 3) {
        throw new Error("sync bridge failure");
      }
      return Promise.resolve({
        ...baseState,
        invite: {
          inviteToken: `linger-mesh-v1.token-${callCount}`,
          hubUrl:
            command.op === "invite.create" && command.hubUrl
              ? command.hubUrl
              : "http://192.168.1.10:48220",
          expiresAt: Date.now() + 300_000,
        },
      });
    });

    const bridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => baseState),
      onState: () => () => undefined,
      run,
    };

    render(<DesktopTailscaleMeshSection bridge={bridge} />);
    const inviteButton = await screen.findByRole("button", {
      name: "Generate Join Invite",
    });

    // Two clicks in the same tick before React commits disabled={busy}.
    act(() => {
      inviteButton.click();
      inviteButton.click();
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({
      op: "invite.create",
      hubUrl: "http://192.168.1.10:48220",
    });

    // Resolve first call -> lock releases and a second click can fire.
    resolveFirst({
      ...baseState,
      invite: {
        inviteToken: "linger-mesh-v1.token-1",
        hubUrl: "http://192.168.1.10:48220",
        expiresAt: Date.now() + 300_000,
      },
    });
    expect(await screen.findByText("linger-mesh-v1.token-1")).toBeTruthy();
    await waitFor(() => {
      expect(inviteButton).toBeEnabled();
    });

    // Second call rejects -> lock still releases in finally.
    act(() => {
      inviteButton.click();
      inviteButton.click();
    });
    expect(run).toHaveBeenCalledTimes(2);
    rejectSecond(new Error("invite backend failed"));
    const secondAlert = await screen.findByRole("alert");
    expect(secondAlert).toHaveTextContent(
      "Multi-device network action failed.",
    );
    expect(secondAlert.textContent).not.toContain("invite backend failed");
    await waitFor(() => {
      expect(inviteButton).toBeEnabled();
    });

    // Third call throws synchronously -> lock still releases in finally.
    fireEvent.click(inviteButton);
    const thirdAlert = await screen.findByRole("alert");
    expect(thirdAlert).toHaveTextContent("Multi-device network action failed.");
    expect(thirdAlert.textContent).not.toContain("sync bridge failure");
    await waitFor(() => {
      expect(inviteButton).toBeEnabled();
    });

    // Fourth call succeeds cleanly after prior failures.
    fireEvent.click(inviteButton);
    expect(await screen.findByText("linger-mesh-v1.token-4")).toBeTruthy();
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("blocks same-tick double submit on Join Hub without prematurely clearing joining state", async () => {
    let resolveJoin!: (state: DesktopTailscaleMeshState) => void;
    const baseState = makeState({
      hubRunning: false,
      config: { enabled: false, port: 48220, allowLan: true },
    });

    const run = vi.fn(
      () =>
        new Promise<DesktopTailscaleMeshState>((resolve) => {
          resolveJoin = resolve;
        }),
    );
    const bridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => baseState),
      onState: () => () => undefined,
      run,
    };

    render(<DesktopTailscaleMeshSection bridge={bridge} />);
    const joinInput = await screen.findByLabelText<HTMLInputElement>(
      "Invite Token or Hub URL",
    );
    fireEvent.change(joinInput, {
      target: { value: "http://100.64.10.2:48220" },
    });

    const form = joinInput.closest("form")!;
    act(() => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({
      op: "hub.join",
      target: "http://100.64.10.2:48220",
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Connecting…" }),
      ).toBeDisabled();
    });

    resolveJoin({
      ...baseState,
      mode: "remote_spoke",
      currentServerUrl: "http://100.64.10.2:48220",
    });
    expect(await screen.findByText("Connected to Remote Hub")).toBeTruthy();
  });

  it("blocks same-tick double-clicks on Retry after initial getState failure and releases the lock on settle", async () => {
    let rejectRetry!: (error: Error) => void;
    let attempt = 0;
    const getState = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(new Error("initial IPC failure"));
      }
      if (attempt === 2) {
        return new Promise<DesktopTailscaleMeshState>((_resolve, reject) => {
          rejectRetry = reject;
        });
      }
      return Promise.resolve(makeState());
    });

    const bridge: DesktopTailscaleMeshBridge = {
      getState,
      onState: () => () => undefined,
      run: vi.fn(async () => makeState()),
    };

    render(<DesktopTailscaleMeshSection bridge={bridge} />);
    const initialAlert = await screen.findByRole("alert");
    expect(initialAlert).toHaveTextContent(
      "Could not load multi-device network status.",
    );
    expect(initialAlert.textContent).not.toContain("initial IPC failure");

    const retryButton = screen.getByRole("button", { name: "Retry" });
    act(() => {
      retryButton.click();
      retryButton.click();
    });
    expect(getState).toHaveBeenCalledTimes(2);

    rejectRetry(new Error("retry IPC failure"));
    await waitFor(() => expect(retryButton).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load multi-device network status.",
    );
    expect(screen.getByRole("alert").textContent).not.toContain(
      "retry IPC failure",
    );

    fireEvent.click(retryButton);
    expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
    expect(getState).toHaveBeenCalledTimes(3);
  });

  it("redacts raw Electron IPC paths, loopback URLs, and Bearer tokens in en and zh-CN (#3664 P1-4)", async () => {
    const rawLeakyMessage =
      "Error invoking remote method 'desktop.tailscale-mesh.run': open /Users/demo/.lingerx/mesh.key http://127.0.0.1:48220/?token=Bearer%20sk-demo-secret123";
    const leakyBridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => {
        throw Object.assign(new Error(rawLeakyMessage), { code: "toString" });
      }),
      onState: () => () => undefined,
      run: vi.fn(async () => {
        throw new Error(rawLeakyMessage);
      }),
    };

    const { unmount } = render(
      <DesktopTailscaleMeshSection bridge={leakyBridge} />,
    );
    const enLoadAlert = await screen.findByRole("alert");
    expect(enLoadAlert).toHaveTextContent(
      "Could not load multi-device network status.",
    );
    expect(enLoadAlert.textContent).not.toMatch(
      /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123|Error invoking remote method/,
    );

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      zhCN.tailscaleMesh.loadFailed,
    );
    expect(screen.getByRole("alert").textContent).not.toMatch(
      /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123/,
    );
    unmount();

    const actionBridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () =>
        makeState({
          hubRunning: true,
          hubError: rawLeakyMessage,
          config: { enabled: true, port: 48220, allowLan: true },
        }),
      ),
      onState: () => () => undefined,
      run: vi.fn(async () => {
        throw new Error(rawLeakyMessage);
      }),
    };

    render(<DesktopTailscaleMeshSection bridge={actionBridge} />);
    const zhAlerts = await screen.findAllByRole("alert");
    expect(zhAlerts[0]).toHaveTextContent(zhCN.tailscaleMesh.actionFailed);
    expect(zhAlerts[0]?.textContent).not.toMatch(
      /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123/,
    );

    fireEvent.click(
      screen.getByRole("button", { name: zhCN.tailscaleMesh.refresh }),
    );
    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.length).toBeGreaterThanOrEqual(2);
      for (const alert of alerts) {
        expect(alert).toHaveTextContent(zhCN.tailscaleMesh.actionFailed);
        expect(alert.textContent).not.toMatch(
          /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123|Error invoking remote method/,
        );
      }
    });

    await act(async () => {
      await setLanguage("en");
    });
    for (const alert of screen.getAllByRole("alert")) {
      expect(alert).toHaveTextContent("Multi-device network action failed.");
      expect(alert.textContent).not.toMatch(
        /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123/,
      );
    }
  });

  it("handles synchronous getState/onState throws and non-function unsubscribes without crashing (#3689 P1-4)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rawLeakyMessage =
      "Error invoking remote method 'desktop.tailscale-mesh.getState': open /Users/demo/.lingerx/mesh.key http://127.0.0.1:48220/?token=Bearer%20sk-demo-secret123";

    for (const offReturn of [
      undefined,
      {},
      () => {
        throw new Error("unsubscribe boom");
      },
    ]) {
      let attempt = 0;
      const bridge: DesktopTailscaleMeshBridge = {
        getState: vi.fn(() => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error(rawLeakyMessage);
          }
          return Promise.resolve(makeState());
        }),
        onState: vi.fn(() => offReturn as () => void),
        run: vi.fn(async () => makeState()),
      };

      const { unmount } = render(
        <DesktopTailscaleMeshSection bridge={bridge} />,
      );
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "Could not load multi-device network status.",
      );
      expect(alert.textContent).not.toMatch(
        /\/Users\/demo|mesh\.key|127\.0\.0\.1:48220|Bearer|sk-demo-secret123/,
      );

      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
      expect(() => unmount()).not.toThrow();
    }

    const throwingOnStateBridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(async () => makeState()),
      onState: vi.fn(() => {
        throw new Error("sync onState boom");
      }),
      run: vi.fn(async () => makeState()),
    };
    const { unmount } = render(
      <DesktopTailscaleMeshSection bridge={throwingOnStateBridge} />,
    );
    expect(await screen.findByText("LAN 192.168.1.10")).toBeTruthy();
    expect(() => unmount()).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("ignores stale initial getState() and stale run() responses that resolve after a newer live onState() push in en and zh-CN (#3748 P1-A)", async () => {
    let resolveInitialGetState!: (state: DesktopTailscaleMeshState) => void;
    let resolveRun!: (state: DesktopTailscaleMeshState) => void;
    const listeners = new Set<(state: DesktopTailscaleMeshState) => void>();

    const staleOffState = makeState({
      hubRunning: false,
      config: { enabled: false, port: 48220, allowLan: true },
      invite: undefined,
    });
    const liveInviteState = makeState({
      hubRunning: true,
      config: { enabled: true, port: 48220, allowLan: true },
      invite: {
        inviteToken: "linger-mesh-v1.liveToken3748",
        hubUrl: "http://192.168.1.10:48220",
        expiresAt: Date.now() + 300_000,
      },
    });
    const newerLiveState = makeState({
      hubRunning: true,
      config: { enabled: true, port: 48220, allowLan: true },
      invite: {
        inviteToken: "linger-mesh-v1.newerPush3748",
        hubUrl: "http://192.168.1.10:48220",
        expiresAt: Date.now() + 300_000,
      },
    });

    const bridge: DesktopTailscaleMeshBridge = {
      getState: vi.fn(
        () =>
          new Promise<DesktopTailscaleMeshState>((resolve) => {
            resolveInitialGetState = resolve;
          }),
      ),
      onState: vi.fn((cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      }),
      run: vi.fn(
        () =>
          new Promise<DesktopTailscaleMeshState>((resolve) => {
            resolveRun = resolve;
          }),
      ),
    };

    render(<DesktopTailscaleMeshSection bridge={bridge} />);

    // Live onState push lands before initial getState settles.
    act(() => {
      for (const listener of listeners) listener(liveInviteState);
    });
    expect(
      await screen.findByText("linger-mesh-v1.liveToken3748"),
    ).toBeTruthy();
    expect(screen.getByText("Hub Live")).toBeTruthy();

    // Out-of-order stale initial getState resolves later and must be discarded.
    await act(async () => {
      resolveInitialGetState(staleOffState);
      await Promise.resolve();
    });
    expect(screen.getByText("linger-mesh-v1.liveToken3748")).toBeTruthy();
    expect(screen.getByText("Hub Live")).toBeTruthy();

    // Start a write run(), emit a newer onState push before run() resolves, then resolve run() with stale state.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    act(() => {
      for (const listener of listeners) listener(newerLiveState);
    });
    expect(
      await screen.findByText("linger-mesh-v1.newerPush3748"),
    ).toBeTruthy();

    await act(async () => {
      resolveRun(staleOffState);
      await Promise.resolve();
    });
    expect(screen.getByText("linger-mesh-v1.newerPush3748")).toBeTruthy();
    expect(screen.getByText("Hub Live")).toBeTruthy();

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByText("linger-mesh-v1.newerPush3748")).toBeTruthy();
    expect(screen.getByText(zhCN.tailscaleMesh.statusHubActive)).toBeTruthy();
  });
});
