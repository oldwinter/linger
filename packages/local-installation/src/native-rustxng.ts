import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  atomicPrivate,
  privateDirectory,
  readPrivate,
} from "./private-files.js";
import { freePort, portFree } from "./ports.js";
import {
  inspectNativeListeners,
  inspectNativeProcess,
  SERVICE_RESTART_POLICY,
  startNativeProcess,
  type NativeRestartPolicy,
} from "./native-process.js";
import {
  childProcessProxyEnv,
  mergeCaseInsensitiveEnv,
} from "./service-proxy.js";
import {
  RUSTXNG_PROXY_REALM,
  hasConfiguredHttpProxy,
  resolveAirgapStatePath,
  resolveRustXNGTunProxyWorkerPath,
  rustXNGTunProxyWorkerDigest,
} from "./rustxng-tun-proxy-lingerx.js";

// The RustXNG server Native web search runs beside the services, as
// docker-compose.yml runs it for Docker. It listens on loopback only over HTTP
// (`httpPort`) and serves TeamHub's fast HTTP metasearch layer.
export interface RustXNGSettings {
  httpPort: number;
}

const settingsFile = (root: string) => path.join(root, "rustxng.env");
export const rustXNGProxyStateFile = (root: string) =>
  path.join(root, "native", "rustxng-tun-proxy.state.json");

export function parseRustXNGSettings(
  text: string,
): RustXNGSettings | undefined {
  const values = parseEnv(text);
  const httpPort = Number(values.RUSTXNG_HTTP_PORT);
  if (!Number.isSafeInteger(httpPort) || httpPort < 1024 || httpPort > 65535)
    return undefined;
  return { httpPort };
}

/** The instance's RustXNG port, when it has one. */
export async function readRustXNGSettings(
  root: string,
): Promise<RustXNGSettings | undefined> {
  const text = await readPrivate(settingsFile(root));
  return text === undefined ? undefined : parseRustXNGSettings(text);
}

/**
 * Reserves and persists the instance's loopback RustXNG HTTP port in
 * owner-only rustxng.env so TeamHub and RustXNG agree across restarts.
 */
export async function prepareRustXNGSettings(
  root: string,
  reserved: Set<number>,
  onMoved?: (message: string) => void,
): Promise<RustXNGSettings> {
  const existing = await readRustXNGSettings(root);
  let settings: RustXNGSettings;
  if (!existing) {
    settings = { httpPort: await freePort(reserved) };
  } else if ((await inspectNativeProcess(root, "rustxng")).running) {
    return existing;
  } else if (
    await portFree(existing.httpPort, "tcp", { allInterfaces: false })
  ) {
    return existing;
  } else {
    settings = { httpPort: await freePort(reserved) };
    onMoved?.(
      `Port ${existing.httpPort} is in use by another program; Linger's rustxng uses port ${settings.httpPort} instead.\n`,
    );
  }
  await atomicPrivate(
    settingsFile(root),
    `RUSTXNG_HTTP_PORT=${settings.httpPort}\n`,
  );
  return settings;
}

/** The environment TeamHub reads to reach Native RustXNG, as in Docker. */
export function rustXNGEnvironment(settings: RustXNGSettings) {
  return {
    RUSTXNG_URL: `http://127.0.0.1:${settings.httpPort}`,
  };
}

interface RustXNGProxyState {
  readonly version: 1;
  readonly wrapperPid: number;
  readonly childPid: number;
  readonly proxyPort: number;
}

function parseRustXNGProxyState(text: string): RustXNGProxyState | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const candidate = parsed as Record<string, unknown>;
  const version = candidate.version;
  const wrapperPid = candidate.wrapperPid;
  const childPid = candidate.childPid;
  const proxyPort = candidate.proxyPort;
  if (
    version !== 1 ||
    typeof wrapperPid !== "number" ||
    !Number.isSafeInteger(wrapperPid) ||
    wrapperPid < 1 ||
    typeof childPid !== "number" ||
    !Number.isSafeInteger(childPid) ||
    childPid < 1 ||
    typeof proxyPort !== "number" ||
    !Number.isSafeInteger(proxyPort) ||
    proxyPort < 1 ||
    proxyPort > 65535
  ) {
    return undefined;
  }
  return { version: 1, wrapperPid, childPid, proxyPort };
}

function probeLoopbackTunProxy(
  proxyPort: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: "/",
        agent: false,
      },
      (res) => {
        const authHeader = res.headers["proxy-authenticate"];
        const headerText = Array.isArray(authHeader)
          ? authHeader.join(", ")
          : (authHeader ?? "");
        const ok =
          res.statusCode === 407 &&
          headerText.includes(`Basic realm="${RUSTXNG_PROXY_REALM}"`);
        res.resume();
        finish(ok);
      },
    );
    const onAbort = () => {
      req.destroy();
      finish(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.setTimeout(1_500, () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
    req.end();
  });
}

async function probeRustXNG(
  root: string,
  settings: RustXNGSettings,
  signal?: AbortSignal,
  options?: { readonly requireTunProxy?: boolean },
): Promise<{ ready: boolean; running: boolean }> {
  const [state] = await inspectNativeListeners(root, [
    { name: "rustxng", port: settings.httpPort },
  ]);
  if (!state?.running) return { ready: false, running: false };
  if (state.foreign !== undefined) return { ready: false, running: true };

  const stateText = await readPrivate(rustXNGProxyStateFile(root));
  if (stateText !== undefined) {
    const proxyState = parseRustXNGProxyState(stateText);
    if (
      !proxyState ||
      !(await probeLoopbackTunProxy(proxyState.proxyPort, signal))
    ) {
      return { ready: false, running: true };
    }
  } else if (options?.requireTunProxy) {
    return { ready: false, running: true };
  }

  try {
    const response = await fetch(
      `http://127.0.0.1:${settings.httpPort}/config`,
      {
        redirect: "error",
        signal: AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(2_000),
        ]),
      },
    );
    await response.body?.cancel();
    return { ready: response.ok, running: true };
  } catch {
    return { ready: false, running: true };
  }
}

/** Whether RustXNG answers its health check (`GET /config`). */
export async function rustXNGReady(
  root: string,
  settings: RustXNGSettings,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    return (await probeRustXNG(root, settings, signal)).ready;
  } catch {
    return false;
  }
}

const PROXY_ENV_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]);

export function rustXNGProxyEnv(
  hostEnv: Readonly<NodeJS.ProcessEnv> | undefined,
): Record<string, string> {
  if (!hostEnv) return {};
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    if (value !== undefined && PROXY_ENV_KEYS.has(key.toUpperCase())) {
      inherited[key] = value;
    }
  }
  const overrides = childProcessProxyEnv(hostEnv);
  return mergeCaseInsensitiveEnv(inherited, overrides);
}

export interface NativeRustXNGLaunchPlan {
  readonly executable: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly settings: string;
  readonly wrapperPath?: string;
  readonly wrapperStatePath?: string;
}

/**
 * Computes the supervised launch command for Native RustXNG. When no explicit
 * HTTP(S) proxy is configured, routes RustXNG through LingerX's hardened
 * loopback proxy wrapper so TUN Fake-IP (198.18.0.0/15) DNS answers recover
 * dynamically without relaxing SSRF or Air-Gapped Mode enforcement.
 */
export function planNativeRustXNGLaunch(options: {
  readonly root: string;
  readonly executable: string;
  readonly settingsPath: string;
  readonly settings: RustXNGSettings;
  readonly proxyEnvSource?: Readonly<NodeJS.ProcessEnv>;
  readonly nodeExecutable?: string;
  readonly wrapperPath?: string;
}): NativeRustXNGLaunchPlan {
  const { settings } = options;
  const proxyEnv = rustXNGProxyEnv(options.proxyEnvSource);
  const airgapModeEnv =
    options.proxyEnvSource?.LINGER_AIRGAP_MODE ??
    process.env.LINGER_AIRGAP_MODE;
  const childEnv = mergeCaseInsensitiveEnv(
    {
      PATH: process.env.PATH,
      ...(process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot }
        : {}),
      ...(airgapModeEnv !== undefined
        ? { LINGER_AIRGAP_MODE: airgapModeEnv }
        : {}),
      SEARXNG_SETTINGS_PATH: options.settingsPath,
    },
    proxyEnv,
  );
  const cwd = path.join(options.root, "native");
  const rustxngArgs = [
    "--bind",
    "127.0.0.1",
    "--port",
    String(settings.httpPort),
    "--config",
    options.settingsPath,
  ];

  if (hasConfiguredHttpProxy(proxyEnv)) {
    return {
      executable: options.executable,
      args: rustxngArgs,
      cwd,
      env: childEnv,
      settings: JSON.stringify({
        httpPort: settings.httpPort,
        settingsPath: options.settingsPath,
        proxy: proxyEnv,
      }),
    };
  }

  const wrapperPath = options.wrapperPath ?? resolveRustXNGTunProxyWorkerPath();
  const wrapperStatePath = rustXNGProxyStateFile(options.root);
  const airgapStatePath = resolveAirgapStatePath(
    options.root,
    options.proxyEnvSource,
  );
  return {
    executable: options.nodeExecutable ?? process.execPath,
    args: [
      "--max-old-space-size=64",
      wrapperPath,
      "--airgap-state",
      airgapStatePath,
      "--state-file",
      wrapperStatePath,
      "--exec",
      options.executable,
      "--",
      ...rustxngArgs,
    ],
    cwd,
    env: childEnv,
    settings: JSON.stringify({
      httpPort: settings.httpPort,
      settingsPath: options.settingsPath,
      proxy: proxyEnv,
      tunProxy: {
        digest: rustXNGTunProxyWorkerDigest(wrapperPath),
        airgapStatePath,
        stateFile: wrapperStatePath,
      },
    }),
    wrapperPath,
    wrapperStatePath,
  };
}

/** Starts (or keeps) the instance's RustXNG and waits until it is healthy. */
export async function startNativeRustXNG(options: {
  root: string;
  executable: string;
  settingsPath: string;
  settings: RustXNGSettings;
  proxyEnvSource?: Readonly<NodeJS.ProcessEnv>;
  signal: AbortSignal;
  timeoutMs?: number;
  onStarted?: () => void;
  wrapperPath?: string;
  restartOnExit?: NativeRestartPolicy;
}) {
  const { settings } = options;
  const plan = planNativeRustXNGLaunch(options);
  const statePath = rustXNGProxyStateFile(options.root);
  if (plan.wrapperPath) {
    if (!existsSync(plan.wrapperPath)) {
      throw new Error(
        "RustXNG TUN proxy wrapper is missing from this installation.",
      );
    }
    await privateDirectory(plan.cwd);
    // Clean up any legacy generated wrapper script from earlier builds.
    await rm(path.join(plan.cwd, "rustxng-tun-proxy.mjs"), {
      force: true,
    }).catch(() => {});
    if (!(await inspectNativeProcess(options.root, "rustxng")).running) {
      await rm(statePath, { force: true }).catch(() => {});
    }
  } else {
    await rm(statePath, { force: true }).catch(() => {});
  }
  await startNativeProcess({
    root: options.root,
    name: "rustxng",
    executable: plan.executable,
    args: plan.args,
    cwd: plan.cwd,
    env: plan.env,
    settings: plan.settings,
    signal: options.signal,
    restartOnExit: options.restartOnExit ?? SERVICE_RESTART_POLICY,
    restartOnConfigurationChange: true,
    ...(options.onStarted ? { onStarted: options.onStarted } : {}),
  });
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  const requireTunProxy = Boolean(plan.wrapperPath);
  for (;;) {
    const probe = await probeRustXNG(options.root, settings, options.signal, {
      requireTunProxy,
    });
    if (probe.ready) return;
    if (!probe.running)
      throw new Error(
        `Native RustXNG stopped during startup. Inspect ${path.join(options.root, "native/logs/rustxng.log")}.`,
      );
    if (Date.now() >= deadline)
      throw new Error(
        `Native RustXNG did not become ready. Inspect ${path.join(options.root, "native/logs/rustxng.log")}.`,
      );
    await delay(200, undefined, { signal: options.signal });
  }
}
