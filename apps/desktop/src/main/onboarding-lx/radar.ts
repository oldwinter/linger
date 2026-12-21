import { execFile } from "node:child_process";
import { access, readFile, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  OnboardingLxHardwareSummary,
  OnboardingLxHarnessId,
  OnboardingLxHarnessProbe,
  OnboardingLxLocalEngineProbe,
  OnboardingLxManagedModel,
  OnboardingLxRadarSnapshot,
} from "../../shared/onboarding-lx.js";
import { ONBOARDING_LX_HARNESS_IDS } from "../../shared/onboarding-lx.js";
import type {
  SetupLocalModelsCheck,
  SetupRuntimeRow,
} from "../../shared/setup.js";
import { readInstallAudit } from "./install-audit.js";

const GIB = 1024 * 1024 * 1024;
const MIN_CORE_DISK_BYTES = 6 * GIB;
const DEFAULT_HTTP_TIMEOUT_MS = 450;
const DEFAULT_DAEMON_PROBE_TIMEOUT_MS = 950;
const DEFAULT_OMLX_PORT = 8000;
const MAGPIE_DEFAULT_PORT = 3425;
const OLLAMA_DEFAULT_PORT = 11434;
const LMSTUDIO_DEFAULT_PORT = 1234;
const LLAMACPP_DEFAULT_PORT = 8080;

const HARNESS_LABELS: Readonly<Record<OnboardingLxHarnessId, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  cursor: "Cursor",
  opencode: "OpenCode",
  hermes: "Hermes",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity",
  pi: "Pi",
};

const HARNESS_BINARIES: Readonly<
  Record<OnboardingLxHarnessId, readonly string[]>
> = {
  claude: ["claude"],
  codex: ["codex"],
  pi: ["pi"],
  antigravity: ["antigravity", "agy"],
  gemini: ["gemini"],
  cursor: ["cursor-agent", "cursor"],
  opencode: ["opencode"],
  hermes: ["hermes"],
  dsh: ["dsh"],
};

const FALLBACK_MODELS: readonly OnboardingLxManagedModel[] = [
  {
    id: "qwen3-14b:Q4_K_M",
    name: "Qwen3 14B",
    quant: "Q4_K_M",
    downloadBytes: Math.round(9.0 * GIB),
    memoryBytes: Math.round(12.5 * GIB),
    fits: true,
    recommended: false,
    engine: "llama.cpp",
  },
  {
    id: "qwen3-8b:Q4_K_M",
    name: "Qwen3 8B",
    quant: "Q4_K_M",
    downloadBytes: Math.round(5.1 * GIB),
    memoryBytes: Math.round(7.4 * GIB),
    fits: true,
    recommended: false,
    engine: "llama.cpp",
  },
  {
    id: "qwen3-4b:Q4_K_M",
    name: "Qwen3 4B",
    quant: "Q4_K_M",
    downloadBytes: Math.round(2.6 * GIB),
    memoryBytes: Math.round(4.0 * GIB),
    fits: true,
    recommended: false,
    engine: "llama.cpp",
  },
];

export interface LoopbackFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type LoopbackFetch = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
) => Promise<LoopbackFetchResponse>;

export interface RadarDependencies {
  readonly platform?: "darwin" | "win32" | "linux";
  readonly arch?: string;
  readonly totalMemoryBytes?: number;
  readonly homeDir?: string;
  readonly lingerHomeDir: string;
  readonly installAuditPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly localModels?: () => SetupLocalModelsCheck;
  readonly localRuntimes?: () => readonly SetupRuntimeRow[] | undefined;
  readonly locationFreeBytes?: () => number | undefined;
  readonly daemonExecutable?: () => Promise<string | undefined>;
  readonly fetchLoopback?: LoopbackFetch;
  readonly runDaemonProbe?: (
    executable: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<string>;
  readonly fileExists?: (filePath: string) => Promise<boolean>;
  readonly readTextFile?: (filePath: string) => Promise<string | null>;
  readonly freeDiskBytes?: (targetPath: string) => Promise<number | undefined>;
  readonly httpTimeoutMs?: number;
  readonly daemonProbeTimeoutMs?: number;
  readonly llamaCppPort?: number;
  readonly now?: () => number;
}

/**
 * Enforces strict 127.0.0.1 / ::1 / localhost loopback HTTP-only probing so
 * onboarding radar guarantees 0 bytes of outbound internet traffic.
 */
export function assertLoopbackHttpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:") {
    throw new Error(`Refusing non-HTTP radar probe URL: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new Error(`Refusing non-loopback radar probe host: ${host}`);
  }
  return parsed;
}

function defaultLoopbackFetch(
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  },
): Promise<LoopbackFetchResponse> {
  assertLoopbackHttpUrl(url);
  return fetch(url, {
    method: init?.method ?? "GET",
    ...(init?.headers ? { headers: init.headers } : {}),
    ...(init?.signal ? { signal: init.signal } : {}),
  });
}

function defaultFileExists(filePath: string): Promise<boolean> {
  return access(filePath)
    .then(() => true)
    .catch(() => false);
}

function defaultReadTextFile(filePath: string): Promise<string | null> {
  return readFile(filePath, "utf8").catch(() => null);
}

async function defaultFreeDiskBytes(
  targetPath: string,
): Promise<number | undefined> {
  try {
    const info = await statfs(targetPath);
    const bytes = Number(info.bavail) * Number(info.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

function defaultRunDaemonProbe(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      [...args],
      {
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          reject(new Error(error.message));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

async function fetchLoopbackJson(
  fetchFn: LoopbackFetch,
  rawUrl: string,
  timeoutMs: number,
  headers?: Readonly<Record<string, string>>,
): Promise<
  | { readonly ok: true; readonly data: unknown; readonly latencyMs: number }
  | {
      readonly ok: false;
      readonly timedOut: boolean;
      readonly latencyMs: number;
    }
> {
  assertLoopbackHttpUrl(rawUrl);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchFn(rawUrl, {
      method: "GET",
      ...(headers ? { headers } : {}),
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!response.ok) return { ok: false, timedOut: false, latencyMs };
    const data: unknown = await response.json();
    return { ok: true, data, latencyMs };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const timedOut =
      controller.signal.aborted ||
      (error instanceof Error && error.name === "AbortError");
    return { ok: false, timedOut, latencyMs };
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractOpenAiModelIds(payload: unknown): string[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return [];
  const ids: string[] = [];
  for (const item of payload.data) {
    if (isRecord(item) && typeof item.id === "string" && item.id.trim()) {
      ids.push(item.id.trim());
    }
  }
  return ids.slice(0, 12);
}

async function probeOllama(
  fetchFn: LoopbackFetch,
  timeoutMs: number,
): Promise<OnboardingLxLocalEngineProbe> {
  const baseUrl = `http://127.0.0.1:${OLLAMA_DEFAULT_PORT}`;
  const res = await fetchLoopbackJson(
    fetchFn,
    `${baseUrl}/api/tags`,
    timeoutMs,
  );
  if (!res.ok) {
    return {
      id: "ollama",
      label: "Ollama",
      status: res.timedOut ? "timeout" : "unavailable",
      modelCount: 0,
      models: [],
      latencyMs: res.latencyMs,
      localOnly: true,
    };
  }
  const models: string[] = [];
  if (isRecord(res.data) && Array.isArray(res.data.models)) {
    for (const item of res.data.models) {
      if (isRecord(item) && typeof item.name === "string" && item.name.trim()) {
        models.push(item.name.trim());
      }
    }
  }
  const topModels = models.slice(0, 12);
  return {
    id: "ollama",
    label: "Ollama",
    status: "ready",
    baseUrl,
    modelCount: models.length,
    models: topModels,
    ...(topModels[0] ? { recommendedModel: topModels[0] } : {}),
    latencyMs: res.latencyMs,
    localOnly: true,
  };
}

async function probeLmStudio(
  fetchFn: LoopbackFetch,
  timeoutMs: number,
): Promise<OnboardingLxLocalEngineProbe> {
  const baseUrl = `http://127.0.0.1:${LMSTUDIO_DEFAULT_PORT}`;
  const res = await fetchLoopbackJson(
    fetchFn,
    `${baseUrl}/v1/models`,
    timeoutMs,
  );
  if (!res.ok) {
    return {
      id: "lmstudio",
      label: "LM Studio",
      status: res.timedOut ? "timeout" : "unavailable",
      modelCount: 0,
      models: [],
      latencyMs: res.latencyMs,
      localOnly: true,
    };
  }
  const models = extractOpenAiModelIds(res.data);
  return {
    id: "lmstudio",
    label: "LM Studio",
    status: "ready",
    baseUrl,
    modelCount: models.length,
    models,
    ...(models[0] ? { recommendedModel: models[0] } : {}),
    latencyMs: res.latencyMs,
    localOnly: true,
  };
}

async function probeOmlx(
  fetchFn: LoopbackFetch,
  homeDir: string,
  platform: "darwin" | "win32" | "linux",
  fileExists: (p: string) => Promise<boolean>,
  readTextFile: (p: string) => Promise<string | null>,
  timeoutMs: number,
): Promise<OnboardingLxLocalEngineProbe> {
  const settingsPath = path.join(homeDir, ".omlx", "settings.json");
  let host = "127.0.0.1";
  let port = DEFAULT_OMLX_PORT;
  let hasSettings = false;
  const rawSettings = await readTextFile(settingsPath);
  if (rawSettings) {
    hasSettings = true;
    try {
      const parsed: unknown = JSON.parse(rawSettings);
      if (isRecord(parsed) && isRecord(parsed.server)) {
        const candidateHost =
          typeof parsed.server.host === "string"
            ? parsed.server.host.trim().toLowerCase()
            : "";
        if (
          candidateHost === "127.0.0.1" ||
          candidateHost === "localhost" ||
          candidateHost === "::1"
        ) {
          host = candidateHost === "::1" ? "[::1]" : candidateHost;
        }
        const candidatePort = parsed.server.port;
        if (
          typeof candidatePort === "number" &&
          Number.isInteger(candidatePort) &&
          candidatePort >= 1 &&
          candidatePort <= 65535
        ) {
          port = candidatePort;
        }
      }
    } catch {
      // Ignore malformed settings and fall back to default loopback probe.
    }
  }
  const appInstalled =
    platform === "darwin" ? await fileExists("/Applications/oMLX.app") : false;
  const baseUrl = `http://${host}:${port}`;
  const modelsRes = await fetchLoopbackJson(
    fetchFn,
    `${baseUrl}/v1/models`,
    timeoutMs,
  );
  if (modelsRes.ok) {
    const models = extractOpenAiModelIds(modelsRes.data);
    return {
      id: "omlx",
      label: "oMLX",
      status: "ready",
      baseUrl,
      modelCount: models.length,
      models,
      ...(models[0] ? { recommendedModel: models[0] } : {}),
      latencyMs: modelsRes.latencyMs,
      localOnly: true,
    };
  }
  if (hasSettings || appInstalled) {
    const healthRes = await fetchLoopbackJson(
      fetchFn,
      `${baseUrl}/health`,
      Math.min(timeoutMs, 250),
    );
    if (healthRes.ok) {
      return {
        id: "omlx",
        label: "oMLX",
        status: "ready",
        baseUrl,
        modelCount: 0,
        models: [],
        latencyMs: healthRes.latencyMs,
        localOnly: true,
      };
    }
    return {
      id: "omlx",
      label: "oMLX",
      status: modelsRes.timedOut ? "timeout" : "installed",
      baseUrl,
      modelCount: 0,
      models: [],
      latencyMs: modelsRes.latencyMs,
      localOnly: true,
    };
  }
  return {
    id: "omlx",
    label: "oMLX",
    status: modelsRes.timedOut ? "timeout" : "unavailable",
    modelCount: 0,
    models: [],
    latencyMs: modelsRes.latencyMs,
    localOnly: true,
  };
}

async function probeLlamaCpp(
  fetchFn: LoopbackFetch,
  port: number,
  timeoutMs: number,
): Promise<OnboardingLxLocalEngineProbe> {
  const baseUrl = `http://127.0.0.1:${port}`;
  const healthRes = await fetchLoopbackJson(
    fetchFn,
    `${baseUrl}/health`,
    Math.min(timeoutMs, 350),
  );
  if (
    !healthRes.ok ||
    !isRecord(healthRes.data) ||
    typeof healthRes.data.status !== "string"
  ) {
    return {
      id: "llamacpp",
      label: "llama.cpp",
      status: !healthRes.ok && healthRes.timedOut ? "timeout" : "unavailable",
      modelCount: 0,
      models: [],
      latencyMs: healthRes.latencyMs,
      localOnly: true,
    };
  }
  const modelsRes = await fetchLoopbackJson(
    fetchFn,
    `${baseUrl}/v1/models`,
    Math.min(timeoutMs, 350),
  );
  if (!modelsRes.ok) {
    return {
      id: "llamacpp",
      label: "llama.cpp",
      status: "unavailable",
      modelCount: 0,
      models: [],
      latencyMs: healthRes.latencyMs + modelsRes.latencyMs,
      localOnly: true,
    };
  }
  const models = extractOpenAiModelIds(modelsRes.data);
  return {
    id: "llamacpp",
    label: "llama.cpp",
    status: "ready",
    baseUrl,
    modelCount: models.length,
    models,
    ...(models[0] ? { recommendedModel: models[0] } : {}),
    latencyMs: healthRes.latencyMs + modelsRes.latencyMs,
    localOnly: true,
  };
}

async function probeMagpie(
  fetchFn: LoopbackFetch,
  homeDir: string,
  platform: "darwin" | "win32" | "linux",
  fileExists: (p: string) => Promise<boolean>,
  timeoutMs: number,
): Promise<OnboardingLxLocalEngineProbe> {
  const baseUrl = `http://127.0.0.1:${MAGPIE_DEFAULT_PORT}`;
  const [helloRes, modelsRes] = await Promise.all([
    fetchLoopbackJson(fetchFn, `${baseUrl}/api/hello`, timeoutMs),
    fetchLoopbackJson(fetchFn, `${baseUrl}/v1/models`, timeoutMs, {
      Authorization: "Bearer magpie-lingerx-daemon",
    }),
  ]);
  if (helloRes.ok || modelsRes.ok) {
    const models = modelsRes.ok ? extractOpenAiModelIds(modelsRes.data) : [];
    const version =
      helloRes.ok &&
      isRecord(helloRes.data) &&
      typeof helloRes.data.version === "string"
        ? helloRes.data.version.trim().slice(0, 40)
        : undefined;
    return {
      id: "magpie",
      label: "Magpie",
      status: "ready",
      baseUrl,
      modelCount: models.length,
      models,
      ...(models[0] ? { recommendedModel: models[0] } : {}),
      ...(version ? { version } : {}),
      latencyMs: Math.max(helloRes.latencyMs, modelsRes.latencyMs),
      localOnly: false,
    };
  }
  const installed =
    (platform === "darwin" && (await fileExists("/Applications/Magpie.app"))) ||
    (await fileExists(
      path.join(homeDir, ".config", "magpie", "settings.json"),
    ));
  return {
    id: "magpie",
    label: "Magpie",
    status:
      helloRes.timedOut || modelsRes.timedOut
        ? "timeout"
        : installed
          ? "installed"
          : "unavailable",
    ...(installed ? { baseUrl } : {}),
    modelCount: 0,
    models: [],
    latencyMs: Math.max(helloRes.latencyMs, modelsRes.latencyMs),
    localOnly: false,
  };
}

async function findExecutableOnPath(
  names: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  platform: "darwin" | "win32" | "linux",
  fileExists: (p: string) => Promise<boolean>,
): Promise<string | undefined> {
  const rawPath = env.PATH ?? "";
  const sep = platform === "win32" ? ";" : ":";
  const dirs = rawPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (platform === "darwin" || platform === "linux") {
    for (const extra of ["/opt/homebrew/bin", "/usr/local/bin"]) {
      if (!dirs.includes(extra)) dirs.push(extra);
    }
  }
  const exts =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];
  for (const dir of dirs.slice(0, 32)) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${name}${ext}`);
        if (await fileExists(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

async function findDshBundledExecutable(
  platform: "darwin" | "win32" | "linux",
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  fileExists: (p: string) => Promise<boolean>,
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push(
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      path.join(
        homeDir,
        "Applications",
        "DeepSeek Harness.app",
        "Contents",
        "Resources",
        "runtime",
        "cli",
        "bin",
        "dsh",
      ),
      path.join(homeDir, ".local", "bin", "dsh"),
      "/usr/local/bin/dsh",
    );
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim();
    const bases: string[] = [];
    if (localAppData) {
      bases.push(
        path.win32.join(
          localAppData,
          "Programs",
          "DeepSeek Harness",
          "resources",
          "runtime",
          "cli",
          "bin",
        ),
      );
    }
    if (programFiles) {
      bases.push(
        path.win32.join(
          programFiles,
          "DeepSeek Harness",
          "resources",
          "runtime",
          "cli",
          "bin",
        ),
      );
    }
    for (const base of bases) {
      candidates.push(
        path.win32.join(base, "dsh.exe"),
        path.win32.join(base, "dsh.cmd"),
      );
    }
  } else if (platform === "linux") {
    candidates.push(path.join(homeDir, ".local", "bin", "dsh"));
  }
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return undefined;
}

async function detectFallbackAuth(
  id: OnboardingLxHarnessId,
  homeDir: string,
  fileExists: (p: string) => Promise<boolean>,
): Promise<boolean> {
  const markers: Readonly<Record<OnboardingLxHarnessId, readonly string[]>> = {
    claude: [
      path.join(homeDir, ".claude", ".credentials.json"),
      path.join(homeDir, ".claude.json"),
    ],
    codex: [path.join(homeDir, ".codex", "auth.json")],
    gemini: [path.join(homeDir, ".gemini", "oauth_creds.json")],
    cursor: [path.join(homeDir, ".cursor", "cli-config.json")],
    opencode: [path.join(homeDir, ".local", "share", "opencode", "auth.json")],
    hermes: [path.join(homeDir, ".hermes", "config.yaml")],
    dsh: [path.join(homeDir, ".dsh", ".credentials.yaml")],
    antigravity: [path.join(homeDir, ".gemini", "antigravity", "auth.json")],
    pi: [],
  };
  for (const marker of markers[id]) {
    if (await fileExists(marker)) return true;
  }
  return false;
}

async function probeHarnesses(
  deps: RadarDependencies,
  platform: "darwin" | "win32" | "linux",
  homeDir: string,
  fileExists: (p: string) => Promise<boolean>,
): Promise<readonly OnboardingLxHarnessProbe[]> {
  const timeoutMs =
    deps.daemonProbeTimeoutMs ?? DEFAULT_DAEMON_PROBE_TIMEOUT_MS;
  const localRuntimeRows = deps.localRuntimes?.() ?? [];
  const localRowById = new Map<string, SetupRuntimeRow>();
  for (const row of localRuntimeRows) localRowById.set(row.runtime, row);

  const daemonExe = await deps.daemonExecutable?.().catch(() => undefined);
  if (daemonExe) {
    try {
      const args = [
        "probe-runtimes",
        "--json",
        "--timeout-ms",
        String(Math.max(250, timeoutMs - 200)),
        ...ONBOARDING_LX_HARNESS_IDS.flatMap((id) => ["--runtime", id]),
      ];
      const runner = deps.runDaemonProbe ?? defaultRunDaemonProbe;
      const stdout = await runner(daemonExe, args, timeoutMs);
      const parsed: unknown = JSON.parse(stdout);
      if (isRecord(parsed) && Array.isArray(parsed.runtimes)) {
        const byType = new Map<string, Record<string, unknown>>();
        for (const item of parsed.runtimes) {
          if (isRecord(item) && typeof item.type === "string") {
            byType.set(item.type, item);
          }
        }
        return ONBOARDING_LX_HARNESS_IDS.map((id) => {
          const entry = byType.get(id);
          const fallbackRow = localRowById.get(id);
          const installed =
            entry?.installed === true || fallbackRow?.installed === true;
          const authenticated =
            entry?.authenticated === true || fallbackRow?.signedIn === true;
          const version =
            typeof entry?.version === "string" && entry.version.trim()
              ? entry.version.trim()
              : fallbackRow?.version;
          const executable =
            typeof entry?.executable === "string" && entry.executable.trim()
              ? entry.executable.trim()
              : undefined;
          return {
            id,
            label: HARNESS_LABELS[id],
            installed,
            authenticated,
            ...(version ? { version } : {}),
            ...(executable ? { executable } : {}),
            source: "daemon" as const,
          };
        });
      }
    } catch {
      // Fall through to lightweight local PATH + auth marker probe.
    }
  }

  const env = deps.env ?? process.env;
  return Promise.all(
    ONBOARDING_LX_HARNESS_IDS.map(
      async (id): Promise<OnboardingLxHarnessProbe> => {
        const row = localRowById.get(id);
        const bundledExecutable =
          id === "dsh"
            ? await findDshBundledExecutable(platform, homeDir, env, fileExists)
            : undefined;
        const executable =
          bundledExecutable ??
          (await findExecutableOnPath(
            HARNESS_BINARIES[id],
            env,
            platform,
            fileExists,
          ));
        const installed = Boolean(executable) || row?.installed === true;
        const authenticated =
          row?.signedIn === true ||
          (installed && (await detectFallbackAuth(id, homeDir, fileExists)));
        return {
          id,
          label: HARNESS_LABELS[id],
          installed,
          authenticated,
          ...(row?.version ? { version: row.version } : {}),
          ...(executable ? { executable } : {}),
          source: "fallback",
        };
      },
    ),
  );
}

function buildHardwareSummary(options: {
  readonly platform: "darwin" | "win32" | "linux";
  readonly arch: string;
  readonly totalMemoryBytes: number;
  readonly freeDiskBytes: number | undefined;
  readonly localModels: SetupLocalModelsCheck;
}): OnboardingLxHardwareSummary {
  const { platform, arch, localModels } = options;
  const checked = localModels.state === "checked" ? localModels : undefined;
  const totalMemoryBytes =
    checked?.totalMemoryBytes ??
    checked?.memoryBytes ??
    options.totalMemoryBytes;
  const freeDiskBytes = checked?.diskFreeBytes ?? options.freeDiskBytes;
  const unifiedMemory = platform === "darwin" && arch === "arm64";
  const gpuName = checked?.gpu ?? (unifiedMemory ? "Apple Silicon" : undefined);

  const memGiB = totalMemoryBytes / GIB;
  const tier: OnboardingLxHardwareSummary["tier"] =
    memGiB >= 30
      ? "high"
      : memGiB >= 15
        ? "medium"
        : memGiB >= 8
          ? "light"
          : "cpu_only";

  let availableModels: OnboardingLxManagedModel[];
  if (checked?.models && checked.models.length > 0) {
    availableModels = checked.models.map((item) => ({
      id: item.library,
      name: item.displayName ?? item.name,
      quant: item.quant,
      downloadBytes: item.downloadBytes,
      memoryBytes: item.memoryBytes,
      fits: item.fits,
      recommended: Boolean(item.recommended || item.bestForHost),
      ...(item.engineDisplayName || item.engine
        ? { engine: item.engineDisplayName ?? item.engine }
        : {}),
    }));
  } else {
    const preferredId =
      tier === "high"
        ? "qwen3-14b:Q4_K_M"
        : tier === "medium"
          ? "qwen3-8b:Q4_K_M"
          : "qwen3-4b:Q4_K_M";
    availableModels = FALLBACK_MODELS.map((model) => ({
      ...model,
      fits: model.memoryBytes <= totalMemoryBytes * 0.72,
      recommended: model.id === preferredId,
      engine: unifiedMemory ? "MLX" : "llama.cpp",
    }));
  }

  const picked =
    availableModels.find((m) => m.recommended && m.fits) ??
    availableModels.find((m) => m.fits) ??
    availableModels[availableModels.length - 1];

  const recommendedModelId = checked?.model?.library ?? picked?.id;
  const recommendedModelName = checked?.model?.name ?? picked?.name;
  const recommendedModelBytes =
    checked?.model?.downloadBytes ?? picked?.downloadBytes;
  const recommendedEngine = picked?.engine;
  const requiredDisk = MIN_CORE_DISK_BYTES + (recommendedModelBytes ?? 0);
  const diskSufficient =
    freeDiskBytes === undefined ? true : freeDiskBytes >= requiredDisk;

  return {
    platform,
    arch,
    totalMemoryBytes,
    ...(freeDiskBytes !== undefined ? { freeDiskBytes } : {}),
    ...(gpuName ? { gpuName } : {}),
    unifiedMemory,
    tier,
    ...(recommendedModelId ? { recommendedModelId } : {}),
    ...(recommendedModelName ? { recommendedModelName } : {}),
    ...(recommendedModelBytes !== undefined ? { recommendedModelBytes } : {}),
    ...(recommendedEngine ? { recommendedEngine } : {}),
    diskSufficient,
    availableModels,
  };
}

/**
 * Runs all local environment probes concurrently in < 1.5s with strict
 * loopback-only HTTP guards (0 bytes outbound internet traffic).
 */
export async function scanLocalEnvironment(
  deps: RadarDependencies,
): Promise<OnboardingLxRadarSnapshot> {
  const now = deps.now ?? (() => Date.now());
  const startedAt = now();
  const platform: "darwin" | "win32" | "linux" =
    deps.platform ??
    (process.platform === "darwin" ||
    process.platform === "win32" ||
    process.platform === "linux"
      ? process.platform
      : "linux");
  const arch = deps.arch ?? process.arch;
  const totalMemoryBytes = deps.totalMemoryBytes ?? os.totalmem();
  const homeDir = deps.homeDir ?? os.homedir();
  const fetchFn = deps.fetchLoopback ?? defaultLoopbackFetch;
  const fileExists = deps.fileExists ?? defaultFileExists;
  const readTextFile = deps.readTextFile ?? defaultReadTextFile;
  const freeDiskFn = deps.freeDiskBytes ?? defaultFreeDiskBytes;
  const httpTimeoutMs = deps.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const llamaCppPort = deps.llamaCppPort ?? LLAMACPP_DEFAULT_PORT;

  const [
    diskBytes,
    harnesses,
    omlx,
    ollama,
    lmstudio,
    llamacpp,
    magpie,
    installAudit,
  ] = await Promise.all([
    deps.locationFreeBytes?.() !== undefined
      ? Promise.resolve(deps.locationFreeBytes())
      : freeDiskFn(deps.lingerHomeDir).then((bytes) =>
          bytes !== undefined ? bytes : freeDiskFn(homeDir),
        ),
    probeHarnesses(deps, platform, homeDir, fileExists),
    probeOmlx(
      fetchFn,
      homeDir,
      platform,
      fileExists,
      readTextFile,
      httpTimeoutMs,
    ),
    probeOllama(fetchFn, httpTimeoutMs),
    probeLmStudio(fetchFn, httpTimeoutMs),
    probeLlamaCpp(fetchFn, llamaCppPort, httpTimeoutMs),
    probeMagpie(fetchFn, homeDir, platform, fileExists, httpTimeoutMs),
    readInstallAudit(deps.lingerHomeDir, deps.installAuditPath),
  ]);

  const engines: readonly OnboardingLxLocalEngineProbe[] = [
    omlx,
    ollama,
    lmstudio,
    llamacpp,
    magpie,
  ];
  const localModels = deps.localModels?.() ?? { state: "unchecked" as const };
  const hardware = buildHardwareSummary({
    platform,
    arch,
    totalMemoryBytes,
    freeDiskBytes: diskBytes,
    localModels,
  });

  const hasReadyLocalEngine = engines.some(
    (engine) => engine.localOnly && engine.status === "ready",
  );
  const hasMagpie = magpie.status === "ready";
  const hasReadyHarness = harnesses.some(
    (harness) => harness.installed && harness.authenticated,
  );
  const readyCount =
    engines.filter((engine) => engine.status === "ready").length +
    harnesses.filter((harness) => harness.installed && harness.authenticated)
      .length;

  const durationMs = Math.max(0, now() - startedAt);
  return {
    scannedAt: new Date(now()).toISOString(),
    durationMs,
    outboundBytes: 0,
    scanning: false,
    hardware,
    harnesses,
    engines,
    installAudit,
    summary: {
      hasReadyLocalEngine,
      hasReadyHarness,
      hasMagpie,
      readyCount,
      defaultRoute: "local",
    },
  };
}

/**
 * Produces an instant synchronous initial radar snapshot for first paint before
 * async local probes finish (< 5ms).
 */
export function initialRadarSnapshot(
  deps: Pick<
    RadarDependencies,
    | "platform"
    | "arch"
    | "totalMemoryBytes"
    | "localModels"
    | "locationFreeBytes"
    | "now"
  >,
): OnboardingLxRadarSnapshot {
  const now = deps.now ?? (() => Date.now());
  const platform: "darwin" | "win32" | "linux" =
    deps.platform ??
    (process.platform === "darwin" ||
    process.platform === "win32" ||
    process.platform === "linux"
      ? process.platform
      : "linux");
  const hardware = buildHardwareSummary({
    platform,
    arch: deps.arch ?? process.arch,
    totalMemoryBytes: deps.totalMemoryBytes ?? os.totalmem(),
    freeDiskBytes: deps.locationFreeBytes?.(),
    localModels: deps.localModels?.() ?? { state: "unchecked" },
  });
  return {
    scannedAt: new Date(now()).toISOString(),
    durationMs: 0,
    outboundBytes: 0,
    scanning: true,
    hardware,
    harnesses: ONBOARDING_LX_HARNESS_IDS.map((id) => ({
      id,
      label: HARNESS_LABELS[id],
      installed: false,
      authenticated: false,
      source: "fallback",
    })),
    engines: [
      {
        id: "omlx",
        label: "oMLX",
        status: "unavailable",
        modelCount: 0,
        models: [],
        latencyMs: 0,
        localOnly: true,
      },
      {
        id: "ollama",
        label: "Ollama",
        status: "unavailable",
        modelCount: 0,
        models: [],
        latencyMs: 0,
        localOnly: true,
      },
      {
        id: "lmstudio",
        label: "LM Studio",
        status: "unavailable",
        modelCount: 0,
        models: [],
        latencyMs: 0,
        localOnly: true,
      },
      {
        id: "llamacpp",
        label: "llama.cpp",
        status: "unavailable",
        modelCount: 0,
        models: [],
        latencyMs: 0,
        localOnly: true,
      },
      {
        id: "magpie",
        label: "Magpie",
        status: "unavailable",
        modelCount: 0,
        models: [],
        latencyMs: 0,
        localOnly: false,
      },
    ],
    installAudit: null,
    summary: {
      hasReadyLocalEngine: false,
      hasReadyHarness: false,
      hasMagpie: false,
      readyCount: 0,
      defaultRoute: "local",
    },
  };
}
