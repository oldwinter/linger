import { execFile } from "node:child_process";
import { constants as fsConstants, existsSync, realpathSync } from "node:fs";
import { access, lstat, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface PrebuiltP0Binaries {
  readonly daemon: string;
  readonly cli: string;
  readonly ownedBuildRoot?: string;
}

export interface PrebuiltP0FullStackBinaries extends PrebuiltP0Binaries {
  readonly teamhub: string;
  readonly migrate: string;
  readonly account: string;
}

let cachedDaemon: Promise<PrebuiltP0Binaries> | undefined;
let cachedFullStack: Promise<PrebuiltP0FullStackBinaries> | undefined;
const ownedBuildRoots = new Set<string>();

const repoRoot = (): string => path.resolve(process.cwd(), "../..");

const canonicalPath = (targetPath: string): string => {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return tail.length > 0 ? path.join(base, ...tail) : base;
};

const trustedPrebuiltRoots = (): string[] => {
  const candidates = [repoRoot(), os.tmpdir()];
  if (process.env.RUNNER_TEMP?.trim()) {
    candidates.push(process.env.RUNNER_TEMP.trim());
  }
  if (process.env.TMPDIR?.trim()) {
    candidates.push(process.env.TMPDIR.trim());
  }
  return [...new Set(candidates.map((dir) => canonicalPath(dir)))];
};

const isWithinRoot = (candidate: string, root: string): boolean => {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

const newestSourceFileMtime = async (
  roots: readonly string[],
  ignoreTestFiles: boolean,
): Promise<{ readonly mtimeMs: number; readonly path: string }> => {
  let newestMs = 0;
  let newestPath = "";
  const walk = async (entryPath: string): Promise<void> => {
    let info;
    try {
      info = await stat(entryPath);
    } catch {
      return;
    }
    if (info.isDirectory()) {
      const base = path.basename(entryPath);
      if (
        base === ".git" ||
        base === "node_modules" ||
        base === "dist" ||
        base === ".tools" ||
        base === "testdata"
      ) {
        return;
      }
      const children = await readdir(entryPath, { withFileTypes: true });
      for (const child of children) {
        if (child.isSymbolicLink()) continue;
        await walk(path.join(entryPath, child.name));
      }
      return;
    }
    if (!info.isFile()) return;
    if (
      ignoreTestFiles &&
      (entryPath.endsWith("_test.go") ||
        entryPath.endsWith(".test.ts") ||
        entryPath.endsWith(".test.mjs"))
    ) {
      return;
    }
    if (info.mtimeMs > newestMs) {
      newestMs = info.mtimeMs;
      newestPath = entryPath;
    }
  };
  for (const root of roots) {
    await walk(root);
  }
  return { mtimeMs: newestMs, path: newestPath };
};

export interface PrebuiltArtifactSpec {
  readonly envVar: string;
  readonly label: string;
  readonly rawPath: string;
  readonly kind: "executable" | "cli-dir";
  readonly sourceRoots: readonly string[];
}

/**
 * Validates a caller-provided prebuilt P0 binary or CLI directory:
 *  1. Absolute path with no control characters.
 *  2. Artifact itself (and `teamhub.js` for CLI dirs) must NOT be a symlink,
 *     and both the lexical path and its realpath must reside inside trusted
 *     workspace or temp roots (repo, os.tmpdir, RUNNER_TEMP) — blocking symlink
 *     escapes into arbitrary system or user directories.
 *  3. Executable regular file (or real directory containing readable `teamhub.js`).
 *  4. Source freshness: fails closed if any non-test source or dependency file
 *     is strictly newer than the prebuilt artifact (with 1s mtime slack).
 */
const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

export const validatePrebuiltP0Artifact = async (
  spec: PrebuiltArtifactSpec,
): Promise<string> => {
  if (hasControlChar(spec.rawPath)) {
    throw new Error(
      `${spec.envVar} contains illegal control characters: ${spec.label}`,
    );
  }
  const trimmed = spec.rawPath.trim();
  if (!trimmed) {
    throw new Error(`${spec.envVar} is empty`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(
      `${spec.envVar} must be an absolute path (got "${trimmed}")`,
    );
  }

  const linkInfo = await lstat(trimmed).catch(() => undefined);
  if (!linkInfo) {
    throw new Error(`${spec.envVar} does not exist: ${trimmed}`);
  }
  if (linkInfo.isSymbolicLink()) {
    throw new Error(
      `${spec.envVar} must not be a symbolic link (symlink escape rejected): ${trimmed}`,
    );
  }

  const canonical = canonicalPath(trimmed);
  const trusted = trustedPrebuiltRoots();
  if (!trusted.some((root) => isWithinRoot(canonical, root))) {
    throw new Error(
      `${spec.envVar} points outside trusted workspace/temp roots: ${canonical}`,
    );
  }

  let checkPath = canonical;
  if (spec.kind === "executable") {
    const info = await stat(canonical).catch(() => undefined);
    if (!info || !info.isFile()) {
      throw new Error(`${spec.envVar} is not a regular file: ${canonical}`);
    }
    await access(canonical, fsConstants.X_OK).catch(() => {
      throw new Error(`${spec.envVar} is not executable: ${canonical}`);
    });
  } else {
    const dirInfo = await stat(canonical).catch(() => undefined);
    if (!dirInfo || !dirInfo.isDirectory()) {
      throw new Error(`${spec.envVar} is not a directory: ${canonical}`);
    }
    checkPath = path.join(canonical, "teamhub.js");
    const entryLinkInfo = await lstat(checkPath).catch(() => undefined);
    if (!entryLinkInfo) {
      throw new Error(
        `${spec.envVar} is missing readable teamhub.js: ${checkPath}`,
      );
    }
    if (entryLinkInfo.isSymbolicLink()) {
      throw new Error(
        `${spec.envVar} teamhub.js must not be a symbolic link: ${checkPath}`,
      );
    }
    if (!entryLinkInfo.isFile()) {
      throw new Error(
        `${spec.envVar} teamhub.js is not a regular file: ${checkPath}`,
      );
    }
    const canonicalEntry = canonicalPath(checkPath);
    if (!isWithinRoot(canonicalEntry, canonical)) {
      throw new Error(
        `${spec.envVar} teamhub.js escapes CLI directory: ${canonicalEntry}`,
      );
    }
    await access(checkPath, fsConstants.R_OK).catch(() => {
      throw new Error(
        `${spec.envVar} is missing readable teamhub.js: ${checkPath}`,
      );
    });
  }

  const artifactInfo = await stat(checkPath);
  const newestSource = await newestSourceFileMtime(spec.sourceRoots, true);
  // Allow 1000ms slack for coarse filesystem mtimes on CI/overlay filesystems.
  if (
    newestSource.mtimeMs > 0 &&
    artifactInfo.mtimeMs + 1_000 < newestSource.mtimeMs
  ) {
    throw new Error(
      `Stale prebuilt artifact for ${spec.envVar} (${checkPath}, mtime=${new Date(artifactInfo.mtimeMs).toISOString()}) is older than source ${newestSource.path} (mtime=${new Date(newestSource.mtimeMs).toISOString()}); rebuild or unset ${spec.envVar}`,
    );
  }

  return canonical;
};

export const daemonSourceRoots = (): string[] => {
  const repo = repoRoot();
  const root = path.join(repo, "apps/computer/local-daemon");
  return [
    path.join(root, "cmd"),
    path.join(root, "internal"),
    path.join(root, "go.mod"),
    path.join(root, "go.sum"),
    path.join(repo, "contracts/generated/go/runnergateway"),
    path.join(repo, "packages/localmodels-multimodal"),
    path.join(repo, "packages/secguard-go"),
  ];
};

export const teamHubCliSourceRoots = (): string[] => {
  const repo = repoRoot();
  const root = path.join(repo, "apps/teamhub-cli");
  return [
    path.join(root, "src"),
    path.join(root, "scripts"),
    path.join(root, "package.json"),
    path.join(repo, "packages/document-files/src"),
    path.join(repo, "packages/document-files/package.json"),
    path.join(repo, "packages/service-kit/src"),
    path.join(repo, "packages/service-kit/package.json"),
    path.join(repo, "packages/wire-contracts/src"),
    path.join(repo, "packages/wire-contracts/package.json"),
    path.join(repo, "contracts/generated/typescript"),
  ];
};

export const teamHubSourceRoots = (): string[] => {
  const repo = repoRoot();
  const root = path.join(repo, "apps/teamhub");
  return [
    path.join(root, "cmd"),
    path.join(root, "internal"),
    path.join(root, "migrations"),
    path.join(root, "go.mod"),
    path.join(root, "go.sum"),
    path.join(repo, "contracts/generated/go"),
    path.join(repo, "packages/secguard-go"),
    path.join(repo, "skills"),
  ];
};

const cleanGoEnv = (): NodeJS.ProcessEnv => {
  const goEnv: NodeJS.ProcessEnv = { ...process.env, CGO_ENABLED: "0" };
  delete goEnv.GOROOT;
  return goEnv;
};

const buildDaemonAndCliInto = async (
  root: string,
): Promise<{ readonly daemon: string; readonly cli: string }> => {
  const daemon = path.join(root, "linger-computer-daemon");
  const cli = path.join(root, "cli");
  const goEnv = cleanGoEnv();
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
  return { daemon, cli };
};

const resolveP0DaemonBinaries = async (
  env: NodeJS.ProcessEnv,
): Promise<PrebuiltP0Binaries> => {
  // Pass RAW untrimmed env values so trailing control characters (e.g. LF/CR)
  // are rejected before any whitespace normalization (Round 4 P2).
  const rawPrebuiltDaemon = env.LINGER_P0_DAEMON_BINARY ?? "";
  const rawPrebuiltCli = env.LINGER_P0_TEAMHUB_CLI_DIR ?? "";
  if (rawPrebuiltDaemon !== "" || rawPrebuiltCli !== "") {
    if (rawPrebuiltDaemon === "" || rawPrebuiltCli === "") {
      throw new Error(
        "Both LINGER_P0_DAEMON_BINARY and LINGER_P0_TEAMHUB_CLI_DIR must be set together",
      );
    }
    const [daemon, cli] = await Promise.all([
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_DAEMON_BINARY",
        label: "linger-computer-daemon",
        rawPath: rawPrebuiltDaemon,
        kind: "executable",
        sourceRoots: daemonSourceRoots(),
      }),
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_TEAMHUB_CLI_DIR",
        label: "teamhub-cli",
        rawPath: rawPrebuiltCli,
        kind: "cli-dir",
        sourceRoots: teamHubCliSourceRoots(),
      }),
    ]);
    return { daemon, cli };
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "linger-p0-e2e-build-"));
  ownedBuildRoots.add(root);
  const built = await buildDaemonAndCliInto(root);
  return { ...built, ownedBuildRoot: root };
};

/**
 * Resolves prebuilt `linger-computer-daemon` (`-tags=linger_daemon_fixture`)
 * and `teamhub-cli` artifacts for P0 real-process E2E suites.
 */
export const ensureP0DaemonBinaries = (
  env?: NodeJS.ProcessEnv,
): Promise<PrebuiltP0Binaries> =>
  env
    ? resolveP0DaemonBinaries(env)
    : (cachedDaemon ??= resolveP0DaemonBinaries(process.env));

const resolveP0FullStackBinaries = async (
  env: NodeJS.ProcessEnv,
  useEnvOverride: boolean,
): Promise<PrebuiltP0FullStackBinaries> => {
  const daemonAndCli = useEnvOverride
    ? await resolveP0DaemonBinaries(env)
    : await ensureP0DaemonBinaries();
  const rawPrebuiltTeamhub = env.LINGER_P0_TEAMHUB_BINARY ?? "";
  const rawPrebuiltMigrate = env.LINGER_P0_TEAMHUB_MIGRATE_BINARY ?? "";
  const rawPrebuiltAccount = env.LINGER_P0_TEAMHUB_ACCOUNT_BINARY ?? "";

  if (
    rawPrebuiltTeamhub !== "" ||
    rawPrebuiltMigrate !== "" ||
    rawPrebuiltAccount !== ""
  ) {
    if (
      rawPrebuiltTeamhub === "" ||
      rawPrebuiltMigrate === "" ||
      rawPrebuiltAccount === ""
    ) {
      throw new Error(
        "LINGER_P0_TEAMHUB_BINARY, LINGER_P0_TEAMHUB_MIGRATE_BINARY, and LINGER_P0_TEAMHUB_ACCOUNT_BINARY must be set together",
      );
    }
    const roots = teamHubSourceRoots();
    const [teamhub, migrate, account] = await Promise.all([
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_TEAMHUB_BINARY",
        label: "teamhub",
        rawPath: rawPrebuiltTeamhub,
        kind: "executable",
        sourceRoots: roots,
      }),
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_TEAMHUB_MIGRATE_BINARY",
        label: "teamhub-migrate",
        rawPath: rawPrebuiltMigrate,
        kind: "executable",
        sourceRoots: roots,
      }),
      validatePrebuiltP0Artifact({
        envVar: "LINGER_P0_TEAMHUB_ACCOUNT_BINARY",
        label: "teamhub-account",
        rawPath: rawPrebuiltAccount,
        kind: "executable",
        sourceRoots: roots,
      }),
    ]);
    return { ...daemonAndCli, teamhub, migrate, account };
  }

  const root = await mkdtemp(
    path.join(os.tmpdir(), "linger-p0-teamhub-build-"),
  );
  ownedBuildRoots.add(root);
  const teamhub = path.join(root, "teamhub");
  const migrate = path.join(root, "teamhub-migrate");
  const account = path.join(root, "teamhub-account");
  const teamHubDir = path.resolve(process.cwd(), "../teamhub");
  const goEnv = cleanGoEnv();

  const results = await Promise.allSettled([
    execFileAsync(
      "go",
      ["build", "-trimpath", "-o", teamhub, "./cmd/teamhub"],
      { cwd: teamHubDir, env: goEnv, timeout: 240_000 },
    ),
    execFileAsync(
      "go",
      ["build", "-trimpath", "-o", migrate, "./cmd/migrate"],
      { cwd: teamHubDir, env: goEnv, timeout: 240_000 },
    ),
    execFileAsync(
      "go",
      ["build", "-trimpath", "-o", account, "./cmd/account"],
      { cwd: teamHubDir, env: goEnv, timeout: 240_000 },
    ),
  ]);
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
  return { ...daemonAndCli, teamhub, migrate, account };
};

/**
 * Resolves prebuilt `linger-computer-daemon`, `teamhub-cli`, `teamhub`,
 * `migrate`, and `account` binaries for full-stack real-TeamHub E2E suites.
 */
export const ensureP0FullStackBinaries = (
  env?: NodeJS.ProcessEnv,
): Promise<PrebuiltP0FullStackBinaries> =>
  env
    ? resolveP0FullStackBinaries(env, true)
    : (cachedFullStack ??= resolveP0FullStackBinaries(process.env, false));

export const cleanupP0DaemonBuild = async (): Promise<void> => {
  await Promise.allSettled([
    cachedDaemon?.catch(() => undefined),
    cachedFullStack?.catch(() => undefined),
  ]);
  cachedDaemon = undefined;
  cachedFullStack = undefined;
  const dirs = [...ownedBuildRoots];
  ownedBuildRoots.clear();
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true });
  }
};
