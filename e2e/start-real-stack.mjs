import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const stateFilePath = path.join(
  repositoryRoot,
  ".e2e",
  "logs",
  "real-stack.json",
);

function parseArgs(argv) {
  let webPort;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--port") {
      webPort = Number(argv[++index]);
    } else if (arg.startsWith("--port=")) {
      webPort = Number(arg.slice("--port=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Number.isSafeInteger(webPort) || webPort < 1 || webPort > 65_535) {
    throw new Error(`--port must be an integer in 1..65535, got ${webPort}`);
  }
  return { webPort };
}

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() =>
          reject(new Error("Could not allocate loopback port")),
        );
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function runChecked(command, args, env) {
  const child = spawn(command, args, {
    cwd: repositoryRoot,
    env,
    stdio: "inherit",
  });
  const [code, signal] = await once(child, "exit");
  if (code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (code=${String(code)}, signal=${String(signal)})`,
    );
  }
}

async function waitForHttp(url, timeoutMs, shouldAbort) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (shouldAbort()) {
      throw new Error(`Process exited before ${url} became ready`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`${url} returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${url}`, { cause: lastError });
}

async function postControl(controlUrl, endpoint) {
  const response = await fetch(`${controlUrl}${endpoint}`, { method: "POST" });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `POST ${endpoint} returned ${response.status}: ${body.slice(0, 1_024)}`,
    );
  }
  return response.json();
}

async function stopChild(child, timeoutMs, web = false) {
  if (!child) return;
  let timer;
  if (child.exitCode === null && child.signalCode === null) {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    try {
      await exit;
    } finally {
      clearTimeout(timer);
    }
  }
  if (child.exitCode !== 0 && !(web && child.signalCode === "SIGTERM"))
    throw new Error(
      "Real E2E child shutdown failed: " + (child.signalCode ?? child.exitCode),
    );
}

async function main() {
  const { webPort } = parseArgs(process.argv.slice(2));
  const [teamHubPort, runtimePort, controlPort, postgresPort] =
    await Promise.all([
      allocatePort(),
      allocatePort(),
      allocatePort(),
      allocatePort(),
    ]);

  const webUrl = `http://127.0.0.1:${webPort}`;
  const controlUrl = `http://127.0.0.1:${controlPort}`;
  const teamHubUrl = `http://127.0.0.1:${teamHubPort}`;

  let backend;
  let webServer;
  let shuttingDown = false;

  const shutdown = async (exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const results = await Promise.allSettled([
      stopChild(webServer, 10_000, true),
      stopChild(backend, 25_000),
      rm(stateFilePath, { force: true }),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        process.stderr.write(String(result.reason) + "\n");
        exitCode = 1;
      }
    }
    if (!exitCode && webServer && backend && process.env.E2E_REAL_CLEANUP_FILE)
      await writeFile(process.env.E2E_REAL_CLEANUP_FILE, "complete", {
        flag: "wx",
      });
    process.exit(exitCode);
  };

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      void shutdown(0);
    });
  }

  try {
    if (process.env.E2E_REAL_SKIP_WEB_BUILD !== "1") {
      await runChecked(
        "pnpm",
        ["--filter", "@linger/web", "run", "build:assets"],
        process.env,
      );
    }

    backend = spawn(
      process.execPath,
      [
        "e2e/managed-backend.mjs",
        "scripts/verification/with-test-database.sh",
        process.execPath,
        "--import",
        "tsx",
        "apps/node-services/tests/document/realtime-e2e-harness.ts",
      ],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          E2E_REAL_CLEANUP_FILE: "",
          TEAMHUB_MOBILE_RELAY_URL: "off",
          TEAMHUB_MOBILE_LAN_ADDRESS: "",
          TEAMHUB_NODE_SERVICES_URL: "http://127.0.0.1:9",
          WEB_PUBLIC_ORIGIN: webUrl,
          TEAMHUB_TEST_POSTGRES_PORT: String(postgresPort),
          ROOM_DOCUMENT_E2E_CONTROL_PORT: String(controlPort),
          ROOM_DOCUMENT_E2E_TEAMHUB_PORT: String(teamHubPort),
          ROOM_DOCUMENT_E2E_RUNTIME_PORT: String(runtimePort),
          ROOM_DOCUMENT_E2E_TEAMHUB_STARTUP_TIMEOUT_MS: "120000",
        },
        stdio: "inherit",
      },
    );

    let backendExited = false;
    backend.once("exit", (code, signal) => {
      backendExited = true;
      if (!shuttingDown) {
        process.stderr.write(
          `Real E2E backend exited unexpectedly (code=${String(code)}, signal=${String(signal)})\n`,
        );
        void shutdown(1);
      }
    });

    await waitForHttp(`${controlUrl}/healthz`, 180_000, () => backendExited);
    const fixture = await postControl(controlUrl, "/__e2e/reset");
    await postControl(controlUrl, "/__e2e/computer/online");

    await mkdir(path.dirname(stateFilePath), { recursive: true });
    await writeFile(
      stateFilePath,
      JSON.stringify(
        {
          controlUrl,
          fixture,
          runtimePort,
          teamHubPort,
          teamHubUrl,
          webPort,
          webUrl,
        },
        null,
        2,
      ),
      "utf8",
    );

    webServer = spawn("node", ["apps/web/static-host.mjs"], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(webPort),
        TEAMHUB_BASE_URL: teamHubUrl,
        TEAMHUB_DOCUMENT_RUNTIME_URL: `http://127.0.0.1:${runtimePort}`,
      },
      stdio: "inherit",
    });

    let webExited = false;
    webServer.once("exit", (code, signal) => {
      webExited = true;
      if (!shuttingDown) {
        process.stderr.write(
          `Real E2E web server exited unexpectedly (code=${String(code)}, signal=${String(signal)})\n`,
        );
        void shutdown(1);
      }
    });

    await waitForHttp(`${webUrl}/healthz`, 60_000, () => webExited);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    await shutdown(1);
  }
}

await main();
