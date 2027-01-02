import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  DEVICE_AUDIT_IPC,
  DEVICE_AUDIT_MAX_ENTRIES,
  IPC,
  type DesktopDeviceAuditApi,
  type LingerDesktopApi,
} from "../shared/api.js";
import { isSafeDeviceAuditLabel } from "../shared/device-audit-lingerx.js";
import { registerDeviceAuditIpc } from "./desktop-ipc-device-audit-lingerx.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(opts?: {
  owned?: boolean;
  serverUrl?: string;
  token?: string;
  nowMs?: number;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "device-audit-ipc-"));
  tempDirs.push(dir);
  const channels = new Map<string, (...args: unknown[]) => unknown>();
  registerDeviceAuditIpc(
    (channel, handler) => {
      channels.set(channel, handler);
    },
    {
      owns: async () => opts?.owned ?? true,
      serverUrl: () => opts?.serverUrl ?? "http://127.0.0.1:8080",
      token: () => (opts && "token" in opts ? opts.token : "host-token"),
      storageDir: () => dir,
      now: () => opts?.nowMs ?? Date.parse("2027-01-02T12:00:00Z"),
    },
  );
  return {
    dir,
    call: (channel: string, input?: unknown) =>
      channels.get(channel)?.(input) as Promise<unknown>,
  };
}

describe("Desktop device-audit host-only IPC", () => {
  it("matches DesktopDeviceAuditApi typing on LingerDesktopApi", () => {
    expectTypeOf<
      NonNullable<LingerDesktopApi["deviceAudit"]>
    >().toEqualTypeOf<DesktopDeviceAuditApi>();
    expect(IPC.deviceAuditGet).toBe(DEVICE_AUDIT_IPC.deviceAuditGet);
  });

  it("refuses off-host windows, remote servers, credentialed URLs, and missing tokens", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    for (const h of [
      createHarness({ owned: false }),
      createHarness({ serverUrl: "https://remote.example.com" }),
      createHarness({ serverUrl: "http://user:pass@127.0.0.1:8080" }),
      createHarness({ token: "" }),
    ]) {
      expect(await h.call(IPC.deviceAuditGet)).toMatchObject({ ok: false });
      expect(await h.call(IPC.deviceAuditSweep)).toMatchObject({ ok: false });
      expect(
        await h.call(IPC.deviceAuditPreviewRelayImpact, {
          relayId: "relay_1",
          action: "disable",
        }),
      ).toMatchObject({ ok: false });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects forbidden prototype keys, unknown fields, and invalid relay-impact inputs before network I/O", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const h = createHarness();

    const protoPayload = JSON.parse(
      '{"relayId":"relay_1","action":"disable","__proto__":{"polluted":true}}',
    ) as unknown;
    expect(
      await h.call(IPC.deviceAuditPreviewRelayImpact, protoPayload),
    ).toEqual({ ok: false, reason: "invalid" });

    for (const bad of [
      { relayId: "relay_1", action: "disable", message: "forbidden" },
      { relayId: "relay_1", action: "delete" },
      { relayId: "../bad", action: "remove" },
      { relayId: "", action: "disable" },
    ]) {
      expect(await h.call(IPC.deviceAuditPreviewRelayImpact, bad)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("strictly rejects privacy-leaking fields, file paths, URLs, or tokens in audit payloads and never writes them to disk", async () => {
    const unsafeLabels = [
      "/Users/alice/secrets.txt",
      "../.ssh/id_ed25519",
      "Users/alice/secret.txt",
      "docs/taxes/2026.pdf",
      "foo\\bar\\secret.key",
      "Please transfer five thousand dollars tomorrow",
      "Hello Alice please check my bank account",
      "\u8bf7\u5e2e\u6211\u628a\u6628\u5929\u548c\u5f20\u4e09\u7684\u804a\u5929\u8bb0\u5f55\u53d1\u5230\u90ae\u7bb1",
      ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("_"),
      "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "my secret password",
      "Send money to Bob right now",
    ];
    for (const badLabel of unsafeLabels) {
      expect(isSafeDeviceAuditLabel(badLabel), badLabel).toBe(false);
    }
    for (const goodLabel of [
      "iPhone 16 Pro",
      "iPad mini (\u5bb6\u91cc)",
      "\u5bb6\u91cc\u4e3b\u8282\u70b9",
      "Office Relay 1",
      "\u5ba2\u5385\u7684\u4e3b\u7528 iPad",
      "\u5de5\u4f5c MacBook Air",
    ]) {
      expect(isSafeDeviceAuditLabel(goodLabel), goodLabel).toBe(true);
    }

    const badResponses = [
      // Unknown free-form privacy field
      {
        retention_days: 30,
        max_entries: 500,
        inactivity_auto_revoke_days: 90,
        inactivity_warning_lead_days: 7,
        devices: [],
        entries: [
          {
            id: "daudit_1",
            occurred_at: "2027-01-02T11:00:00Z",
            event_type: "device_connected",
            outcome: "ok",
            prompt: "secret user conversation",
          },
        ],
      },
      ...unsafeLabels.map((badLabel, idx) => ({
        retention_days: 30,
        max_entries: 500,
        inactivity_auto_revoke_days: 90,
        inactivity_warning_lead_days: 7,
        devices: [],
        entries: [
          {
            id: `daudit_bad_${idx}`,
            occurred_at: "2027-01-02T11:00:00Z",
            device_name: idx % 2 === 0 ? badLabel : undefined,
            relay_label: idx % 2 === 1 ? badLabel : undefined,
            event_type: idx % 2 === 0 ? "device_connected" : "relay_switched",
            outcome: "ok",
          },
        ],
      })),
    ];

    for (const payload of badResponses) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(payload)),
      );
      const h = createHarness();
      const result = await h.call(IPC.deviceAuditGet);
      expect(result).toEqual({ ok: false, reason: "invalid" });
      expect(fs.existsSync(path.join(h.dir, "device-audit-lingerx.json"))).toBe(
        false,
      );
    }
  });

  it("enforces 30-day & 500-entry pruning, 0o600 sidecar permissions, sweep, and relay impact preview", async () => {
    const nowMs = Date.parse("2027-01-02T12:00:00Z");
    const entries = [
      // 520 recent entries (newest first)
      ...Array.from({ length: 520 }, (_, i) => ({
        id: `daudit_${i}`,
        occurred_at: new Date(nowMs - i * 60_000).toISOString(),
        device_id: "phone_1",
        device_name: "My Phone",
        event_type: "device_connected",
        outcome: "ok",
        relay_label: "Home Primary",
      })),
      // 1 expired entry (> 30 days old)
      {
        id: "daudit_expired",
        occurred_at: new Date(nowMs - 31 * 86_400_000).toISOString(),
        device_id: "phone_old",
        device_name: "Old Phone",
        event_type: "device_disconnected",
        outcome: "ok",
      },
    ];

    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          retention_days: 30,
          max_entries: 500,
          inactivity_auto_revoke_days: 90,
          inactivity_warning_lead_days: 7,
          devices: [
            {
              device_id: "phone_warn",
              device_name: "Spare Tablet",
              connected: false,
              route: "",
              last_active_at: new Date(nowMs - 86 * 86_400_000).toISOString(),
              inactive_days: 86,
              warning: true,
              days_until_auto_revoke: 4,
            },
          ],
          entries,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          retention_days: 30,
          max_entries: 500,
          inactivity_auto_revoke_days: 90,
          inactivity_warning_lead_days: 7,
          devices: [],
          entries: [
            {
              id: "daudit_revoke",
              occurred_at: new Date(nowMs).toISOString(),
              device_id: "phone_90",
              device_name: "Dormant Phone",
              event_type: "device_revoked_inactive_90d",
              outcome: "warning",
              inactive_days: 90,
            },
          ],
          revoked_count: 1,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          relay_id: "relay_1",
          relay_label: "Home Primary",
          action: "disable",
          remaining_enabled_relays: 0,
          would_leave_no_enabled_relays: true,
          connected_via_relay_count: 1,
          affected_count: 2,
          affected_devices: [
            {
              device_id: "phone_1",
              device_name: "My Phone",
              connected_via_relay: true,
              remote_only_risk: true,
            },
            {
              device_id: "phone_warn",
              device_name: "Spare Tablet",
              connected_via_relay: false,
              remote_only_risk: true,
            },
          ],
        }),
      );
    vi.stubGlobal("fetch", fetchSpy);

    const h = createHarness({ nowMs });
    const getRes = (await h.call(IPC.deviceAuditGet)) as {
      ok: true;
      snapshot: {
        entries: readonly { id: string }[];
        devices: readonly { deviceId: string; daysUntilAutoRevoke: number }[];
      };
    };
    expect(getRes.ok).toBe(true);
    expect(getRes.snapshot.entries).toHaveLength(DEVICE_AUDIT_MAX_ENTRIES);
    expect(getRes.snapshot.entries.some((e) => e.id === "daudit_expired")).toBe(
      false,
    );
    expect(getRes.snapshot.devices[0]).toMatchObject({
      deviceId: "phone_warn",
      daysUntilAutoRevoke: 4,
    });

    const sidecarPath = path.join(h.dir, "device-audit-lingerx.json");
    expect(fs.statSync(sidecarPath).mode & 0o777).toBe(0o600);

    const sweepRes = await h.call(IPC.deviceAuditSweep);
    expect(sweepRes).toMatchObject({
      ok: true,
      revokedCount: 1,
      snapshot: {
        entries: [
          {
            eventType: "device_revoked_inactive_90d",
            inactiveDays: 90,
          },
        ],
      },
    });

    const impactRes = await h.call(IPC.deviceAuditPreviewRelayImpact, {
      relayId: "relay_1",
      action: "disable",
    });
    expect(impactRes).toMatchObject({
      ok: true,
      preview: {
        relayId: "relay_1",
        wouldLeaveNoEnabledRelays: true,
        affectedCount: 2,
      },
    });
  });
});
