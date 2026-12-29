import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";
import {
  REGION_SCHEMA,
  resolveRegion,
} from "@linger/local-installation/region";
import { requestUrlText } from "@linger/service-kit";

import {
  DiagnosticsModule,
  MAX_LOCALMODELS_BYTES,
  MAX_LOCALMODELS_FILES,
  collectDiagnostics,
  diagnosticsEntry,
  excludedFromDiagnostics,
  homeRedactor,
  readRecentRedactedLogs,
  redactDiagnostics,
} from "./diagnostics.js";
import { savedSecretValues } from "./provider-keys.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";

// Reads every entry of a zip through its central directory.
const unzip = (file: string): Map<string, string> => {
  const zip = readFileSync(file);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = new Map<string, string>();
  for (let index = 0; index < count; index++) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    entries.set(
      name,
      (method === 8 ? inflateRawSync(data) : data).toString("utf8"),
    );
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
};

const write = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

describe("excludedFromDiagnostics", () => {
  it.each([
    "C:\\Users\\me\\.linger\\instances\\desktop\\computer\\Gateway.JSON",
    "C:\\Users\\me\\.linger\\instances\\desktop\\caller.key",
    "C:\\Users\\me\\.linger\\instances\\desktop\\control.key",
    "C:\\Users\\me\\.linger\\instances\\desktop\\compose.env",
    "C:\\Users\\me\\.linger\\instances\\desktop\\launch.html",
    "C:\\Users\\me\\.linger\\installer\\jobs\\job_1.input.json",
    "C:\\Users\\me\\AppData\\Roaming\\Linger\\computer\\credential.json",
    "C:\\Users\\me\\AppData\\Roaming\\Linger\\Network\\Cookies",
    "/home/me/.linger/instances/desktop/.env.local",
    "/home/me/.linger/instances/desktop/postgres-password",
    "/home/me/Library/Application Support/Linger/companion/devices.json",
    "/home/me/Library/Application Support/Linger/companion/device-sessions.json",
    "/home/me/Library/Application Support/Linger/companion/tls-key.pem",
    "/home/me/.linger/runtime/localmodels/state/byok.json",
    "/home/me/.linger/runtime/localmodels/state/self-hosted.json",
    "/home/me/.linger/runtime/localmodels/state/byok-credentials.json",
    "/home/me/.linger/runtime/localmodels/state/library/models/model.key",
    "/home/me/.linger/runtime/localmodels/models/deployments/llm/api-key",
  ])("leaves out %s", (file) => {
    expect(excludedFromDiagnostics(file)).toBe(true);
  });

  it.each([
    "C:\\Users\\me\\.linger\\installer\\jobs\\job_1.json",
    "C:\\Users\\me\\AppData\\Roaming\\Linger\\logs\\computer-daemon.log",
    "/home/me/.linger/instances/desktop/instance.json",
    "/home/me/.linger/runtime/localmodels/state/model-source.json",
    "/home/me/.linger/runtime/localmodels/state/library/models/qwen-4b.json",
  ])("keeps %s", (file) => {
    expect(excludedFromDiagnostics(file)).toBe(false);
  });
});

describe("diagnosticsEntry", () => {
  it("names Windows files with forward slashes below the prefix", () => {
    expect(
      diagnosticsEntry(
        "linger-home",
        "C:\\Users\\me\\.linger",
        "C:\\Users\\me\\.linger\\installer\\jobs\\job_1.json",
        path.win32,
      ),
    ).toBe("linger-home/installer/jobs/job_1.json");
  });
});

describe("redactDiagnostics", () => {
  it("hides tokens, passwords and bearer credentials", () => {
    const text = redactDiagnostics(
      [
        '{"accessToken": "abc123", "db_password": "hunter2", "name": "kept"}',
        "authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
      ].join("\n"),
    );
    expect(text).not.toMatch(/abc123|hunter2|eyJhbGciOiJIUzI1NiJ9/);
    expect(text).toContain('"name": "kept"');
  });
});

describe("homeRedactor", () => {
  it("replaces a macOS or Linux home folder with ~", () => {
    const strip = homeRedactor("/Users/alice/");
    expect(strip("open /Users/alice/.linger/x.log and /Users/alice")).toBe(
      "open ~/.linger/x.log and ~",
    );
    // Another account whose name starts the same stays.
    expect(strip("/Users/alice2/notes")).toBe("/Users/alice2/notes");
  });

  it("replaces a Windows home in every form a log prints it", () => {
    const strip = homeRedactor("C:\\Users\\Alice");
    expect(
      strip(
        [
          "C:\\Users\\Alice\\.linger\\job.log",
          '{"path":"C:\\\\Users\\\\Alice\\\\.linger"}',
          "c:/users/alice/AppData",
        ].join("\n"),
      ),
    ).toBe(
      ["~\\.linger\\job.log", '{"path":"~\\\\.linger"}', "~/AppData"].join(
        "\n",
      ),
    );
  });

  it("leaves text alone for a home at the root", () => {
    expect(homeRedactor("/root")("/root/.linger")).toBe("/root/.linger");
  });
});

describe("collectDiagnostics", () => {
  it("replaces the home folder in every entry and the summary", async () => {
    const root = tempDirectory();
    const userHome = path.join(root, "people", "alice");
    const home = path.join(userHome, ".linger");
    const output = path.join(root, "out");
    mkdirSync(output);
    write(
      path.join(home, "installer", "jobs", "job_1.log"),
      `unpacking into ${path.join(home, "source")}\n`,
    );
    const { file } = await collectDiagnostics({
      userData: path.join(root, "userData"),
      homes: [home],
      output,
      summary: {},
      userHome,
    });
    const text = [...unzip(file).values()].join("\n");
    expect(text).not.toContain(userHome);
    expect(unzip(file).get("linger-home/installer/jobs/job_1.log")).toBe(
      `unpacking into ${path.join("~", ".linger", "source")}\n`,
    );
  });

  it("bundles logs and job state without credentials", async () => {
    const root = tempDirectory();
    const userData = path.join(root, "userData");
    const home = path.join(root, "home");
    const output = path.join(root, "out");
    mkdirSync(output);
    write(
      path.join(userData, "logs", "main.log"),
      'local_server.install_failed {"token":"t-secret"}\n',
    );
    write(
      path.join(userData, "logs", "computer-daemon.log"),
      "runtime.diagnostic type=codex status=authentication_required\n",
    );
    write(path.join(userData, "computer", "credential.json"), "{}");
    write(path.join(userData, "Cookies"), "cookie");
    write(
      path.join(home, "installer", "jobs", "job_1.json"),
      '{"state":"failed"}',
    );
    write(
      path.join(home, "installer", "jobs", "job_1.input.json"),
      '{"apiKey":"sk-1"}',
    );
    write(
      path.join(home, "installer", "resume.log"),
      "2026-11-24T14:26:47.000Z localmodels stack up exited with code 2\n",
    );
    write(path.join(home, "installer", "resume.1.log"), "earlier resume\n");
    write(
      path.join(home, "instances", "desktop", "instance.json"),
      JSON.stringify({ mode: "source-native" }),
    );
    write(path.join(home, "instances", "desktop", "caller.key"), "key");
    write(path.join(home, "instances", "desktop", "services.env"), "A=1");
    write(
      path.join(home, "instances", "desktop", "native", "logs", "teamhub.log"),
      "another_me.create_failed\n",
    );
    write(path.join(home, "instances", "desktop", "data", "db.json"), "{}");

    const {
      file,
      entries: listed,
      bytes,
    } = await collectDiagnostics({
      userData,
      homes: [home, home],
      output,
      summary: { version: "0.16.27" },
      userHome: path.join(root, "another-user"),
      now: new Date("2026-11-06T07:08:09Z"),
    });

    expect(path.basename(file)).toBe("linger-diagnostics-20261106-070809.zip");
    if (process.platform !== "win32")
      expect(statSync(file).mode & 0o777).toBe(0o600);
    const entries = unzip(file);
    expect(bytes).toBe(statSync(file).size);
    expect([...listed].sort()).toEqual([...entries.keys()].sort());
    expect([...entries.keys()].sort()).toEqual([
      "desktop/logs/computer-daemon.log",
      "desktop/logs/main.log",
      "linger-home/installer/jobs/job_1.json",
      "linger-home/installer/resume.1.log",
      "linger-home/installer/resume.log",
      "linger-home/instances/desktop/instance.json",
      "linger-home/instances/desktop/native/logs/teamhub.log",
      "summary.json",
    ]);
    expect(entries.get("desktop/logs/main.log")).not.toContain("t-secret");
    expect(JSON.parse(entries.get("summary.json")!)).toMatchObject({
      version: "0.16.27",
      homes: [path.resolve(home)],
    });
  });

  it("hides saved provider keys wherever a log printed them", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const output = path.join(root, "out");
    mkdirSync(output);
    write(
      path.join(home, "instances", "desktop", "user.env"),
      "COMPOSIO_API_KEY=composio-789\nSONIOX_API_KEY=soniox-123\nXAI_API_KEY=xai-456\n",
    );
    write(
      path.join(home, "instances", "desktop", "instance.json"),
      JSON.stringify({ mode: "source-native" }),
    );
    write(
      path.join(home, "instances", "desktop", "native", "logs", "voice.log"),
      "connecting with soniox-123\nlive session key xai-456 rejected\n",
    );
    const entries = unzip(
      (
        await collectDiagnostics({
          userData: path.join(root, "userData"),
          homes: [home],
          output,
          summary: {},
        })
      ).file,
    );
    expect(entries.has("linger-home/instances/desktop/user.env")).toBe(false);
    const text = [...entries.values()].join("\n");
    expect(text).not.toContain("soniox-123");
    expect(text).not.toContain("xai-456");
    expect(text).not.toContain("composio-789");
    expect(
      entries.get("linger-home/instances/desktop/native/logs/voice.log"),
    ).toContain("live session key [REDACTED] rejected\n");
  });

  it("excludes daemon-identity.json, creates missing output dirs, and includes service-logs and daemon summary", async () => {
    const root = tempDirectory();
    const userData = path.join(root, "userData");
    const home = path.join(root, "home");
    const output = path.join(root, "missing", "Downloads");
    write(
      path.join(userData, "computer", "state", "daemon-identity.json"),
      JSON.stringify({ private_key: "super-secret-ed25519" }),
    );
    write(
      path.join(userData, "computer", "state", "service-logs", "runner.log"),
      "daemon started cleanly\n",
    );
    write(
      path.join(
        home,
        "instances",
        "desktop",
        "computer",
        "state",
        "daemon-identity.json",
      ),
      JSON.stringify({ private_key: "instance-secret" }),
    );
    expect(
      excludedFromDiagnostics(path.join(userData, "daemon-identity.json")),
    ).toBe(true);

    const diagnostics = new DiagnosticsModule({
      userData,
      logs: path.join(userData, "logs"),
      home,
      version: "0.16.27",
      output: () => output,
      outbox: path.join(userData, "diagnostics-outbox"),
      openFolder: async () => "",
      showFile: vi.fn(),
    });
    const host = testHost(
      [
        Object.assign(stubModule("LocalServer"), {
          status: () => ({
            phase: "running",
            step: "ready",
            message: "Running",
            location: { path: home },
            origin: "http://127.0.0.1:4000",
          }),
        }),
        Object.assign(stubModule("ComputerDaemon"), {
          state: () => "ready",
          connection: () => "online",
          running: () => 2,
          failure: () => undefined,
        }),
        Object.assign(stubModule("Status"), {
          current: () => ({ tone: "busy", label: "Running 2 Tasks" }),
        }),
        diagnostics,
      ],
      {
        serverUrl: "http://127.0.0.1:4000",
        computerId: "comp_1",
      },
    );
    await host.start();
    try {
      const file = await diagnostics.save();
      const entries = unzip(file);
      expect(entries.has("desktop/computer/state/daemon-identity.json")).toBe(
        false,
      );
      expect(
        entries.has(
          "linger-home/instances/desktop/computer/state/daemon-identity.json",
        ),
      ).toBe(false);
      expect(
        entries.get("desktop/computer/state/service-logs/runner.log"),
      ).toBe("daemon started cleanly\n");
      expect(JSON.parse(entries.get("summary.json")!)).toMatchObject({
        status: { tone: "busy", label: "Running 2 Tasks" },
        daemon: {
          runtime: "ready",
          connection: "online",
          running: 2,
        },
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("bundles recent localmodels stack run records, deployment records, and engine logs with redaction", async () => {
    const root = tempDirectory();
    const userHome = path.join(root, "people", "bob");
    const home = path.join(userHome, ".linger");
    const output = path.join(root, "out");
    mkdirSync(output);
    const localmodels = path.join(home, "runtime", "localmodels");
    write(
      path.join(localmodels, "state", "stacks", "abcdef123456.run.json"),
      JSON.stringify({
        schema: "localmodels.stack-run/v1",
        state: "failed",
        components: [
          {
            component: "llm",
            status: "failed",
            detail: `llama-server failed in ${home} with Authorization: Bearer lm-secret-token`,
          },
        ],
        api_key: "lm-inline-secret",
      }),
    );
    write(
      path.join(localmodels, "state", "stacks", "abcdef123456.progress"),
      JSON.stringify({ schema: "localmodels.stack-apply-progress/v1" }),
    );
    write(
      path.join(localmodels, "state", "stacks", ".apply.lock"),
      "lock-file\n",
    );
    write(
      path.join(localmodels, "state", "byok.json"),
      JSON.stringify({ api_key: "byok-secret-never-bundle" }),
    );
    write(
      path.join(localmodels, "state", "self-hosted.json"),
      JSON.stringify({ api_key: "hosted-never-bundle" }),
    );
    write(
      path.join(localmodels, "state", "remote-kits", "example.json"),
      JSON.stringify({ token: "kit-never-bundle" }),
    );
    write(
      path.join(localmodels, "state", "byok-credentials.json"),
      JSON.stringify({ api_key: "byok-cred-never-bundle" }),
    );
    write(
      path.join(localmodels, "state", "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "local",
        runtime: "pi",
        runtime_model: "localmodels-library/qwen-llm",
        environment: {
          PI_CODING_AGENT_DIR: path.join(
            localmodels,
            "tools",
            "gateway-home",
            ".pi",
            "agent",
          ),
        },
        authorization: "Bearer model-source-bearer-secret",
        api_key: "model-source-inline-secret",
      }),
    );
    write(
      path.join(localmodels, "state", "library", "models", "qwen-llm.json"),
      JSON.stringify({
        id: "qwen-llm:Q4_K_M",
        state: "loaded",
        pi_model: "localmodels-library/qwen-llm",
        deploy_dir: path.join(localmodels, "models", "deployments", "qwen-llm"),
        token: "library-model-secret-token",
        note: "using deployment-raw-key and Bearer library-bearer-secret",
      }),
    );
    write(
      path.join(localmodels, "state", "library", "models", "leak.key"),
      "library-key-never-bundle",
    );
    write(
      path.join(
        localmodels,
        "state",
        "library",
        "models",
        "byok-credentials.json",
      ),
      JSON.stringify({ api_key: "nested-cred-never-bundle" }),
    );
    write(
      path.join(localmodels, "state", "deployments", "local", "qwen-llm.json"),
      JSON.stringify({
        ok: false,
        api_key_location: path.join(
          localmodels,
          "models",
          "deployments",
          "qwen-llm",
          "api-key",
        ),
        argv: ["llama-server", "--api-key", "deployment-raw-key"],
        steps: [
          {
            step: "start",
            ok: false,
            stderr: `exec failed at ${path.join(home, "runtime")} api_key=step-secret-999`,
          },
        ],
      }),
    );
    write(
      path.join(localmodels, "models", "deployments", "qwen-llm", "server.log"),
      [
        `exec llama-server --port 8081 --api-key deployment-raw-key -m ${path.join(home, "runtime", "localmodels", "models", "m.gguf")}`,
        "Bearer server-log-secret",
        "Upstream rejected custom key byok-secret-never-bundle",
        "Rejected hosted-never-bundle and kit-never-bundle",
        "CUDA out of memory",
        "",
      ].join("\n"),
    );
    write(
      path.join(localmodels, "models", "deployments", "qwen-llm", "engine.log"),
      [
        `strata-poly stderr in ${path.join(home, "runtime", "localmodels", "models", "m.gguf")}`,
        "Authorization: Bearer engine-log-secret",
        "key=deployment-raw-key",
        "Metal residency pin ok",
        "",
      ].join("\n"),
    );
    write(
      path.join(localmodels, "models", "deployments", "qwen-llm", "api-key"),
      "deployment-raw-key\n",
    );
    write(
      path.join(localmodels, "models", "weights", "huge.gguf"),
      "gguf-bytes",
    );
    const outside = path.join(root, "outside-secret.txt");
    write(outside, "do-not-follow-symlink\n");
    if (process.platform !== "win32") {
      symlinkSync(
        outside,
        path.join(localmodels, "state", "stacks", "symlinked.run.json"),
      );
      symlinkSync(
        outside,
        path.join(localmodels, "state", "library", "models", "symlinked.json"),
      );
      mkdirSync(path.join(localmodels, "models", "deployments", "sym-llm"), {
        recursive: true,
      });
      symlinkSync(
        outside,
        path.join(
          localmodels,
          "models",
          "deployments",
          "sym-llm",
          "server.log",
        ),
      );
      symlinkSync(
        outside,
        path.join(
          localmodels,
          "models",
          "deployments",
          "sym-llm",
          "engine.log",
        ),
      );
    }

    const { file } = await collectDiagnostics({
      userData: path.join(root, "userData"),
      homes: [home],
      output,
      summary: {},
      userHome,
    });
    const entries = unzip(file);
    expect([...entries.keys()].sort()).toEqual([
      "linger-home/runtime/localmodels/models/deployments/qwen-llm/engine.log",
      "linger-home/runtime/localmodels/models/deployments/qwen-llm/server.log",
      "linger-home/runtime/localmodels/state/deployments/local/qwen-llm.json",
      "linger-home/runtime/localmodels/state/library/models/qwen-llm.json",
      "linger-home/runtime/localmodels/state/model-source.json",
      "linger-home/runtime/localmodels/state/stacks/abcdef123456.progress",
      "linger-home/runtime/localmodels/state/stacks/abcdef123456.run.json",
      "summary.json",
    ]);
    const joined = [...entries.values()].join("\n");
    expect(joined).not.toContain(userHome);
    expect(joined).not.toContain("lm-secret-token");
    expect(joined).not.toContain("lm-inline-secret");
    expect(joined).not.toContain("byok-secret-never-bundle");
    expect(joined).not.toContain("hosted-never-bundle");
    expect(joined).not.toContain("kit-never-bundle");
    expect(joined).not.toContain("byok-cred-never-bundle");
    expect(joined).not.toContain("nested-cred-never-bundle");
    expect(joined).not.toContain("library-key-never-bundle");
    expect(joined).not.toContain("model-source-bearer-secret");
    expect(joined).not.toContain("model-source-inline-secret");
    expect(joined).not.toContain("library-model-secret-token");
    expect(joined).not.toContain("library-bearer-secret");
    expect(joined).not.toContain("step-secret-999");
    expect(joined).not.toContain("server-log-secret");
    expect(joined).not.toContain("engine-log-secret");
    expect(joined).not.toContain("deployment-raw-key");
    const bundledSource = entries.get(
      "linger-home/runtime/localmodels/state/model-source.json",
    )!;
    expect(bundledSource).toContain(
      '"runtime_model":"localmodels-library/qwen-llm"',
    );
    expect(bundledSource).toContain("~");
    const bundledLibraryModel = entries.get(
      "linger-home/runtime/localmodels/state/library/models/qwen-llm.json",
    )!;
    expect(bundledLibraryModel).toContain('"state":"loaded"');
    expect(bundledLibraryModel).toContain("~");
    expect(
      entries.get(
        "linger-home/runtime/localmodels/models/deployments/qwen-llm/server.log",
      ),
    ).toContain("--api-key [REDACTED]");
    expect(
      entries.get(
        "linger-home/runtime/localmodels/models/deployments/qwen-llm/server.log",
      ),
    ).toContain("CUDA out of memory");
    const bundledEngineLog = entries.get(
      "linger-home/runtime/localmodels/models/deployments/qwen-llm/engine.log",
    )!;
    expect(bundledEngineLog).toContain("Metal residency pin ok");
    expect(bundledEngineLog).toContain("~");
    expect(bundledEngineLog).not.toContain("engine-log-secret");
    expect(bundledEngineLog).not.toContain("deployment-raw-key");
  });

  it("caps deployment engine.log count and byte size independently from server.log", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const output = path.join(root, "out");
    mkdirSync(output);
    const deployments = path.join(
      home,
      "runtime",
      "localmodels",
      "models",
      "deployments",
    );
    const baseTime = 1_700_000_000;
    for (let index = 0; index < MAX_LOCALMODELS_FILES + 2; index++) {
      const serverLog = path.join(deployments, `model-${index}`, "server.log");
      const engineLog = path.join(deployments, `model-${index}`, "engine.log");
      write(serverLog, `server-${index}\n`);
      const body =
        index === MAX_LOCALMODELS_FILES + 1
          ? `${"e".repeat(MAX_LOCALMODELS_BYTES + 1024)}\nfinal-metal-line\n`
          : `engine-${index}\n`;
      write(engineLog, body);
      const stamp = new Date((baseTime + index * 10) * 1000);
      utimesSync(serverLog, stamp, stamp);
      utimesSync(engineLog, stamp, stamp);
    }

    const { file } = await collectDiagnostics({
      userData: path.join(root, "userData"),
      homes: [home],
      output,
      summary: {},
    });
    const entries = unzip(file);
    const bundledServerLogs = [...entries.keys()].filter((entry) =>
      entry.endsWith("/server.log"),
    );
    const bundledEngineLogs = [...entries.keys()]
      .filter((entry) => entry.endsWith("/engine.log"))
      .sort();
    expect(bundledServerLogs).toHaveLength(MAX_LOCALMODELS_FILES);
    expect(bundledEngineLogs).toHaveLength(MAX_LOCALMODELS_FILES);
    expect(bundledEngineLogs).not.toContain(
      "linger-home/runtime/localmodels/models/deployments/model-0/engine.log",
    );
    expect(bundledEngineLogs).not.toContain(
      "linger-home/runtime/localmodels/models/deployments/model-1/engine.log",
    );
    const newestEngineLog = entries.get(
      `linger-home/runtime/localmodels/models/deployments/model-${MAX_LOCALMODELS_FILES + 1}/engine.log`,
    )!;
    expect(newestEngineLog).toMatch(/^\[first \d+ bytes left out\]\n/);
    expect(newestEngineLog).toContain("final-metal-line");
  });

  it("caps localmodels stack run file count and per-file byte size", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const output = path.join(root, "out");
    mkdirSync(output);
    const stacks = path.join(home, "runtime", "localmodels", "state", "stacks");
    const baseTime = 1_700_000_000;
    for (let index = 0; index < MAX_LOCALMODELS_FILES + 3; index++) {
      const target = path.join(stacks, `plan-${index}.run.json`);
      const body =
        index === MAX_LOCALMODELS_FILES + 2
          ? `${"a".repeat(MAX_LOCALMODELS_BYTES + 1024)}\nfinal-failure-line\n`
          : JSON.stringify({ index });
      write(target, body);
      const stamp = new Date((baseTime + index * 10) * 1000);
      utimesSync(target, stamp, stamp);
    }

    const { file } = await collectDiagnostics({
      userData: path.join(root, "userData"),
      homes: [home],
      output,
      summary: {},
    });
    const entries = unzip(file);
    const bundledRuns = [...entries.keys()]
      .filter((entry) => entry.endsWith(".run.json"))
      .sort();
    expect(bundledRuns).toHaveLength(MAX_LOCALMODELS_FILES);
    expect(bundledRuns).not.toContain(
      "linger-home/runtime/localmodels/state/stacks/plan-0.run.json",
    );
    expect(bundledRuns).not.toContain(
      "linger-home/runtime/localmodels/state/stacks/plan-1.run.json",
    );
    expect(bundledRuns).not.toContain(
      "linger-home/runtime/localmodels/state/stacks/plan-2.run.json",
    );
    const newest = entries.get(
      `linger-home/runtime/localmodels/state/stacks/plan-${MAX_LOCALMODELS_FILES + 2}.run.json`,
    )!;
    expect(newest).toMatch(/^\[first \d+ bytes left out\]\n/);
    expect(newest).toContain("final-failure-line");
    expect(Buffer.byteLength(newest, "utf8")).toBeLessThanOrEqual(
      MAX_LOCALMODELS_BYTES + 128,
    );
  });

  it("includes V2 update state, rollback history, and summary.v2Update while excluding store/, downloads/, and DB dumps", async () => {
    const root = tempDirectory();
    const userHome = path.join(root, "users", "alice");
    const home = path.join(userHome, ".linger");
    const output = path.join(root, "out");
    mkdirSync(output);

    write(
      path.join(home, "state", "current.json"),
      JSON.stringify({
        appVersion: "0.1.11-v2test.2",
        releaseFile: "releases/0.1.11-v2test.2/release.json",
        updatedAt: "2026-11-27T06:00:00Z",
      }),
    );
    write(
      path.join(home, "state", "previous.json"),
      JSON.stringify({
        appVersion: "0.1.11-v2test.1",
        releaseFile: "releases/0.1.11-v2test.1/release.json",
        updatedAt: "2026-11-27T05:50:00Z",
      }),
    );
    write(
      path.join(home, "state", "denylist.json"),
      JSON.stringify({
        schema: 1,
        entries: [
          {
            appVersion: "0.1.11-v2test.3",
            failedAt: "2026-11-27T06:05:00Z",
            stage: "healthcheck",
            reason: "Health probes failed: teamhub-healthz",
          },
        ],
      }),
    );
    const historyLines = Array.from({ length: 7 }, (_, i) =>
      JSON.stringify({
        timestamp: `2026-11-27T06:0${i}:00Z`,
        failedVersion: `0.1.11-v2test.${i + 3}`,
        restoredVersion: "0.1.11-v2test.2",
        stage: "healthcheck",
        changedModules: ["backend"],
        failedServices: ["teamhub"],
        reason: `probe failed at ${userHome}/secret-path postgres://simplexai:topsecret_${i}@127.0.0.1:5432/simplexai`,
        serviceLogTails: {
          teamhub: `OPENAI_API_KEY=sk-proj-diagsecret${i}99999999 exit 42`,
        },
        rollbackSafe: false,
        dbRestored: true,
        manualRecoveryRequired: false,
        denylisted: true,
      }),
    );
    write(
      path.join(home, "state", "rollback-history.jsonl"),
      `${historyLines.join("\n")}\n`,
    );
    write(
      path.join(home, "releases", "0.1.11-v2test.2", "release.json"),
      JSON.stringify({ schema: 1, appVersion: "0.1.11-v2test.2" }),
    );
    // Excluded paths that must NEVER enter the diagnostics zip:
    write(
      path.join(home, "store", "web", "web-111111111111", "index.html"),
      "<html>big bundle</html>",
    );
    write(
      path.join(home, "downloads", "backend.tar.zst"),
      "compressed archive",
    );
    write(
      path.join(
        home,
        "instances",
        "desktop",
        "backups",
        "pre-0.1.11-v2test.3.dump",
      ),
      "PGDMP sensitive database contents",
    );

    const { file } = await collectDiagnostics({
      userData: path.join(root, "userData"),
      homes: [home],
      output,
      userHome,
      summary: { version: "0.1.11-v2test.0" },
    });
    const entries = unzip(file);

    expect(entries.has("linger-home/state/current.json")).toBe(true);
    expect(entries.has("linger-home/state/previous.json")).toBe(true);
    expect(entries.has("linger-home/state/denylist.json")).toBe(true);
    expect(entries.has("linger-home/state/rollback-history.jsonl")).toBe(true);
    expect(
      entries.has("linger-home/releases/0.1.11-v2test.2/release.json"),
    ).toBe(true);

    // Must never bundle store/, downloads/, or DB dumps.
    for (const key of entries.keys()) {
      expect(key).not.toContain("/store/");
      expect(key).not.toContain("/downloads/");
      expect(key).not.toContain("/backups/");
      expect(key).not.toMatch(/\.dump$/);
    }

    // Secrets and home paths must be redacted in both rollback-history.jsonl and summary.json.
    const historyText = entries.get(
      "linger-home/state/rollback-history.jsonl",
    )!;
    expect(historyText).not.toContain("topsecret_6");
    expect(historyText).not.toContain("sk-proj-diagsecret699999999");
    expect(historyText).not.toContain(userHome);
    expect(historyText).toContain("~/secret-path");

    const summary = JSON.parse(entries.get("summary.json")!) as {
      v2Update?: {
        currentVersion?: string;
        denylistedVersions?: string[];
        recentRollbacks?: Array<{
          failedVersion: string;
          failedServices: string[];
          reason: string;
          dbRestored: boolean;
        }>;
      };
    };
    expect(summary.v2Update?.currentVersion).toBe("0.1.11-v2test.2");
    expect(summary.v2Update?.denylistedVersions).toEqual(["0.1.11-v2test.3"]);
    expect(summary.v2Update?.recentRollbacks).toHaveLength(5);
    expect(summary.v2Update?.recentRollbacks?.[0]?.failedVersion).toBe(
      "0.1.11-v2test.5",
    );
    expect(summary.v2Update?.recentRollbacks?.[4]).toMatchObject({
      failedVersion: "0.1.11-v2test.9",
      failedServices: ["teamhub"],
      dbRestored: true,
    });
    expect(summary.v2Update?.recentRollbacks?.[4]?.reason).not.toContain(
      "topsecret_6",
    );
  });

  it("caps localmodels library model records by count and skips symlinked model-source.json", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const output = path.join(root, "out");
    mkdirSync(output);
    const localmodels = path.join(home, "runtime", "localmodels");
    const libraryModels = path.join(localmodels, "state", "library", "models");
    const baseTime = 1_700_000_000;
    for (let index = 0; index < MAX_LOCALMODELS_FILES + 2; index++) {
      const target = path.join(libraryModels, `model-${index}.json`);
      write(target, JSON.stringify({ id: `model-${index}`, state: "loaded" }));
      const stamp = new Date((baseTime + index * 10) * 1000);
      utimesSync(target, stamp, stamp);
    }
    const outside = path.join(root, "outside-model-source.json");
    write(outside, JSON.stringify({ secret: "never-read-symlink" }));
    if (process.platform !== "win32") {
      symlinkSync(
        outside,
        path.join(localmodels, "state", "model-source.json"),
      );
    }

    const { file } = await collectDiagnostics({
      userData: path.join(root, "userData"),
      homes: [home],
      output,
      summary: {},
    });
    const entries = unzip(file);
    const bundledModels = [...entries.keys()]
      .filter((entry) =>
        entry.startsWith(
          "linger-home/runtime/localmodels/state/library/models/",
        ),
      )
      .sort();
    expect(bundledModels).toHaveLength(MAX_LOCALMODELS_FILES);
    expect(bundledModels).not.toContain(
      "linger-home/runtime/localmodels/state/library/models/model-0.json",
    );
    expect(bundledModels).not.toContain(
      "linger-home/runtime/localmodels/state/library/models/model-1.json",
    );
    expect(
      entries.has("linger-home/runtime/localmodels/state/model-source.json"),
    ).toBe(false);
    expect([...entries.values()].join("\n")).not.toContain(
      "never-read-symlink",
    );
  });

  it("starts DiagnosticsModule without waiting on LocalServer and serializes outbox cleanup with prepare/stop", async () => {
    const root = tempDirectory();
    const userData = path.join(root, "userData");
    const home = path.join(root, "home");
    const outbox = path.join(userData, "diagnostics-outbox");
    const staleFile = path.join(outbox, "stale.zip");
    write(staleFile, "stale-outbox-bundle");

    let releaseLocalServer!: () => void;
    const localServerGate = new Promise<void>((resolve) => {
      releaseLocalServer = resolve;
    });
    const events: string[] = [];

    const diagnostics = new DiagnosticsModule({
      userData,
      logs: path.join(userData, "logs"),
      home,
      version: "0.16.27",
      output: () => path.join(root, "out"),
      outbox,
      openFolder: async () => "",
      showFile: vi.fn(),
    });
    const originalStop = diagnostics.stop.bind(diagnostics);
    diagnostics.stop = async () => {
      events.push("stop:Diagnostics");
      await originalStop();
    };

    const host = testHost(
      [
        {
          ...stubModule("LocalServer"),
          start: async () => {
            events.push("start:LocalServer");
            await localServerGate;
          },
          stop: async () => {
            events.push("stop:LocalServer");
          },
          status: () => ({
            phase: "idle",
            location: { path: home },
          }),
        } as never,
        Object.assign(stubModule("ComputerDaemon"), {
          state: () => "ready",
          connection: () => "online",
          running: () => 0,
          failure: () => undefined,
        }),
        Object.assign(stubModule("Status"), {
          current: () => ({ tone: "online", label: "Ready" }),
        }),
        diagnostics,
      ],
      {
        diagnosticsUploadUrl: "https://diag.example.com/upload",
      },
    );

    const starting = host.start();
    // Diagnostics becomes usable immediately while LocalServer is still blocked.
    await vi.waitFor(() =>
      expect(diagnostics.uploadUrl()).toBe("https://diag.example.com/upload"),
    );

    // Preparing a send waits for background outbox cleanup first so the stale
    // file is gone and the newly prepared bundle stays intact.
    await diagnostics.sender.start();
    expect(existsSync(staleFile)).toBe(false);
    const senderState = diagnostics.sender.state();
    expect(senderState.phase).toBe("confirm");
    expect(readdirSync(outbox).some((entry) => entry.endsWith(".zip"))).toBe(
      true,
    );
    await diagnostics.sender.cancel();

    releaseLocalServer();
    await starting;
    await host.stop("quit");

    // Reverse stop ordering keeps Diagnostics stopping before LocalServer.
    expect(events.indexOf("stop:Diagnostics")).toBeLessThan(
      events.indexOf("stop:LocalServer"),
    );
  });

  it("redacts extended auth headers, cookies, CLI secret flags, PEM keys, JWTs, token prefixes, and secret env vars", () => {
    // Construct secret-like fixtures dynamically to avoid static secret scanners.
    const googleSecret = ["GOC", "SPX-", "FakeOAuthSecretValue123456"].join("");
    const googleApi = [
      "AI",
      "za",
      "SyFakeApiKey123456789012345678901234567",
    ].join("");
    const awsTemp = ["AS", "IA", "IOSFODNN7EXAMPLE"].join("");
    const gitlabPat = ["gl", "pat-", "FakeGitLabToken123456"].join("");
    const npmTok = ["np", "m_", "FakeNpmToken12345678901234567890123456"].join(
      "",
    );
    const hfTok = ["h", "f_", "FakeHuggingFaceToken12345678901234"].join("");
    const pemHeader = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
    const pemFooter = ["-----END ", "RSA PRIVATE KEY-----"].join("");
    const jwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiJ1c2VyLTEifQ",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");

    const sample = [
      "Authorization: Token tok_custom_auth_9999",
      "Authorization: ApiKey key_custom_api_8888",
      "Proxy-Authorization: Basic dXNlcjpzZWNyZXRwYXNz",
      "Cookie: session=abc123; csrf=xyz789",
      "Set-Cookie: sid=secret-sid; HttpOnly; Secure",
      "cmd --api-key cli_secret_val_1 --token cli_secret_val_2 --password cli_secret_val_3",
      "passphrase=my-vault-passphrase signing_key=hmac_signing_secret_42",
      `tokens=${googleSecret} ${googleApi} ${awsTemp} ${gitlabPat} ${npmTok} ${hfTok}`,
      `jwt=${jwt}`,
      `${pemHeader}\nMIIBOgIBAAJBALeakedKeyMaterial\n${pemFooter}`,
    ].join("\n");

    const redacted = redactDiagnostics(sample);
    const envHome = tempDirectory();
    write(
      path.join(envHome, "instances", "desktop", "user.env"),
      "CUSTOM_API_KEY=custom_user_env_secret_value\nPUBLIC_FLAG=not-a-secret\n",
    );
    const extracted = savedSecretValues(envHome, "desktop");
    expect(extracted).toContain("custom_user_env_secret_value");
    expect(extracted).not.toContain("not-a-secret");
    for (const leaked of [
      "tok_custom_auth_9999",
      "key_custom_api_8888",
      "dXNlcjpzZWNyZXRwYXNz",
      "abc123",
      "xyz789",
      "secret-sid",
      "cli_secret_val_1",
      "cli_secret_val_2",
      "cli_secret_val_3",
      "my-vault-passphrase",
      "hmac_signing_secret_42",
      googleSecret,
      googleApi,
      awsTemp,
      gitlabPat,
      npmTok,
      hfTok,
      jwt,
      "MIIBOgIBAAJBALeakedKeyMaterial",
    ]) {
      expect(redacted).not.toContain(leaked);
    }

    for (const sensitiveName of [
      "cert.pfx",
      "keystore.jks",
      "vault.kdbx",
      "id_ed25519",
      ".netrc",
      ".npmrc",
      ".git-credentials",
    ]) {
      expect(excludedFromDiagnostics(sensitiveName)).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")(
    "never follows symlinked config, state, or instance directories during collectDiagnostics",
    async () => {
      const root = tempDirectory();
      const userData = path.join(root, "userData");
      const home = path.join(root, "home");
      const output = path.join(root, "out");
      const outside = path.join(root, "outside");
      mkdirSync(userData, { recursive: true });
      mkdirSync(path.join(home, "state"), { recursive: true });
      mkdirSync(path.join(home, "instances"), { recursive: true });
      mkdirSync(output, { recursive: true });
      mkdirSync(path.join(outside, "logs"), { recursive: true });

      const secretFile = path.join(outside, "secret.txt");
      write(secretFile, "DO_NOT_EXFILTRATE_SYMLINK_CONTENT");
      write(
        path.join(outside, "logs", "teamhub.log"),
        "DO_NOT_EXFILTRATE_INSTANCE_DIR_SYMLINK",
      );

      symlinkSync(secretFile, path.join(userData, "config.json"));
      symlinkSync(secretFile, path.join(userData, "local-server.json"));
      symlinkSync(secretFile, path.join(home, "state", "current.json"));
      symlinkSync(outside, path.join(home, "instances", "linked"));

      const { file } = await collectDiagnostics({
        userData,
        homes: [home],
        output,
        summary: {},
      });
      const entries = unzip(file);
      const allContent = [...entries.values()].join("\n");
      expect(allContent).not.toContain("DO_NOT_EXFILTRATE_SYMLINK_CONTENT");
      expect(allContent).not.toContain(
        "DO_NOT_EXFILTRATE_INSTANCE_DIR_SYMLINK",
      );
      expect(entries.has("desktop/config.json")).toBe(false);
      expect(entries.has("desktop/local-server.json")).toBe(false);
      expect(entries.has("linger-home/state/current.json")).toBe(false);
    },
  );

  it("redacts URL query/fragment secrets, token-only userinfo, Fal/Stripe/Slack/TeamHub tokens, custom headers, and avoids ReDoS", () => {
    const stripeRk = ["rk", "_live_", "SyntheticStripeRestricted99"].join("");
    const stripeWh = ["wh", "sec_", "SyntheticWebhookSecret99"].join("");
    const slackApp = ["xa", "pp-1-", "SyntheticSlackAppToken99"].join("");
    const falTok = ["fa", "l_", "SyntheticFalToken12345678"].join("");
    const thkTok = ["th", "k_", "SyntheticTeamHubToken1234"].join("");
    const pgpHead = ["-----BEGIN ", "PGP PRIVATE KEY BLOCK-----"].join("");
    const pgpFoot = ["-----END ", "PGP PRIVATE KEY BLOCK-----"].join("");

    const sample = [
      "Authorization: Key fal-key-id:fal-key-secret-value",
      "x-api-key: header_api_secret_111",
      "x-fal-key: header_fal_secret_222",
      "anthropic-api-key: header_ant_secret_333",
      "clone https://pat_userinfo_secret@github.com/org/repo.git",
      "GET https://api.example.com/v1/x?key=q_key_1&sig=q_sig_2&X-Amz-Signature=amz_sig_3#access_token=frag_tok_4",
      `keys: ${stripeRk} ${stripeWh} ${slackApp} ${falTok} ${thkTok}`,
      "cli --fal-key cli_fal_val_5",
      `${pgpHead}\nPGPBodySecretMaterial\n${pgpFoot}`,
    ].join("\n");

    const redacted = redactDiagnostics(sample);
    for (const secret of [
      "fal-key-secret-value",
      "header_api_secret_111",
      "header_fal_secret_222",
      "header_ant_secret_333",
      "pat_userinfo_secret",
      "q_key_1",
      "q_sig_2",
      "amz_sig_3",
      "frag_tok_4",
      stripeRk,
      stripeWh,
      slackApp,
      falTok,
      thkTok,
      "cli_fal_val_5",
      "PGPBodySecretMaterial",
    ]) {
      expect(redacted).not.toContain(secret);
    }

    // Adversarial ReDoS inputs must complete in linear time (< 100ms).
    const redosInputs = [
      `\n${" ".repeat(40_000)}not-a-cookie`,
      `${"a_".repeat(15_000)}not_secret=1`,
      `"${"a".repeat(40_000)}`,
      `${"-----BEGIN RSA PRIVATE KEY-----\n".repeat(100)}tail`,
    ];
    const startedAt = Date.now();
    for (const payload of redosInputs) {
      redactDiagnostics(payload);
    }
    expect(Date.now() - startedAt).toBeLessThan(200);
  });

  it.skipIf(process.platform === "win32")(
    "blocks intermediate symlinked directories in collectDiagnostics and rejects symlinked outbox",
    async () => {
      const root = tempDirectory();
      const userData = path.join(root, "userData");
      const home = path.join(root, "home");
      const output = path.join(root, "out");
      const outside = path.join(root, "outside");
      mkdirSync(userData, { recursive: true });
      mkdirSync(home, { recursive: true });
      mkdirSync(output, { recursive: true });
      mkdirSync(outside, { recursive: true });

      write(
        path.join(outside, "current.json"),
        JSON.stringify({
          appVersion: "9.9.9-LEAKED",
          releaseFile: "releases/9.9.9/release.json",
          updatedAt: "2026-12-01T00:00:00Z",
        }),
      );
      write(
        path.join(outside, "config.json"),
        JSON.stringify({ note: "LEAKED_COMPUTER_CONFIG" }),
      );

      // Intermediate directories are symlinks pointing outside root.
      symlinkSync(outside, path.join(home, "state"));
      symlinkSync(outside, path.join(userData, "computer"));

      const { file } = await collectDiagnostics({
        userData,
        homes: [home],
        output,
        summary: {},
      });
      const entries = unzip(file);
      const joined = [...entries.values()].join("\n");
      expect(joined).not.toContain("9.9.9-LEAKED");
      expect(joined).not.toContain("LEAKED_COMPUTER_CONFIG");
      expect(entries.has("linger-home/state/current.json")).toBe(false);
      expect(entries.has("desktop/computer/config.json")).toBe(false);

      // Symlinked outbox planted after startup cleanup is refused cleanly by DiagnosticsSender prepare.
      const symlinkOutbox = path.join(userData, "symlink-outbox");
      const diagnostics = new DiagnosticsModule({
        userData,
        logs: path.join(userData, "logs"),
        home,
        version: "0.16.27",
        output: () => output,
        outbox: symlinkOutbox,
        openFolder: async () => "",
        showFile: vi.fn(),
      });
      const host = testHost([diagnostics], {
        diagnosticsUploadUrl: "https://diag.example.com/upload",
      });
      await host.start();
      // Complete one prepare/cancel cycle so background startup cleanup has finished,
      // then replace the outbox path with a symlink pointing outside.
      await diagnostics.sender.start();
      await diagnostics.sender.cancel();
      rmSync(symlinkOutbox, { recursive: true, force: true });
      symlinkSync(outside, symlinkOutbox);
      await diagnostics.sender.start();
      expect(diagnostics.sender.state().phase).toBe("failed");
      expect(existsSync(path.join(outside, "current.json"))).toBe(true);
      await host.stop("quit");
    },
  );

  it("records installer stage and error codes in summary.json from LocalServer status", async () => {
    const root = tempDirectory();
    const userData = path.join(root, "userData");
    const home = path.join(root, "home");
    const output = path.join(root, "out");
    mkdirSync(userData, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(output, { recursive: true });

    const diagnostics = new DiagnosticsModule({
      userData,
      logs: path.join(userData, "logs"),
      home,
      outbox: path.join(userData, "outbox"),
      output: () => output,
      version: "0.2.2",
      openFolder: async () => "",
      showFile: () => {},
    });
    const host = testHost([
      {
        name: "LocalServer",
        dependsOn: [],
        start: async () => {},
        stop: async () => {},
        status: () => ({
          phase: "failed",
          step: "services",
          installerStage: "runtime",
          errorCode: "INSTALL_FAILED",
          errorCauseCode: "RUNTIME_ACTION_FAILED",
          message: "Command produced no output for 240 s",
          location: { path: home, custom: false },
        }),
      } as never,
      diagnostics,
    ]);
    await host.start();
    try {
      const file = await diagnostics.save();
      const entries = unzip(file);
      const summary = JSON.parse(entries.get("summary.json")!) as {
        localServer?: Record<string, unknown>;
      };
      expect(summary.localServer).toEqual({
        phase: "failed",
        step: "services",
        stage: "runtime",
        errorCode: "INSTALL_FAILED",
        errorCauseCode: "RUNTIME_ACTION_FAILED",
        message: "Command produced no output for 240 s",
      });
    } finally {
      await host.stop("quit");
    }
  });

  it("bundles <home>/installer/region.json without proxy URLs or credentials", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const output = path.join(root, "out");
    mkdirSync(output);

    vi.stubEnv("SIMPLEX_REGION", "");
    vi.stubEnv("HTTPS_PROXY", "http://alice:proxy-secret-token@127.0.0.1:7890");
    try {
      const fetcher = (async (input: string | URL | Request) => {
        const host = new URL(requestUrlText(input)).host;
        return new Response(
          new Uint8Array(host === "cdn.npmmirror.com" ? 16 : 4096),
        );
      }) as typeof fetch;
      expect(await resolveRegion(home, { fetcher })).toBe("global");
    } finally {
      vi.unstubAllEnvs();
    }

    const { file } = await collectDiagnostics({
      userData: path.join(root, "userData"),
      homes: [home],
      output,
      summary: {},
    });
    const entries = unzip(file);
    const bundled = entries.get("linger-home/installer/region.json");
    expect(bundled).toBeDefined();
    expect(bundled).not.toContain("proxy-secret-token");
    expect(bundled).not.toContain("127.0.0.1");
    expect(bundled).not.toContain("proxied");
    const parsed = JSON.parse(bundled!) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      schema: REGION_SCHEMA,
      region: "global",
      method: "probe",
    });
    expect(Object.keys(parsed).sort()).toEqual([
      "method",
      "region",
      "resolved_at",
      "schema",
    ]);
  });

  it("collects bounded redacted daemon job streams, localmodels domain jobs, runtime state, and kit records", async () => {
    const root = tempDirectory();
    const userHome = path.join(root, "people", "alex");
    const userData = path.join(root, "userData");
    const home = path.join(userHome, ".linger");
    const output = path.join(root, "out");
    mkdirSync(output);

    const speechSecret = "speech-loopback-secret-9988";
    write(
      path.join(home, "runtime", "localmodels", "state", "speech", "api-key"),
      `${speechSecret}\n`,
    );

    // Oversized daemon job JSONL stream (> 256 KiB) with secret + home path.
    const bigPrefix = `${"x".repeat(MAX_LOCALMODELS_BYTES + 4096)}\n`;
    write(
      path.join(
        userData,
        "computer",
        "state",
        "local-models",
        "jobs",
        "active-download.jsonl",
      ),
      `${bigPrefix}{"phase":"download","done":28991029248,"bytes_per_second":0,"token":"tok-secret-1","home":"${home}","echo":"${speechSecret}"}\n`,
    );

    // Domain job JSON and optional .log files across library, speech, tts.
    for (const domain of ["library", "speech", "tts"]) {
      write(
        path.join(
          home,
          "runtime",
          "localmodels",
          "state",
          domain,
          "jobs",
          `${domain}-job.json`,
        ),
        JSON.stringify({ domain, state: "downloading", bytes_per_second: 0 }),
      );
      write(
        path.join(
          home,
          "runtime",
          "localmodels",
          "state",
          domain,
          "jobs",
          `${domain}-job.log`,
        ),
        `${domain} stall trace at ${home}\n`,
      );
    }

    // State region.json and runtime-index.json.
    write(
      path.join(home, "runtime", "localmodels", "state", "region.json"),
      JSON.stringify({ region: "cn", method: "probe" }),
    );
    write(
      path.join(home, "runtime", "localmodels", "state", "runtime-index.json"),
      JSON.stringify({ schema: "localmodels.runtime-index/v1", models: {} }),
    );

    // Kit records under <linger-home>/tools/localmodels/{active,bundled,rejected}.json.
    write(
      path.join(home, "tools", "localmodels", "active.json"),
      JSON.stringify({
        schema: "linger.localmodels-active/v1",
        kitDir: path.join(home, "tools", "localmodels", "a".repeat(64)),
      }),
    );
    write(
      path.join(home, "tools", "localmodels", "bundled.json"),
      JSON.stringify({
        schema: "linger.localmodels-bundled/v1",
        version: "0.2.0",
        kitDir: path.join(home, "tools", "localmodels", "b".repeat(64)),
      }),
    );
    write(
      path.join(home, "tools", "localmodels", "rejected.json"),
      JSON.stringify({ schema: "linger.localmodels-rejected/v1", entries: [] }),
    );

    // Symlink in jobs directory must be skipped.
    const outsideSecret = path.join(root, "outside.json");
    write(outsideSecret, '{"outside":"should-not-bundle"}');
    symlinkSync(
      outsideSecret,
      path.join(
        home,
        "runtime",
        "localmodels",
        "state",
        "library",
        "jobs",
        "linked.json",
      ),
    );

    const { file } = await collectDiagnostics({
      userData,
      homes: [home],
      output,
      summary: { version: "0.2.5" },
      userHome,
    });
    const entries = unzip(file);

    const stream = entries.get(
      "desktop/computer/state/local-models/jobs/active-download.jsonl",
    );
    expect(stream).toBeDefined();
    expect(stream).toContain("[first ");
    expect(stream).toContain('"bytes_per_second":0');
    expect(stream).not.toContain("tok-secret-1");
    expect(stream).not.toContain(speechSecret);
    expect(stream).not.toContain(userHome);

    for (const expected of [
      "linger-home/runtime/localmodels/state/library/jobs/library-job.json",
      "linger-home/runtime/localmodels/state/library/jobs/library-job.log",
      "linger-home/runtime/localmodels/state/speech/jobs/speech-job.json",
      "linger-home/runtime/localmodels/state/speech/jobs/speech-job.log",
      "linger-home/runtime/localmodels/state/tts/jobs/tts-job.json",
      "linger-home/runtime/localmodels/state/tts/jobs/tts-job.log",
      "linger-home/runtime/localmodels/state/region.json",
      "linger-home/runtime/localmodels/state/runtime-index.json",
      "linger-home/tools/localmodels/active.json",
      "linger-home/tools/localmodels/bundled.json",
      "linger-home/tools/localmodels/rejected.json",
    ]) {
      expect(entries.has(expected), `missing ${expected}`).toBe(true);
    }
    expect(
      entries.has(
        "linger-home/runtime/localmodels/state/library/jobs/linked.json",
      ),
    ).toBe(false);
    expect(
      entries.has("linger-home/runtime/localmodels/state/speech/api-key"),
    ).toBe(false);
    expect(
      entries.get("linger-home/tools/localmodels/bundled.json"),
    ).not.toContain(userHome);
  });

  it("rejects symlinked parent directories for daemon jobs, localmodels jobs, and tools/localmodels", async () => {
    const root = tempDirectory();
    const userData = path.join(root, "userData");
    const home = path.join(root, ".linger");
    const output = path.join(root, "out");
    const outsideDaemonJobs = path.join(root, "outside-daemon-jobs");
    const outsideLibraryJobs = path.join(root, "outside-library-jobs");
    const outsideSpeechState = path.join(root, "outside-speech-state");
    const outsideTools = path.join(root, "outside-tools");

    write(
      path.join(outsideDaemonJobs, "escape.jsonl"),
      '{"secret":"outside-daemon-stream"}\n',
    );
    write(
      path.join(outsideLibraryJobs, "escape-lib.json"),
      '{"secret":"outside-library-job"}\n',
    );
    write(
      path.join(outsideLibraryJobs, "escape-lib.log"),
      "outside-library-log-line\n",
    );
    write(
      path.join(outsideSpeechState, "jobs", "escape-speech.json"),
      '{"secret":"outside-speech-job"}\n',
    );
    write(
      path.join(outsideTools, "active.json"),
      '{"secret":"outside-active-kit"}\n',
    );
    write(
      path.join(outsideTools, "bundled.json"),
      '{"secret":"outside-bundled-kit"}\n',
    );
    write(
      path.join(outsideTools, "rejected.json"),
      '{"secret":"outside-rejected-kit"}\n',
    );

    mkdirSync(path.join(userData, "computer", "state", "local-models"), {
      recursive: true,
    });
    mkdirSync(path.join(home, "runtime", "localmodels", "state", "library"), {
      recursive: true,
    });
    mkdirSync(path.join(home, "tools"), { recursive: true });
    mkdirSync(output, { recursive: true });

    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(
      outsideDaemonJobs,
      path.join(userData, "computer", "state", "local-models", "jobs"),
      dirLinkType,
    );
    symlinkSync(
      outsideLibraryJobs,
      path.join(home, "runtime", "localmodels", "state", "library", "jobs"),
      dirLinkType,
    );
    symlinkSync(
      outsideSpeechState,
      path.join(home, "runtime", "localmodels", "state", "speech"),
      dirLinkType,
    );
    symlinkSync(
      outsideTools,
      path.join(home, "tools", "localmodels"),
      dirLinkType,
    );

    const { file } = await collectDiagnostics({
      userData,
      homes: [home],
      output,
      summary: { version: "0.2.5" },
      userHome: root,
    });
    const entries = unzip(file);

    for (const forbidden of [
      "desktop/computer/state/local-models/jobs/escape.jsonl",
      "linger-home/runtime/localmodels/state/library/jobs/escape-lib.json",
      "linger-home/runtime/localmodels/state/library/jobs/escape-lib.log",
      "linger-home/runtime/localmodels/state/speech/jobs/escape-speech.json",
      "linger-home/tools/localmodels/active.json",
      "linger-home/tools/localmodels/bundled.json",
      "linger-home/tools/localmodels/rejected.json",
    ]) {
      expect(entries.has(forbidden), `unexpected entry ${forbidden}`).toBe(
        false,
      );
    }
    const allContent = [...entries.values()].join("\n");
    for (const leaked of [
      "outside-daemon-stream",
      "outside-library-job",
      "outside-library-log-line",
      "outside-speech-job",
      "outside-active-kit",
      "outside-bundled-kit",
      "outside-rejected-kit",
    ]) {
      expect(allContent).not.toContain(leaked);
    }
  });
});

describe("readRecentRedactedLogs", () => {
  it("reads the newest regular log files, skips symlinks, redacts secrets and home paths, and respects maxBytes", async () => {
    const root = tempDirectory();
    const userHome = path.join(root, "people", "alice");
    const home = path.join(userHome, ".linger");
    const logsDir = path.join(root, "userData", "logs");
    mkdirSync(logsDir, { recursive: true });

    // Saved provider key that must never leak into copied logs.
    write(
      path.join(home, "instances", "desktop", "user.env"),
      "SONIOX_API_KEY=soniox-secret-copy-99\n",
    );

    const oldLog = path.join(logsDir, "old.log");
    const olderLog = path.join(logsDir, "older.log");
    const midLog = path.join(logsDir, "mid.log");
    const newestLog = path.join(logsDir, "main.log");
    write(oldLog, "very old entry\n");
    write(olderLog, "older entry\n");
    write(midLog, `connected home=${userHome}/work token=secret-abc\n`);
    write(
      newestLog,
      "authorization: Bearer jwt-top-secret soniox-secret-copy-99\nhealthy line\n",
    );
    write(path.join(logsDir, "ignore.txt"), "non-log file\n");

    const now = Date.now() / 1000;
    utimesSync(oldLog, now - 400, now - 400);
    utimesSync(olderLog, now - 300, now - 300);
    utimesSync(midLog, now - 200, now - 200);
    utimesSync(newestLog, now - 100, now - 100);

    // Symlink must be ignored so local file disclosure is impossible.
    const outsideFile = path.join(root, "outside.secret");
    write(outsideFile, "OUTSIDE_SECRET_DO_NOT_READ\n");
    if (process.platform !== "win32") {
      symlinkSync(outsideFile, path.join(logsDir, "linked.log"));
    }

    const result = await readRecentRedactedLogs({
      logsDir,
      homes: [home],
      userHome,
      maxBytes: 24_000,
    });
    expect(result).not.toBeNull();
    expect(result).toContain("=== main.log ===");
    expect(result).toContain("=== mid.log ===");
    expect(result).toContain("healthy line");
    // Only the 3 newest logs are included; oldest is dropped.
    expect(result).not.toContain("very old entry");
    expect(result).not.toContain("non-log file");
    expect(result).not.toContain("OUTSIDE_SECRET_DO_NOT_READ");
    expect(result).not.toContain("jwt-top-secret");
    expect(result).not.toContain("soniox-secret-copy-99");
    expect(result).not.toContain(userHome);
    expect(result).toContain("~/work");

    // Tight byte cap truncates cleanly without exceeding budget significantly.
    const small = await readRecentRedactedLogs({
      logsDir,
      homes: [home],
      userHome,
      maxBytes: 100,
    });
    expect(small).not.toBeNull();
    expect(Buffer.byteLength(small!, "utf8")).toBeLessThanOrEqual(200);
  });

  it("returns null when the logs directory is missing or has no log files", async () => {
    const root = tempDirectory();
    expect(
      await readRecentRedactedLogs({
        logsDir: path.join(root, "missing"),
        homes: [],
      }),
    ).toBeNull();

    const emptyLogs = path.join(root, "empty");
    mkdirSync(emptyLogs, { recursive: true });
    expect(
      await readRecentRedactedLogs({ logsDir: emptyLogs, homes: [] }),
    ).toBeNull();
  });
});
