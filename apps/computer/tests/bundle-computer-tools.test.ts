import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

// @ts-expect-error bundle-computer-tools.mjs has no sibling .d.mts declaration file.
import * as bundleComputerToolsModule from "../scripts/bundle-computer-tools.mjs";

interface BundleComputerToolsExports {
  COMPUTER_TOOL_VERSIONS: Readonly<{
    playwright: string;
    pi: string;
    cua: string;
    quickjs: string;
  }>;
  posixPiLauncherScript: string;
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
  posixPiLauncherScript,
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
    const validated = await validatedComputerToolAssets(workDir, "linux-x64");
    expect(validated).toContain(
      "cli/computer-tools/extensions/pi-compaction-fallback.mjs",
    );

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
      "cli/computer-tools/extensions/pi-compaction-fallback.mjs",
    );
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

    if (process.platform !== "win32") {
      // Simulate Desktop v0.6+ content-addressed staging where computer-tools
      // lives at <home>/store/runtime/computer-tools/<hash>/ with no adjacent
      // runtime/bin/node.
      const stagedHome = path.join(workDir, "staged home");
      const stagedToolsDir = path.join(
        stagedHome,
        "store",
        "runtime",
        "computer-tools",
        "07079fc75330e8d9",
      );
      await mkdir(path.dirname(stagedToolsDir), { recursive: true });
      await rename(toolsDir, stagedToolsDir);
      const stagedPi = path.join(stagedToolsDir, "bin", "pi");

      // 3a. Starts via LINGER_TOOLS_NODE_PATH with no staged node directories.
      const viaEnv = await execFileAsync(stagedPi, ["--version"], {
        cwd: workDir,
        env: {
          ...cleanEnv,
          LINGER_TOOLS_NODE_PATH: process.execPath,
        },
        timeout: 20_000,
      });
      expect(viaEnv.stdout).toContain(COMPUTER_TOOL_VERSIONS.pi);

      // 3b. Falls back to <home>/store/runtime/node/<hash>/node when
      // LINGER_TOOLS_NODE_PATH is unset, skipping .staging- directories.
      const envWithoutToolsNode: NodeJS.ProcessEnv = { ...cleanEnv };
      delete envWithoutToolsNode.LINGER_TOOLS_NODE_PATH;
      const stagingNodeDir = path.join(
        stagedHome,
        "store",
        "runtime",
        "node",
        "0000000000000000.staging-999-abcd1234",
      );
      await mkdir(stagingNodeDir, { recursive: true });
      await writeFile(
        path.join(stagingNodeDir, "node"),
        "#!/bin/sh\necho staging-should-not-run >&2\nexit 99\n",
        { mode: 0o755 },
      );
      const stagedNodeDir = path.join(
        stagedHome,
        "store",
        "runtime",
        "node",
        "abcdef0123456789",
      );
      await mkdir(stagedNodeDir, { recursive: true });
      await symlink(process.execPath, path.join(stagedNodeDir, "node"));
      const viaStoreNode = await execFileAsync(stagedPi, ["--version"], {
        cwd: workDir,
        env: envWithoutToolsNode,
        timeout: 20_000,
      });
      expect(viaStoreNode.stdout).toContain(COMPUTER_TOOL_VERSIONS.pi);

      // 3c. Falls back to <home>/desktop/node/<ver>/bin/node even when invoked
      // through the stable <home>/runtime/bundled-pi/bin/pi symlink.
      const desktopNodeBin = path.join(
        stagedHome,
        "desktop",
        "node",
        "v22.22.2",
        "bin",
      );
      await mkdir(desktopNodeBin, { recursive: true });
      await symlink(process.execPath, path.join(desktopNodeBin, "node"));
      const stableLink = path.join(
        stagedHome,
        "runtime",
        "bundled-pi",
        "bin",
        "pi",
      );
      await mkdir(path.dirname(stableLink), { recursive: true });
      await symlink(stagedPi, stableLink);
      const viaDesktopNodeLink = await execFileAsync(
        stableLink,
        ["--version"],
        {
          cwd: workDir,
          env: envWithoutToolsNode,
          timeout: 20_000,
        },
      );
      expect(viaDesktopNodeLink.stdout).toContain(COMPUTER_TOOL_VERSIONS.pi);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}, 60_000);

describe.skipIf(process.platform === "win32")("posixPiLauncherScript", () => {
  const runLauncher = (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    shellOverride?: string,
  ) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const executable = shellOverride ?? command;
        const spawnArgs = shellOverride ? [command, ...args] : [...args];
        const child = spawn(executable, spawnArgs, {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (code) => {
          resolve({ code, stdout, stderr });
        });
      },
    );

  const writeFakeNode = async (
    filePath: string,
    label: string,
    mode = 0o755,
  ): Promise<void> => {
    await mkdir(path.dirname(filePath), { recursive: true });
    const script = [
      "#!/bin/sh",
      'entry="$1"',
      "shift",
      `printf 'label=%s|entry=%s|argc=%d|args=%s\\n' ${JSON.stringify(label)} "$entry" "$#" "$*"`,
      "",
    ].join("\n");
    await writeFile(filePath, script, { mode });
    await chmod(filePath, mode);
  };

  const writeStagedPiFixture = async (
    toolsDir: string,
    { includeCli = true }: { includeCli?: boolean } = {},
  ) => {
    const piPath = path.join(toolsDir, "bin", "pi");
    const entryPath = path.join(
      toolsDir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    await mkdir(path.dirname(piPath), { recursive: true });
    await writeFile(piPath, posixPiLauncherScript, { mode: 0o755 });
    await chmod(piPath, 0o755);
    if (includeCli) {
      await mkdir(path.dirname(entryPath), { recursive: true });
      await writeFile(entryPath, "// fixture pi cli\n", { mode: 0o644 });
    }
    return { piPath, entryPath };
  };

  const baseEnv = (): NodeJS.ProcessEnv => ({
    PATH: "/usr/bin:/bin",
    HOME: tmpdir(),
  });

  it("resolves LINGER_TOOLS_NODE_PATH with trimming and safe set -u fallback for invalid values", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "linger-posix-pi-env-")),
    );
    try {
      const home = path.join(root, "linger home");
      const toolsDir = path.join(
        home,
        "store",
        "runtime",
        "computer-tools",
        "07079fc75330e8d9",
      );
      const { piPath, entryPath } = await writeStagedPiFixture(toolsDir);
      const envNode = path.join(root, "isolated dir", "node");
      const fallbackNode = path.join(
        home,
        "store",
        "runtime",
        "node",
        "abcdef0123456789",
        "node",
      );
      const nonExecNode = path.join(root, "non-exec-node");
      const dirAsNode = path.join(root, "node-dir");

      await writeFakeNode(envNode, "env-node");
      await writeFakeNode(fallbackNode, "store-fallback");
      await writeFakeNode(nonExecNode, "non-exec", 0o644);
      await mkdir(dirAsNode, { recursive: true });

      const shells: Array<string | undefined> = [undefined];
      if (existsSync("/bin/dash")) shells.push("/bin/dash");

      for (const shell of shells) {
        // Valid absolute LINGER_TOOLS_NODE_PATH (with surrounding whitespace
        // and internal spaces) takes precedence over staged-home fallbacks.
        const envRes = await runLauncher(
          piPath,
          ["--version", "hello world"],
          {
            ...baseEnv(),
            LINGER_TOOLS_NODE_PATH: `  \t${envNode}\t  `,
          },
          shell,
        );
        expect(envRes.code).toBe(0);
        expect(envRes.stdout.trim()).toBe(
          `label=env-node|entry=${entryPath}|argc=2|args=--version hello world`,
        );

        // Zero arguments under `set -eu` must not fail with unbound `$@`.
        const zeroArgs = await runLauncher(
          piPath,
          [],
          {
            ...baseEnv(),
            LINGER_TOOLS_NODE_PATH: envNode,
          },
          shell,
        );
        expect(zeroArgs.code).toBe(0);
        expect(zeroArgs.stdout.trim()).toBe(
          `label=env-node|entry=${entryPath}|argc=0|args=`,
        );

        // Unset, empty, whitespace-only, relative, directory, missing, and
        // non-executable values must fall back cleanly without set -u errors.
        const invalidEnvValues: Array<string | undefined> = [
          undefined,
          "",
          "   \t  ",
          "relative/node",
          "./node",
          dirAsNode,
          path.join(root, "missing-node"),
          nonExecNode,
        ];
        for (const badValue of invalidEnvValues) {
          const env = baseEnv();
          if (badValue !== undefined) {
            env.LINGER_TOOLS_NODE_PATH = badValue;
          }
          const res = await runLauncher(piPath, ["--version"], env, shell);
          expect(res.code).toBe(0);
          expect(res.stderr).toBe("");
          expect(res.stdout.trim()).toBe(
            `label=store-fallback|entry=${entryPath}|argc=1|args=--version`,
          );
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to desktop/node in reverse version order and store/runtime/node while skipping .staging- dirs", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "linger-posix-pi-staged-")),
    );
    try {
      const home = path.join(root, "user home");
      const toolsDir = path.join(
        home,
        "store",
        "runtime",
        "computer-tools",
        "3241069786eea613",
      );
      const { piPath, entryPath } = await writeStagedPiFixture(toolsDir);
      const stableLink = path.join(home, "runtime", "bundled-pi", "bin", "pi");
      await mkdir(path.dirname(stableLink), { recursive: true });
      await symlink(piPath, stableLink);

      // 1. store/runtime/node/<hash>/bin/node works and skips .staging-* dirs
      //    and .verified.json metadata files.
      await writeFakeNode(
        path.join(
          home,
          "store",
          "runtime",
          "node",
          "0000000000000000.staging-999-abcd1234",
          "node",
        ),
        "staging-store",
      );
      await writeFile(
        path.join(
          home,
          "store",
          "runtime",
          "node",
          "0000000000000001.verified.json",
        ),
        "{}\n",
      );
      await writeFakeNode(
        path.join(
          home,
          "store",
          "runtime",
          "node",
          "fedcba9876543210",
          "bin",
          "node",
        ),
        "store-bin-node",
      );
      const storeBinRes = await runLauncher(
        stableLink,
        ["--version"],
        baseEnv(),
      );
      expect(storeBinRes.code).toBe(0);
      expect(storeBinRes.stdout.trim()).toBe(
        `label=store-bin-node|entry=${entryPath}|argc=1|args=--version`,
      );

      // 2. store/runtime/node/<hash>/node takes precedence over bin/node in same hash.
      await writeFakeNode(
        path.join(home, "store", "runtime", "node", "fedcba9876543210", "node"),
        "store-direct-node",
      );
      const storeDirectRes = await runLauncher(
        piPath,
        ["--version"],
        baseEnv(),
      );
      expect(storeDirectRes.code).toBe(0);
      expect(storeDirectRes.stdout.trim()).toBe(
        `label=store-direct-node|entry=${entryPath}|argc=1|args=--version`,
      );

      // 3. desktop/node outranks store/runtime/node, skips .staging-* and
      //    incomplete higher versions, and selects highest semver descending
      //    (v22.22.2 beats v22.9.0 and v20.19.0).
      await writeFakeNode(
        path.join(home, "desktop", "node", "v20.19.0", "bin", "node"),
        "desktop-20-19-0",
      );
      await writeFakeNode(
        path.join(home, "desktop", "node", "v22.9.0", "bin", "node"),
        "desktop-22-9-0",
      );
      await writeFakeNode(
        path.join(home, "desktop", "node", "v22.22.2", "node"),
        "desktop-22-22-2-direct",
      );
      await writeFakeNode(
        path.join(
          home,
          "desktop",
          "node",
          "v99.0.0.staging-123",
          "bin",
          "node",
        ),
        "desktop-staging",
      );
      await mkdir(path.join(home, "desktop", "node", "v26.0.0", "bin"), {
        recursive: true,
      });

      const desktopDirectRes = await runLauncher(
        stableLink,
        ["--version"],
        baseEnv(),
      );
      expect(desktopDirectRes.code).toBe(0);
      expect(desktopDirectRes.stdout.trim()).toBe(
        `label=desktop-22-22-2-direct|entry=${entryPath}|argc=1|args=--version`,
      );

      // bin/node wins over direct node inside the same desktop/node/<ver> dir.
      await writeFakeNode(
        path.join(home, "desktop", "node", "v22.22.2", "bin", "node"),
        "desktop-22-22-2-bin",
      );
      const desktopBinRes = await runLauncher(piPath, ["--version"], baseEnv());
      expect(desktopBinRes.code).toBe(0);
      expect(desktopBinRes.stdout.trim()).toBe(
        `label=desktop-22-22-2-bin|entry=${entryPath}|argc=1|args=--version`,
      );

      // 4. Non-semver desktop/node directories still resolve in reverse order.
      const customHome = path.join(root, "custom home");
      const customTools = path.join(
        customHome,
        "store",
        "runtime",
        "computer-tools",
        "aaaaaaaaaaaaaaaa",
      );
      const customPi = await writeStagedPiFixture(customTools);
      await writeFakeNode(
        path.join(customHome, "desktop", "node", "alpha", "bin", "node"),
        "custom-alpha",
      );
      await writeFakeNode(
        path.join(customHome, "desktop", "node", "zeta", "bin", "node"),
        "custom-zeta",
      );
      const customRes = await runLauncher(
        customPi.piPath,
        ["--version"],
        baseEnv(),
      );
      expect(customRes.code).toBe(0);
      expect(customRes.stdout.trim()).toBe(
        `label=custom-zeta|entry=${customPi.entryPath}|argc=1|args=--version`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves relative runtime/bin/node layouts and exits 127 when node or cli.js is missing", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "linger-posix-pi-layouts-")),
    );
    try {
      // Layout 1: root/cli/computer-tools/bin/pi -> root/runtime/bin/node
      const layout1Root = path.join(root, "layout1");
      const layout1Tools = path.join(layout1Root, "cli", "computer-tools");
      const l1 = await writeStagedPiFixture(layout1Tools);
      await writeFakeNode(
        path.join(layout1Root, "runtime", "bin", "node"),
        "layout1-node",
      );
      const l1Res = await runLauncher(l1.piPath, ["--version"], baseEnv());
      expect(l1Res.code).toBe(0);
      expect(l1Res.stdout.trim()).toBe(
        `label=layout1-node|entry=${l1.entryPath}|argc=1|args=--version`,
      );

      // Layout 2: deps/computer-tools/bin/pi -> deps/runtime/bin/node
      // Also verifies a directory at ../../runtime/bin/node is skipped.
      const layout2Outer = path.join(root, "layout2");
      await mkdir(path.join(layout2Outer, "runtime", "bin", "node"), {
        recursive: true,
      });
      const layout2Deps = path.join(layout2Outer, "deps");
      const layout2Tools = path.join(layout2Deps, "computer-tools");
      const l2 = await writeStagedPiFixture(layout2Tools);
      await writeFakeNode(
        path.join(layout2Deps, "runtime", "bin", "node"),
        "layout2-node",
      );
      const l2Res = await runLauncher(l2.piPath, ["--version"], baseEnv());
      expect(l2Res.code).toBe(0);
      expect(l2Res.stdout.trim()).toBe(
        `label=layout2-node|entry=${l2.entryPath}|argc=1|args=--version`,
      );

      // Missing node -> exit 127 with exact diagnostic message.
      const missingNodeTools = path.join(root, "missing-node", "tools");
      const mn = await writeStagedPiFixture(missingNodeTools);
      const mnRes = await runLauncher(mn.piPath, ["--version"], baseEnv());
      expect(mnRes.code).toBe(127);
      expect(mnRes.stderr).toContain(
        "linger bundled pi: runtime/bin/node not found",
      );

      // Missing cli.js -> exit 127 with entrypoint diagnostic message.
      const missingCliTools = path.join(root, "missing-cli", "tools");
      const mc = await writeStagedPiFixture(missingCliTools, {
        includeCli: false,
      });
      const mcRes = await runLauncher(mc.piPath, ["--version"], baseEnv());
      expect(mcRes.code).toBe(127);
      expect(mcRes.stderr).toContain(
        "linger bundled pi: cli entrypoint not found at",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
