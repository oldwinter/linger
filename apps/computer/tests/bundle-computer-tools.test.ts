import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";

// @ts-expect-error bundle-computer-tools.mjs has no sibling .d.mts declaration file.
import * as bundleComputerToolsModule from "../scripts/bundle-computer-tools.mjs";

interface BundleComputerToolsExports {
  COMPUTER_TOOL_VERSIONS: Readonly<{
    playwright: string;
    pi: string;
    cua: string;
    quickjs: string;
  }>;
  stageComputerTools(
    bundle: string,
    options?: {
      target?: string;
      cacheDirectory?: string;
      profile?: "slim" | "offline-full";
      computerUseOutput?: string;
      includeCua?: boolean;
    },
  ): Promise<{
    profile: string;
    packages: Array<{ name: string; version: string; path: string }>;
  }>;
  validatedComputerToolAssets(
    bundle: string,
    target: string,
  ): Promise<string[]>;
}

const {
  COMPUTER_TOOL_VERSIONS,
  stageComputerTools,
  validatedComputerToolAssets,
} = bundleComputerToolsModule as unknown as BundleComputerToolsExports;

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

function isolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_PATH;
  return env;
}

it("prunes playwright test runner and vite UI assets while keeping @playwright/mcp runnable in isolation", async () => {
  const workDir = await realpath(
    await mkdtemp(path.join(tmpdir(), "linger-bundle-computer-tools-")),
  );
  // Keep staged tools outside the repository so Node cannot fall back to workspace node_modules.
  expect(path.relative(REPO_ROOT, workDir).startsWith("..")).toBe(true);

  try {
    const manifest = await stageComputerTools(workDir, { target: "linux-x64" });
    await validatedComputerToolAssets(workDir, "linux-x64");

    const toolsRoot = path.join(workDir, "cli/computer-tools");
    const nodeModules = path.join(toolsRoot, "node_modules");

    expect(manifest.packages.some((pkg) => pkg.name === "playwright")).toBe(
      false,
    );
    expect(
      manifest.packages.some((pkg) => pkg.name === "playwright-core"),
    ).toBe(true);
    expect(existsSync(path.join(nodeModules, "playwright"))).toBe(false);
    expect(existsSync(path.join(nodeModules, "playwright-core/lib/vite"))).toBe(
      false,
    );
    expect(
      existsSync(path.join(nodeModules, "playwright-core/lib/coreBundle.js")),
    ).toBe(true);
    expect(existsSync(path.join(nodeModules, "@playwright/mcp/cli.js"))).toBe(
      true,
    );

    const cliPath = path.join(nodeModules, "@playwright/mcp/cli.js");
    const indexPath = path.join(nodeModules, "@playwright/mcp/index.js");

    // 1. CLI --version works in isolation without `playwright` or `lib/vite`.
    const versionOut = await execFileAsync(
      process.execPath,
      [cliPath, "--version"],
      {
        cwd: workDir,
        env: isolatedEnv(),
        timeout: 15_000,
      },
    );
    expect(versionOut.stdout).toContain(COMPUTER_TOOL_VERSIONS.playwright);

    // 2. Programmatic require("@playwright/mcp") exports createConnection cleanly.
    const importOut = await execFileAsync(
      process.execPath,
      [
        "-e",
        `const mod = require(${JSON.stringify(indexPath)});
         if (typeof mod.createConnection !== "function") process.exit(1);
         console.log("ok");`,
      ],
      {
        cwd: workDir,
        env: isolatedEnv(),
        timeout: 15_000,
      },
    );
    expect(importOut.stdout.trim()).toBe("ok");

    // 3. Stdio MCP server responds to JSON-RPC initialize without loading pruned assets.
    const initResponse = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath], {
        cwd: workDir,
        env: isolatedEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill("SIGKILL");
          reject(
            new Error(
              `Timed out waiting for MCP initialize response. stderr: ${stderr}`,
            ),
          );
        }
      }, 15_000);

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const newline = stdout.indexOf("\n");
        if (newline >= 0 && !settled) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGTERM");
          resolve(stdout.slice(0, newline));
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
      child.once("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new Error(
              `Playwright MCP exited before responding (code=${code}). stderr: ${stderr}`,
            ),
          );
        }
      });
      const request = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "linger-test", version: "1.0.0" },
        },
      });
      child.stdin.write(`${request}\n`);
    });

    const parsed = JSON.parse(initResponse) as {
      id?: number;
      result?: { serverInfo?: { name?: string } };
    };
    expect(parsed.id).toBe(1);
    expect(parsed.result?.serverInfo?.name).toBeTruthy();
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}, 30_000);

it("stages jiti in slim computer-tools core so bundled Pi loads TypeScript and MCP extensions without computer-use pack", async () => {
  const workDir = await realpath(
    await mkdtemp(path.join(tmpdir(), "linger-slim-pi-tools-")),
  );
  // Keep staged tools outside the repository so Node cannot fall back to workspace node_modules.
  expect(path.relative(REPO_ROOT, workDir).startsWith("..")).toBe(true);
  const cuaOut = path.join(workDir, "computer-use-pack");

  const runPiRpc = (
    cliPath: string,
    args: string[],
    stdinText: string,
    env: NodeJS.ProcessEnv,
  ) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, ...args], {
          cwd: workDir,
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`Timed out waiting for Pi CLI: ${stderr}`));
        }, 20_000);
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
        child.stdin.end(stdinText);
      },
    );

  try {
    const stageTarget =
      process.platform === "win32" ? "win32-x64" : "linux-x64";
    const manifest = await stageComputerTools(workDir, {
      target: stageTarget,
      profile: "slim",
      computerUseOutput: cuaOut,
      includeCua: false,
    });
    expect(manifest.profile).toBe("slim");
    expect(manifest.packages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "@earendil-works/pi-coding-agent",
          version: COMPUTER_TOOL_VERSIONS.pi,
        }),
        expect.objectContaining({
          name: "jiti",
          path: "node_modules/jiti",
        }),
      ]),
    );

    const validated = await validatedComputerToolAssets(workDir, stageTarget);
    expect(validated).toContain(
      "cli/computer-tools/node_modules/jiti/package.json",
    );

    const toolsDir = path.join(workDir, "cli", "computer-tools");
    expect(
      existsSync(path.join(toolsDir, "node_modules", "jiti", "package.json")),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          toolsDir,
          "node_modules",
          "@silvia-odwyer",
          "photon-node",
          "package.json",
        ),
      ),
    ).toBe(false);
    expect(
      existsSync(
        path.join(toolsDir, "node_modules", "@playwright", "mcp", "cli.js"),
      ),
    ).toBe(false);
    expect(
      existsSync(path.join(cuaOut, "node_modules", "jiti", "package.json")),
    ).toBe(false);
    expect(
      existsSync(
        path.join(
          cuaOut,
          "node_modules",
          "@silvia-odwyer",
          "photon-node",
          "package.json",
        ),
      ),
    ).toBe(true);

    const piCliPath = path.join(
      toolsDir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    const piProfileDir = path.join(workDir, "pi-profile");
    await mkdir(piProfileDir, { recursive: true });
    const cleanEnv: NodeJS.ProcessEnv = {
      ...isolatedEnv(),
      PI_CODING_AGENT_DIR: piProfileDir,
    };
    delete cleanEnv.NODE_OPTIONS;

    // 1. Matches localmodels `pi_loads_extensions` TypeScript probe so bundled
    // slim Pi is reused instead of re-downloaded on Windows/macOS/Linux.
    const tsProbePath = path.join(workDir, "probe.ts");
    await writeFile(
      tsProbePath,
      [
        "export default function (pi: { on: (event: string, cb: () => void) => void }) {",
        '  console.error("localmodels-pi-extension-probe");',
        '  pi.on("session_start", () => {});',
        "}",
      ].join("\n"),
      "utf8",
    );
    const probeResult = await runPiRpc(
      piCliPath,
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--extension",
        tsProbePath,
      ],
      '{"id":"get_state","type":"get_state"}\n',
      cleanEnv,
    );
    expect(probeResult.code).toBe(0);
    expect(probeResult.stderr).toContain("localmodels-pi-extension-probe");

    // 2. Matches windows-smoke `probePi` handshake against staged pi-mcp.mjs.
    const mcpConfigPath = path.join(workDir, "managed-mcp.json");
    await writeFile(mcpConfigPath, '{"mcpServers":{}}', { mode: 0o600 });
    const mcpResult = await runPiRpc(
      piCliPath,
      [
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-approve",
        "--system-prompt",
        "",
        "--extension",
        path.join(toolsDir, "extensions", "pi-mcp.mjs"),
        "--tools",
        "read,bash,edit,write,grep,find,ls,mcp__*",
      ],
      '{"id":"get_state","type":"get_state"}\n{"id":"get_commands","type":"get_commands"}\n',
      {
        ...cleanEnv,
        LINGER_PI_MANAGED_MCP_CONFIG: mcpConfigPath,
      },
    );
    expect(mcpResult.code).toBe(0);
    const responses = mcpResult.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            id?: string;
            success?: boolean;
            data?: {
              commands?: Array<{ name?: string; source?: string }>;
            };
          },
      );
    const commandsReply = responses.find(
      (entry) => entry.type === "response" && entry.id === "get_commands",
    );
    expect(commandsReply?.success).toBe(true);
    expect(commandsReply?.data?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "mcp", source: "extension" }),
      ]),
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}, 60_000);
