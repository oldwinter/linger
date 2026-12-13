import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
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
    options?: { target?: string; cacheDirectory?: string },
  ): Promise<{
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
