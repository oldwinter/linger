// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import auditZhShard from "@/i18n/locales/lingerx/device-audit-lingerx.zh-CN.json";
import relayZhShard from "@/i18n/locales/lingerx/relay-chain-lingerx.zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";

import type {
  DesktopDeviceAuditBridge,
  DeviceAuditResult,
  DeviceAuditSweepResult,
  RelayImpactResult,
} from "../device-audit-lingerx/device-audit-bridge";
import type {
  DesktopRelayChainBridge,
  RelayChainEntryView,
  RelayChainResult,
  RelayChainSnapshot,
} from "./relay-chain-bridge";
import { RelayChainCard } from "./relay-chain-card-lingerx";

const m = relayZhShard.relayChainLingerx;
const am = auditZhShard.deviceAuditLingerx;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tripleClickSameFrame(element: HTMLElement, assertEnabledEach = true) {
  act(() => {
    for (let i = 0; i < 3; i += 1) {
      if (assertEnabledEach) expect(element).not.toBeDisabled();
      fireEvent.click(element);
    }
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function relayEntry(
  id: string,
  label: string,
  overrides: Partial<RelayChainEntryView> = {},
): RelayChainEntryView {
  return {
    id,
    label,
    url: `wss://${id}.example.com`,
    enabled: true,
    priority: 0,
    bareIp: false,
    pinned: false,
    hasAuthToken: false,
    active: false,
    connected: true,
    health: "healthy",
    rttMs: 24,
    ...overrides,
  };
}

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

function mountLockedCard(
  snapshot: RelayChainSnapshot,
  overrides: Partial<DesktopRelayChainBridge> = {},
  auditBridge?: DesktopDeviceAuditBridge,
) {
  const ok = async (): Promise<RelayChainResult> => ({ ok: true, snapshot });
  const bridge: DesktopRelayChainBridge = {
    get: vi.fn(ok),
    add: vi.fn(ok),
    remove: vi.fn(ok),
    setEnabled: vi.fn(ok),
    reorder: vi.fn(ok),
    setPolicy: vi.fn(ok),
    updateEndpoint: vi.fn(ok),
    probe: vi.fn(ok),
    ...overrides,
  };

  defineGlobalProperty(window, "lingerDesktop", {
    value: auditBridge
      ? { relayChain: bridge, deviceAudit: auditBridge }
      : { relayChain: bridge },
  });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RelayChainCard airGapped={false} localClient tenantId="tenant-lock" />
    </QueryClientProvider>,
  );
  return { bridge, queryClient };
}

beforeEach(async () => {
  await setLanguage("zh-CN");
});

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("RelayChainCard synchronous useRef mutation locks (P1-4)", () => {
  it("deduplicates same-frame triple-clicks on Add, blocks cross-action races, and unlocks after settlement", async () => {
    const first = createDeferred<RelayChainResult>();
    const second = createDeferred<RelayChainResult>();
    let call = 0;
    const base = makeSnapshot([
      relayEntry("relay_0", "Base", { enabled: false }),
    ]);
    const afterFirst = makeSnapshot([
      relayEntry("relay_0", "Base", { enabled: false }),
      relayEntry("relay_1", "Node One", { priority: 1 }),
    ]);
    const afterSecond = makeSnapshot([
      relayEntry("relay_0", "Base", { enabled: false }),
      relayEntry("relay_1", "Node One", { priority: 1 }),
      relayEntry("relay_2", "Node Two", { priority: 2 }),
    ]);

    const { bridge } = mountLockedCard(base, {
      add: vi.fn(() => {
        call += 1;
        return call === 1 ? first.promise : second.promise;
      }),
    });

    await screen.findByText("Base");
    fireEvent.change(screen.getByLabelText(m.urlInputLabel), {
      target: { value: "wss://one.example.com" },
    });
    const addBtn = screen.getByRole("button", { name: m.addAction });
    const baseSwitch = screen.getByRole("switch", {
      name: m.enableToggleLabel.replace("{name}", "Base"),
    });
    const autoTab = screen.getByRole("tab", { name: m.policyAutoLatency });

    act(() => {
      fireEvent.click(addBtn);
      expect(addBtn).not.toBeDisabled();
      fireEvent.click(addBtn);
      fireEvent.click(addBtn);
      expect(baseSwitch).not.toBeDisabled();
      fireEvent.click(baseSwitch);
      fireEvent.click(autoTab);
    });

    await waitFor(() => expect(bridge.add).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(bridge.add).toHaveBeenCalledTimes(1);
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect(bridge.setPolicy).not.toHaveBeenCalled();

    first.resolve({ ok: true, snapshot: afterFirst });
    await screen.findByText("Node One");

    fireEvent.change(screen.getByLabelText(m.urlInputLabel), {
      target: { value: "wss://two.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: m.addAction }));
    await waitFor(() => expect(bridge.add).toHaveBeenCalledTimes(2));

    second.resolve({ ok: true, snapshot: afterSecond });
    await screen.findByText("Node Two");
  });

  it("deduplicates same-frame triple-clicks on Enable, Confirm Disable, and Immediate Disable", async () => {
    const enableDeferred = createDeferred<RelayChainResult>();
    const disableConfirmDeferred = createDeferred<RelayChainResult>();
    const initial = makeSnapshot([
      relayEntry("relay_1", "Alpha", { enabled: false }),
      relayEntry("relay_2", "Beta", { priority: 1, active: true }),
    ]);

    const { bridge } = mountLockedCard(initial, {
      setEnabled: vi.fn(({ enabled }) =>
        enabled ? enableDeferred.promise : disableConfirmDeferred.promise,
      ),
    });

    await screen.findByText("Alpha");
    const alphaSwitch = screen.getByRole("switch", {
      name: m.enableToggleLabel.replace("{name}", "Alpha"),
    });
    tripleClickSameFrame(alphaSwitch, false);

    await waitFor(() => expect(bridge.setEnabled).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(bridge.setEnabled).toHaveBeenCalledTimes(1);
    expect(bridge.setEnabled).toHaveBeenCalledWith({
      id: "relay_1",
      enabled: true,
    });

    const bothEnabled = makeSnapshot([
      relayEntry("relay_1", "Alpha", { active: true }),
      relayEntry("relay_2", "Beta", { priority: 1 }),
    ]);
    enableDeferred.resolve({ ok: true, snapshot: bothEnabled });
    await waitFor(() => expect(alphaSwitch).toBeChecked());

    // Without auditBridge, disabling requires confirmation; triple-clicking confirm fires 1x.
    fireEvent.click(alphaSwitch);
    const confirmDisable = await screen.findByRole("button", {
      name: `${am.confirmDisableAction} Alpha`,
    });
    tripleClickSameFrame(confirmDisable);

    await waitFor(() => expect(bridge.setEnabled).toHaveBeenCalledTimes(2));
    await flushMicrotasks();
    expect(bridge.setEnabled).toHaveBeenCalledTimes(2);
    disableConfirmDeferred.resolve({ ok: true, snapshot: initial });
    await waitFor(() => expect(alphaSwitch).not.toBeChecked());

    // Immediate disable path (audit preview returns zero impact).
    cleanup();
    const immediateDeferred = createDeferred<RelayChainResult>();
    const auditBridge: DesktopDeviceAuditBridge = {
      get: vi.fn(
        async (): Promise<DeviceAuditResult> => ({
          ok: false,
          reason: "unavailable",
        }),
      ),
      sweep: vi.fn(
        async (): Promise<DeviceAuditSweepResult> => ({
          ok: false,
          reason: "unavailable",
        }),
      ),
      previewRelayImpact: vi.fn(
        async (): Promise<RelayImpactResult> => ({
          ok: true,
          preview: {
            relayId: "relay_1",
            relayLabel: "Alpha",
            action: "disable",
            remainingEnabledRelays: 1,
            wouldLeaveNoEnabledRelays: false,
            connectedViaRelayCount: 0,
            affectedCount: 0,
            affectedDevices: [],
          },
        }),
      ),
    };

    const second = mountLockedCard(
      bothEnabled,
      { setEnabled: vi.fn(() => immediateDeferred.promise) },
      auditBridge,
    );
    await screen.findByText("Alpha");
    const sw = screen.getByRole("switch", {
      name: m.enableToggleLabel.replace("{name}", "Alpha"),
    });
    tripleClickSameFrame(sw);

    await waitFor(() =>
      expect(second.bridge.setEnabled).toHaveBeenCalledTimes(1),
    );
    await flushMicrotasks();
    expect(second.bridge.setEnabled).toHaveBeenCalledTimes(1);
    immediateDeferred.resolve({ ok: true, snapshot: initial });
    await waitFor(() => expect(sw).not.toBeChecked());
  });

  it("deduplicates same-frame triple-clicks on Remove, Probe, Reorder, Policy, and Update Endpoint", async () => {
    const removeDeferred = createDeferred<RelayChainResult>();
    const probeDeferred = createDeferred<RelayChainResult>();
    const reorderDeferred = createDeferred<RelayChainResult>();
    const policyDeferred = createDeferred<RelayChainResult>();
    const updateDeferred = createDeferred<RelayChainResult>();
    const initial = makeSnapshot([
      relayEntry("relay_1", "Primary", { active: true }),
      relayEntry("relay_2", "Standby", { priority: 1 }),
    ]);

    const { bridge } = mountLockedCard(initial, {
      remove: vi.fn(() => removeDeferred.promise),
      probe: vi.fn(() => probeDeferred.promise),
      reorder: vi.fn(() => reorderDeferred.promise),
      setPolicy: vi.fn(() => policyDeferred.promise),
      updateEndpoint: vi.fn(() => updateDeferred.promise),
    });

    await screen.findByText("Primary");

    tripleClickSameFrame(screen.getByRole("button", { name: m.probeAction }));
    await waitFor(() => expect(bridge.probe).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(bridge.probe).toHaveBeenCalledTimes(1);
    probeDeferred.resolve({ ok: true, snapshot: initial });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: m.probeAction })).toBeEnabled(),
    );

    const moveUp = screen.getByRole("button", { name: `${m.moveUp} Standby` });
    tripleClickSameFrame(moveUp);
    await waitFor(() => expect(bridge.reorder).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(bridge.reorder).toHaveBeenCalledTimes(1);
    reorderDeferred.resolve({ ok: true, snapshot: initial });
    await waitFor(() => expect(moveUp).toBeEnabled());

    const autoTab = screen.getByRole("tab", { name: m.policyAutoLatency });
    tripleClickSameFrame(autoTab);
    await waitFor(() => expect(bridge.setPolicy).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(bridge.setPolicy).toHaveBeenCalledTimes(1);
    policyDeferred.resolve({
      ok: true,
      snapshot: makeSnapshot([...initial.relays], {
        selectionPolicy: "auto_best_latency",
      }),
    });
    await waitFor(() =>
      expect(autoTab).toHaveAttribute("aria-selected", "true"),
    );

    fireEvent.click(
      screen.getByRole("button", { name: `${m.updateAction} Standby` }),
    );
    const dialogForm = await screen.findByTestId(
      "relay-chain-update-dialog-form",
    );
    fireEvent.change(within(dialogForm).getByLabelText(m.urlInputLabel), {
      target: { value: "wss://rotated.example.com" },
    });
    tripleClickSameFrame(screen.getByRole("button", { name: m.confirmUpdate }));
    await waitFor(() => expect(bridge.updateEndpoint).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(bridge.updateEndpoint).toHaveBeenCalledTimes(1);
    updateDeferred.resolve({ ok: true, snapshot: initial });
    await screen.findByText(m.updateSuccessNotice);

    fireEvent.click(
      screen.getByRole("button", { name: `${m.removeAction} Standby` }),
    );
    const confirmRemove = await screen.findByRole("button", {
      name: `${m.confirmRemoveAction} Standby`,
    });
    tripleClickSameFrame(confirmRemove);
    await waitFor(() => expect(bridge.remove).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(bridge.remove).toHaveBeenCalledTimes(1);
    removeDeferred.resolve({
      ok: true,
      snapshot: makeSnapshot([
        relayEntry("relay_1", "Primary", { active: true }),
      ]),
    });
    await waitFor(() => expect(screen.queryByText("Standby")).toBeNull());
  });

  it("releases sync locks on rejection and fails closed on null IPC payloads so retries succeed", async () => {
    const initial = makeSnapshot([
      relayEntry("relay_1", "Primary", { active: true }),
    ]);
    let addAttempt = 0;
    let probeAttempt = 0;
    const afterAdd = makeSnapshot([
      relayEntry("relay_1", "Primary", { active: true }),
      relayEntry("relay_2", "Recovered", { priority: 1 }),
    ]);

    const { bridge } = mountLockedCard(initial, {
      add: vi.fn(async (): Promise<RelayChainResult> => {
        addAttempt += 1;
        if (addAttempt === 1) throw new Error("bridge boom");
        if (addAttempt === 2) return null as unknown as RelayChainResult;
        return { ok: true, snapshot: afterAdd };
      }),
      probe: vi.fn(async (): Promise<RelayChainResult> => {
        probeAttempt += 1;
        if (probeAttempt === 1) throw new Error("probe boom");
        return { ok: true, snapshot: initial };
      }),
    });

    await screen.findByText("Primary");

    const probeBtn = screen.getByRole("button", { name: m.probeAction });
    fireEvent.click(probeBtn);
    expect(await screen.findByText(m.unavailable)).toBeTruthy();
    fireEvent.click(probeBtn);
    await waitFor(() => expect(bridge.probe).toHaveBeenCalledTimes(2));

    fireEvent.change(screen.getByLabelText(m.urlInputLabel), {
      target: { value: "wss://recovered.example.com" },
    });
    const addBtn = screen.getByRole("button", { name: m.addAction });
    fireEvent.click(addBtn);
    expect(await screen.findByText(m.unavailable)).toBeTruthy();

    fireEvent.click(addBtn);
    await waitFor(() => expect(bridge.add).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(m.unavailable)).toBeTruthy();

    fireEvent.click(addBtn);
    await waitFor(() => expect(bridge.add).toHaveBeenCalledTimes(3));
    expect(await screen.findByText("Recovered")).toBeTruthy();
  });
});
