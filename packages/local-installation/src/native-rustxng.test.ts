import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  inspectNativeProcess,
  startNativeProcess,
  stopNativeProcess,
} from "./native-process.js";
import {
  planNativeRustXNGLaunch,
  prepareRustXNGSettings,
  readRustXNGSettings,
  rustXNGEnvironment,
  rustXNGProxyEnv,
  rustXNGProxyStateFile,
  rustXNGReady,
  startNativeRustXNG,
} from "./native-rustxng.js";
import { resolveRustXNGTunProxyWorkerPath } from "./rustxng-tun-proxy-lingerx.js";

const dirs: string[] = [];
const stopRoots: string[] = [];
const extraServers: net.Server[] = [];
const pkillRoots: string[] = [];

afterAll(() => {
  if (process.platform === "win32") return;
  for (const root of pkillRoots.splice(0)) {
    try {
      execFileSync("pkill", ["-KILL", "-f", root]);
    } catch {
      // pkill exits 1 when nothing matched.
    }
  }
});

afterEach(async () => {
  while (extraServers.length > 0) {
    const srv = extraServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (stopRoots.length > 0) {
    const root = stopRoots.pop()!;
    const hasRecord = await readFile(
      path.join(root, "native", "processes", "rustxng.json"),
      "utf8",
    )
      .then(() => true)
      .catch(() => false);
    if (process.platform === "win32" || hasRecord) {
      await stopNativeProcess(root, "rustxng", 300).catch(() => {});
      if (process.platform !== "win32") pkillRoots.push(root);
    }
  }
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 10 });
  }
});

function exited(pid: number): boolean {
  try {
    const state =
      process.platform === "linux"
        ? readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")
        : execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], {
            encoding: "utf8",
          }).trim();
    if (!state || state.startsWith("Z")) return true;
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function createStandInRustXNGExecutable(dir: string): Promise<{
  executable: string;
  settingsPath: string;
  startsLog: string;
}> {
  const scriptPath = path.join(dir, "standin-rustxng.mjs");
  const launcherPath = path.join(dir, "standin-rustxng.sh");
  const settingsPath = path.join(dir, "settings.toml");
  const startsLog = path.join(dir, "starts.jsonl");
  await writeFile(settingsPath, "# stub settings\n");
  await writeFile(
    scriptPath,
    `
import { appendFileSync } from "node:fs";
import http from "node:http";

const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;
const proxyUrl = process.env.HTTPS_PROXY || "";
const proxyPort = proxyUrl ? Number(new URL(proxyUrl).port) : 0;

process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

const server = http.createServer((req, res) => {
  if (req.url === "/config") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ pid: process.pid, proxyPort }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, "127.0.0.1", () => {
  appendFileSync(${JSON.stringify(startsLog)}, JSON.stringify({ pid: process.pid, proxyPort }) + "\\n");
  process.stdout.write("standin-rustxng ready pid=" + process.pid + "\\n");
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`,
  );
  await writeFile(
    launcherPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
  );
  await chmod(launcherPath, 0o755);
  return { executable: launcherPath, settingsPath, startsLog };
}

async function bundleNativeRustXNGFolder(folder: string) {
  await mkdir(folder, { recursive: true });
  const installerDir = fileURLToPath(
    new URL("../../../apps/linger-installer/", import.meta.url),
  );
  const { build } = createRequire(path.join(installerDir, "package.json"))(
    "esbuild",
  ) as {
    build: (options: Record<string, unknown>) => Promise<void>;
  };
  const modulePath = path.join(folder, "native-rustxng.mjs");
  const supervisorPath = path.join(folder, "native-process-worker.mjs");
  const proxyWorkerPath = path.join(
    folder,
    "rustxng-tun-proxy-worker-lingerx.mjs",
  );
  await Promise.all(
    [
      [
        fileURLToPath(new URL("./native-rustxng.ts", import.meta.url)),
        modulePath,
      ],
      [
        fileURLToPath(new URL("./native-process-worker.mjs", import.meta.url)),
        supervisorPath,
      ],
      [resolveRustXNGTunProxyWorkerPath(), proxyWorkerPath],
    ].map(([entry, outfile]) =>
      build({
        entryPoints: [entry],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node26",
      }),
    ),
  );
  const bundled = (await import(
    pathToFileURL(modulePath).href
  )) as typeof import("./native-rustxng.js");
  return { bundled, supervisorPath, proxyWorkerPath };
}

describe("native-rustxng settings", () => {
  it("persists and reloads a reserved loopback HTTP port", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-rustxng-test-"));
    dirs.push(root);

    expect(await readRustXNGSettings(root)).toBeUndefined();

    const reserved = new Set<number>();
    const created = await prepareRustXNGSettings(root, reserved);
    expect(created.httpPort).toBeGreaterThanOrEqual(1024);
    expect(created.httpPort).toBeLessThanOrEqual(65535);
    expect(rustXNGEnvironment(created)).toEqual({
      RUSTXNG_URL: `http://127.0.0.1:${created.httpPort}`,
    });

    const reloaded = await readRustXNGSettings(root);
    expect(reloaded).toEqual(created);

    // Calling prepare again while the port is free keeps the same port.
    const kept = await prepareRustXNGSettings(root, new Set<number>());
    expect(kept).toEqual(created);
  });

  it("forwards system and inherited proxy environment variables to Native RustXNG", () => {
    expect(
      rustXNGProxyEnv({
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
        LINGER_SYSTEM_NO_PROXY: "corp.internal",
      }),
    ).toEqual({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "corp.internal,localhost,127.0.0.1,::1",
    });

    // Preserves explicit user proxy env vars when set.
    expect(
      rustXNGProxyEnv({
        HTTPS_PROXY: "http://proxy.corp:8080",
        NO_PROXY: "example.com",
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
      }),
    ).toEqual({
      HTTPS_PROXY: "http://proxy.corp:8080",
      NO_PROXY: "example.com",
    });

    expect(rustXNGProxyEnv({})).toEqual({});
  });

  it("wraps Native RustXNG with the single shipped TUN Fake-IP proxy worker when no HTTP(S) proxy is configured", () => {
    const plan = planNativeRustXNGLaunch({
      root: "/tmp/linger-home/instances/desktop",
      executable: "/opt/linger/bin/rustxng",
      settingsPath: "/opt/linger/settings.toml",
      settings: { httpPort: 29483 },
      proxyEnvSource: {
        LINGER_HOME: "/tmp/linger-home",
        LINGER_AIRGAP_MODE: "0",
      },
      nodeExecutable: "/opt/linger/bin/node",
    });

    const expectedWorkerPath = resolveRustXNGTunProxyWorkerPath();
    const expectedStatePath = rustXNGProxyStateFile(
      "/tmp/linger-home/instances/desktop",
    );
    expect(plan.executable).toBe("/opt/linger/bin/node");
    expect(plan.wrapperPath).toBe(expectedWorkerPath);
    expect(plan.wrapperStatePath).toBe(expectedStatePath);
    expect(plan.args).toEqual([
      "--max-old-space-size=64",
      expectedWorkerPath,
      "--airgap-state",
      path.resolve("/tmp/linger-home/airgap-state.json"),
      "--state-file",
      expectedStatePath,
      "--exec",
      "/opt/linger/bin/rustxng",
      "--",
      "--bind",
      "127.0.0.1",
      "--port",
      "29483",
      "--config",
      "/opt/linger/settings.toml",
    ]);
    expect(plan.env.LINGER_AIRGAP_MODE).toBe("0");
    expect(JSON.parse(plan.settings)).toMatchObject({
      httpPort: 29483,
      tunProxy: {
        airgapStatePath: path.resolve("/tmp/linger-home/airgap-state.json"),
        stateFile: expectedStatePath,
      },
    });
  });

  it("launches Native RustXNG directly when an explicit or system HTTP(S) proxy is configured", () => {
    const plan = planNativeRustXNGLaunch({
      root: "/tmp/linger-home/instances/desktop",
      executable: "/opt/linger/bin/rustxng",
      settingsPath: "/opt/linger/settings.toml",
      settings: { httpPort: 29483 },
      proxyEnvSource: {
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
      },
      nodeExecutable: "/opt/linger/bin/node",
    });

    expect(plan.executable).toBe("/opt/linger/bin/rustxng");
    expect(plan.wrapperPath).toBeUndefined();
    expect(plan.wrapperStatePath).toBeUndefined();
    expect(plan.args).toEqual([
      "--bind",
      "127.0.0.1",
      "--port",
      "29483",
      "--config",
      "/opt/linger/settings.toml",
    ]);
    expect(plan.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(plan.env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
  });

  it("reports rustXNGReady=false when /config responds from an orphaned child while its wrapper proxy port is dead", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "linger-rustxng-orphan-ready-"),
    );
    dirs.push(root);
    stopRoots.push(root);

    // Reserve a dead port (listen then immediately close) to simulate a dead wrapper proxy.
    const deadServer = net.createServer();
    await new Promise<void>((resolve) =>
      deadServer.listen(0, "127.0.0.1", resolve),
    );
    const deadProxyPort = (deadServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    // Stand-in /config server that keeps answering 200 OK like an orphaned child.
    const configServer = http.createServer((req, res) => {
      res.writeHead(req.url === "/config" ? 200 : 404);
      res.end("{}");
    });
    extraServers.push(configServer);
    await new Promise<void>((resolve) =>
      configServer.listen(0, "127.0.0.1", resolve),
    );
    const httpPort = (configServer.address() as net.AddressInfo).port;

    // Keep a supervised process alive under the "rustxng" lease so inspectNativeListeners says running=true.
    await startNativeProcess({
      root,
      name: "rustxng",
      executable: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: root,
      env: process.env,
    });
    await mkdir(path.dirname(rustXNGProxyStateFile(root)), { recursive: true });
    await writeFile(
      rustXNGProxyStateFile(root),
      JSON.stringify({
        version: 1,
        wrapperPid: 999999,
        childPid: process.pid,
        proxyPort: deadProxyPort,
      }),
      { mode: 0o600 },
    );

    expect(await rustXNGReady(root, { httpPort })).toBe(false);
  });
});

describe("native-rustxng supervisor recovery on abrupt wrapper crash", () => {
  it.skipIf(process.platform === "win32").each(["source", "bundled"] as const)(
    "cleans up stale child and restarts a replacement child + live proxy after SIGKILL of ONLY the wrapper (%s worker)",
    async (mode) => {
      const root = await mkdtemp(
        path.join(os.tmpdir(), `linger-rustxng-recover-${mode}-`),
      );
      dirs.push(root);
      stopRoots.push(root);

      const settings = await prepareRustXNGSettings(root, new Set<number>());
      const standIn = await createStandInRustXNGExecutable(root);
      const controller = new AbortController();

      const bundledCtx =
        mode === "bundled"
          ? await bundleNativeRustXNGFolder(path.join(root, "bundled-dist"))
          : undefined;
      const startFn = bundledCtx
        ? bundledCtx.bundled.startNativeRustXNG
        : startNativeRustXNG;
      const readyFn = bundledCtx
        ? bundledCtx.bundled.rustXNGReady
        : rustXNGReady;

      await startFn({
        root,
        executable: standIn.executable,
        settingsPath: standIn.settingsPath,
        settings,
        proxyEnvSource: { LINGER_HOME: root },
        signal: controller.signal,
        timeoutMs: 15_000,
        restartOnExit: {
          delaysMs: [50, 100],
          windowMs: 10_000,
          limit: 3,
          armAfterMs: 150,
        },
      });

      expect(await readyFn(root, settings)).toBe(true);
      const firstState = JSON.parse(
        await readFile(rustXNGProxyStateFile(root), "utf8"),
      ) as {
        wrapperPid: number;
        childPid: number;
        proxyPort: number;
      };
      const firstConfig = (await (
        await fetch(`http://127.0.0.1:${settings.httpPort}/config`)
      ).json()) as { pid: number; proxyPort: number };
      expect(firstConfig).toEqual({
        pid: firstState.childPid,
        proxyPort: firstState.proxyPort,
      });

      // Wait until the supervisor restart policy is armed (> armAfterMs).
      await new Promise((resolve) => setTimeout(resolve, 250));

      // Abruptly kill ONLY the wrapper process (not the supervisor, not the child).
      process.kill(firstState.wrapperPid, "SIGKILL");

      // The supervisor must detect wrapper death promptly (not hang on inherited stdio),
      // clean up the orphaned stale child via its lease, and start a replacement wrapper + child.
      await expect
        .poll(() => exited(firstState.wrapperPid), { timeout: 10_000 })
        .toBe(true);
      await expect
        .poll(() => exited(firstState.childPid), { timeout: 10_000 })
        .toBe(true);

      await expect
        .poll(
          async () => {
            try {
              const raw = await readFile(rustXNGProxyStateFile(root), "utf8");
              const parsed = JSON.parse(raw) as {
                wrapperPid: number;
                childPid: number;
                proxyPort: number;
              };
              return parsed.childPid !== firstState.childPid &&
                parsed.wrapperPid !== firstState.wrapperPid
                ? parsed
                : null;
            } catch {
              return null;
            }
          },
          { timeout: 10_000 },
        )
        .not.toBeNull();

      await expect
        .poll(() => readyFn(root, settings), { timeout: 10_000 })
        .toBe(true);

      const secondState = JSON.parse(
        await readFile(rustXNGProxyStateFile(root), "utf8"),
      ) as {
        wrapperPid: number;
        childPid: number;
        proxyPort: number;
      };
      expect(secondState.wrapperPid).not.toBe(firstState.wrapperPid);
      expect(secondState.childPid).not.toBe(firstState.childPid);
      expect(secondState.proxyPort).not.toBe(firstState.proxyPort);

      const secondConfig = (await (
        await fetch(`http://127.0.0.1:${settings.httpPort}/config`)
      ).json()) as { pid: number; proxyPort: number };
      expect(secondConfig).toEqual({
        pid: secondState.childPid,
        proxyPort: secondState.proxyPort,
      });

      const logText = await readFile(
        path.join(root, "native", "logs", "rustxng.log"),
        "utf8",
      );
      expect(logText).toMatch(
        /\[linger-supervisor\] rustxng exited code=null signal=SIGKILL uptime_ms=\d+ restarting_in_ms=50/,
      );
      expect(logText).toMatch(
        /\[linger-supervisor\] rustxng restarted pid=\d+ attempt=1/,
      );

      await stopNativeProcess(root, "rustxng", 300);
      await expect.poll(() => exited(secondState.wrapperPid)).toBe(true);
      await expect.poll(() => exited(secondState.childPid)).toBe(true);
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "cleans up stale child and marks service stopped (not ready) when wrapper dies via SIGKILL before restart threshold",
    async () => {
      const root = await mkdtemp(
        path.join(os.tmpdir(), "linger-rustxng-prearm-"),
      );
      dirs.push(root);
      stopRoots.push(root);

      const settings = await prepareRustXNGSettings(root, new Set<number>());
      const standIn = await createStandInRustXNGExecutable(root);
      const controller = new AbortController();

      await startNativeRustXNG({
        root,
        executable: standIn.executable,
        settingsPath: standIn.settingsPath,
        settings,
        proxyEnvSource: { LINGER_HOME: root },
        signal: controller.signal,
        timeoutMs: 15_000,
        restartOnExit: {
          delaysMs: [100, 200],
          windowMs: 10_000,
          limit: 3,
          armAfterMs: 30_000,
        },
      });

      expect(await rustXNGReady(root, settings)).toBe(true);
      const state = JSON.parse(
        await readFile(rustXNGProxyStateFile(root), "utf8"),
      ) as {
        wrapperPid: number;
        childPid: number;
        proxyPort: number;
      };

      // Kill ONLY the wrapper well before the 30s armAfterMs threshold.
      process.kill(state.wrapperPid, "SIGKILL");

      await expect
        .poll(() => exited(state.wrapperPid), { timeout: 10_000 })
        .toBe(true);
      await expect
        .poll(() => exited(state.childPid), { timeout: 10_000 })
        .toBe(true);
      await expect
        .poll(
          async () => (await inspectNativeProcess(root, "rustxng")).running,
          {
            timeout: 10_000,
          },
        )
        .toBe(false);
      expect(await rustXNGReady(root, settings)).toBe(false);

      const logText = await readFile(
        path.join(root, "native", "logs", "rustxng.log"),
        "utf8",
      );
      expect(logText).toMatch(
        /\[linger-supervisor\] rustxng exited code=null signal=SIGKILL uptime_ms=\d+ restart=no reason=startup/,
      );
      expect(logText).not.toContain("restarted pid=");
    },
    30_000,
  );
});
