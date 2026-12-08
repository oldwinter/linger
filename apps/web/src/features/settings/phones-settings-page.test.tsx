import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import type { PairedPhone, PhonePairingCode, RelayNode } from "./phone-queries";
import { PhonesSettingsPage } from "./phones-settings-page";

const pixel: PairedPhone = {
  connected: true,
  id: "phone-pixel",
  last_seen_at: "2026-11-22T09:00:00Z",
  name: "Ana's Pixel",
  paired_at: "2026-11-20T09:00:00Z",
  platform: "android",
  push_enabled: false,
  status: "approved",
};

const iphone: PairedPhone = {
  connected: false,
  id: "phone-iphone",
  last_seen_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  name: "Ana's iPhone",
  paired_at: "2026-11-21T09:00:00Z",
  platform: "ios",
  push_enabled: true,
  status: "approved",
};

function pairingCode(overrides: Partial<PhonePairingCode> = {}) {
  return {
    computer_name: "Studio Mac",
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    host_id: "ab12",
    lan_urls: ["ws://192.168.1.20:7300"],
    pairing_uri: "linger://pair?d=eyJ2IjoxfQ",
    relay_url: "wss://relay.example.test",
    ...overrides,
  } satisfies PhonePairingCode;
}

const officialNodes: RelayNode[] = [
  {
    id: "relay_official_global",
    url: "wss://relay.heylinger.com",
    label: "Linger Global",
    kind: "official",
    enabled: true,
    connected: true,
  },
  {
    id: "relay_official_mainland",
    url: "ws://120.26.232.218:7787",
    label: "Linger Mainland China",
    kind: "official",
    enabled: true,
    connected: false,
  },
];

function renderPage(
  phones: () => PairedPhone[],
  relays: () => RelayNode[] = () => officialNodes,
  direct: { lan?: string[]; tailscale?: string[] } = {},
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/session", () => ({
    account_id: runtime.seed.identity.account.id,
    created_at: "2026-10-15T00:00:00Z",
    expires_at: "2026-10-16T00:00:00Z",
    id: "session-test",
    identity: runtime.seed.identity,
    mobile_enabled: true,
  }));
  runtime.server.on("GET", "/v0/me/phones", () => ({ items: phones() }));
  runtime.server.on("GET", "/v0/mobile/relays", () => ({
    items: relays(),
    links_off: false,
    ...(direct.lan ? { lan_addresses: direct.lan } : {}),
    ...(direct.tailscale ? { tailscale_addresses: direct.tailscale } : {}),
  }));
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <PhonesSettingsPage />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return runtime;
}

/** Opens the pairing dialog once the paired list it compares against loads. */
async function openPairing() {
  const button = await screen.findByRole("button", { name: "Pair a phone" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  return screen.getByRole("dialog", { name: "Pair a phone" });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Settings › Phones", () => {
  it("lists paired phones with their connection and push state", async () => {
    renderPage(() => [pixel, iphone]);
    const list = await screen.findByRole("list", { name: "Paired phones" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Ana's Pixel");
    expect(rows[0]).toHaveTextContent("Android");
    expect(rows[0]).toHaveTextContent("Connected now");
    expect(rows[0]).toHaveTextContent("Push off");
    expect(rows[1]).toHaveTextContent("iPhone");
    expect(rows[1]).toHaveTextContent("Last seen 3 hours ago");
    expect(rows[1]).toHaveTextContent("Push on");
  });

  it("says when no phone is paired", async () => {
    renderPage(() => []);
    expect(await screen.findByText("No phones yet.")).toBeVisible();
  });

  it("shows the pairing code as a QR code and notes a missing relay", async () => {
    const runtime = renderPage(() => []);
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      pairingCode({ relay_url: undefined }),
    );
    const dialog = await openPairing();
    const qr = await within(dialog).findByRole("img", { name: "Pairing code" });
    expect(qr.tagName.toLowerCase()).toBe("svg");
    expect(qr.querySelector("path")?.getAttribute("d")).toMatch(/^M\d/u);
    expect(dialog).toHaveTextContent("Pairs with Studio Mac");
    expect(dialog).toHaveTextContent(/Expires in \d\d:\d\d/u);
    expect(dialog).toHaveTextContent("The code works once and for 10 minutes.");
    expect(dialog).toHaveTextContent("only on the same Wi‑Fi");
  });

  it("explains a server without a secret seed", async () => {
    const runtime = renderPage(() => []);
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      teamHubErrorResponse(503, "MOBILE_UNAVAILABLE", "Mobile is unavailable."),
    );
    const dialog = await openPairing();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Phones need a private secret seed on this server.",
    );
    expect(within(dialog).queryByRole("img")).toBeNull();
  });

  it("refuses to show a code no phone could reach", async () => {
    const runtime = renderPage(() => []);
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      pairingCode({ lan_urls: [], relay_url: undefined }),
    );
    const dialog = await openPairing();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This computer cannot accept phones right now.",
    );
    expect(within(dialog).queryByRole("img")).toBeNull();
  });

  it("asks for a new code once the code expires", async () => {
    const runtime = renderPage(() => []);
    const create = vi
      .fn()
      .mockReturnValueOnce(
        pairingCode({ expires_at: new Date(Date.now() - 1_000).toISOString() }),
      )
      .mockReturnValueOnce(pairingCode());
    runtime.server.on("POST", "/v0/me/phone-pairings", create);
    const dialog = await openPairing();
    expect(
      await within(dialog).findByText("This code has expired."),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "New code" }));
    expect(
      await within(dialog).findByRole("img", { name: "Pairing code" }),
    ).toBeVisible();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("asks to compare the code of a new phone and approves it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let phones: PairedPhone[] = [pixel];
    const runtime = renderPage(() => phones);
    runtime.server.on("POST", "/v0/me/phone-pairings", () => pairingCode());
    const approve = vi.fn(() => {
      phones = [{ ...iphone, status: "approved" }, pixel];
      return undefined;
    });
    runtime.server.on("POST", "/v0/me/phones/{phoneId}/approve", approve);
    const dialog = await openPairing();
    await within(dialog).findByRole("img", { name: "Pairing code" });
    phones = [
      { ...iphone, status: "pending", confirmation_code: "042137" },
      pixel,
    ];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    const confirm = await screen.findByRole("dialog", {
      name: "Is this your phone?",
    });
    expect(
      within(confirm).getByLabelText("Confirmation code"),
    ).toHaveTextContent("042137");
    expect(confirm).toHaveTextContent("Ana's iPhone");
    fireEvent.click(within(confirm).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(approve).toHaveBeenCalledOnce());
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Is this your phone?" }),
      ).toBeNull(),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Ana's iPhone is paired.",
    );
  });

  it("lists a pending phone with its code and an Approve button", async () => {
    renderPage(() => [
      { ...iphone, status: "pending", confirmation_code: "042137" },
    ]);
    const list = await screen.findByRole("list", { name: "Paired phones" });
    expect(list).toHaveTextContent("Waiting for approval");
    expect(list).toHaveTextContent("042137");
    expect(within(list).getByRole("button", { name: "Approve" })).toBeVisible();
  });

  it("removes a phone only after confirmation", async () => {
    let phones = [pixel, iphone];
    const runtime = renderPage(() => phones);
    const remove = vi.fn(({ params }: { params: Record<string, string> }) => {
      phones = phones.filter((phone) => phone.id !== params.phoneId);
      return undefined;
    });
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", remove);
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Ana's Pixel" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Remove Ana's Pixel?" });
    expect(dialog).toHaveTextContent(
      "It disconnects at once and must be paired again.",
    );
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Remove Ana's Pixel?" }),
      ).toBeNull(),
    );
    expect(remove).toHaveBeenCalledOnce();
    expect(remove.mock.calls[0]?.[0].params.phoneId).toBe("phone-pixel");
    const list = screen.getByRole("list", { name: "Paired phones" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list).not.toHaveTextContent("Ana's Pixel");
  });

  it("lists the Relay nodes, turns one off and adds a custom one", async () => {
    let nodes = [...officialNodes];
    const runtime = renderPage(
      () => [iphone],
      () => nodes,
    );
    const update = vi.fn(
      ({ params, body }: { params: Record<string, string>; body: unknown }) => {
        const { enabled } = body as { enabled: boolean };
        nodes = nodes.map((node) =>
          node.id === params.relayId ? { ...node, enabled } : node,
        );
        return nodes.find((node) => node.id === params.relayId);
      },
    );
    const create = vi.fn(({ body }: { body: unknown }) => {
      const node: RelayNode = {
        id: "relay_custom",
        url: (body as { url: string }).url,
        label: "203.0.113.7:7787",
        kind: "custom",
        enabled: true,
        connected: false,
      };
      nodes = [...nodes, node];
      return node;
    });
    runtime.server.on("PATCH", "/v0/mobile/relays/{relayId}", update);
    runtime.server.on("POST", "/v0/mobile/relays", create);
    const list = await screen.findByRole("list", { name: "Relay nodes" });
    expect(list).toHaveTextContent("Linger Global");
    expect(list).toHaveTextContent("Linked");
    fireEvent.click(
      within(list).getByRole("switch", { name: "Use Linger Mainland China" }),
    );
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]?.[0].body).toEqual({ enabled: false });
    fireEvent.change(screen.getByLabelText("Add a node"), {
      target: { value: "ws://203.0.113.7:7787" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]?.[0].body).toEqual({
      url: "ws://203.0.113.7:7787",
    });
    expect(
      await within(list).findByText("203.0.113.7:7787"),
    ).toBeInTheDocument();
  });

  it("shows coming soon without querying mobile APIs when mobile_enabled is false", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () => ({
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: runtime.seed.identity,
      mobile_enabled: false,
    }));
    const listPhones = vi.fn(() => ({ items: [] }));
    const listRelays = vi.fn(() => ({
      items: officialNodes,
      links_off: false,
    }));
    runtime.server.on("GET", "/v0/me/phones", listPhones);
    runtime.server.on("GET", "/v0/mobile/relays", listRelays);

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Pair your phone in LingerX Desktop"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Pair a phone" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Relay nodes" })).toBeNull();
    expect(listPhones).not.toHaveBeenCalled();
    expect(listRelays).not.toHaveBeenCalled();
  });

  it("shows coming soon without querying mobile APIs when older TeamHub omits mobile_enabled", async () => {
    const runtime = createTestTeamHubRuntime();
    const listPhones = vi.fn(() => ({ items: [] }));
    const listRelays = vi.fn(() => ({
      items: officialNodes,
      links_off: false,
    }));
    runtime.server.on("GET", "/v0/me/phones", listPhones);
    runtime.server.on("GET", "/v0/mobile/relays", listRelays);

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Pair your phone in LingerX Desktop"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Pair a phone" })).toBeNull();
    expect(listPhones).not.toHaveBeenCalled();
    expect(listRelays).not.toHaveBeenCalled();
  });

  it("falls back to a manual copy input when clipboard writeText is denied", async () => {
    const previousClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const writeText = vi.fn(() => Promise.reject(new Error("denied")));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText },
    });
    try {
      const runtime = renderPage(() => []);
      runtime.server.on("POST", "/v0/me/phone-pairings", () => pairingCode());
      const dialog = await openPairing();
      const copyBtn = await within(dialog).findByRole("button", {
        name: "Copy pairing link",
      });
      fireEvent.click(copyBtn);
      const fallback = await within(dialog).findByRole("textbox", {
        name: "Copy pairing link",
      });
      expect(fallback).toHaveValue("linger://pair?d=eyJ2IjoxfQ");
    } finally {
      if (previousClipboard) {
        Object.defineProperty(navigator, "clipboard", previousClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it("falls back to coming soon when /v0/me/phones answers MOBILE_NOT_AVAILABLE", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () => ({
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: runtime.seed.identity,
      mobile_enabled: true,
    }));
    runtime.server.on("GET", "/v0/me/phones", () =>
      teamHubErrorResponse(
        503,
        "MOBILE_NOT_AVAILABLE",
        "Mobile app support is not enabled on this deployment",
      ),
    );
    const listRelays = vi.fn(() => ({
      items: officialNodes,
      links_off: false,
    }));
    runtime.server.on("GET", "/v0/mobile/relays", listRelays);

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <PhonesSettingsPage />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("Pair your phone in LingerX Desktop"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Pair a phone" })).toBeNull();
    expect(listRelays).not.toHaveBeenCalled();
  });

  it("shows detected LAN and Tailscale direct addresses", async () => {
    renderPage(
      () => [iphone],
      () => officialNodes,
      { lan: ["192.168.1.20"], tailscale: ["100.88.12.34"] },
    );
    const list = await screen.findByRole("list", {
      name: "Direct connection",
    });
    expect(list).toHaveTextContent("Same Wi-Fi");
    expect(list).toHaveTextContent("Ready");
    expect(list).toHaveTextContent("192.168.1.20");
    expect(list).toHaveTextContent("Tailscale");
    expect(list).toHaveTextContent("Detected");
    expect(list).toHaveTextContent("100.88.12.34");
    expect(
      within(list).queryByRole("button", { name: "Setup guide" }),
    ).toBeNull();
  });

  it("offers a collapsible Tailscale setup guide when no 100.x address is detected", async () => {
    renderPage(
      () => [iphone],
      () => officialNodes,
      { lan: ["192.168.1.20"], tailscale: [] },
    );
    const list = await screen.findByRole("list", {
      name: "Direct connection",
    });
    expect(list).toHaveTextContent("Not detected");
    const button = within(list).getByRole("button", { name: "Setup guide" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(list).toHaveTextContent("Install Tailscale on this computer");
    fireEvent.click(within(list).getByRole("button", { name: "Hide guide" }));
    expect(list).not.toHaveTextContent("Install Tailscale on this computer");
  });

  it("hides the direct connection section when older TeamHub omits direct address fields", async () => {
    renderPage(
      () => [iphone],
      () => officialNodes,
    );
    await screen.findByRole("list", { name: "Relay nodes" });
    expect(
      screen.queryByRole("list", { name: "Direct connection" }),
    ).toBeNull();
  });

  it("embeds the Desktop Mobile Companion workflow directly in Settings › Phones even when mobile_enabled is false", async () => {
    const runtime = createTestTeamHubRuntime();
    const listPhones = vi.fn(() => ({ items: [] }));
    runtime.server.on("GET", "/v0/me/phones", listPhones);

    const sampleQrSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#fff"/><path fill="#000" d="M1 1h2v2h-2z"/></svg>';

    let currentState: Record<string, unknown> = {
      running: true,
      hostId: "host_desk",
      hostName: "Studio Mac",
      desktopVersion: "0.16.20",
      tlsFingerprint: "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE",
      shortFingerprint: "A1B2-C3D4-E5F6-0718",
      addresses: { lan: ["192.168.1.42"], tailscale: ["100.64.0.9"] },
      reachableUrls: ["https://192.168.1.42:48210", "https://100.64.0.9:48210"],
      listenPort: 48210,
      mdnsActive: true,
      config: {
        enabled: true,
        port: 48210,
        advertiseMdns: true,
        tls: true,
      },
      devices: [],
    };
    let listener: ((next: unknown) => void) | undefined;
    const run = vi.fn(async (command: { op: string }) => {
      if (command.op === "pairing.open") {
        currentState = {
          ...currentState,
          pairing: {
            pairId: "pair_1",
            pin: "482910",
            pairingUri: "lingerx://pair?v=1&host=192.168.1.42&port=48210",
            qrSvg: sampleQrSvg,
            expiresAt: Date.now() + 5 * 60 * 1000,
          },
        };
      }
      return currentState;
    });
    const openWindow = vi.fn(async () => {});

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      mobileCompanion: {
        getState: vi.fn(async () => currentState),
        onState: vi.fn((cb: (next: unknown) => void) => {
          listener = cb;
          return () => {
            if (listener === cb) listener = undefined;
          };
        }),
        openWindow,
        run,
      },
    };

    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <PhonesSettingsPage />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        await screen.findByText(/https:\/\/192\.168\.1\.42:48210/),
      ).toBeVisible();
      expect(listPhones).not.toHaveBeenCalled();

      // Open pairing shows formatted 6-digit PIN and safe SVG QR code.
      fireEvent.click(screen.getByRole("button", { name: "Open Pairing" }));
      expect(await screen.findByText("482 910")).toBeVisible();
      expect(run).toHaveBeenCalledWith({ op: "pairing.open" });

      // Simulate pairing completion push: shows paired success banner, NEVER expired.
      const { pairing: _drop, ...afterPair } = currentState;
      currentState = {
        ...afterPair,
        pairingInProgress: false,
        lastPairingOutcome: {
          kind: "paired",
          at: Date.now(),
          deviceName: "Alex's iPhone",
        },
      };
      listener?.(currentState);
      expect(
        await screen.findByText("Paired with Alex's iPhone."),
      ).toBeVisible();
      expect(screen.queryByText(/Pairing code expired/i)).toBeNull();

      // Open standalone Companion window trigger works.
      fireEvent.click(
        screen.getByRole("button", { name: "Open Companion Window" }),
      );
      expect(openWindow).toHaveBeenCalledOnce();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("requires confirmation showing node name and URL before removing a custom relay and gives switches an expanded hit target", async () => {
    const customRelay: RelayNode = {
      id: "relay_custom_1",
      url: "ws://203.0.113.7:7787",
      label: "Office Relay",
      kind: "custom",
      enabled: true,
      connected: true,
    };
    let nodes = [...officialNodes, customRelay];
    const runtime = renderPage(
      () => [iphone],
      () => nodes,
    );
    const remove = vi.fn(({ params }: { params: Record<string, string> }) => {
      nodes = nodes.filter((node) => node.id !== params.relayId);
      return undefined;
    });
    runtime.server.on("DELETE", "/v0/mobile/relays/{relayId}", remove);

    const list = await screen.findByRole("list", { name: "Relay nodes" });
    const switchBtn = within(list).getByRole("switch", {
      name: "Use Office Relay",
    });
    expect(switchBtn).toHaveClass("h-11", "min-w-11", "md:h-9", "md:min-w-11");

    const removeBtn = within(list).getByRole("button", {
      name: "Remove Office Relay",
    });
    expect(removeBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(removeBtn);
    const dialog = screen.getByRole("dialog", { name: "Remove Office Relay?" });
    expect(dialog).toHaveTextContent("ws://203.0.113.7:7787");
    expect(remove).not.toHaveBeenCalled();

    const confirmBtn = within(dialog).getByRole("button", { name: "Remove" });
    expect(confirmBtn).toHaveAttribute("data-voice-risk", "never");

    // Cancelling closes the dialog without issuing DELETE.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Remove Office Relay?" }),
    ).toBeNull();
    expect(remove).not.toHaveBeenCalled();

    // Confirming removes the node and closes the dialog.
    fireEvent.click(removeBtn);
    const reopened = screen.getByRole("dialog", {
      name: "Remove Office Relay?",
    });
    fireEvent.click(within(reopened).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Remove Office Relay?" }),
      ).toBeNull(),
    );
    expect(remove).toHaveBeenCalledOnce();
    expect(remove.mock.calls[0]?.[0].params.relayId).toBe("relay_custom_1");
    expect(list).not.toHaveTextContent("Office Relay");
  });

  it("survives malformed /v0/me/phones payloads without items during phone pairing polling", async () => {
    let calls = 0;
    const runtime = renderPage(() => {
      calls += 1;
      if (calls === 1) return [];
      return undefined as unknown as PairedPhone[];
    });
    runtime.server.on("GET", "/v0/me/phones", () =>
      calls++ === 0 ? { items: [] } : {},
    );
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      pairingCode({ lan_urls: undefined as unknown as string[] }),
    );
    const dialog = await openPairing();
    expect(
      await within(dialog).findByRole("img", { name: "Pairing code" }),
    ).toBeVisible();
  });

  it("confirms custom relay removal, surfaces toggle errors inline, and provides an accessible switch target", async () => {
    const customNode: RelayNode = {
      id: "relay_custom_1",
      url: "ws://203.0.113.7:7787",
      label: "Office Relay",
      kind: "custom",
      enabled: true,
      connected: true,
    };
    let nodes: RelayNode[] = [...officialNodes, customNode];
    const runtime = renderPage(
      () => [iphone],
      () => nodes,
    );
    const removeRelay = vi.fn(
      ({ params }: { params: Record<string, string> }) => {
        nodes = nodes.filter((node) => node.id !== params.relayId);
        return undefined;
      },
    );
    runtime.server.on("DELETE", "/v0/mobile/relays/{relayId}", removeRelay);
    runtime.server.on("PATCH", "/v0/mobile/relays/{relayId}", () =>
      teamHubErrorResponse(500, "INTERNAL", "Could not update relay state."),
    );

    const list = await screen.findByRole("list", { name: "Relay nodes" });
    const relaySwitch = within(list).getByRole("switch", {
      name: "Use Office Relay",
    });
    expect(relaySwitch).toHaveClass("min-w-11");

    // Failed toggle surfaces inline via role="alert" instead of failing silently.
    fireEvent.click(relaySwitch);
    expect(await within(list).findByRole("alert")).toHaveTextContent(
      "Could not update relay state.",
    );

    // Removing a custom relay requires confirmation.
    fireEvent.click(
      within(list).getByRole("button", { name: "Remove Office Relay" }),
    );
    expect(removeRelay).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog", {
      name: "Remove Office Relay?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(removeRelay).not.toHaveBeenCalled();
    expect(within(list).getByText("Office Relay")).toBeVisible();

    fireEvent.click(
      within(list).getByRole("button", { name: "Remove Office Relay" }),
    );
    const secondDialog = screen.getByRole("dialog", {
      name: "Remove Office Relay?",
    });
    fireEvent.click(
      within(secondDialog).getByRole("button", { name: "Remove" }),
    );
    await waitFor(() => expect(removeRelay).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(within(list).queryByText("Office Relay")).toBeNull(),
    );
  });
});
