import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface PrebuiltP0Binaries {
  readonly daemon: string;
  readonly cli: string;
  readonly ownedBuildRoot?: string;
}

let cached: Promise<PrebuiltP0Binaries> | undefined;
let ownedRoot: string | undefined;

const isAccessible = async (
  targetPath: string,
  mode: number,
): Promise<boolean> => {
  try {
    await access(targetPath, mode);
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolves prebuilt `linger-computer-daemon` (`-tags=linger_daemon_fixture`)
 * and `teamhub-cli` artifacts for P0 real-process E2E suites.
 *
 * When `LINGER_P0_DAEMON_BINARY` and `LINGER_P0_TEAMHUB_CLI_DIR` are supplied
 * by CI or `scripts/ci/p0-agent-runtime-gate.sh`, those prebuilt artifacts are
 * reused directly without invoking `go build` inside Vitest hooks. Otherwise
 * both artifacts are built once into a temporary directory cleaned up by
 * {@link cleanupP0DaemonBuild}.
 */
export const ensureP0DaemonBinaries = (): Promise<PrebuiltP0Binaries> =>
  (cached ??= (async () => {
    const prebuiltDaemon = (process.env.LINGER_P0_DAEMON_BINARY ?? "").trim();
    const prebuiltCli = (process.env.LINGER_P0_TEAMHUB_CLI_DIR ?? "").trim();
    if (prebuiltDaemon && prebuiltCli) {
      const [daemonReady, cliReady] = await Promise.all([
        isAccessible(prebuiltDaemon, fsConstants.X_OK),
        isAccessible(path.join(prebuiltCli, "teamhub.js"), fsConstants.R_OK),
      ]);
      if (daemonReady && cliReady) {
        return { daemon: prebuiltDaemon, cli: prebuiltCli };
      }
      throw new Error(
        `Prebuilt P0 artifacts are not ready (daemon=${prebuiltDaemon} ok=${String(daemonReady)}, cli=${prebuiltCli} ok=${String(cliReady)})`,
      );
    }

    const root = await mkdtemp(path.join(os.tmpdir(), "linger-p0-e2e-build-"));
    ownedRoot = root;
    const daemon = path.join(root, "linger-computer-daemon");
    const cli = path.join(root, "cli");
    const goEnv: NodeJS.ProcessEnv = { ...process.env, CGO_ENABLED: "0" };
    // Avoid host GOROOT/PATH toolchain mismatch when Go downloads or switches toolchains.
    delete goEnv.GOROOT;

    const results = await Promise.allSettled([
      execFileAsync(
        "go",
        [
          "build",
          "-trimpath",
          "-tags=linger_daemon_fixture",
          "-o",
          daemon,
          "./cmd/linger-computer-daemon",
        ],
        {
          cwd: path.resolve(process.cwd(), "../computer/local-daemon"),
          env: goEnv,
          timeout: 240_000,
        },
      ),
      execFileAsync(
        process.execPath,
        [
          path.resolve(process.cwd(), "../teamhub-cli/scripts/build-cli.mjs"),
          "--outdir",
          cli,
        ],
        { timeout: 60_000 },
      ),
    ]);
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) throw failed.reason;
    return { daemon, cli, ownedBuildRoot: root };
  })());

export const cleanupP0DaemonBuild = async (): Promise<void> => {
  await cached?.catch(() => undefined);
  cached = undefined;
  if (ownedRoot) {
    const dir = ownedRoot;
    ownedRoot = undefined;
    await rm(dir, { recursive: true, force: true });
  }
};
