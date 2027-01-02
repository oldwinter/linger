// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import auditZhShard from "@/i18n/locales/lingerx/device-audit-lingerx.zh-CN.json";
import relayZhShard from "@/i18n/locales/lingerx/relay-chain-lingerx.zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";

import type {
  DesktopRelayChainBridge,
  RelayChainResult,
  RelayChainSnapshot,
} from "../relay-chain-lingerx/relay-chain-bridge";
import { RelayChainCard } from "../relay-chain-lingerx/relay-chain-card-lingerx";
import {
  evaluateLocalInactivity,
  type DesktopDeviceAuditBridge,
  type DeviceAuditResult,
  type DeviceAuditSnapshot,
  type DeviceAuditSweepResult,
  type RelayImpactPreview,
  type RelayImpactResult,
} from "./device-audit-bridge";
import { DeviceAuditCard } from "./device-audit-card-lingerx";
import { DeviceInactivityBadge } from "./device-inactivity-badge-lingerx";

const m = auditZhShard.deviceAuditLingerx;
const rm = relayZhShard.relayChainLingerx;

beforeEach(async () => {
  await setLanguage("zh-CN");
});

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

function sampleAuditSnapshot(
  overrides: Partial<DeviceAuditSnapshot> = {},
): DeviceAuditSnapshot {
  return {
    retentionDays: 30,
    maxEntries: 500,
    inactivityAutoRevokeDays: 90,
    inactivityWarningLeadDays: 7,
    devices: [
      {
        deviceId: "phone_1",
        deviceName: "My Phone",
        connected: true,
        route: "relay",
        relayId: "relay_1",
        relayLabel: "Home Primary",
        lastActiveAt: "2027-01-02T10:00:00Z",
        inactiveDays: 0,
        warning: false,
        daysUntilAutoRevoke: 90,
      },
      {
        deviceId: "phone_warn",
        deviceName: "Backup Tablet",
        connected: false,
        route: "",
        lastActiveAt: "2026-10-08T10:00:00Z",
        inactiveDays: 86,
        warning: true,
        daysUntilAutoRevoke: 4,
      },
    ],
    entries: [
      {
        id: "daudit_1",
        occurredAt: "2027-01-02T10:00:00Z",
        deviceId: "phone_1",
        deviceName: "My Phone",
        eventType: "device_connected",
        outcome: "ok",
        relayLabel: "Home Primary",
      },
      {
        id: "daudit_2",
        occurredAt: "2027-01-01T08:30:00Z",
        deviceId: "phone_old",
        deviceName: "Old Device",
        eventType: "device_revoked_inactive_90d",
        outcome: "warning",
        inactiveDays: 91,
      },
      {
        id: "daudit_3",
        occurredAt: "2026-12-30T09:15:00Z",
        eventType: "relay_disabled",
        outcome: "ok",
        relayLabel: "Tokyo Backup",
      },
    ],
    ...overrides,
  };
}

describe("Device inactivity evaluation and pre-expiry warning badge", () => {
  it("computes exact 82d healthy, 83..89d warning, and 90d expired boundaries", () => {
    const nowMs = Date.parse("2027-01-02T12:00:00Z");
    const dayMs = 86_400_000;
    const pairedAt = new Date(nowMs - 140 * dayMs).toISOString();

    const s82 = evaluateLocalInactivity(
      "p82",
      "Phone 82",
      new Date(nowMs - 82 * dayMs).toISOString(),
      pairedAt,
      false,
      nowMs,
    );
    expect(s82).toMatchObject({
      inactiveDays: 82,
      warning: false,
      daysUntilAutoRevoke: 8,
    });

    for (let days = 83; days <= 89; days += 1) {
      const st = evaluateLocalInactivity(
        `p${days}`,
        "Warn Phone",
        new Date(nowMs - days * dayMs).toISOString(),
        pairedAt,
        false,
        nowMs,
      );
      expect(st).toMatchObject({
        inactiveDays: days,
        warning: true,
        daysUntilAutoRevoke: 90 - days,
      });
    }

    const s90 = evaluateLocalInactivity(
      "p90",
      "Old Phone",
      new Date(nowMs - 90 * dayMs).toISOString(),
      pairedAt,
      false,
      nowMs,
    );
    expect(s90).toMatchObject({
      inactiveDays: 90,
      warning: false,
      daysUntilAutoRevoke: 0,
    });
  });

  it("renders calm pre-expiry warning badge only when warning is active", () => {
    const { rerender } = render(
      <DeviceInactivityBadge
        status={{
          deviceId: "phone_ok",
          deviceName: "Active Phone",
          connected: true,
          lastActiveAt: "2027-01-02T10:00:00Z",
          inactiveDays: 82,
          warning: false,
          daysUntilAutoRevoke: 8,
        }}
      />,
    );
    expect(
      screen.queryByTestId("device-inactivity-warning-phone_ok"),
    ).toBeNull();

    rerender(
      <DeviceInactivityBadge
        status={{
          deviceId: "phone_warn",
          deviceName: "Spare Tablet",
          connected: false,
          lastActiveAt: "2026-10-08T10:00:00Z",
          inactiveDays: 86,
          warning: true,
          daysUntilAutoRevoke: 4,
        }}
      />,
    );
    const badge = screen.getByTestId("device-inactivity-warning-phone_warn");
    expect(badge.textContent).toContain(
      m.inactivityWarningBadge.replace("{days}", "4"),
    );
    expect(badge.textContent).toContain(m.inactivityWarningHint);
  });
});

describe("DeviceAuditCard", () => {
  it("renders privacy guarantee, retention cap badge, filters, sweep action, and degrades gracefully when remote", async () => {
    const snapshot = sampleAuditSnapshot();
    const bridge: DesktopDeviceAuditBridge = {
      get: vi.fn(
        async (): Promise<DeviceAuditResult> => ({ ok: true, snapshot }),
      ),
      sweep: vi.fn(
        async (): Promise<DeviceAuditSweepResult> => ({
          ok: true,
          snapshot,
          revokedCount: 1,
        }),
      ),
      previewRelayImpact: vi.fn(
        async (): Promise<RelayImpactResult> => ({
          ok: false,
          reason: "unavailable",
        }),
      ),
    };
    defineGlobalProperty(window, "lingerDesktop", {
      value: { deviceAudit: bridge },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <DeviceAuditCard airGapped={false} localClient tenantId="tenant-1" />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("device-audit-list")).toBeTruthy();
    expect(
      screen.getByTestId("device-audit-privacy-note").textContent,
    ).toContain(m.privacyGuarantee);
    expect(screen.getByTestId("device-audit-retention").textContent).toContain(
      "30",
    );
    expect(screen.getByTestId("device-audit-retention").textContent).toContain(
      "500",
    );
    expect(
      screen.getByText(m.eventRevokedInactive90d.replace("{days}", "91")),
    ).toBeTruthy();

    // Filter to security revocations only.
    fireEvent.click(screen.getByRole("tab", { name: m.filterSecurity }));
    expect(screen.queryByText(m.eventConnected)).toBeNull();
    expect(
      screen.getByText(m.eventRevokedInactive90d.replace("{days}", "91")),
    ).toBeTruthy();

    // Trigger manual inactivity sweep check.
    const checkBtn = screen.getByRole("button", { name: m.checkAction });
    expect(checkBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(checkBtn);
    await waitFor(() => expect(bridge.sweep).toHaveBeenCalledOnce());
    expect(
      await screen.findByText(m.sweepRevokedNotice.replace("{count}", "1")),
    ).toBeTruthy();

    // Remote / absent desktop bridge degrades gracefully to hostOnly notice.
    cleanup();
    render(
      <QueryClientProvider client={queryClient}>
        <DeviceAuditCard
          airGapped={false}
          localClient={false}
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText(m.hostOnly)).toBeTruthy();
  });

  it("backfills missing device_connected and device_disconnected deviceName from snapshot.devices", async () => {
    const snapshot = sampleAuditSnapshot({
      entries: [
        {
          id: "daudit_conn_empty",
          occurredAt: "2027-01-02T10:05:00Z",
          deviceId: "phone_1",
          eventType: "device_connected",
          outcome: "ok",
          relayLabel: "Home Primary",
        },
        {
          id: "daudit_disc_empty",
          occurredAt: "2027-01-02T10:00:00Z",
          deviceId: "phone_warn",
          eventType: "device_disconnected",
          outcome: "ok",
        },
      ],
    });
    const bridge: DesktopDeviceAuditBridge = {
      get: vi.fn(
        async (): Promise<DeviceAuditResult> => ({ ok: true, snapshot }),
      ),
      sweep: vi.fn(
        async (): Promise<DeviceAuditSweepResult> => ({
          ok: true,
          snapshot,
          revokedCount: 0,
        }),
      ),
      previewRelayImpact: vi.fn(
        async (): Promise<RelayImpactResult> => ({
          ok: false,
          reason: "unavailable",
        }),
      ),
    };
    defineGlobalProperty(window, "lingerDesktop", {
      value: { deviceAudit: bridge },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <DeviceAuditCard airGapped={false} localClient tenantId="tenant-1" />
      </QueryClientProvider>,
    );

    const list = await screen.findByTestId("device-audit-list");
    expect(list.textContent).toContain("My Phone");
    expect(list.textContent).toContain(
      m.viaRelayDetail.replace("{relay}", "Home Primary"),
    );
    expect(list.textContent).toContain("Backup Tablet");
  });
});

describe("RelayChainCard disable/remove offline-device impact warning", () => {
  it("shows exact offline-device warning before confirming disable or remove and enforces data-voice-risk=never", async () => {
    let relayState: RelayChainSnapshot = {
      selectionPolicy: "priority",
      activeRelayId: "relay_1",
      maxStoredRelays: 8,
      maxEnabledRelays: 5,
      storedCount: 1,
      enabledCount: 1,
      perHostTimeoutMs: 15_000,
      failbackCooldownSec: 30,
      relays: [
        {
          id: "relay_1",
          label: "Home Primary",
          url: "wss://home.example.com",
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
      ],
    };

    const relayBridge: DesktopRelayChainBridge = {
      get: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: relayState,
        }),
      ),
      add: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: relayState,
        }),
      ),
      remove: vi.fn(async ({ id }): Promise<RelayChainResult> => {
        relayState = {
          ...relayState,
          storedCount: 0,
          enabledCount: 0,
          relays: relayState.relays.filter((r) => r.id !== id),
        };
        return { ok: true, snapshot: relayState };
      }),
      setEnabled: vi.fn(async ({ id, enabled }): Promise<RelayChainResult> => {
        relayState = {
          ...relayState,
          enabledCount: enabled ? 1 : 0,
          relays: relayState.relays.map((r) =>
            r.id === id ? { ...r, enabled, active: enabled } : r,
          ),
        };
        return { ok: true, snapshot: relayState };
      }),
      reorder: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: relayState,
        }),
      ),
      setPolicy: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: relayState,
        }),
      ),
      updateEndpoint: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: relayState,
        }),
      ),
      probe: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: relayState,
        }),
      ),
    };

    const previewResponse = (
      action: "disable" | "remove",
    ): RelayImpactPreview => ({
      relayId: "relay_1",
      relayLabel: "Home Primary",
      action,
      remainingEnabledRelays: 0,
      wouldLeaveNoEnabledRelays: true,
      connectedViaRelayCount: 1,
      affectedCount: 2,
      affectedDevices: [
        {
          deviceId: "phone_1",
          deviceName: "My Phone",
          connectedViaRelay: true,
          remoteOnlyRisk: true,
        },
        {
          deviceId: "phone_2",
          deviceName: "Backup Tablet",
          connectedViaRelay: false,
          remoteOnlyRisk: true,
        },
      ],
    });

    const auditBridge: DesktopDeviceAuditBridge = {
      get: vi.fn(
        async (): Promise<DeviceAuditResult> => ({
          ok: true,
          snapshot: sampleAuditSnapshot(),
        }),
      ),
      sweep: vi.fn(
        async (): Promise<DeviceAuditSweepResult> => ({
          ok: true,
          snapshot: sampleAuditSnapshot(),
          revokedCount: 0,
        }),
      ),
      previewRelayImpact: vi.fn(
        async ({ action }): Promise<RelayImpactResult> => ({
          ok: true,
          preview: previewResponse(action),
        }),
      ),
    };

    defineGlobalProperty(window, "lingerDesktop", {
      value: { relayChain: relayBridge, deviceAudit: auditBridge },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RelayChainCard
          airGapped={false}
          localClient
          pairedDevices={[
            { id: "phone_1", name: "My Phone", connected: true },
            { id: "phone_2", name: "Backup Tablet", connected: false },
          ]}
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    await screen.findByText("Home Primary");

    // 1. Toggling off the only enabled relay does NOT mutate immediately; shows exact affected devices AND last-relay warning!
    const enableSwitch = screen.getByRole("switch", {
      name: rm.enableToggleLabel.replace("{name}", "Home Primary"),
    });
    expect(enableSwitch).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(enableSwitch);
    const disableWarning = await screen.findByTestId("relay-impact-warning");
    expect(disableWarning.textContent).toContain("2");
    expect(disableWarning.textContent).toContain("My Phone");
    expect(disableWarning.textContent).toContain("Backup Tablet");
    expect(disableWarning.textContent).toContain(m.impactDisableLastRelay);
    expect(relayBridge.setEnabled).not.toHaveBeenCalled();

    const confirmDisableBtn = screen.getByRole("button", {
      name: `${m.confirmDisableAction} Home Primary`,
    });
    expect(confirmDisableBtn).toHaveAttribute("data-voice-risk", "never");

    // Cancel clears confirmation without disabling.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.cancelAction} Home Primary` }),
    );
    expect(screen.queryByTestId("relay-impact-warning")).toBeNull();
    expect(relayBridge.setEnabled).not.toHaveBeenCalled();

    // 2. Clicking Remove shows both affected devices AND last-relay warning inside inline remove confirmation.
    fireEvent.click(
      screen.getByRole("button", {
        name: `${rm.removeAction} Home Primary`,
      }),
    );
    const removeWarning = await screen.findByTestId("relay-impact-warning");
    expect(removeWarning.textContent).toContain("My Phone");
    expect(removeWarning.textContent).toContain("Backup Tablet");
    expect(removeWarning.textContent).toContain(m.impactRemoveLastRelay);
    expect(relayBridge.remove).not.toHaveBeenCalled();

    // Confirming disable works via two-step flow.
    fireEvent.click(
      screen.getByRole("switch", {
        name: rm.enableToggleLabel.replace("{name}", "Home Primary"),
      }),
    );
    const confirmDisableBtn2 = await screen.findByRole("button", {
      name: `${m.confirmDisableAction} Home Primary`,
    });
    fireEvent.click(confirmDisableBtn2);
    await waitFor(() =>
      expect(relayBridge.setEnabled).toHaveBeenCalledWith({
        id: "relay_1",
        enabled: false,
      }),
    );
  });

  it("shows fail-safe conservative warning when previewRelayImpact fails or audit bridge is unavailable", async () => {
    const twoEnabledRelays = (): RelayChainSnapshot => ({
      selectionPolicy: "priority",
      activeRelayId: "relay_1",
      maxStoredRelays: 8,
      maxEnabledRelays: 5,
      storedCount: 2,
      enabledCount: 2,
      perHostTimeoutMs: 15_000,
      failbackCooldownSec: 30,
      relays: [
        {
          id: "relay_1",
          label: "Home Primary",
          url: "wss://home.example.com",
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
          label: "Tokyo Backup",
          url: "wss://tokyo.example.com",
          enabled: true,
          priority: 1,
          bareIp: false,
          pinned: false,
          hasAuthToken: false,
          active: false,
          connected: true,
          health: "healthy",
          rttMs: 42,
        },
      ],
    });

    const cases: readonly {
      readonly name: string;
      readonly auditBridge: DesktopDeviceAuditBridge | undefined;
    }[] = [
      {
        name: "previewRelayImpact returns ok:false",
        auditBridge: {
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
              ok: false,
              reason: "unavailable",
            }),
          ),
        },
      },
      {
        name: "previewRelayImpact rejects",
        auditBridge: {
          get: vi.fn(async () => {
            throw new Error("ipc failed");
          }),
          sweep: vi.fn(async () => {
            throw new Error("ipc failed");
          }),
          previewRelayImpact: vi.fn(async () => {
            throw new Error("preview ipc failed");
          }),
        },
      },
      {
        name: "auditBridge unavailable",
        auditBridge: undefined,
      },
    ];

    for (const tc of cases) {
      let state = twoEnabledRelays();
      const relayBridge: DesktopRelayChainBridge = {
        get: vi.fn(
          async (): Promise<RelayChainResult> => ({
            ok: true,
            snapshot: state,
          }),
        ),
        add: vi.fn(
          async (): Promise<RelayChainResult> => ({
            ok: true,
            snapshot: state,
          }),
        ),
        remove: vi.fn(
          async (): Promise<RelayChainResult> => ({
            ok: true,
            snapshot: state,
          }),
        ),
        setEnabled: vi.fn(
          async ({ id, enabled }): Promise<RelayChainResult> => {
            state = {
              ...state,
              enabledCount: enabled ? 2 : 1,
              relays: state.relays.map((r) =>
                r.id === id ? { ...r, enabled } : r,
              ),
            };
            return { ok: true, snapshot: state };
          },
        ),
        reorder: vi.fn(
          async (): Promise<RelayChainResult> => ({
            ok: true,
            snapshot: state,
          }),
        ),
        setPolicy: vi.fn(
          async (): Promise<RelayChainResult> => ({
            ok: true,
            snapshot: state,
          }),
        ),
        updateEndpoint: vi.fn(
          async (): Promise<RelayChainResult> => ({
            ok: true,
            snapshot: state,
          }),
        ),
        probe: vi.fn(
          async (): Promise<RelayChainResult> => ({
            ok: true,
            snapshot: state,
          }),
        ),
      };

      defineGlobalProperty(window, "lingerDesktop", {
        value: tc.auditBridge
          ? { relayChain: relayBridge, deviceAudit: tc.auditBridge }
          : { relayChain: relayBridge },
      });

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <RelayChainCard
            airGapped={false}
            localClient
            pairedDevices={[]}
            tenantId="tenant-1"
          />
        </QueryClientProvider>,
      );

      await screen.findByText("Home Primary");
      const enableSwitch = screen.getByRole("switch", {
        name: rm.enableToggleLabel.replace("{name}", "Home Primary"),
      });
      expect(enableSwitch, tc.name).toHaveAttribute("data-voice-risk", "never");

      fireEvent.click(enableSwitch);
      const warning = await screen.findByTestId("relay-impact-warning");
      expect(warning.textContent, tc.name).toContain(
        m.impactDisableUnavailable,
      );
      expect(relayBridge.setEnabled, tc.name).not.toHaveBeenCalled();

      const confirmBtn = screen.getByRole("button", {
        name: `${m.confirmDisableAction} Home Primary`,
      });
      expect(confirmBtn, tc.name).toHaveAttribute("data-voice-risk", "never");
      fireEvent.click(confirmBtn);
      await waitFor(() =>
        expect(relayBridge.setEnabled).toHaveBeenCalledWith({
          id: "relay_1",
          enabled: false,
        }),
      );
      cleanup();
    }
  });

  it("deduplicates same-frame triple-clicks on previewRelayImpact and releases the lock in finally (#3813 P2/P3)", async () => {
    const baseSnapshot: RelayChainSnapshot = {
      activeRelayId: "relay_1",
      enabledCount: 2,
      failbackCooldownSec: 30,
      maxEnabledRelays: 5,
      maxStoredRelays: 8,
      perHostTimeoutMs: 15_000,
      relays: [
        {
          active: true,
          bareIp: false,
          connected: true,
          enabled: true,
          hasAuthToken: false,
          health: "healthy",
          id: "relay_1",
          label: "Home Primary",
          pinned: false,
          priority: 0,
          rttMs: 18,
          url: "wss://relay1.example.test",
        },
        {
          active: false,
          bareIp: false,
          connected: true,
          enabled: true,
          hasAuthToken: false,
          health: "healthy",
          id: "relay_2",
          label: "Tokyo Backup",
          pinned: false,
          priority: 1,
          rttMs: 42,
          url: "wss://relay2.example.test",
        },
      ],
      selectionPolicy: "priority",
      storedCount: 2,
    };

    let resolvePreview!: (res: RelayImpactResult) => void;
    const previewRelayImpact = vi.fn(
      () =>
        new Promise<RelayImpactResult>((resolve) => {
          resolvePreview = resolve;
        }),
    );
    const auditBridge: DesktopDeviceAuditBridge = {
      get: vi.fn(
        async (): Promise<DeviceAuditResult> => ({
          ok: true,
          snapshot: sampleAuditSnapshot(),
        }),
      ),
      previewRelayImpact,
      sweep: vi.fn(
        async (): Promise<DeviceAuditSweepResult> => ({
          ok: true,
          revokedCount: 0,
          snapshot: sampleAuditSnapshot(),
        }),
      ),
    };
    const relayBridge: DesktopRelayChainBridge = {
      add: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      get: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      probe: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      remove: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      reorder: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      setEnabled: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      setPolicy: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      updateEndpoint: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
    };

    defineGlobalProperty(window, "lingerDesktop", {
      value: { deviceAudit: auditBridge, relayChain: relayBridge },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RelayChainCard
          airGapped={false}
          localClient
          pairedDevices={[]}
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    await screen.findByText("Home Primary");
    const enableSwitch = screen.getByRole("switch", {
      name: rm.enableToggleLabel.replace("{name}", "Home Primary"),
    });

    // Triple-click within the same frame while previewRelayImpact is pending.
    fireEvent.click(enableSwitch);
    fireEvent.click(enableSwitch);
    fireEvent.click(enableSwitch);
    expect(previewRelayImpact).toHaveBeenCalledTimes(1);

    const preview: RelayImpactPreview = {
      action: "disable",
      affectedCount: 1,
      affectedDevices: [
        {
          connectedViaRelay: true,
          deviceId: "phone_1",
          deviceName: "My Phone",
          remoteOnlyRisk: false,
        },
      ],
      connectedViaRelayCount: 1,
      relayId: "relay_1",
      relayLabel: "Home Primary",
      remainingEnabledRelays: 1,
      wouldLeaveNoEnabledRelays: false,
    };
    resolvePreview({ ok: true, preview });
    await screen.findByTestId("relay-impact-warning");

    // After settlement, cancelling and clicking again issues a fresh preview IPC call.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.cancelAction} Home Primary` }),
    );
    fireEvent.click(enableSwitch);
    expect(previewRelayImpact).toHaveBeenCalledTimes(2);
    resolvePreview({ ok: true, preview });
    await screen.findByTestId("relay-impact-warning");
  });

  it("releases inFlightKeyRef and opens fail-closed warning when previewRelayImpact throws synchronously (#3813 R2 P2)", async () => {
    const baseSnapshot: RelayChainSnapshot = {
      activeRelayId: "relay_1",
      enabledCount: 2,
      failbackCooldownSec: 30,
      maxEnabledRelays: 5,
      maxStoredRelays: 8,
      perHostTimeoutMs: 15_000,
      relays: [
        {
          active: true,
          bareIp: false,
          connected: true,
          enabled: true,
          hasAuthToken: false,
          health: "healthy",
          id: "relay_1",
          label: "Home Primary",
          pinned: false,
          priority: 0,
          rttMs: 18,
          url: "wss://relay1.example.test",
        },
        {
          active: false,
          bareIp: false,
          connected: true,
          enabled: true,
          hasAuthToken: false,
          health: "healthy",
          id: "relay_2",
          label: "Tokyo Backup",
          pinned: false,
          priority: 1,
          rttMs: 42,
          url: "wss://relay2.example.test",
        },
      ],
      selectionPolicy: "priority",
      storedCount: 2,
    };

    const preview: RelayImpactPreview = {
      action: "disable",
      affectedCount: 1,
      affectedDevices: [
        {
          connectedViaRelay: true,
          deviceId: "phone_1",
          deviceName: "My Phone",
          remoteOnlyRisk: false,
        },
      ],
      connectedViaRelayCount: 1,
      relayId: "relay_1",
      relayLabel: "Home Primary",
      remainingEnabledRelays: 1,
      wouldLeaveNoEnabledRelays: false,
    };

    const previewRelayImpact = vi
      .fn<DesktopDeviceAuditBridge["previewRelayImpact"]>()
      .mockImplementationOnce(() => {
        throw new Error("sync IPC bridge fault");
      })
      .mockResolvedValueOnce({ ok: true, preview });

    const auditBridge: DesktopDeviceAuditBridge = {
      get: vi.fn(
        async (): Promise<DeviceAuditResult> => ({
          ok: true,
          snapshot: sampleAuditSnapshot(),
        }),
      ),
      previewRelayImpact,
      sweep: vi.fn(
        async (): Promise<DeviceAuditSweepResult> => ({
          ok: true,
          revokedCount: 0,
          snapshot: sampleAuditSnapshot(),
        }),
      ),
    };
    const relayBridge: DesktopRelayChainBridge = {
      add: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      get: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      probe: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      remove: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      reorder: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      setEnabled: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      setPolicy: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
      updateEndpoint: vi.fn(
        async (): Promise<RelayChainResult> => ({
          ok: true,
          snapshot: baseSnapshot,
        }),
      ),
    };

    defineGlobalProperty(window, "lingerDesktop", {
      value: { deviceAudit: auditBridge, relayChain: relayBridge },
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RelayChainCard
          airGapped={false}
          localClient
          pairedDevices={[]}
          tenantId="tenant-1"
        />
      </QueryClientProvider>,
    );

    await screen.findByText("Home Primary");
    const enableSwitch = screen.getByRole("switch", {
      name: rm.enableToggleLabel.replace("{name}", "Home Primary"),
    });

    // First click throws synchronously: must not leak exception and must open conservative fail-closed warning.
    expect(() => fireEvent.click(enableSwitch)).not.toThrow();
    const warning = await screen.findByTestId("relay-impact-warning");
    expect(warning.textContent).toContain(m.impactDisableUnavailable);
    expect(previewRelayImpact).toHaveBeenCalledTimes(1);

    // Subsequent click after cancel must NOT be deadlocked by a stuck inFlightKeyRef.
    fireEvent.click(
      screen.getByRole("button", { name: `${m.cancelAction} Home Primary` }),
    );
    fireEvent.click(enableSwitch);
    await waitFor(() => expect(previewRelayImpact).toHaveBeenCalledTimes(2));
    const recoveredWarning = await screen.findByTestId("relay-impact-warning");
    expect(recoveredWarning.textContent).toContain("My Phone");
  });
});
