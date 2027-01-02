// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/relay-chain-lingerx.zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  isBareIpRelayInput,
  isValidRelayCertPinInput,
  validateRelayUrlInput,
  type DesktopRelayChainBridge,
  type RelayChainEntryView,
  type RelayChainResult,
  type RelayChainSnapshot,
} from "./relay-chain-bridge";
import { RelayChainCard } from "./relay-chain-card-lingerx";

const m = zhShard.relayChainLingerx;

beforeEach(async () => {
  await setLanguage("zh-CN");
});

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeSnapshot(
  relays: RelayChainEntryView[],
  overrides: Partial<RelayChainSnapshot> = {},
): RelayChainSnapshot {
  return {
    selectionPolicy: "priority",
    activeRelayId: relays.find((r) => r.enabled)?.id,
    maxStoredRelays: 8,
    maxEnabledRelays: 5,
    storedCount: relays.length,
    enabledCount: relays.filter((r) => r.enabled).length,
    perHostTimeoutMs: 15_000,
    failbackCooldownSec: 30,
    relays,
    ...overrides,
  };
}

function mountCard(
  initial: RelayChainSnapshot,
  options?: { readonly localClient?: boolean; readonly airGapped?: boolean },
) {
  let state = initial;
  const bridge: DesktopRelayChainBridge = {
    get: vi.fn(
      async (): Promise<RelayChainResult> => ({ ok: true, snapshot: state }),
    ),
    add: vi.fn(async (input): Promise<RelayChainResult> => {
      if (state.storedCount >= 8) {
        return { ok: false, reason: "relay_limit_exceeded" };
      }
      const next: RelayChainEntryView = {
        id: `relay_${state.relays.length + 1}`,
        label: input.label || "New Relay",
        url: input.url,
        enabled: input.enabled ?? true,
        priority: state.relays.length,
        bareIp: /\d+\.\d+\.\d+\.\d+/.test(input.url),
        pinned: Boolean(input.certPinSha256),
        certPinSha256: input.certPinSha256,
        hasAuthToken: Boolean(input.authToken),
        active: state.relays.length === 0,
        connected: true,
        health: "healthy",
        rttMs: 32,
      };
      state = makeSnapshot([...state.relays, next], {
        selectionPolicy: state.selectionPolicy,
      });
      return { ok: true, snapshot: state };
    }),
    remove: vi.fn(async ({ id }): Promise<RelayChainResult> => {
      state = makeSnapshot(
        state.relays.filter((r) => r.id !== id),
        { selectionPolicy: state.selectionPolicy },
      );
      return { ok: true, snapshot: state };
    }),
    setEnabled: vi.fn(async ({ id, enabled }): Promise<RelayChainResult> => {
      if (enabled && state.enabledCount >= 5) {
        return { ok: false, reason: "enabled_relay_limit_exceeded" };
      }
      state = makeSnapshot(
        state.relays.map((r) => (r.id === id ? { ...r, enabled } : r)),
        { selectionPolicy: state.selectionPolicy },
      );
      return { ok: true, snapshot: state };
    }),
    reorder: vi.fn(
      async ({
        ids,
      }: {
        readonly ids: readonly string[];
      }): Promise<RelayChainResult> => {
        const byId = new Map(state.relays.map((r) => [r.id, r]));
        state = makeSnapshot(
          ids
            .map((id: string, idx: number) => {
              const found = byId.get(id);
              return found ? { ...found, priority: idx } : null;
            })
            .filter(
              (item: RelayChainEntryView | null): item is RelayChainEntryView =>
                item !== null,
            ),
          { selectionPolicy: state.selectionPolicy },
        );
        return { ok: true, snapshot: state };
      },
    ),
    setPolicy: vi.fn(async ({ policy }): Promise<RelayChainResult> => {
      state = makeSnapshot([...state.relays], { selectionPolicy: policy });
      return { ok: true, snapshot: state };
    }),
    updateEndpoint: vi.fn(async (input): Promise<RelayChainResult> => {
      state = makeSnapshot(
        state.relays.map((r) =>
          r.id === input.id
            ? {
                ...r,
                url: input.url,
                bareIp: /\d+\.\d+\.\d+\.\d+/.test(input.url),
                pinned: input.clearPin
                  ? false
                  : Boolean(input.certPinSha256 || r.certPinSha256),
                certPinSha256: input.clearPin
                  ? undefined
                  : (input.certPinSha256 ?? r.certPinSha256),
              }
            : r,
        ),
        { selectionPolicy: state.selectionPolicy },
      );
      return { ok: true, snapshot: state };
    }),
    probe: vi.fn(
      async (): Promise<RelayChainResult> => ({ ok: true, snapshot: state }),
    ),
  };

  defineGlobalProperty(window, "lingerDesktop", {
    value: { relayChain: bridge },
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <RelayChainCard
        airGapped={options?.airGapped ?? false}
        localClient={options?.localClient ?? true}
        tenantId="tenant-1"
      />
    </QueryClientProvider>,
  );
  return { bridge, queryClient, ...rendered };
}

describe("RelayChainCard", () => {
  it("renders chain counters, reveals bare-IP fingerprint pin input, and adds an entry", async () => {
    const pin = "ab".repeat(32);
    const { bridge } = mountCard(makeSnapshot([]));

    const counter = await screen.findByTestId("relay-chain-counter");
    expect(counter.textContent).toContain("0/8");
    expect(counter.textContent).toContain("0/5");

    const urlInput = screen.getByLabelText(m.urlInputLabel);
    fireEvent.change(urlInput, {
      target: { value: "https://203.0.113.10:8443" },
    });

    const pinBox = await screen.findByTestId("relay-chain-bare-ip-pin-box");
    expect(pinBox.textContent).toContain(m.bareIpHint);

    fireEvent.change(screen.getByLabelText(m.pinInputLabel), {
      target: { value: pin },
    });
    fireEvent.change(screen.getByLabelText(m.labelInputLabel), {
      target: { value: "Home IP" },
    });
    fireEvent.click(screen.getByRole("button", { name: m.addAction }));

    await waitFor(() =>
      expect(bridge.add).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://203.0.113.10:8443",
          label: "Home IP",
          certPinSha256: pin,
        }),
      ),
    );
    expect(await screen.findByText("Home IP")).toBeTruthy();
  });

  it("supports priority reorder, policy toggle, and in-place relay update dialog", async () => {
    const initial = makeSnapshot([
      {
        id: "relay_1",
        label: "Primary Node",
        url: "wss://primary.example.com",
        enabled: true,
        priority: 0,
        bareIp: false,
        pinned: false,
        hasAuthToken: true,
        active: true,
        connected: true,
        health: "healthy",
        rttMs: 22,
      },
      {
        id: "relay_2",
        label: "Standby Node",
        url: "https://203.0.113.20:8443",
        enabled: true,
        priority: 1,
        bareIp: true,
        pinned: true,
        certPinSha256: "cd".repeat(32),
        hasAuthToken: false,
        active: false,
        connected: true,
        health: "healthy",
        rttMs: 48,
      },
    ]);
    const { bridge } = mountCard(initial);

    await screen.findByText("Primary Node");

    // Reorder: move second item up.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.moveUp} Standby Node` }),
    );
    await waitFor(() =>
      expect(bridge.reorder).toHaveBeenCalledWith({
        ids: ["relay_2", "relay_1"],
      }),
    );

    // Switch policy to auto_best_latency.
    fireEvent.click(screen.getByRole("tab", { name: m.policyAutoLatency }));
    await waitFor(() =>
      expect(bridge.setPolicy).toHaveBeenCalledWith({
        policy: "auto_best_latency",
      }),
    );

    // Open "Update relay..." in-place dialog and submit a rotated URL.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.updateAction} Standby Node` }),
    );
    const dialogForm = await screen.findByTestId(
      "relay-chain-update-dialog-form",
    );
    expect(
      screen.getByText(
        m.updateDialogTitleWithName.replace("{name}", "Standby Node"),
      ),
    ).toBeTruthy();

    const dialogUrlInput = within(dialogForm).getByLabelText(m.urlInputLabel);
    fireEvent.change(dialogUrlInput, {
      target: { value: "https://203.0.113.99:9443" },
    });
    fireEvent.click(screen.getByRole("button", { name: m.confirmUpdate }));

    await waitFor(() =>
      expect(bridge.updateEndpoint).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "relay_2",
          url: "https://203.0.113.99:9443",
        }),
      ),
    );
    expect(await screen.findByText(m.updateSuccessNotice)).toBeTruthy();
  });

  it("clears old cert pin when pre-filled pin input is emptied without checking clearPin", async () => {
    const { bridge } = mountCard(
      makeSnapshot([
        {
          id: "relay_ip",
          label: "Tokyo Direct IP",
          url: "https://203.0.113.10:8443",
          enabled: true,
          priority: 0,
          bareIp: true,
          pinned: true,
          certPinSha256: "ab".repeat(32),
          hasAuthToken: true,
          active: true,
          connected: true,
          health: "healthy",
          rttMs: 28,
        },
      ]),
    );

    await screen.findByText("Tokyo Direct IP");
    fireEvent.click(
      screen.getByRole("button", {
        name: `${m.updateAction} Tokyo Direct IP`,
      }),
    );

    const dialogForm = await screen.findByTestId(
      "relay-chain-update-dialog-form",
    );
    const pinInput = within(dialogForm).getByLabelText(m.pinInputLabel);
    expect((pinInput as HTMLInputElement).value).toContain("AB:AB");

    // Verify voice-risk guardrails on dialog controls.
    expect(
      screen.getByRole("button", { name: m.confirmUpdate }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(within(dialogForm).getByLabelText(m.clearPinLabel)).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(
      within(dialogForm).getByLabelText(m.clearTokenLabel),
    ).toHaveAttribute("data-voice-risk", "never");

    // Switch URL to domain and empty the pre-filled pin without ticking clearPin.
    fireEvent.change(within(dialogForm).getByLabelText(m.urlInputLabel), {
      target: { value: "wss://relay-domain.example.com" },
    });
    fireEvent.change(pinInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: m.confirmUpdate }));

    await waitFor(() =>
      expect(bridge.updateEndpoint).toHaveBeenCalledWith({
        id: "relay_ip",
        url: "wss://relay-domain.example.com",
        clearPin: true,
      }),
    );
    const callArg = vi.mocked(bridge.updateEndpoint).mock.calls[0]?.[0];
    expect(callArg?.certPinSha256).toBeUndefined();
  });

  it("requires two-step inline confirmation before removing a relay and marks security controls data-voice-risk=never", async () => {
    const { bridge } = mountCard(
      makeSnapshot([
        {
          id: "relay_1",
          label: "Primary Node",
          url: "wss://primary.example.com",
          enabled: true,
          priority: 0,
          bareIp: false,
          pinned: false,
          hasAuthToken: true,
          active: true,
          connected: true,
          health: "healthy",
          rttMs: 18,
        },
      ]),
    );

    await screen.findByText("Primary Node");

    const addButton = screen.getByRole("button", { name: m.addAction });
    expect(addButton).toHaveAttribute("data-voice-risk", "never");

    const removeTrigger = screen.getByRole("button", {
      name: `${m.removeAction} Primary Node`,
    });
    expect(removeTrigger).toHaveAttribute("data-voice-risk", "never");

    // First click opens inline confirmation without invoking remove IPC.
    fireEvent.click(removeTrigger);
    expect(bridge.remove).not.toHaveBeenCalled();

    const cancelButton = screen.getByRole("button", {
      name: `${m.cancel} Primary Node`,
    });
    const confirmRemoveButton = screen.getByRole("button", {
      name: `${m.confirmRemoveAction} Primary Node`,
    });
    expect(confirmRemoveButton).toHaveAttribute("data-voice-risk", "never");

    // Cancel returns to initial state without removing.
    fireEvent.click(cancelButton);
    expect(bridge.remove).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", {
        name: `${m.confirmRemoveAction} Primary Node`,
      }),
    ).toBeNull();

    // Second sequence confirms removal and calls remove IPC.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.removeAction} Primary Node` }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: `${m.confirmRemoveAction} Primary Node`,
      }),
    );
    await waitFor(() =>
      expect(bridge.remove).toHaveBeenCalledWith({ id: "relay_1" }),
    );
  });

  it("clears stale update notice on toggle, reorder, policy change, and remove", async () => {
    const initial = makeSnapshot([
      {
        id: "relay_1",
        label: "Alpha Node",
        url: "wss://alpha.example.com",
        enabled: true,
        priority: 0,
        bareIp: false,
        pinned: false,
        hasAuthToken: false,
        active: true,
        connected: true,
        health: "healthy",
        rttMs: 16,
      },
      {
        id: "relay_2",
        label: "Beta Node",
        url: "wss://beta.example.com",
        enabled: true,
        priority: 1,
        bareIp: false,
        pinned: false,
        hasAuthToken: false,
        active: false,
        connected: true,
        health: "healthy",
        rttMs: 30,
      },
    ]);
    mountCard(initial);
    await screen.findByText("Alpha Node");

    async function triggerUpdateNotice() {
      fireEvent.click(
        screen.getByRole("button", { name: `${m.updateAction} Alpha Node` }),
      );
      await screen.findByTestId("relay-chain-update-dialog-form");
      fireEvent.click(screen.getByRole("button", { name: m.confirmUpdate }));
      expect(await screen.findByText(m.updateSuccessNotice)).toBeTruthy();
    }

    // 1. Policy switch clears stale notice.
    await triggerUpdateNotice();
    fireEvent.click(screen.getByRole("tab", { name: m.policyAutoLatency }));
    await waitFor(() =>
      expect(screen.queryByText(m.updateSuccessNotice)).toBeNull(),
    );

    // 2. Reorder clears stale notice.
    await triggerUpdateNotice();
    fireEvent.click(
      screen.getByRole("button", { name: `${m.moveUp} Beta Node` }),
    );
    await waitFor(() =>
      expect(screen.queryByText(m.updateSuccessNotice)).toBeNull(),
    );

    // 3. Enable/disable toggle clears stale notice.
    await triggerUpdateNotice();
    fireEvent.click(
      screen.getByRole("switch", {
        name: m.enableToggleLabel.replace("{name}", "Beta Node"),
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(m.updateSuccessNotice)).toBeNull(),
    );

    // 4. Remove clears stale notice.
    await triggerUpdateNotice();
    fireEvent.click(
      screen.getByRole("button", { name: `${m.removeAction} Beta Node` }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: `${m.confirmRemoveAction} Beta Node`,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText(m.updateSuccessNotice)).toBeNull(),
    );
  });

  it("disables all row actions uniformly when airGapped is active", async () => {
    mountCard(
      makeSnapshot([
        {
          id: "relay_1",
          label: "Primary Node",
          url: "wss://primary.example.com",
          enabled: true,
          priority: 0,
          bareIp: false,
          pinned: false,
          hasAuthToken: false,
          active: true,
          connected: true,
          health: "healthy",
          rttMs: 20,
        },
        {
          id: "relay_2",
          label: "Pin Node",
          url: "https://203.0.113.45:8443",
          enabled: true,
          priority: 1,
          bareIp: true,
          pinned: false,
          observedCertSha256: "ef".repeat(32),
          hasAuthToken: false,
          active: false,
          connected: false,
          health: "pin_required",
          rttMs: 0,
        },
      ]),
      { airGapped: true },
    );

    await screen.findByText("Primary Node");
    expect(
      screen.getByRole("button", { name: `${m.moveDown} Primary Node` }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: `${m.moveUp} Pin Node` }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: `${m.updateAction} Primary Node` }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: `${m.removeAction} Primary Node` }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: m.observedPinUseAction }),
    ).toBeDisabled();
    expect(
      screen.getByRole("switch", {
        name: m.enableToggleLabel.replace("{name}", "Primary Node"),
      }),
    ).toBeDisabled();
  });

  it("enforces dynamic enabled/stored caps and degrades gracefully when remote", async () => {
    const eightRelays: RelayChainEntryView[] = Array.from(
      { length: 8 },
      (_, idx) => ({
        id: `relay_${idx + 1}`,
        label: `Node ${idx + 1}`,
        url: `wss://node-${idx + 1}.example.com`,
        enabled: idx < 3,
        priority: idx,
        bareIp: false,
        pinned: false,
        hasAuthToken: false,
        active: idx === 0,
        connected: idx < 3,
        health: "healthy",
        rttMs: 20 + idx * 5,
      }),
    );
    mountCard(
      makeSnapshot(eightRelays, {
        enabledCount: 3,
        maxEnabledRelays: 3,
      }),
    );

    await screen.findByText(m.addLimitHint);
    const expectedCapHint = m.enableCapHint
      .replace("{enabled}", "3")
      .replace("{maxEnabled}", "3");
    expect(screen.getByText(expectedCapHint)).toBeTruthy();
    const fourthSwitch = screen.getByRole("switch", {
      name: m.enableToggleLabel.replace("{name}", "Node 4"),
    });
    expect(fourthSwitch).toBeDisabled();

    cleanup();
    mountCard(makeSnapshot([]), { localClient: false });
    expect(screen.getByText(m.hostOnly)).toBeTruthy();
  });

  it("wraps colon fingerprints on colon boundaries, uses dynamic dialog form id, and clears remove confirmation on air-gap", async () => {
    const { queryClient, rerender } = mountCard(
      makeSnapshot([
        {
          id: "relay_ip",
          label: "Pinned Node",
          url: "https://203.0.113.10:8443",
          enabled: true,
          priority: 0,
          bareIp: true,
          pinned: true,
          certPinSha256: "a1b2c3d4".repeat(8),
          hasAuthToken: false,
          active: true,
          connected: true,
          health: "pin_mismatch",
          observedCertSha256: "f0e1d2c3".repeat(8),
          rttMs: 0,
        },
      ]),
    );

    await screen.findByText("Pinned Node");

    // Colon fingerprints use break-words + <wbr> after colons (never break-all).
    const card = screen.getByTestId("relay-chain-card");
    expect(card.querySelectorAll(".break-all").length).toBe(0);
    const wbrs = card.querySelectorAll("p.break-words wbr");
    expect(wbrs.length).toBe(62); // 31 colons each for pinned + observed SHA-256

    // Entering remove confirmation then switching to air-gapped resets confirmation state.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.removeAction} Pinned Node` }),
    );
    expect(
      screen.getByRole("button", {
        name: `${m.confirmRemoveAction} Pinned Node`,
      }),
    ).toBeTruthy();

    rerender(
      <QueryClientProvider client={queryClient}>
        <RelayChainCard airGapped localClient tenantId="tenant-1" />
      </QueryClientProvider>,
    );
    expect(
      screen.queryByRole("button", {
        name: `${m.confirmRemoveAction} Pinned Node`,
      }),
    ).toBeNull();

    // Switching back online keeps confirmation cleared; opening dialog uses useId() form id.
    rerender(
      <QueryClientProvider client={queryClient}>
        <RelayChainCard airGapped={false} localClient tenantId="tenant-1" />
      </QueryClientProvider>,
    );
    expect(
      screen.queryByRole("button", {
        name: `${m.confirmRemoveAction} Pinned Node`,
      }),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: `${m.updateAction} Pinned Node` }),
    );
    const dialogForm = await screen.findByTestId(
      "relay-chain-update-dialog-form",
    );
    const formId = dialogForm.getAttribute("id");
    expect(formId).toBeTruthy();
    expect(formId).not.toBe("relay-chain-update-form");
    expect(
      screen
        .getByRole("button", { name: m.confirmUpdate })
        .getAttribute("form"),
    ).toBe(formId);
  });

  it("disables clearPin on bare IP endpoints and refuses submitting empty bare-IP pin (P1-6)", async () => {
    expect(isBareIpRelayInput("https://203.0.113.10.:8443")).toBe(true);
    expect(validateRelayUrlInput("https://203.0.113.10.:8443")).toBe(false);
    expect(validateRelayUrlInput("https://203.0.113.10:8443")).toBe(true);

    const { bridge } = mountCard(
      makeSnapshot([
        {
          id: "relay_ip",
          label: "Bare IP Node",
          url: "https://203.0.113.10:8443",
          enabled: true,
          priority: 0,
          bareIp: true,
          pinned: true,
          certPinSha256: "ab".repeat(32),
          hasAuthToken: false,
          active: true,
          connected: true,
          health: "healthy",
          rttMs: 25,
        },
      ]),
    );

    await screen.findByText("Bare IP Node");
    fireEvent.click(
      screen.getByRole("button", { name: `${m.updateAction} Bare IP Node` }),
    );
    const dialogForm = await screen.findByTestId(
      "relay-chain-update-dialog-form",
    );
    const clearPinBox = within(dialogForm).getByLabelText(m.clearPinLabel);
    expect(clearPinBox).toBeDisabled();

    fireEvent.change(within(dialogForm).getByLabelText(m.pinInputLabel), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: m.confirmUpdate }));

    expect(await screen.findByText(m.relayPinRequired)).toBeTruthy();
    expect(bridge.updateEndpoint).not.toHaveBeenCalled();
  });

  it("prevents stale slow probe() from resurrecting a relay removed concurrently (P2-1)", async () => {
    let resolveProbe!: (res: RelayChainResult) => void;
    const initial = makeSnapshot([
      {
        id: "relay_1",
        label: "Primary Node",
        url: "wss://primary.example.com",
        enabled: true,
        priority: 0,
        bareIp: false,
        pinned: false,
        hasAuthToken: false,
        active: true,
        connected: true,
        health: "healthy",
        rttMs: 20,
      },
      {
        id: "relay_2",
        label: "Removed Node",
        url: "wss://removed.example.com",
        enabled: true,
        priority: 1,
        bareIp: false,
        pinned: false,
        hasAuthToken: false,
        active: false,
        connected: true,
        health: "healthy",
        rttMs: 30,
      },
    ]);
    const { bridge } = mountCard(initial);
    vi.mocked(bridge.probe).mockImplementationOnce(
      () =>
        new Promise<RelayChainResult>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    await screen.findByText("Removed Node");
    fireEvent.click(screen.getByRole("button", { name: m.probeAction }));

    fireEvent.click(
      screen.getByRole("button", { name: `${m.removeAction} Removed Node` }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: `${m.confirmRemoveAction} Removed Node`,
      }),
    );
    await waitFor(() => expect(screen.queryByText("Removed Node")).toBeNull());

    // Resolve stale probe snapshot containing relay_2; UI must discard it.
    resolveProbe({ ok: true, snapshot: initial });
    await waitFor(() => expect(bridge.probe).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Removed Node")).toBeNull();
  });

  it("clears draftPin on bare-IP to domain switch, closes update dialog on air-gap, guards all 7 controls with data-voice-risk=never, and validates malformed snapshots & sha256// pins (P2-2..P2-5, P3-1)", async () => {
    // P3-1: base64 pin whose first digest byte >= 0xfc starts with '/' under sha256/ -> "sha256//...="
    const highFirstBytePin = `sha256//${"A".repeat(42)}=`;
    expect(isValidRelayCertPinInput(highFirstBytePin)).toBe(true);
    expect(isValidRelayCertPinInput("sha256//not-valid")).toBe(false);

    const { bridge, queryClient, rerender } = mountCard(
      makeSnapshot([
        {
          id: "relay_1",
          label: "Alpha Node",
          url: "wss://alpha.example.com",
          enabled: true,
          priority: 0,
          bareIp: false,
          pinned: false,
          hasAuthToken: false,
          active: true,
          connected: true,
          health: "healthy",
          rttMs: 15,
        },
        {
          id: "relay_2",
          label: "Beta Node",
          url: "wss://beta.example.com",
          enabled: true,
          priority: 1,
          bareIp: false,
          pinned: false,
          hasAuthToken: false,
          active: false,
          connected: true,
          health: "healthy",
          rttMs: 25,
        },
      ]),
    );
    await screen.findByText("Alpha Node");

    // P2-4: Verify all 7 mutating controls have data-voice-risk="never".
    expect(screen.getByRole("button", { name: m.probeAction })).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(screen.getByRole("tab", { name: m.policyPriority })).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(
      screen.getByRole("tab", { name: m.policyAutoLatency }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      screen.getByRole("button", { name: `${m.moveUp} Beta Node` }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      screen.getByRole("button", { name: `${m.moveDown} Alpha Node` }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      screen.getByRole("switch", {
        name: m.enableToggleLabel.replace("{name}", "Alpha Node"),
      }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      screen.getByRole("button", { name: `${m.updateAction} Alpha Node` }),
    ).toHaveAttribute("data-voice-risk", "never");

    // P2-2: Enter bare IP + pin, then switch back to domain -> stale draftPin cleared and omitted.
    const urlInput = screen.getByLabelText(m.urlInputLabel);
    fireEvent.change(urlInput, {
      target: { value: "https://203.0.113.10:8443" },
    });
    const pinInput = await screen.findByLabelText(m.pinInputLabel);
    fireEvent.change(pinInput, { target: { value: "ab".repeat(32) } });
    fireEvent.change(urlInput, {
      target: { value: "wss://switched-domain.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: m.addAction }));
    await waitFor(() =>
      expect(bridge.add).toHaveBeenCalledWith({
        url: "wss://switched-domain.example.com",
        enabled: true,
      }),
    );

    // P2-3: Open update dialog, then toggle airGapped=true -> dialog closes immediately & stays closed.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.updateAction} Alpha Node` }),
    );
    expect(
      await screen.findByTestId("relay-chain-update-dialog-form"),
    ).toBeTruthy();
    rerender(
      <QueryClientProvider client={queryClient}>
        <RelayChainCard airGapped localClient tenantId="tenant-1" />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("relay-chain-update-dialog-form")).toBeNull();
    rerender(
      <QueryClientProvider client={queryClient}>
        <RelayChainCard airGapped={false} localClient tenantId="tenant-1" />
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("relay-chain-update-dialog-form")).toBeNull();

    // P2-5: Malformed partial `{ ok: true, snapshot: {} }` degrades safely without crashing.
    cleanup();
    const brokenBridge: DesktopRelayChainBridge = {
      ...bridge,
      get: vi.fn(
        async () => ({ ok: true, snapshot: {} }) as unknown as RelayChainResult,
      ),
    };
    defineGlobalProperty(window, "lingerDesktop", {
      value: { relayChain: brokenBridge },
    });
    const qc2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc2}>
        <RelayChainCard airGapped={false} localClient tenantId="tenant-2" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(m.unavailable)).toBeTruthy();
  });
});
