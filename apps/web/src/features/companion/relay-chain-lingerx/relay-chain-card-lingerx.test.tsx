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

import type {
  DesktopRelayChainBridge,
  RelayChainEntryView,
  RelayChainResult,
  RelayChainSnapshot,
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
  render(
    <QueryClientProvider client={queryClient}>
      <RelayChainCard
        airGapped={options?.airGapped ?? false}
        localClient={options?.localClient ?? true}
        tenantId="tenant-1"
      />
    </QueryClientProvider>,
  );
  return { bridge };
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
    const updateButtons = screen.getAllByRole("button", {
      name: m.updateAction,
    });
    fireEvent.click(updateButtons[0]!);
    const dialogForm = await screen.findByTestId(
      "relay-chain-update-dialog-form",
    );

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

  it("enforces 8-stored and 5-enabled UI caps and degrades gracefully when remote", async () => {
    const eightRelays: RelayChainEntryView[] = Array.from(
      { length: 8 },
      (_, idx) => ({
        id: `relay_${idx + 1}`,
        label: `Node ${idx + 1}`,
        url: `wss://node-${idx + 1}.example.com`,
        enabled: idx < 5,
        priority: idx,
        bareIp: false,
        pinned: false,
        hasAuthToken: false,
        active: idx === 0,
        connected: idx < 5,
        health: "healthy",
        rttMs: 20 + idx * 5,
      }),
    );
    mountCard(makeSnapshot(eightRelays));

    await screen.findByText(m.addLimitHint);
    expect(screen.getByText(m.enableCapHint)).toBeTruthy();
    const sixthSwitch = screen.getByRole("switch", {
      name: m.enableToggleLabel.replace("{name}", "Node 6"),
    });
    expect(sixthSwitch).toBeDisabled();

    cleanup();
    mountCard(makeSnapshot([]), { localClient: false });
    expect(screen.getByText(m.hostOnly)).toBeTruthy();
  });
});
