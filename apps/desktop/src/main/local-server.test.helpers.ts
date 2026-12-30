import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { requestBodyText } from "@linger/service-kit";
import { expect, vi, type MockInstance } from "vitest";

import { NODE_RUNTIME_VERSION } from "../../../../scripts/local-computer-node-distributions.mjs";

import {
  LOCAL_INSTANCE,
  LocalServerModule,
  type LocalServerIdentity,
  type LocalServerOptions,
} from "./local-server.js";
import { tarCommand } from "@linger/local-installation/archive";
import type { DesktopConfig } from "./config.js";
import { EventBus, type ModuleContext } from "./modules.js";
import {
  fixtureNode,
  stubModule,
  tempDirectory,
  testHost,
} from "./test-support.js";

// These tests unpack source archives with real tar and run the installer stub
// in real subprocesses, which can exceed 1s under CI load on any host (and
// take longer on Windows).
export const isWindowsHost = process.platform === "win32";

// Restore a spy only when it is still installed on the target property so a
// late finally block from a timed-out attempt cannot strip a retry's spy.
export const restoreSpyIfCurrent = <T extends object, K extends keyof T>(
  owner: T,
  key: K,
  spy: MockInstance,
): void => {
  const current: unknown = owner[key];
  if (current === spy) spy.mockRestore();
};

let activeFakeClock: symbol | undefined;

export const restoreActiveFakeClock = (): void => {
  const hadOwnedClock = activeFakeClock !== undefined;
  activeFakeClock = undefined;
  if (hadOwnedClock || vi.isFakeTimers()) vi.useRealTimers();
};

// Fake timers that still advance with real time, for the installer stub's
// subprocess; AbortSignal.timeout runs on them too, since the native one
// uses a timer outside Vitest's fake clock.
export const fakeClock = (
  options: Parameters<typeof vi.useFakeTimers>[0] = {
    shouldAdvanceTime: true,
    toFake: ["setTimeout", "clearTimeout", "Date"],
  },
) => {
  const token = Symbol("fakeClock");
  activeFakeClock = token;
  vi.useFakeTimers(options);
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("timed out", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
  return () => {
    restoreSpyIfCurrent(AbortSignal, "timeout", timeout);
    if (activeFakeClock === token) {
      activeFakeClock = undefined;
      if (vi.isFakeTimers()) vi.useRealTimers();
    }
  };
};

// Prints what the real installer prints and writes its private launcher.
export const FAKE_INSTALLER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const home = args[args.indexOf("--home") + 1];
if (args.includes("--user-keys")) {
  const changes = JSON.parse(fs.readFileSync(0, "utf8"));
  fs.writeFileSync(path.join(home, "keys-args.json"), JSON.stringify(args));
  // As the installer reports a folder the ACL program refused.
  if (Object.values(changes).includes("refused")) {
    process.stdout.write(JSON.stringify({ error: "Windows private path validation failed", refusal: { code: "WINDOWS_PRIVATE_PATH_UNSAFE", reason: "UNSAFE_PARENT_ACCESS" } }) + "\n");
    process.exit(1);
  }
  if (Object.values(changes).includes("bad")) {
    process.stdout.write(JSON.stringify({ error: "COMPOSIO_API_KEY is not a valid key" }) + "\n");
    process.exit(1);
  }
  const directory = path.join(home, "instances", "desktop");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "user.env");
  const saved = { ...(fs.existsSync(file) ? require("node:util").parseEnv(fs.readFileSync(file, "utf8")) : {}), ...changes };
  const names = Object.keys(saved).filter((name) => saved[name]);
  fs.writeFileSync(file, names.map((name) => name + "=" + saved[name] + "\n").join(""));
  process.stdout.write(JSON.stringify({ saved: names }) + "\n");
  process.exit(0);
}
if (args.includes("--stop")) {
  // Explicit quit stops every local background service and local model via
  // --stop --instance desktop; its output goes to installer/quit-stop.log.
  if (fs.existsSync(path.join(home, "resume-trap-sigterm"))) {
    fs.appendFileSync(path.join(home, "quit-order.log"), "stop-started\n");
  }
  const slowMs = fs.existsSync(path.join(home, "stop-slow"))
    ? Number(fs.readFileSync(path.join(home, "stop-slow"), "utf8").trim()) || 500
    : 0;
  const finishStop = () => {
    fs.writeFileSync(
      path.join(home, "stop-services.json"),
      JSON.stringify({ args, runAsNode: process.env.ELECTRON_RUN_AS_NODE }),
    );
    process.stdout.write(JSON.stringify({ failed: [] }) + "\n");
    process.exit(0);
  };
  if (slowMs > 0) setTimeout(finishStop, slowMs);
  else finishStop();
  return;
}
if (args.includes("--migrate")) {
  // Converts every legacy instance record, except a "desktop" that
  // migrate-skips holds back.
  const holds = fs.existsSync(path.join(home, "migrate-skips"));
  const instances = path.join(home, "instances");
  for (const name of fs.existsSync(instances) ? fs.readdirSync(instances) : []) {
    if (holds && name === "desktop") continue;
    const file = path.join(instances, name, "instance.json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...record, project: record.project.replace(/^simplex-/, "linger-") }));
  }
  const skipped = holds ? [{ instance: "desktop", reason: "Its Computer is running 1 task(s)." }] : [];
  process.stdout.write(JSON.stringify({ skipped }) + "\n");
  process.exit(0);
}
if (args.includes("--check-byok")) {
  const byok = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (byok.modelId === "unreachable") {
    process.stdout.write(JSON.stringify({ ok: false, code: "BYOK_UNREACHABLE", message: "Could not reach https://byok.example/v1/responses (URLError)." }) + "\n");
    process.exit(1);
  }
  if (byok.modelId === "stderr-owner-crash") {
    process.stderr.write("error: Runtime state has a foreign or unreadable owner\n");
    process.exit(1);
  }
  if (byok.modelId === "stderr-secret-crash") {
    process.stderr.write("error: failed for https://u:p@api.example/v1?api_key=xyz Bearer sk-secret123 " + (byok.apiKey || "") + "\n");
    process.exit(1);
  }
  if (byok.modelId === "stderr-bisected-secret") {
    // Place a secret past the 16 KiB head window and straddling the exact 32_768-char tail cut boundary.
    const secret = "sk-bisect0123456789abcdefghijklmnop";
    const afterSuffix = ": error: denied\n" + "starting step\n".repeat(2337) + "pad1234\n";
    // "0123456789abcdefghijklmnop".length (26) + afterSuffix.length (16 + 32718 + 8 = 32742) = 32_768 -> cut lands inside suffix.
    process.stderr.write("x".repeat(20_000) + "\nBearer " + secret + afterSuffix);
    process.exit(1);
  }
  if (byok.modelId === "stderr-surrogate-cut") {
    // Odd-length prefix + 4-byte emoji stream + 19-char tail (>64 KiB UTF-8) so naive slice(-32768) lands on a low surrogate.
    const filler = "a" + "\uD83D\uDE80".repeat(16_384);
    process.stderr.end(filler + "  error: bad state\n", () => process.exit(1));
    return;
  }
  if (byok.modelId === "stderr-head-owner-crash") {
    process.stderr.write(
      "error: Runtime state has a foreign or unreadable owner\n" +
        "starting step\n".repeat(3_500),
    );
    process.exit(1);
  }
  fs.mkdirSync(path.join(home, "installer"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "installer", "byok-env.json"),
    JSON.stringify({
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      XAI_API_KEY: process.env.XAI_API_KEY,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      PGHOST: process.env.PGHOST,
      LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
      LINGER_APP_VERSION: process.env.LINGER_APP_VERSION,
      LINGER_SYSTEM_HTTPS_PROXY: process.env.LINGER_SYSTEM_HTTPS_PROXY,
      TEAMHUB_ROUTINE_PRECHECK_ENABLED: process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED,
    }),
  );
  process.stdout.write(JSON.stringify({ ok: true, protocol: "openai-responses", url: "https://byok.example/v1/responses", modelId: "m" }) + "\n");
  process.exit(0);
}
if (args.includes("--list-byok-models")) {
  const byok = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (byok.baseUrl === "https://owner-fail.example") {
    process.stdout.write(JSON.stringify({ ok: false, code: "LOCALMODELS_STATE_OWNER_UNSAFE", message: "Runtime state has a foreign or unreadable owner. Reset ownership." }) + "\n");
    process.exit(1);
  }
  if (byok.baseUrl === "https://stderr-crash.example") {
    process.stderr.write("error: Runtime state has a foreign or unreadable owner\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ url: "https://byok.example/v1/models", models: [{ id: "m" }] }) + "\n");
  process.exit(0);
}
if (args.includes("--prefetch-bifrost")) {
  const trackDir = path.dirname(home);
  const trackFile = path.join(trackDir, "prefetch-events.jsonl");
  const trackEnabled = fs.existsSync(path.join(trackDir, "prefetch-track"));
  const record = (entry) => {
    if (trackEnabled) fs.appendFileSync(trackFile, JSON.stringify({ home, ...entry }) + "\n");
  };
  record({ event: "started", args, runAsNode: process.env.ELECTRON_RUN_AS_NODE });
  if (fs.existsSync(path.join(home, "prefetch-hang")) || fs.existsSync(path.join(trackDir, "prefetch-hang"))) {
    let exiting = false;
    const exitOn = (event, code) => {
      if (exiting) return;
      exiting = true;
      const delayMs = fs.existsSync(path.join(trackDir, "prefetch-exit-delay")) ? 120 : 0;
      setTimeout(() => {
        record({ event });
        process.exit(code);
      }, delayMs);
    };
    process.on("SIGTERM", () => exitOn("sigterm", 143));
    if (args.includes("--abort-on-stdin-close")) {
      process.stdin.once("end", () => exitOn("stdin_end", 1));
      process.stdin.once("close", () => exitOn("stdin_end", 1));
      process.stdin.resume();
    }
    setInterval(() => {}, 1000);
  } else if (fs.existsSync(path.join(home, "prefetch-unsupported"))) {
    process.stdout.write(JSON.stringify({ ok: false, unsupported: true, message: "no build" }) + "\n");
    process.exit(0);
  } else {
    process.stdout.write(JSON.stringify({ ok: true, cached: false, version: "1.4.2", name: "bifrost-bin", bytes: 1024 }) + "\n");
    process.exit(0);
  }
} else if (args.includes("--inspect")) {
  const target = args.includes("--inspect-target") ? args[args.indexOf("--inspect-target") + 1] : home;
  fs.mkdirSync(path.join(home, "runtime", "localmodels", "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "runtime", "inspect-args.json"), JSON.stringify(args));
  fs.writeFileSync(
    path.join(home, "runtime", "inspect-env.json"),
    JSON.stringify({
      PATH: process.env.PATH,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      XAI_API_KEY: process.env.XAI_API_KEY,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      PGHOST: process.env.PGHOST,
      LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
      LINGER_APP_VERSION: process.env.LINGER_APP_VERSION,
      LINGER_SYSTEM_HTTPS_PROXY: process.env.LINGER_SYSTEM_HTTPS_PROXY,
      TEAMHUB_ROUTINE_PRECHECK_ENABLED: process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED,
    }),
  );
  const hardware = { totalMemoryBytes: 64 * 1024 ** 3, diskFreeBytes: 200 * 1024 ** 3, gpus: [{ name: "RTX 4090" }] };
  const eligible = !fs.existsSync(path.join(target, "small-computer"));
  const modelFile = path.join(target, "inspect-model");
  const modelName = fs.existsSync(path.join(target, "unnamed-model"))
    ? ""
    : fs.existsSync(modelFile)
      ? fs.readFileSync(modelFile, "utf8").trim()
      : "qwen3-8b";
  const estimate = eligible
    ? { model: modelName, downloadBytes: 6 * 1024 ** 3, diskBytes: 1024 ** 2, memoryBytes: 12 * 1024 ** 3 }
    : { model: "", downloadBytes: null, diskBytes: null, memoryBytes: null };
  if (fs.existsSync(path.join(home, "tool-download"))) {
    // The first check downloads the localmodels tool, counted before the report.
    process.stdout.write(JSON.stringify({ event: "download", completed: 5, total: 10 }) + "\n");
    while (!fs.existsSync(path.join(home, "tool-ready")))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (fs.existsSync(path.join(target, "check-fails"))) {
    // A failed check names its cause on stderr and prints null.
    process.stderr.write("The check failed: Unsupported or changed Codex provider configuration\n");
    process.stdout.write("null\n");
    process.exit(1);
  }
  process.stderr.write("Checked this computer in 1.5s.\n");
  const portBlocked = fs.existsSync(path.join(target, "port-in-use"));
  const oldDriver = !portBlocked && fs.existsSync(path.join(target, "old-driver"));
  const amdGpu = !portBlocked && !oldDriver && fs.existsSync(path.join(target, "amd-gpu"));
  const lowMemory = eligible && !portBlocked && !oldDriver && !amdGpu && fs.existsSync(path.join(target, "low-memory"));
  const upgradeReady = eligible && !portBlocked && !oldDriver && !amdGpu && !lowMemory && fs.existsSync(path.join(target, "upgrade-ready"));
  const reasons = portBlocked
    ? [{ code: "gateway-port-in-use", message: "Gateway port 8080 is held by another process." }]
    : oldDriver
    ? [
        {
          code: "cuda-driver-update-required",
          message: "Driver 535.98 supports CUDA 12.1; requires CUDA >= 12.4.",
          detectedCudaVersion: "12.1",
          requiredCudaVersion: "12.4",
          driverVersion: "535.98",
        },
        {
          code: "cuda-driver-version-unknown",
          message: "Could not read driver CUDA version.",
          detectedCudaVersion: "invalid prose",
          requiredCudaVersion: "12.4",
          driverVersion: "[N/A]",
        },
      ]
    : amdGpu
    ? [
        {
          code: "gpu-unsupported",
          message: "No supported GPU found on AMD Radeon RX 7800 XT.",
          gpuVendor: "amd",
        },
        {
          code: "gpu-unsupported",
          message: "Malformed vendor prose.",
          gpuVendor: "invalid-vendor-prose",
        },
      ]
    : eligible
    ? lowMemory
      ? [{ code: "free-memory-required", message: "Close other programs before installing.", freeBytes: 2899102924, requiredBytes: 13689304433 }]
      : []
    : [{ code: "facts-unavailable", message: "nvidia-smi was not found" }];
  // With the plan priced on capacity or temporarily blocked, the installer recommends a runtime.
  const recommendation = eligible && !lowMemory && !oldDriver && !portBlocked && !amdGpu ? "local-models" : "codex";
  const local = {
    eligible: eligible && !lowMemory && !oldDriver && !portBlocked && !amdGpu,
    state: portBlocked || oldDriver || lowMemory ? "blocked-now" : eligible && !amdGpu ? "ready" : "unavailable",
    ...(lowMemory ? { basis: "capacity", memory: { ramAvailableBytes: 2899102924, ramRequiredBytes: 13689304433 } } : {}),
    ...(upgradeReady
      ? {
          upgrade: {
            modelName: "Inkling 2 Mini (IQ3_XXS)",
            selectedGpuIndex: null,
            estimate: {
              model: "inkling-2-mini-iq3xxs",
              downloadBytes: 11800000000,
              diskBytes: 12500000000,
              memoryBytes: 14900000000,
            },
            reasons: [
              {
                code: "free-memory-required",
                message: "Close other apps to free RAM for Inkling 2 Mini (IQ3_XXS).",
                freeBytes: 12884901888,
                requiredBytes: 15998753178,
              },
            ],
          },
        }
      : {}),
  };
  const finalEstimate = oldDriver || portBlocked || amdGpu
    ? { model: "", downloadBytes: null, diskBytes: null, memoryBytes: null }
    : upgradeReady
      ? { model: "spark-x2.6-4b", downloadBytes: 2791728742, diskBytes: 3328599654, memoryBytes: 5261334938 }
      : estimate;
  // The model library's name for the plan, when a test asks for one.
  const libraryFile = path.join(target, "library-model");
  const libraryModel = fs.existsSync(libraryFile) ? fs.readFileSync(libraryFile, "utf8").trim() : undefined;
  // The picker's models, when a test lists some.
  const modelsFile = path.join(target, "library-models");
  const models = fs.existsSync(modelsFile) ? JSON.parse(fs.readFileSync(modelsFile, "utf8")) : undefined;
  process.stdout.write(JSON.stringify({ hardware, localModels: { ...local, reasons, estimate: finalEstimate, ...(libraryModel ? { libraryModel } : {}), ...(models ? { models, totalMemoryBytes: 68719476736, availableMemoryBytes: 41231686041 } : {}) }, recommendation }) + "\n");
  process.exit(0);
} else {
fs.mkdirSync(path.join(home, "installer"), { recursive: true });
fs.writeFileSync(path.join(home, "installer", "args.json"), JSON.stringify(args));
if (args.includes("--resume")) {
  if (fs.existsSync(path.join(home, "resume-trap-sigterm"))) {
    const delayMs =
      Number(fs.readFileSync(path.join(home, "resume-trap-sigterm"), "utf8").trim()) ||
      200;
    process.on("SIGTERM", () => {
      setTimeout(() => {
        fs.appendFileSync(path.join(home, "quit-order.log"), "resume-exited\n");
        process.exit(143);
      }, delayMs);
    });
    fs.writeFileSync(path.join(home, "resume-started"), String(process.pid));
    setInterval(() => {}, 1000);
    return;
  }
  fs.writeFileSync(
    path.join(home, "installer", "resume-env.json"),
    JSON.stringify({
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      XAI_API_KEY: process.env.XAI_API_KEY,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      PGHOST: process.env.PGHOST,
      LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
      LINGER_CRYSTAL_DIR: process.env.LINGER_CRYSTAL_DIR,
      LINGER_APP_VERSION: process.env.LINGER_APP_VERSION,
      LINGER_SYSTEM_HTTPS_PROXY: process.env.LINGER_SYSTEM_HTTPS_PROXY,
      TEAMHUB_ROUTINE_PRECHECK_ENABLED: process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED,
    }),
  );
  const code = fs.existsSync(path.join(home, "resume-fails")) ? 1 : 0;
  const runtimeFile = path.join(home, "resume-runtime.json");
  const runtime = fs.existsSync(runtimeFile) ? JSON.parse(fs.readFileSync(runtimeFile, "utf8")) : undefined;
  // The folder the services serve from: the one asked for, unless they
  // were left running on another (resume-serving names it).
  const repo = args[args.indexOf("--source-repo") + 1];
  const servingFile = path.join(home, "resume-serving");
  const source = fs.existsSync(servingFile) ? fs.readFileSync(servingFile, "utf8") : fs.existsSync(repo) ? fs.realpathSync(repo) : repo;
  // resume-fails may hold the failed outcome's message and details.
  const failure = code ? fs.readFileSync(path.join(home, "resume-fails"), "utf8").trim() : "";
  // resume-origin names the origin the installer moved the services to.
  const originFile = path.join(home, "resume-origin");
  const origin = fs.existsSync(originFile) ? fs.readFileSync(originFile, "utf8") : "http://localhost:3000";
  const outcome = failure ? JSON.parse(failure) : { message: code ? "Native teamhub stopped" : "ok", details: { source, origin } };
  // resume-timings.json holds the outcome's runtimeLookupTimings.
  const timingsFile = path.join(home, "resume-timings.json");
  const runtimeLookupTimings = fs.existsSync(timingsFile) ? JSON.parse(fs.readFileSync(timingsFile, "utf8")) : undefined;
  process.stdout.write("noise\n" + JSON.stringify({ code, ...outcome, ...(runtime ? { runtime } : {}), ...(runtimeLookupTimings ? { runtimeLookupTimings } : {}) }) + "\n");
  process.exit(code);
}
if (fs.existsSync(path.join(home, "start-refused"))) {
  // As the installer stops when the ACL program refuses its home.
  process.stdout.write(JSON.stringify({ startFailure: { code: "WINDOWS_PRIVATE_PATH_UNSAFE", reason: "UNSAFE_OWNER" } }) + "\n");
  process.stderr.write("Installer could not start (WINDOWS_PRIVATE_PATH_UNSAFE): Windows private path validation failed\n");
  process.exit(1);
}
// serve-stderr holds what the serving installer writes to stderr.
fs.writeFileSync(
  path.join(home, "installer", "server-env.json"),
  JSON.stringify({
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    XAI_API_KEY: process.env.XAI_API_KEY,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    PGHOST: process.env.PGHOST,
    LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
    TEAMHUB_ROUTINE_PRECHECK_ENABLED: process.env.TEAMHUB_ROUTINE_PRECHECK_ENABLED,
  }),
);
const serveStderr = path.join(home, "serve-stderr");
if (fs.existsSync(serveStderr)) process.stderr.write(fs.readFileSync(serveStderr, "utf8"));
const origin = "http://127.0.0.1:4321";
fs.writeFileSync(
  path.join(home, "installer", "launch.html"),
  '<meta http-equiv="refresh" content="0;url=' + origin + '/#token=abc&amp;x">',
);
process.stdout.write("Installer is running at " + origin + "\n");
}
`;

export const sourceArchive = (root: string, variant?: string) => {
  const tree = path.join(root, "tree", "linger-1.0.0", "scripts");
  mkdirSync(tree, { recursive: true });
  writeFileSync(path.join(tree, "source-native.mjs"), "");
  writeFileSync(
    path.join(path.dirname(tree), "package.json"),
    JSON.stringify(
      variant ? { name: "linger", version: variant } : { name: "linger" },
    ),
  );
  const file = path.join(root, "linger.tar.gz");
  execFileSync(
    tarCommand(),
    ["-czf", file, "-C", path.join(root, "tree"), "linger-1.0.0"],
    { windowsHide: true },
  );
  const bytes = readFileSync(file);
  return {
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

// A source package an earlier app unpacked into `directory`, named `name`.
export const unpackedSource = (directory: string, name = "linger") => {
  mkdirSync(path.join(directory, "scripts"), { recursive: true });
  writeFileSync(path.join(directory, "scripts/source-native.mjs"), "");
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name }));
};

// An instance record an earlier Simplex app wrote under `home`.
export const legacyInstance = (home: string, name = "desktop") => {
  mkdirSync(path.join(home, "instances", name), { recursive: true });
  writeFileSync(
    path.join(home, "instances", name, "instance.json"),
    JSON.stringify({ mode: "source-native", project: `simplex-${name}-1` }),
  );
};
export const instanceProject = (home: string, name = "desktop") =>
  (
    JSON.parse(
      readFileSync(path.join(home, "instances", name, "instance.json"), "utf8"),
    ) as { project: string }
  ).project;

export const DONE = {
  state: "waiting_user",
  errorCode: "RUNTIME_AUTH_REQUIRED",
  origin: "http://localhost:3000",
};

// The installer's local API: a session, then one job that runs to the end;
// a retried job runs to DONE.
export const installerApi = (
  jobs: Record<string, unknown>[] = [],
  finish: Record<string, unknown> | Record<string, unknown>[] = DONE,
  setup: Response = Response.json({ recommendation: "local-models" }),
  running: Record<string, unknown> | Record<string, unknown>[] = {
    state: "running",
    stage: "images",
  },
  // Whether the instance's login exists before a job is created.
  installed = true,
) => {
  const finishes = Array.isArray(finish) ? finish : [finish];
  const updates = [running].flat();
  const created: unknown[] = [];
  const retried: unknown[] = [];
  const canceled: string[] = [];
  let shutdowns = 0;
  // The runtime the installation set up and its sign-in; tests change them.
  // The installer answers runtime lookups once `lookup` settles, as its
  // one lookup per instance ends; `asked` counts the requests.
  const runtime: {
    setupChoice: string;
    environment: Record<string, string>;
    login: Record<string, unknown>;
    logins: unknown[];
    lookup: Promise<void>;
    asked: number;
  } = {
    setupChoice: "claude",
    environment: {
      LINGER_CLAUDE_PATH: "/home/me/.linger/runtime/claude/claude",
      CLAUDE_CONFIG_DIR: "/home/me/.claude",
    },
    login: { state: "ready" },
    logins: [],
    lookup: Promise.resolve(),
    asked: 0,
  };
  let polls = 0;
  const job = (fields: Record<string, unknown>) => ({
    id: "job",
    instance: LOCAL_INSTANCE,
    createdAt: "2026-11-03T00:00:00Z",
    stages: [
      { id: "images", state: "running", progress: { completed: 1, total: 2 } },
    ],
    ...fields,
  });
  const handle = async (url: URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (headers.get("origin") !== url.origin)
      return Response.json({ message: "origin" }, { status: 403 });
    if (url.pathname === "/api/session") {
      expect(JSON.parse(requestBodyText(init.body))).toEqual({ token: "abc" });
      return new Response("{}", {
        headers: {
          "set-cookie": "linger_installer_session=s1; Path=/api; HttpOnly",
        },
      });
    }
    if (headers.get("cookie") !== "linger_installer_session=s1")
      return Response.json({ message: "session" }, { status: 401 });
    if (url.pathname === "/api/setup") return setup.clone();
    if (url.pathname === "/api/jobs" && init.method === "POST") {
      created.push(JSON.parse(requestBodyText(init.body)));
      return Response.json(job({ state: "queued" }), { status: 202 });
    }
    if (url.pathname === "/api/jobs") return Response.json({ items: jobs });
    if (url.pathname === "/api/jobs/job/cancel" && init.method === "POST") {
      canceled.push("job");
      return Response.json(job({ state: "canceled" }), { status: 202 });
    }
    if (url.pathname === "/api/jobs/job/retry" && init.method === "POST") {
      retried.push(JSON.parse(requestBodyText(init.body)));
      polls = 0;
      return Response.json(job({ state: "queued" }), { status: 202 });
    }
    if (url.pathname === "/api/jobs/job")
      return Response.json(
        job(
          ++polls <= updates.length
            ? updates[polls - 1]!
            : (finishes[retried.length] ?? DONE),
        ),
      );
    if (url.pathname === "/api/instances")
      return Response.json({
        items: [
          {
            name: LOCAL_INSTANCE,
            origin: "http://localhost:3000",
            mode: "source-native",
          },
        ],
      });
    if (url.pathname === `/api/instances/${LOCAL_INSTANCE}/login`)
      return !installed && created.length === 0
        ? Response.json(
            {
              code: "INSTANCE_NOT_FOUND",
              message: "Instance or login information not found.",
            },
            { status: 404 },
          )
        : Response.json({
            email: "owner@linger.local",
            password: "pw",
            origin: "http://localhost:3000",
          });
    if (url.pathname === `/api/instances/${LOCAL_INSTANCE}/runtime`) {
      runtime.asked++;
      const { signal } = init;
      await new Promise<void>((resolve, reject) => {
        const stop = () => reject(signal!.reason);
        if (signal?.aborted) stop();
        signal?.addEventListener("abort", stop, { once: true });
        void runtime.lookup.then(resolve);
      });
      return Response.json({
        setupChoice: runtime.setupChoice,
        environment: runtime.environment,
      });
    }
    if (url.pathname === "/api/runtime-login" && init.method === "DELETE") {
      runtime.logins.push("cancel");
      runtime.login = { state: "idle" };
      return Response.json(runtime.login);
    }
    if (url.pathname === "/api/runtime-login" && init.method === "POST") {
      runtime.logins.push(JSON.parse(requestBodyText(init.body)));
      return Response.json(runtime.login);
    }
    if (url.pathname === "/api/runtime-login") {
      expect(url.searchParams.get("instance")).toBe(LOCAL_INSTANCE);
      return Response.json(runtime.login);
    }
    if (url.pathname === "/api/shutdown" && init.method === "POST") {
      shutdowns += 1;
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  };
  return {
    handle,
    created,
    retried,
    canceled,
    runtime,
    get shutdowns() {
      return shutdowns;
    },
  };
};

export const TEAMHUB = "http://127.0.0.1:4100";
export const APP_VERSION = "0.17.0";
export const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
export const server = (origin: string): LocalServerIdentity => ({
  origin,
  teamhub: TEAMHUB,
  key: KEY,
});

export const fixture = (
  overrides:
    | Partial<LocalServerOptions>
    | ((home: string) => Partial<LocalServerOptions>) = {},
  config: Partial<DesktopConfig> = {},
  prepare: (home: string) => void = () => {},
  api = installerApi(),
  root = tempDirectory(),
) => {
  const home = path.join(root, "home");
  const installerDirectory = path.join(root, "installer");
  mkdirSync(installerDirectory);
  // The module runs installer.js as CommonJS-compatible script.
  writeFileSync(path.join(installerDirectory, "installer.js"), FAKE_INSTALLER);
  writeFileSync(
    path.join(installerDirectory, "package.json"),
    '{"type":"commonjs"}',
  );
  // The publisher's PostgreSQL for this computer, which Native needs.
  const target = typeof overrides === "function" ? {} : overrides;
  const platform = target.platform ?? "linux";
  const arch = target.arch ?? "x64";
  writeFileSync(
    path.join(installerDirectory, "distribution.json"),
    JSON.stringify({
      platform,
      arch,
      nativeSources: [{ target: `${platform}-${arch}` }],
    }),
  );
  const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
  if (platform === "win32") {
    mkdirSync(node, { recursive: true });
    fixtureNode(path.join(node, "node.exe"));
  } else {
    mkdirSync(path.join(node, "bin"), { recursive: true });
    fixtureNode(path.join(node, "bin", "node"));
  }
  prepare(home);
  const setServer = vi.fn(() => true);
  const showUpdating = vi.fn();
  const bus = new EventBus();
  const showStarting = vi.fn();
  const showStartFailed = vi.fn();
  const loadServer = vi.fn();
  const prewarmAssets = vi.fn(async () => {});
  const preloadAuthenticated = vi.fn();
  const enroll = vi.fn(async () => {});
  const unenroll = vi.fn(async () => {});
  const syncLocalGatewayUrl = vi.fn(() => false);
  const defaultGrantFailure = vi.fn<
    () => { readonly directory: string; readonly error: string } | undefined
  >(() => undefined);
  let context: ModuleContext | undefined;
  const signIn = vi.fn(async () => {});
  // The installed server proves itself unless a test says otherwise.
  const proveServer = vi.fn(async (_server: LocalServerIdentity) => {});
  const options = typeof overrides === "function" ? overrides(home) : overrides;
  const download = options.fetch;
  const fetcher = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.origin === "http://127.0.0.1:4321"
      ? api.handle(url, init)
      : download!(input, init);
  }) as typeof fetch;
  const module = new LocalServerModule({
    home,
    version: APP_VERSION,
    installerDirectory,
    platform: "linux",
    arch: "x64",
    pollMs: 10,
    freeBytes: 1,
    signIn,
    serverIdentity: async (_home, origin) => ({
      origin,
      teamhub: TEAMHUB,
      key: KEY,
    }),
    proveServer,
    ...options,
    fetch: fetcher,
  });
  const host = testHost(
    [
      {
        ...stubModule("WindowManager"),
        setServer,
        showUpdating,
        showStarting,
        showStartFailed,
        loadServer,
        prewarmAssets,
        preloadAuthenticated,
      } as never,
      {
        ...stubModule("Enrollment"),
        enroll,
        unenroll,
        syncLocalGatewayUrl,
        start: async (ctx: ModuleContext) => {
          context = ctx;
        },
      } as never,
      {
        ...stubModule("WorkspaceGrants"),
        defaultFailure: defaultGrantFailure,
      } as never,
      module,
    ],
    config,
    bus,
  );
  return {
    root,
    home,
    module,
    host,
    setServer,
    showUpdating,
    showStarting,
    showStartFailed,
    loadServer,
    prewarmAssets,
    preloadAuthenticated,
    bus,
    enroll,
    unenroll,
    syncLocalGatewayUrl,
    defaultGrantFailure,
    config: () => context!.config.get(),
    signIn,
    proveServer,
    api,
  };
};

export const installerArgs = (home: string) =>
  JSON.parse(
    readFileSync(path.join(home, "installer", "args.json"), "utf8"),
  ) as string[];

export const inspectArgs = (home: string) =>
  JSON.parse(
    readFileSync(path.join(home, "runtime", "inspect-args.json"), "utf8"),
  ) as string[];

// A developer's linger checkout (LINGER_CHECKOUT) in the home folder.
export const withCheckout = (home: string) => ({
  checkout: path.join(home, "src"),
});
export const checkout = (home: string) => {
  mkdirSync(path.join(home, "src", "scripts"), { recursive: true });
  writeFileSync(path.join(home, "src", "scripts/source-native.mjs"), "");
};

// A Mac checkout install; the fixture's distribution is for Linux.
export const macCheckout = (home: string) => {
  checkout(home);
  writeFileSync(
    path.join(path.dirname(home), "installer", "distribution.json"),
    JSON.stringify({
      platform: "darwin",
      arch: "arm64",
      nativeSources: [{ target: "darwin-arm64" }],
    }),
  );
};
