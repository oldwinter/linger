import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { CredentialStore } from "../computer-credential.js";
import { ComputerDaemonModule, type DaemonChild } from "../computer-daemon.js";
import { ConfigStore } from "../config.js";
import { EventBus, type ModuleContext } from "../modules.js";
import { tempDirectory } from "../test-support.js";

class MinimalDaemonChild implements DaemonChild {
  readonly exits: ((code: number | null, reason?: string) => void)[] = [];
  readonly lines: ((line: string) => void)[] = [];
  readonly written: unknown[] = [];
  onExit(listener: (code: number | null, reason?: string) => void): void {
    this.exits.push(listener);
  }
  onLine(listener: (line: string) => void): void {
    this.lines.push(listener);
  }
  write(line: string): void {
    this.written.push(JSON.parse(line));
  }
  stop(): void {
    for (const fn of this.exits) fn(0);
  }
  kill(): void {
    for (const fn of this.exits) fn(null);
  }
}

describe("ComputerDaemonModule World Radio bridge", () => {
  it("emits computer.bridge_connected and forwards world_radio.set_air_gapped NDJSON when connected", async () => {
    const dir = tempDirectory();
    const config = new ConfigStore(path.join(dir, "config.json"));
    config.update({
      computerId: "computer-1",
      tenantId: "tenant-1",
      displayName: "Studio Mac",
      workspaceGrants: [
        {
          grantId: "grant-1",
          path: "/Users/me/Linger",
          label: "Linger",
          access: "read_write",
          createdAt: "2026-11-01T00:00:00Z",
        },
      ],
    });
    const credentials = new CredentialStore(path.join(dir, "credential.json"));
    credentials.write({
      computerId: "computer-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: "sr1.test-credential-0123456789abcdefghij",
    });

    const children: MinimalDaemonChild[] = [];
    const daemon = new ComputerDaemonModule({
      directory: path.join(dir, "computer"),
      teamhubCliDirectory: "/Applications/Linger.app/teamhub-cli",
      env: { HOME: "/Users/me", LINGER_CODEX_PATH: "/opt/codex" },
      credentials,
      spawn: () => {
        const child = new MinimalDaemonChild();
        children.push(child);
        return child;
      },
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      bus,
      config,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("unused");
      },
    };
    const connected = vi.fn();
    bus.on("computer.bridge_connected", connected);

    expect(daemon.isBridgeConnected()).toBe(false);
    expect(daemon.setWorldRadioAirGapped(true)).toBe(false);

    await daemon.start(ctx);
    expect(connected).toHaveBeenCalledTimes(1);
    expect(daemon.isBridgeConnected()).toBe(true);

    expect(daemon.setWorldRadioAirGapped(true)).toBe(true);
    expect(daemon.setWorldRadioAirGapped(false)).toBe(true);
    expect(children[0]!.written).toContainEqual({
      type: "world_radio.set_air_gapped",
      enabled: true,
    });
    expect(children[0]!.written).toContainEqual({
      type: "world_radio.set_air_gapped",
      enabled: false,
    });
    await daemon.stop();
  });
});
