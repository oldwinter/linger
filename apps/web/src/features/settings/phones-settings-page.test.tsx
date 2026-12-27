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
import { setLanguage } from "@/i18n/language";
import zhLabels from "@/i18n/locales/lingerx/paired-phone-label.zh-CN.json";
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

const approveIphone = "Approve Ana's iPhone · Pairing C7BD-9CC7";
const removePixel = "Remove Ana's Pixel · Pairing E1E2-FA32";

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

const customNodes: RelayNode[] = [
  {
    id: "relay_custom",
    url: "wss://custom.example.test",
    label: "Custom Relay",
    kind: "custom",
    enabled: true,
    connected: true,
  },
];

function renderPage(
  phones: () => PairedPhone[],
  relays: () => RelayNode[] = () => customNodes,
  direct: { lan?: string[]; tailscale?: string[] } = {},
  initiallyEnabled = true,
) {
  let masterEnabled = initiallyEnabled;
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/me/phones", () => ({ items: phones() }));
  runtime.server.on("GET", "/v0/mobile/relays", () => ({
    enabled: masterEnabled,
    items: relays().map((node) => ({
      ...node,
      connected: masterEnabled && node.connected,
    })),
    links_off: false,
    ...(direct.lan ? { lan_addresses: direct.lan } : {}),
    ...(direct.tailscale ? { tailscale_addresses: direct.tailscale } : {}),
  }));
  runtime.server.on("PATCH", "/v0/mobile/relays", ({ body }) => {
    masterEnabled = (body as { enabled: boolean }).enabled;
    return {
      enabled: masterEnabled,
      items: relays().map((node) => ({
        ...node,
        connected: masterEnabled && node.connected,
      })),
      links_off: false,
      ...(direct.lan ? { lan_addresses: direct.lan } : {}),
      ...(direct.tailscale ? { tailscale_addresses: direct.tailscale } : {}),
    };
  });
  const view = render(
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
  return Object.assign(runtime, { unmount: view.unmount });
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
  vi.unstubAllGlobals();
});

describe("Settings › Phones", () => {
  it.each([true, false])(
    "offers Keep online only on the paired host (local=%s)",
    async (local) => {
      const set = vi.fn(async () => ({
        preventSleep: true,
        closedLid: "active",
      }));
      vi.stubGlobal("lingerDesktop", {
        localServer: { owned: async () => local },
        settings: {
          get: async () => ({ preventSleep: false, closedLid: "off" }),
          set,
        },
      });
      renderPage(() => [pixel]);
      await screen.findByRole("list", { name: "Paired phones" });
      const selector = { name: "Keep online" };
      if (!local) {
        expect(screen.queryByRole("switch", selector)).toBeNull();
        return;
      }
      const toggle = await screen.findByRole("switch", selector);
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeChecked());
      expect(set).toHaveBeenCalledWith({ preventSleep: true });
    },
  );

  it("lists paired phones with their connection state", async () => {
    renderPage(() => [pixel, iphone]);
    const list = await screen.findByRole("list", { name: "Paired phones" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Ana's Pixel");
    expect(rows[0]).toHaveTextContent("Connected now");
    expect(rows[1]).toHaveTextContent("iPhone");
    expect(rows[1]).toHaveTextContent("Last seen 3 hours ago");
  });

  it("keeps the selected pairing through a poll, same-name additions and removal", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = { ...pixel, connected: false, name: "Pixel 9" };
    const second = { ...first, id: iphone.id };
    let phones = [first, second];
    const runtime = renderPage(() => phones);
    const remove = vi.fn(({ params }: { params: Record<string, string> }) => {
      phones = phones.filter((phone) => phone.id !== params.phoneId);
    });
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", remove);
    const list = await screen.findByRole("list", { name: "Paired phones" });
    const firstLabel = "Pixel 9 · Pairing E1E2-FA32";
    const secondLabel = "Pixel 9 · Pairing C7BD-9CC7";
    for (const [label, tag] of [
      [firstLabel, "Pairing E1E2-FA32"],
      [secondLabel, "Pairing C7BD-9CC7"],
    ] as const) {
      const row = within(list).getByRole("listitem", { name: label });
      expect(within(row).getByText(tag)).toBeVisible();
      expect(
        within(row).getByRole("button", { name: `Remove ${label}` }),
      ).toBeVisible();
    }
    for (const phone of phones) expect(list.outerHTML).not.toContain(phone.id);

    const action = `Remove ${secondLabel}`;
    fireEvent.click(within(list).getByRole("button", { name: action }));
    const dialog = screen.getByRole("dialog", { name: `${action}?` });
    phones = [
      second,
      { ...first, id: "phone-other" },
      { ...first, last_seen_at: "" },
    ];
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(within(list).getByText("Last seen unavailable")).toBeVisible();
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: action }));
    await waitFor(() => expect(remove).toHaveBeenCalledOnce());
    expect(remove.mock.calls[0]?.[0].params.phoneId).toBe(second.id);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(within(list).queryByRole("button", { name: action })).toBeNull();
    expect(
      within(list).getByRole("button", { name: `Remove ${firstLabel}` }),
    ).toBeVisible();
  });

  it("disambiguates matching short tags in Chinese without exposing IDs or approval codes in button names", async () => {
    await setLanguage("zh-CN");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const pending = {
      ...pixel,
      connected: false,
      confirmation_code: "654321",
      name: "Pixel 9",
      status: "pending" as const,
    };
    const a = { ...pending, id: "phone_f32f8679aabbccddeeff001122334455" };
    const b = { ...pending, id: "phone_84976a2baabbccddeeff001122334455" };
    let phones = [a, b];
    renderPage(() => phones);
    const { approve, pairing } = zhLabels.pairedPhoneLabel;
    const tag = pairing.replace("{code}", "6BF2-BF7D-2");
    const label = approve.replace("{target}", `Pixel 9 · ${tag}`);
    const button = await screen.findByRole("button", { name: label });
    expect(screen.getByText(tag)).toBeVisible();
    expect(
      screen.getByText(pairing.replace("{code}", "6BF2-BF7D-1")),
    ).toBeVisible();
    expect(document.body.innerHTML).not.toContain(a.id);
    expect(document.body.innerHTML).not.toContain(b.id);
    phones = [b, a];
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole("button", { name: label })).toBe(button);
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
    expect(
      within(list).getByRole("button", { name: approveIphone }),
    ).toBeVisible();
  });

  it("removes a phone only after confirmation", async () => {
    let phones = [pixel, iphone];
    const runtime = renderPage(() => phones);
    const remove = vi.fn(({ params }: { params: Record<string, string> }) => {
      phones = phones.filter((phone) => phone.id !== params.phoneId);
      return undefined;
    });
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", remove);
    fireEvent.click(await screen.findByRole("button", { name: removePixel }));
    const dialog = screen.getByRole("dialog", { name: `${removePixel}?` });
    expect(dialog).toHaveTextContent(
      "It disconnects at once and must be paired again.",
    );
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: removePixel }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: `${removePixel}?` }),
      ).toBeNull(),
    );
    expect(remove).toHaveBeenCalledOnce();
    expect(remove.mock.calls[0]?.[0].params.phoneId).toBe("phone-pixel");
    const list = screen.getByRole("list", { name: "Paired phones" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list).not.toHaveTextContent("Ana's Pixel");
  });

  it("toggles the persisted Relay master switch atomically across unmounts without mutating per-node flags and surfaces errors", async () => {
    const activeCustom: RelayNode = {
      id: "relay_custom_active",
      url: "ws://192.168.1.50:7787",
      label: "192.168.1.50:7787",
      kind: "custom",
      enabled: true,
      connected: true,
    };
    const disabledCustom: RelayNode = {
      id: "relay_custom_disabled",
      url: "ws://203.0.113.7:7787",
      label: "203.0.113.7:7787",
      kind: "custom",
      enabled: false,
      connected: false,
    };
    const nodes = [...customNodes, activeCustom, disabledCustom];
    let masterEnabled = true;
    let shouldFail = false;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [iphone] }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      enabled: masterEnabled,
      items: nodes.map((node) => ({
        ...node,
        connected: masterEnabled && node.enabled && node.connected,
      })),
      links_off: false,
    }));
    const updateMaster = vi.fn(({ body }: { body: unknown }) => {
      if (shouldFail) {
        return teamHubErrorResponse(
          502,
          "UPSTREAM_ERROR",
          "Relay update failed",
        );
      }
      masterEnabled = (body as { enabled: boolean }).enabled;
      return {
        enabled: masterEnabled,
        items: nodes.map((node) => ({
          ...node,
          connected: masterEnabled && node.enabled && node.connected,
        })),
        links_off: false,
      };
    });
    const updateNode = vi.fn();
    runtime.server.on("PATCH", "/v0/mobile/relays", updateMaster);
    runtime.server.on("PATCH", "/v0/mobile/relays/{relayId}", updateNode);

    const mountPage = () =>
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

    const first = mountPage();
    let section = await screen.findByRole("region", {
      name: "Away from Wi-Fi",
    });
    let toggle = await within(section).findByRole("switch", {
      name: "Use Relay",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(section).toHaveTextContent("Relay");
    expect(section).toHaveTextContent("Connected");
    expect(section).not.toHaveTextContent("Custom Relay");
    expect(screen.queryByText("Add a node")).toBeNull();

    // Pause Relay, then unmount completely (simulating tab switch / reload).
    fireEvent.click(toggle);
    await waitFor(() => expect(updateMaster).toHaveBeenCalledOnce());
    expect(updateMaster.mock.calls[0]?.[0].body).toEqual({ enabled: false });
    expect(updateNode).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(toggle).toHaveAttribute("aria-checked", "false"),
    );
    expect(section).toHaveTextContent("Off");
    first.unmount();

    // Remount with a fresh QueryClient; master switch stays Off, error surfaces cleanly, then resume restores exact per-node flags.
    mountPage();
    section = await screen.findByRole("region", { name: "Away from Wi-Fi" });
    toggle = await within(section).findByRole("switch", {
      name: "Use Relay",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(section).toHaveTextContent("Off");

    shouldFail = true;
    fireEvent.click(toggle);
    expect(
      await within(section).findByText("Relay update failed"),
    ).toBeVisible();
    expect(toggle).toHaveAttribute("aria-checked", "false");

    shouldFail = false;
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(within(section).queryByText("Relay update failed")).toBeNull();
    expect(section).toHaveTextContent("Connected");
    expect(updateNode).not.toHaveBeenCalled();
    expect(
      nodes.find((node) => node.id === "relay_custom_active")?.enabled,
    ).toBe(true);
    expect(
      nodes.find((node) => node.id === "relay_custom_disabled")?.enabled,
    ).toBe(false);
  });

  it("enables and rolls back a fresh deployment with no custom nodes", async () => {
    renderPage(
      () => [],
      () => [],
      {},
      false,
    );
    const toggle = await screen.findByRole("switch", { name: "Use Relay" });
    expect(toggle).toBeEnabled();
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle).toBeChecked();
      expect(toggle).toBeEnabled();
    });
    expect(screen.queryByText("Connected")).toBeNull();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
  });

  it.each([true, false])(
    "keeps the deployment switch independent of custom nodes (empty=%s)",
    async (empty) => {
      const nodes = empty
        ? []
        : customNodes.map((node) => ({
            ...node,
            enabled: false,
            connected: false,
          }));
      renderPage(
        () => [],
        () => nodes,
      );
      const toggle = await screen.findByRole("switch", { name: "Use Relay" });
      expect(toggle).toBeEnabled();
      expect(toggle).toBeChecked();
      expect(screen.queryByText("Connected")).toBeNull();
      fireEvent.click(toggle);
      await waitFor(() => {
        expect(toggle).not.toBeChecked();
        expect(toggle).toBeEnabled();
      });
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle).toBeChecked());
      expect(screen.queryByText("Connected")).toBeNull();
      expect(nodes.some((node) => node.enabled)).toBe(false);
    },
  );

  it("shows Unavailable with a disabled switch when Relay links are off", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: [],
      links_off: true,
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
    const section = await screen.findByRole("region", {
      name: "Away from Wi-Fi",
    });
    const toggle = await within(section).findByRole("switch", {
      name: "Use Relay",
    });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(section).toHaveTextContent("Unavailable");
  });

  it("queries phones and relay nodes directly without waiting on /v0/session and retries after a list error", async () => {
    const runtime = createTestTeamHubRuntime();
    const getSession = vi.fn(() => ({
      account_id: runtime.seed.identity.account.id,
      created_at: "2026-10-15T00:00:00Z",
      expires_at: "2026-10-16T00:00:00Z",
      id: "session-test",
      identity: runtime.seed.identity,
    }));
    let attempts = 0;
    runtime.server.on("GET", "/v0/session", getSession);
    runtime.server.on("GET", "/v0/me/phones", () => {
      attempts += 1;
      if (attempts === 1) {
        return teamHubErrorResponse(502, "UPSTREAM_ERROR", "Temporary failure");
      }
      return { items: [pixel] };
    });
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      items: customNodes,
      links_off: false,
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

    expect(await screen.findByText("Temporary failure")).toBeVisible();
    expect(getSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Ana's Pixel")).toBeVisible();
    expect(
      await screen.findByRole("switch", { name: "Use Relay" }),
    ).toBeVisible();
  });

  it("groups Same Wi-Fi and Away from Wi-Fi (Relay + Tailscale) without exposing raw IPs or nodes", async () => {
    renderPage(
      () => [iphone],
      () => customNodes,
      { lan: ["192.168.1.20"], tailscale: ["100.88.12.34"] },
    );
    const sameWifi = await screen.findByRole("list", { name: "Same Wi-Fi" });
    expect(sameWifi).toHaveTextContent("Local network");
    expect(sameWifi).toHaveTextContent("Ready");
    expect(sameWifi).not.toHaveTextContent("192.168.1.20");

    const away = await screen.findByRole("list", { name: "Away from Wi-Fi" });
    expect(away).toHaveTextContent("Relay");
    expect(away).toHaveTextContent("Connected");
    expect(away).not.toHaveTextContent("Custom Relay");
    expect(away).toHaveTextContent("Tailscale");
    expect(away).toHaveTextContent("Detected");
    expect(away).not.toHaveTextContent("100.88.12.34");
    expect(
      within(away).queryByRole("button", { name: "Setup guide" }),
    ).toBeNull();
  });

  it("offers a collapsible Tailscale setup guide under Away from Wi-Fi when no 100.x address is detected", async () => {
    renderPage(
      () => [iphone],
      () => customNodes,
      { lan: ["192.168.1.20"], tailscale: [] },
    );
    const away = await screen.findByRole("list", { name: "Away from Wi-Fi" });
    expect(away).toHaveTextContent("Not detected");
    const button = within(away).getByRole("button", { name: "Setup guide" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(away).toHaveTextContent("Install Tailscale on this computer");
    fireEvent.click(within(away).getByRole("button", { name: "Hide guide" }));
    expect(away).not.toHaveTextContent("Install Tailscale on this computer");
  });

  it("hides Same Wi-Fi and Tailscale rows when older TeamHub omits direct address fields", async () => {
    renderPage(
      () => [iphone],
      () => customNodes,
    );
    const away = await screen.findByRole("list", { name: "Away from Wi-Fi" });
    expect(
      await within(away).findByRole("switch", { name: "Use Relay" }),
    ).toBeVisible();
    expect(screen.queryByRole("list", { name: "Same Wi-Fi" })).toBeNull();
    expect(away).not.toHaveTextContent("Tailscale");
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
    const listeners = new Set<(next: unknown) => void>();
    const listener = (next: unknown) => {
      for (const callback of listeners) callback(next);
    };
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
          listeners.add(cb);
          return () => listeners.delete(cb);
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
      expect(listPhones).toHaveBeenCalled();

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

      // Desktop users can switch to the Remote Relay (Away from Wi-Fi) tab to
      // manage Relay nodes and pair via Noise_XK without leaving Desktop Settings.
      runtime.server.on("GET", "/v0/mobile/relays", () => ({
        enabled: true,
        items: customNodes,
        links_off: false,
      }));
      fireEvent.click(
        screen.getByRole("tab", { name: "Remote Relay (Away from Wi-Fi)" }),
      );
      expect(
        await screen.findByRole("button", { name: "Pair a phone" }),
      ).toBeVisible();
      expect(
        await screen.findByRole("switch", { name: "Use Relay" }),
      ).toBeVisible();
      expect(listPhones).toHaveBeenCalled();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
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

  it("provides a Copy Pairing Link button in PhonePairingDialog that copies the pairing URI (#1098)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const runtime = renderPage(() => []);
    runtime.server.on("POST", "/v0/me/phone-pairings", () =>
      pairingCode({ pairing_uri: "lingerx://pair?d=copyable_uri_payload" }),
    );
    const dialog = await openPairing();
    const copyButton = await within(dialog).findByRole("button", {
      name: "Copy Pairing Link",
    });
    fireEvent.click(copyButton);

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "lingerx://pair?d=copyable_uri_payload",
      ),
    );
    expect(
      await within(dialog).findByRole("button", { name: "Copied" }),
    ).toBeVisible();
  });

  it("blocks same-frame rapid double-clicks on Approve and Remove phone actions (#1335)", async () => {
    let phones: PairedPhone[] = [
      { ...iphone, status: "pending", confirmation_code: "042137" },
      pixel,
    ];
    const runtime = renderPage(() => phones);

    let resolveApprove!: () => void;
    const approveSpy = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          resolveApprove = () => {
            phones = [{ ...iphone, status: "approved" }, pixel];
            resolve(undefined);
          };
        }),
    );
    let resolveRemove!: () => void;
    const removeSpy = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          resolveRemove = () => {
            phones = [{ ...iphone, status: "approved" }];
            resolve(undefined);
          };
        }),
    );
    runtime.server.on("POST", "/v0/me/phones/{phoneId}/approve", approveSpy);
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", removeSpy);

    const list = await screen.findByRole("list", { name: "Paired phones" });
    const approveButton = within(list).getByRole("button", {
      name: approveIphone,
    });
    fireEvent.click(approveButton);
    fireEvent.click(approveButton);
    await waitFor(() => expect(approveSpy).toHaveBeenCalledTimes(1));

    resolveApprove();
    await waitFor(() =>
      expect(
        within(list).queryByRole("button", { name: /^Approve\b/ }),
      ).toBeNull(),
    );
    expect(approveSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: removePixel }));
    const removeDialog = screen.getByRole("dialog", {
      name: `${removePixel}?`,
    });
    const confirmRemove = within(removeDialog).getByRole("button", {
      name: removePixel,
    });
    fireEvent.click(confirmRemove);
    fireEvent.click(confirmRemove);
    await waitFor(() => expect(removeSpy).toHaveBeenCalledTimes(1));

    resolveRemove();
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: `${removePixel}?` }),
      ).toBeNull(),
    );
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it("avoids duplicate Away from Wi-Fi heading in embedded mode and shows Tailscale direct notice in pairing modal when Tailscale is detected (#1426)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
    runtime.server.on("GET", "/v0/mobile/relays", () => ({
      enabled: false,
      items: [],
      lan_addresses: ["192.168.0.100"],
      links_off: false,
      tailscale_addresses: ["100.69.249.28"],
    }));
    runtime.server.on("POST", "/v0/me/phone-pairings", () => ({
      code: "TAIL1234",
      computer_name: "Studio Mac",
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      lan_urls: ["https://192.168.0.100:48210", "https://100.69.249.28:48210"],
      pairing_uri: "lingerx://pair?d=tailscale_ready",
      relay_url: "",
    }));

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      mobileCompanion: {
        getState: vi.fn(async () => ({
          running: true,
          hostId: "host_desk",
          hostName: "Studio Mac",
          desktopVersion: "0.16.20",
          tlsFingerprint: "AbCdEf",
          shortFingerprint: "A1B2-C3D4",
          addresses: { lan: ["192.168.0.100"], tailscale: ["100.69.249.28"] },
          reachableUrls: ["https://192.168.0.100:48210"],
          listenPort: 48210,
          mdnsActive: true,
          config: {
            enabled: true,
            port: 48210,
            advertiseMdns: true,
            tls: true,
          },
          devices: [],
        })),
        onState: vi.fn(() => () => undefined),
        openWindow: vi.fn(async () => undefined),
        run: vi.fn(async () => undefined),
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

      fireEvent.click(
        screen.getByRole("tab", { name: "Remote Relay (Away from Wi-Fi)" }),
      );

      const embeddedSection = await screen.findByRole("region", {
        name: "Paired phones",
      });
      expect(embeddedSection).toBeVisible();
      // Only one "Away from Wi-Fi" heading exists (from AwayFromWifiSection).
      expect(
        await screen.findAllByRole("heading", { name: "Away from Wi-Fi" }),
      ).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Pair a phone" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Pair a phone",
      });
      expect(
        await within(dialog).findByText(
          /Tailscale is detected on this computer/i,
        ),
      ).toBeVisible();
      expect(
        within(dialog).queryByText(/only on the same Wi/i),
      ).not.toBeInTheDocument();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("polls /v0/me/phones so a pending phone appears without a manual refresh", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let phones: PairedPhone[] = [pixel];
    renderPage(() => phones);

    const list = await screen.findByRole("list", { name: "Paired phones" });
    expect(
      within(list).queryByRole("button", { name: /^Approve\b/ }),
    ).toBeNull();

    phones = [
      { ...iphone, status: "pending", confirmation_code: "619204" },
      pixel,
    ];
    await act(() => vi.advanceTimersByTimeAsync(3_000));

    expect(await within(list).findByText("619204")).toBeVisible();
    expect(
      within(list).getByRole("button", { name: approveIphone }),
    ).toBeVisible();
  });

  it("mints a fresh pairing code after rejecting a pending phone in PhonePairingDialog", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let phones: PairedPhone[] = [pixel];
    const runtime = renderPage(() => phones);
    const create = vi
      .fn()
      .mockReturnValueOnce(
        pairingCode({ pairing_uri: "linger://pair?d=first_code" }),
      )
      .mockReturnValueOnce(
        pairingCode({ pairing_uri: "linger://pair?d=second_code" }),
      );
    runtime.server.on("POST", "/v0/me/phone-pairings", create);
    const remove = vi.fn(() => {
      phones = [pixel];
      return undefined;
    });
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", remove);

    const dialog = await openPairing();
    await within(dialog).findByRole("img", { name: "Pairing code" });
    expect(create).toHaveBeenCalledTimes(1);

    phones = [
      { ...iphone, status: "pending", confirmation_code: "042137" },
      pixel,
    ];
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    const confirm = await screen.findByRole("dialog", {
      name: "Is this your phone?",
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: "Not my phone" }),
    );
    await waitFor(() => expect(remove).toHaveBeenCalledOnce());

    const refreshedDialog = await screen.findByRole("dialog", {
      name: "Pair a phone",
    });
    await within(refreshedDialog).findByRole("img", { name: "Pairing code" });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("omits noisy hex pairing pill from unique phone rows while preserving accessible target and title tooltip", async () => {
    renderPage(() => [pixel]);
    const list = await screen.findByRole("list", { name: "Paired phones" });
    const row = within(list).getByRole("listitem", {
      name: "Ana's Pixel · Pairing E1E2-FA32",
    });
    expect(within(row).queryByText("Pairing E1E2-FA32")).toBeNull();
    expect(within(row).getByTitle("Pairing E1E2-FA32")).toHaveTextContent(
      "Ana's Pixel",
    );
  });
});
