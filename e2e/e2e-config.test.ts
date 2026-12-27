import { execFile, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);

const repoRoot = process.cwd();
const testsRoot = join(repoRoot, "tests");

function collectE2EFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectE2EFiles(fullPath));
    } else if (entry.name.endsWith(".e2e.ts")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

describe("e2e-inc/e2e suite configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.resetModules();
    delete process.env.CI;
    delete process.env.APP_URL;
  });

  it("isolates fast web E2E runs on an ephemeral port with closed backend upstreams", async () => {
    const config = (await import("../e2e.config")).default;

    expect(config.tests).toEqual(["tests/**/*.e2e.ts", "!tests/real/**"]);
    expect(config.trace).toBe("retain-on-failure");
    expect(config.reporters).toEqual(["list"]);
    expect(config.targets).toHaveLength(1);

    const target = config.targets[0]!;
    expect(target.name).toBe("web");
    expect(target.app).toMatchObject({
      environment: "test",
      identity: "linger-web",
      permissions: {
        "clipboard-read": "grant",
        "clipboard-write": "grant",
      },
      readyUrl: "http://127.0.0.1:{port}/healthz",
      url: "http://127.0.0.1:0",
    });
    expect(target.app?.command?.env).toEqual({
      PORT: "{port}",
      TEAMHUB_BASE_URL: "http://127.0.0.1:9",
      TEAMHUB_DOCUMENT_RUNTIME_URL: "http://127.0.0.1:9",
      TEAMHUB_NODE_SERVICES_URL: "http://127.0.0.1:9",
    });
  });

  it("enables JUnit reporting in CI for both fast and real configs", async () => {
    vi.stubEnv("CI", "true");
    const webConfig = (await import("../e2e.config")).default;
    const realConfig = (await import("../e2e.real.config")).default;

    expect(webConfig.reporters).toContain("junit");
    expect(realConfig.reporters).toContain("junit");
    for (const config of [webConfig, realConfig]) {
      expect(config.targets[0]?.app?.command?.inheritEnv).toContain(
        "pnpm_config_enable_global_virtual_store",
      );
    }
  });

  it("configures the real full-stack suite for managed disposable startup and APP_URL override", async () => {
    const managed = (await import("../e2e.real.config")).default;
    expect(managed.tests).toEqual(["tests/real/**/*.e2e.ts"]);
    expect(managed.workers).toBe(1);
    expect(managed.credentials?.alice?.username).toBe("alice@example.com");
    expect(
      typeof managed.credentials?.alice?.password === "string" &&
        managed.credentials.alice.password.length >= 6,
    ).toBe(true);

    const managedTarget = managed.targets[0]!;
    expect(managedTarget.app?.url).toBe("http://127.0.0.1:0");
    expect(managedTarget.app?.readyUrl).toBe("http://127.0.0.1:{port}/healthz");
    expect(managedTarget.app?.command).toMatchObject({
      args: ["e2e/start-real-stack.mjs", "--port", "{port}"],
      executable: "node",
    });

    vi.resetModules();
    vi.stubEnv("APP_URL", "http://127.0.0.1:41234");
    const external = (await import("../e2e.real.config")).default;
    expect(external.targets[0]?.app?.url).toBe("http://127.0.0.1:41234");
    expect(external.targets[0]?.app?.command).toBeUndefined();
  });

  it("rejects missing or invalid --port in e2e/start-real-stack.mjs", () => {
    const result = spawnSync(
      process.execPath,
      [join(repoRoot, "e2e/start-real-stack.mjs")],
      { encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("--port must be an integer");
  });

  it.concurrent.each([
    ["e2e.config.ts", "web"],
    ["e2e.real.config.ts", "web-real"],
  ])(
    "collects every runnable fixture and test in %s",
    async (config, target) => {
      // Use the actual collector so fixture binding errors fail before a browser starts.
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          join(repoRoot, "node_modules/e2e/dist/cli/bin.js"),
          "list",
          "--config",
          config,
          "--reporter",
          "json",
        ],
        { encoding: "utf8", timeout: 25_000 },
      );
      const { pairs } = JSON.parse(stdout) as {
        pairs: { file: string; disposition: string; target: string }[];
      };
      const files = collectE2EFiles(testsRoot).filter(
        (file) =>
          file.startsWith(join(testsRoot, "real") + sep) ===
          (target === "web-real"),
      );
      expect(files.length).toBeGreaterThan(0);
      expect(new Set(pairs.map((pair) => join(repoRoot, pair.file)))).toEqual(
        new Set(files),
      );
      for (const pair of pairs) {
        expect(pair).toMatchObject({ target, disposition: "run" });
      }
    },
    30_000,
  );

  it("keeps all e2e test files free of hardcoded developer ports and networkidle waits", () => {
    const files = collectE2EFiles(testsRoot);
    expect(files.length).toBeGreaterThanOrEqual(8);

    const forbiddenPatterns = [
      /(?:127\.0\.0\.1|localhost):(?:3000|8080|4319|4321)\b/,
      /waitUntil:\s*["']networkidle["']/,
    ];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const pattern of forbiddenPatterns) {
        expect(
          source,
          `${file} matched forbidden pattern ${pattern}`,
        ).not.toMatch(pattern);
      }
    }
  });
});
