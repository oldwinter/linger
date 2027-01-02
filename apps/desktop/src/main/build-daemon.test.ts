import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import {
  DAEMON_TARGETS,
  buildTeamhubLauncher,
  buildWinCliShim,
  buildWinLauncher,
  daemonFileName,
  stageHapticsHelper,
  winCliShimFileName,
  winLauncherFileName,
} from "../../scripts/build-daemon.mjs";

const spawn = vi.hoisted(() =>
  vi.fn<
    (command: string, args: string[], options: SpawnOptions) => EventEmitter
  >(),
);
vi.mock("node:child_process", () => ({ spawn }));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

it("maps shipped targets to Go platforms and binary names", () => {
  expect(DAEMON_TARGETS).toMatchObject({
    "darwin-arm64": { goos: "darwin", goarch: "arm64" },
    "darwin-x64": { goos: "darwin", goarch: "amd64" },
    "linux-x64": { goos: "linux", goarch: "amd64" },
    "linux-arm64": { goos: "linux", goarch: "arm64" },
    "win32-x64": { goos: "windows", goarch: "amd64" },
  });
  expect(daemonFileName("win32-x64")).toBe("linger-computer-daemon.exe");
  expect(daemonFileName("darwin-arm64")).toBe("linger-computer-daemon");
  expect(daemonFileName("linux-x64")).toBe("linger-computer-daemon");
});

it("requests a Windows amd64 TeamHub launcher at the supplied output path", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "build-daemon-launcher-"));
  roots.push(root);
  const output = path.join(root, "teamhub.exe");
  const child = new EventEmitter();
  spawn.mockReturnValueOnce(child);

  const build = buildTeamhubLauncher("win32-x64", output);
  child.emit("close", 0);
  await build;

  expect(spawn).toHaveBeenCalledOnce();
  const [command, args, { cwd, env }] = spawn.mock.calls[0]!;
  expect(command).toBe("go");
  expect(args[0]).toBe("build");
  expect(args.at(-1)).toBe("./cmd/linger-teamhub-launcher");
  expect(args).toContain("-o");
  expect(args[args.indexOf("-o") + 1]).toBe(output);
  expect(cwd).toBe(
    path.resolve(import.meta.dirname, "../../../computer/local-daemon"),
  );
  expect(env?.GOOS).toBe("windows");
  expect(env?.GOARCH).toBe("amd64");
  expect(env?.CGO_ENABLED).toBe("0");
});

it("rejects an unknown target in buildTeamhubLauncher", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "build-daemon-launcher-"));
  roots.push(root);
  const outputPath = path.join(root, "teamhub.exe");

  await expect(
    buildTeamhubLauncher("unknown-target", outputPath),
  ).rejects.toThrow("Unknown daemon target unknown-target");
  expect(existsSync(outputPath)).toBe(false);
});

it("skips stageHapticsHelper safely for non-macOS targets", async () => {
  await expect(stageHapticsHelper("linux-x64")).resolves.toBeUndefined();
  await expect(stageHapticsHelper("win32-x64")).resolves.toBeUndefined();
});

it("builds Windows GUI thin launcher (-H=windowsgui) and console CLI shim (no -H=windowsgui)", async () => {
  expect(winLauncherFileName).toBe("linger-win-launcher.exe");
  expect(winCliShimFileName).toBe("linger-cli-shim.exe");
  const root = mkdtempSync(path.join(tmpdir(), "build-daemon-win-"));
  roots.push(root);

  spawn.mockClear();
  const launcherOut = path.join(root, winLauncherFileName);
  const launcherChild = new EventEmitter();
  spawn.mockReturnValueOnce(launcherChild);
  const launcherBuild = buildWinLauncher("win32-x64", launcherOut);
  launcherChild.emit("close", 0);
  await launcherBuild;
  const [, launcherArgs] = spawn.mock.calls[0]!;
  expect(launcherArgs.at(-1)).toBe("./cmd/linger-win-launcher");
  expect(launcherArgs).toContain("-s -w -H=windowsgui");

  const cliOut = path.join(root, winCliShimFileName);
  const cliChild = new EventEmitter();
  spawn.mockReturnValueOnce(cliChild);
  const cliBuild = buildWinCliShim("win32-x64", cliOut);
  cliChild.emit("close", 0);
  await cliBuild;
  const [, cliArgs] = spawn.mock.calls[1]!;
  expect(cliArgs.at(-1)).toBe("./cmd/linger-cli-shim");
  expect(cliArgs).toContain("-s -w");
  expect(cliArgs).not.toContain("-s -w -H=windowsgui");
});
