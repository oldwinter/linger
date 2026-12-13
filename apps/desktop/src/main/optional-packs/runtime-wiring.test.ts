import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CredentialStore } from "../computer-credential.js";
import { ComputerDaemonModule, type DaemonChild } from "../computer-daemon.js";
import { ConfigStore } from "../config.js";
import { EventBus, type ModuleContext } from "../modules.js";

class FakeDaemonChild implements DaemonChild {
  readonly lines: Array<(line: string) => void> = [];
  readonly exits: Array<(code: number | null, reason?: string) => void> = [];
  readonly env: Record<string, string>;

  constructor(env: Record<string, string>) {
    this.env = env;
  }

  onExit(listener: (code: number | null, reason?: string) => void): void {
    this.exits.push(listener);
  }
  onLine(listener: (line: string) => void): void {
    this.lines.push(listener);
  }
  write(): void {}
  stop(): void {
    for (const listener of this.exits.splice(0)) listener(0);
  }
  kill(): void {
    for (const listener of this.exits.splice(0)) listener(null);
  }
  status(gateway: string, active = 0): void {
    const payload = JSON.stringify({
      type: "status",
      gateway_state: gateway,
      active_operations: active,
    });
    for (const listener of this.lines) listener(payload);
  }
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Optional packs runtime wiring (#1062)", () => {
  it("merges LINGER_OPTIONAL_PACKS_DIR via refreshRuntimeEnvironment and restarts daemon once idle", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-optpack-daemon-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"));
    config.update({
      computerId: "comp-1",
      tenantId: "tenant-1",
      displayName: "Test Host",
    });
    const credentials = new CredentialStore(path.join(dir, "credential.json"));
    credentials.write({
      computerId: "comp-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: "t".repeat(32),
    });
    const children: FakeDaemonChild[] = [];
    const daemon = new ComputerDaemonModule({
      spawn: (_cfg, env) => {
        const child = new FakeDaemonChild(env);
        children.push(child);
        return child;
      },
      credentials,
      directory: dir,
      defaultDisplayName: "Test Host",
      env: {},
    });
    const ctx: ModuleContext = {
      config,
      bus: new EventBus(),
      get: () => {
        throw new Error("unused");
      },
      log: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        child: () => ctx.log,
      } as unknown as ModuleContext["log"],
    };

    await daemon.start(ctx);
    const first = children[0]!;
    first.status("connected", 1);

    daemon.refreshRuntimeEnvironment({
      LINGER_OPTIONAL_PACKS_DIR: "/tmp/linger-packs",
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(1);

    first.status("connected", 0);
    await vi.waitFor(() => {
      expect(children).toHaveLength(2);
    });
    expect(children[1]?.env.LINGER_OPTIONAL_PACKS_DIR).toBe(
      "/tmp/linger-packs",
    );
    await daemon.stop();
  });
});
