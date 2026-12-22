import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { daemonConfig } from "./computer-daemon.js";
import { ConfigStore } from "./config.js";

const ENV_A = {
  LINGER_LOCALMODELS_PYTHON: "/opt/linger/python",
  LINGER_LOCALMODELS_MODULE_DIR: "/opt/linger/modules/localmodels",
  LINGER_LOCALMODELS_STATE: "/home/user/.linger/state",
  LINGER_LOCALMODELS_BASE_DIR: "/home/user/.linger/runtime/localmodels",
};

const RELOCATED_B = "/Volumes/Archive/linger-models";

async function daemonConfigWith(existingLocalModelsBaseDir?: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-lm-base-"));
  try {
    const config = new ConfigStore(path.join(root, "desktop-config.json"));
    return daemonConfig(
      { ...config.get(), tenantId: "ten-1" },
      {
        computerId: "comp-1",
        gatewayUrl: "wss://gw.example/v1",
        token: "tok",
      },
      {
        directory: path.join(root, "computer"),
        env: ENV_A,
        ...(existingLocalModelsBaseDir ? { existingLocalModelsBaseDir } : {}),
      },
    ) as { local_models?: { base_directory?: string } };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("relocated local-models base directory persistence", () => {
  it("keeps the relocated base B after a restart regenerates config from env A", async () => {
    const payload = await daemonConfigWith(RELOCATED_B);
    expect(payload.local_models?.base_directory).toBe(RELOCATED_B);
  });

  it("uses the env base when no relocated directory was persisted", async () => {
    const payload = await daemonConfigWith(undefined);
    expect(payload.local_models?.base_directory).toBe(
      ENV_A.LINGER_LOCALMODELS_BASE_DIR,
    );
  });

  it("ignores a relative persisted value and falls back to env", async () => {
    const payload = await daemonConfigWith("relative/models");
    expect(payload.local_models?.base_directory).toBe(
      ENV_A.LINGER_LOCALMODELS_BASE_DIR,
    );
  });
});
