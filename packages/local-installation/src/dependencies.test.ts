import { afterEach, expect, it, vi } from "vitest";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { prepareDependencies } from "./dependencies.js";
const noDaemon = async () => null;
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});
async function fixture() {
  const home = await mkdtemp(path.join(tmpdir(), "linger-online-"));
  roots.push(home);
  return {
    home,
    dependency: "codex" as const,
    signal: new AbortController().signal,
    onEvent: vi.fn(),
    platform: "linux" as const,
  };
}
it("cancellation cannot become a successful preparation result", async () => {
  const options = await fixture();
  const controller = new AbortController();
  controller.abort();
  await expect(
    prepareDependencies(
      { ...options, signal: controller.signal },
      { run: vi.fn() },
    ),
  ).rejects.toThrow();
});
it.each(["codex", "claude", "pi"] as const)(
  "serializes %s installation with the shared dependency lock",
  async (dependency) => {
    const options = await fixture();
    const { DatabaseSync } = await import("node:sqlite");
    const { mkdir } = await import("node:fs/promises");
    const directory = path.join(options.home, "setup");
    await mkdir(directory);
    const lock = new DatabaseSync(path.join(directory, "dependencies.sqlite"));
    lock.exec("BEGIN EXCLUSIVE");
    const run = vi.fn();
    try {
      expect(
        (await prepareDependencies({ ...options, dependency }, { run })).state,
      ).toBe("busy");
      expect(run).not.toHaveBeenCalled();
    } finally {
      lock.close();
    }
  },
);
it("returns Runtime timeout category and stage through dependency preparation", async () => {
  const options = { ...(await fixture()), dependency: "pi" as const };
  const localmodels = vi.fn(async () => {
    throw Object.assign(new Error("Command timed out"), {
      code: "COMMAND_TIMEOUT",
    });
  });
  const result = await prepareDependencies(options, {
    localmodels,
    probeRuntimes: noDaemon,
  });
  expect(result).toMatchObject({
    state: "failed",
    details: { code: "COMMAND_TIMEOUT", stage: "runtime" },
  });
});
it.each([
  ["plan", "RUNTIME_ACTION_FAILED", "RUNTIME_PLAN_REFUSED"],
  ["apply", "RUNTIME_ACTION_FAILED", "RUNTIME_ACTION_FAILED"],
  ["apply", "RUNTIME_EXTENSIONS_FAILED", "RUNTIME_EXTENSIONS_FAILED"],
])(
  "returns the harness %s failure %s as %s through dependency preparation",
  async (step, upstream, code) => {
    const options = { ...(await fixture()), dependency: "pi" as const };
    const localmodels = vi.fn(async (_home: string, args: string[]) => {
      if (args[1] === "plan" && step !== "plan")
        await writeFile(
          args[args.indexOf("--out") + 1]!,
          JSON.stringify({
            schema: "localmodels.harness-plan/v1",
            id: "a".repeat(64),
            runtime: "pi",
          }),
        );
      const failed = args[1] === step;
      return {
        code: failed ? 1 : 0,
        stdout: failed
          ? JSON.stringify({
              schema: "localmodels.harness-error/v1",
              code: upstream,
              message: "Runtime action failed: upstream cause.",
            })
          : "",
        stderr: "",
      };
    });
    expect(
      await prepareDependencies(options, {
        localmodels,
        probeRuntimes: noDaemon,
      }),
    ).toMatchObject({
      state: "failed",
      details: { code, stage: "runtime" },
    });
  },
);

(process.platform === "win32" ? it.skip : it)(
  "rejects symlinked or corrupt dependency lock files instead of reporting busy, and creates the lock with 0600 permissions",
  async () => {
    const symlinkOptions = await fixture();
    const setupDir = path.join(symlinkOptions.home, "setup");
    await mkdir(setupDir, { mode: 0o700 });
    const target = path.join(symlinkOptions.home, "outside.sqlite");
    await writeFile(target, "", { mode: 0o600 });
    await symlink(target, path.join(setupDir, "dependencies.sqlite"));
    await expect(
      prepareDependencies(symlinkOptions, {
        localmodels: vi.fn(),
        probeRuntimes: noDaemon,
      }),
    ).rejects.toThrow("Unsafe dependency lock file");

    const corruptOptions = await fixture();
    const corruptSetup = path.join(corruptOptions.home, "setup");
    await mkdir(corruptSetup, { mode: 0o700 });
    await writeFile(
      path.join(corruptSetup, "dependencies.sqlite"),
      "not a valid sqlite database header",
      { mode: 0o600 },
    );
    await expect(
      prepareDependencies(corruptOptions, {
        localmodels: vi.fn(),
        probeRuntimes: noDaemon,
      }),
    ).rejects.toThrow();

    const freshOptions = { ...(await fixture()), dependency: "pi" as const };
    await prepareDependencies(freshOptions, {
      localmodels: vi.fn(async () => ({ code: 1, stdout: "", stderr: "" })),
      probeRuntimes: noDaemon,
    });
    const info = await stat(
      path.join(freshOptions.home, "setup", "dependencies.sqlite"),
    );
    expect(info.mode & 0o777).toBe(0o600);

    // A symlinked home with a trailing slash must be rejected without mutating
    // the target directory's permissions or creating setup/ inside it.
    const parent = await mkdtemp(path.join(tmpdir(), "linger-dep-sym-"));
    roots.push(parent);
    const realHome = path.join(parent, "real-home");
    await mkdir(realHome, { mode: 0o755 });
    await chmod(realHome, 0o755);
    const symHome = path.join(parent, "sym-home");
    await symlink(realHome, symHome);
    await expect(
      prepareDependencies(
        {
          home: `${symHome}/`,
          dependency: "codex",
          signal: new AbortController().signal,
          onEvent: vi.fn(),
          platform: "linux",
        },
        { localmodels: vi.fn(), probeRuntimes: noDaemon },
      ),
    ).rejects.toThrow("Instance directory must be an owned directory");
    expect((await stat(realHome)).mode & 0o777).toBe(0o755);
    expect(await readdir(realHome)).toEqual([]);
  },
);
