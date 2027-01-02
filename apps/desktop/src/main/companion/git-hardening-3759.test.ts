import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import {
  assertSafeUxV3GitControlFiles,
  resolveSafeUxV3GitDirs,
} from "../herdr-core/ux-v3-git-guard.js";
import { HerdrCoreWorktreeService } from "../herdr-core/worktree-service.js";
import {
  createGitHardeningSession,
  hardenedGitPrefixArgs,
  parseScopedDangerousGitConfigOverrides,
  probeDynamicGitConfigOverrides,
  runHardenedGit,
  runHardenedGitWithStderr,
  staticHardenedGitConfigPairs,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  validateRepoDotGitBoundary,
} from "./git-hardening.js";
import {
  parseAndValidateRepoLocalConfigText,
  validateRepoLocalExtensionsFromConfigText,
} from "./git-hardening-config-parse.js";
import { validateRepoLocalConfigFiles } from "./git-hardening-includes.js";
import { validateGitDirInternals } from "./git-hardening-internals.js";
import {
  DANGEROUS_CONFIG_PROBE_REGEX,
  PROBE_STATIC_CONFIG_OVERRIDES,
  validateScopedGitExtensionValues,
} from "./git-hardening-policy.js";
import {
  inspectWorkspaceGit,
  type ResolvedWorkspaceRoot,
} from "./workspace-inspector.js";

function runSetupGit(cwd: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Tester",
        GIT_AUTHOR_EMAIL: "tester@linger.dev",
        GIT_COMMITTER_NAME: "Tester",
        GIT_COMMITTER_EMAIL: "tester@linger.dev",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

function initRepo(
  baseDir: string,
  name: string,
  files: Readonly<Record<string, string>>,
  extraInitArgs: readonly string[] = [],
  defaultBranch = "main",
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", defaultBranch, ...extraInitArgs]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    runSetupGit(repoDir, ["add", "--", relPath]);
  }
  runSetupGit(repoDir, ["commit", "-m", "feat: seed"]);
  return realpathSync.native(repoDir);
}

function makeWs(repoDir: string, id: string): ResolvedWorkspaceRoot {
  const rootReal = realpathSync.native(repoDir);
  return {
    id,
    name: path.basename(rootReal),
    rootReal,
    rootBasename: path.basename(rootReal),
    source: "configured",
  };
}

function tryMkfifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath]);
    return true;
  } catch {
    return false;
  }
}

function supportsInitArg(baseDir: string, arg: string): boolean {
  const probeDir = path.join(
    baseDir,
    `cap-probe-${crypto.randomBytes(4).toString("hex")}`,
  );
  mkdirSync(probeDir, { recursive: true });
  try {
    runSetupGit(probeDir, ["init", arg, "-b", "main"]);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const REAL_GIT_BIN =
  process.platform === "win32"
    ? "git"
    : execFileSync("which", ["git"], { encoding: "utf8" }).trim();

const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

describe("Issue #3759: P0 extensions.refStorage URI & extensions.* allowlist, P1 .git/logs subtree escape, P2-1 inspectStatus trustedWorktreesBase, P3-1 core.commitGraph, P3-2 hooks/modules bounded scan", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-3759-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  function createPosixGitSpawnShim(baseDir: string, name: string) {
    if (process.platform === "win32") return undefined;
    const shimDir = path.join(
      baseDir,
      `shim-${name}-${crypto.randomBytes(3).toString("hex")}`,
    );
    const logFile = path.join(shimDir, "spawns.log");
    mkdirSync(shimDir, { recursive: true });
    const script = [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${logFile}"`,
      `exec "${REAL_GIT_BIN}" "$@"`,
    ].join("\n");
    const shimBin = path.join(shimDir, "git");
    writeFileSync(shimBin, `${script}\n`, "utf8");
    chmodSync(shimBin, 0o755);
    return {
      env: {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      },
      readSpawns: (): string[] =>
        existsSync(logFile)
          ? readFileSync(logFile, "utf8").split("\n").filter(Boolean)
          : [],
    };
  }

  async function startHerdrBridge(
    baseDir: string,
    env?: Readonly<Record<string, string | undefined>>,
  ) {
    const stateDir = path.join(
      baseDir,
      `herdr-state-${cleanups.length}-${crypto.randomBytes(3).toString("hex")}`,
    );
    mkdirSync(stateDir, { recursive: true });
    const service = new HerdrCoreWorktreeService({
      stateDir,
      env,
      detectPr: async () => null,
    });
    const bridge = new HerdrCoreLocalBridge({
      worktreeService: service,
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    const headers = { Authorization: `Bearer ${bridge.token()}` };
    return { stateDir, service, bridge, port, headers };
  }

  async function assertBlockedPureFsZeroSpawns(
    baseDir: string,
    repoDir: string,
    label: string,
    options?: { readonly secretToken?: string; readonly maxMs?: number },
  ): Promise<void> {
    const shim = createPosixGitSpawnShim(baseDir, label);
    const singleCallBudgetMs = options?.maxMs ?? 200;
    const t0 = Date.now();

    const tBoundary = Date.now();
    const boundary = await validateRepoDotGitBoundary(repoDir);
    expect(
      boundary.ok,
      `${label}: validateRepoDotGitBoundary got ${JSON.stringify(boundary)}`,
    ).toBe(false);
    expect(
      Date.now() - tBoundary,
      `${label}: validateRepoDotGitBoundary fast fail`,
    ).toBeLessThan(singleCallBudgetMs);

    const session = createGitHardeningSession();
    const probe = await probeDynamicGitConfigOverrides(repoDir, {
      env: shim?.env,
      probeSession: session,
    });
    expect(probe.ok, `${label}: probeDynamicGitConfigOverrides`).toBe(false);
    expect(session.probeSpawns, `${label}: 0 probe spawns`).toBe(0);

    const tRun = Date.now();
    const runRes = await runHardenedGit(repoDir, ["branch", "--show-current"], {
      timeoutMs: 3_000,
      maxBuffer: 64 * 1024,
      env: shim?.env,
    });
    expect(runRes.ok, `${label}: runHardenedGit`).toBe(false);
    if (!runRes.ok) {
      expect(runRes.blocked, `${label}: runHardenedGit blocked`).toBe(true);
    }
    expect(
      Date.now() - tRun,
      `${label}: runHardenedGit fast fail`,
    ).toBeLessThan(singleCallBudgetMs);

    const stderrRes = await runHardenedGitWithStderr(
      repoDir,
      ["status", "--porcelain=v2"],
      { timeoutMs: 3_000, maxBuffer: 64 * 1024, env: shim?.env },
    );
    expect(stderrRes.ok, `${label}: runHardenedGitWithStderr`).toBe(false);
    if (!stderrRes.ok) {
      expect(stderrRes.blocked, `${label}: stderrRes blocked`).toBe(true);
      if (options?.secretToken) {
        expect(stderrRes.stderr).not.toContain(options.secretToken);
      }
    }

    const insp = await inspectWorkspaceGit(makeWs(repoDir, `ws_${label}`), {
      env: shim?.env,
    });
    expect(insp, `${label}: inspectWorkspaceGit 403`).toMatchObject(unsafe403);
    if (options?.secretToken) {
      expect(JSON.stringify(insp)).not.toContain(options.secretToken);
      expect(JSON.stringify(boundary)).not.toContain(options.secretToken);
    }

    await expect(
      assertSafeUxV3GitControlFiles(repoDir),
      `${label}: assertSafeUxV3GitControlFiles`,
    ).rejects.toThrow();
    await expect(
      resolveSafeUxV3GitDirs(repoDir),
      `${label}: resolveSafeUxV3GitDirs`,
    ).rejects.toThrow();

    expect(shim?.readSpawns() ?? [], `${label}: 0 OS git spawns`).toEqual([]);
    expect(Date.now() - t0, `${label}: 7-surface fast fail`).toBeLessThan(
      1_500,
    );
  }

  it("P0: blocks Git 2.54.0 extensions.refStorage URI payloads, non-canonical values, subsections, and non-allowlisted extensions.* in pure FS with 0 git spawns while preserving benign extensions", async () => {
    const baseDir = makeTempDir("linger-3759-p0-");

    // Victim files-backend repo with secret branch name.
    const victimFiles = initRepo(
      baseDir,
      "victim-files",
      { "secret.txt": "SECRET_FILES_3759\n" },
      [],
      "secret-victim-branch-3759",
    );
    const victimFilesSha = runSetupGit(victimFiles, [
      "rev-parse",
      "HEAD",
    ]).trim();

    // Victim reftable repo (when Git supports --ref-format=reftable).
    const hasReftable = supportsInitArg(baseDir, "--ref-format=reftable");
    const victimReftable = hasReftable
      ? initRepo(
          baseDir,
          "victim-reftable",
          { "rt.txt": "SECRET_RT_3759\n" },
          ["--ref-format=reftable"],
          "secret-reftable-branch-3759",
        )
      : undefined;

    // Outside empty directory to confirm zero outside file creation.
    const outsideEmpty = path.join(baseDir, "outside-empty");
    mkdirSync(outsideEmpty, { recursive: true });

    // Outside directory containing a real POSIX FIFO at HEAD to prove zero hang.
    const outsideFifoDir = path.join(baseDir, "outside-fifo");
    mkdirSync(outsideFifoDir, { recursive: true });
    const hasFifo = tryMkfifo(path.join(outsideFifoDir, "HEAD"));

    // 1. Direct unit checks on pure-FS parser + policy defense-in-depth helpers.
    const badConfigSnippets: readonly [string, string][] = [
      [
        "files_abs_uri",
        `[extensions]\n\trefStorage = files://${victimFiles}/.git\n`,
      ],
      [
        "files_rel_uri",
        "[extensions]\n\trefStorage = files://../../victim-files/.git\n",
      ],
      [
        "reftable_abs_uri",
        `[extensions]\n\trefStorage = reftable://${victimReftable ?? outsideEmpty}/.git\n`,
      ],
      ["reftable_empty_uri", "[extensions]\n\trefStorage = reftable://\n"],
      [
        "files_trailing_space_unquoted",
        "[extensions]\n\trefStorage = files \n",
      ],
      [
        "files_trailing_space_quoted",
        '[extensions]\n\trefStorage = "files "\n',
      ],
      ["files_leading_space_quoted", '[extensions]\n\trefStorage = " files"\n'],
      ["files_uppercase", "[extensions]\n\trefStorage = FILES\n"],
      ["refstorage_valueless", "[extensions]\n\trefStorage\n"],
      ["refstorage_empty", "[extensions]\n\trefStorage =\n"],
      [
        "refstorage_multivalue",
        `[extensions]\n\trefStorage = reftable\n\trefStorage = reftable://${outsideEmpty}\n`,
      ],
      [
        "refstorage_bs_continuation",
        `[extensions]\n\trefStorage = files\\\n://${victimFiles}/.git\n`,
      ],
      [
        "refstorage_mixed_case_section_key",
        `[Extensions]\n\tRefStorage = files://${victimFiles}/.git\n`,
      ],
      [
        "extensions_subsection_quoted",
        '[extensions "sub"]\n\trefStorage = files\n',
      ],
      ["extensions_subsection_empty", '[extensions "sub"]\n'],
      ["extensions_subsection_dot", "[extensions.sub]\n\trefStorage = files\n"],
      ["objectformat_uri", "[extensions]\n\tobjectFormat = sha1://bad\n"],
      ["objectformat_upper", "[extensions]\n\tobjectFormat = SHA256\n"],
      ["objectformat_valueless", "[extensions]\n\tobjectFormat\n"],
      ["unknown_custom_ext", "[extensions]\n\tcustomExt = true\n"],
      [
        "banned_submodulepathconfig",
        "[extensions]\n\tsubmodulePathConfig = true\n",
      ],
      ["banned_postgres", "[extensions]\n\tpostgres = true\n"],
      ["partialclone_uri", "[extensions]\n\tpartialClone = files:///outside\n"],
      ["partialclone_traversal", "[extensions]\n\tpartialClone = ../origin\n"],
      ["partialclone_leading_dash", "[extensions]\n\tpartialClone = -evil\n"],
      ["partialclone_leading_dot", "[extensions]\n\tpartialClone = .hidden\n"],
      ["partialclone_double_dot", "[extensions]\n\tpartialClone = a..b\n"],
      ["partialclone_trailing_dot", "[extensions]\n\tpartialClone = origin.\n"],
      ["partialclone_slash", "[extensions]\n\tpartialClone = a/b\n"],
      ["partialclone_valueless", "[extensions]\n\tpartialClone\n"],
      [
        "partialclone_trailing_space",
        "[extensions]\n\tpartialClone = origin \n",
      ],
    ];

    for (const [label, cfg] of badConfigSnippets) {
      expect(
        validateRepoLocalExtensionsFromConfigText(cfg),
        `${label}: validateRepoLocalExtensionsFromConfigText`,
      ).toEqual({ ok: false, reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE });
      expect(
        parseAndValidateRepoLocalConfigText(cfg),
        `${label}: parseAndValidateRepoLocalConfigText`,
      ).toEqual({ ok: false, reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE });
    }

    // Benign config snippets pass pure-FS validator.
    for (const [label, cfg] of [
      ["files", "[extensions]\n\trefStorage = files\n"],
      ["reftable", "[extensions]\n\trefstorage = reftable\n"],
      ["sha1", "[extensions]\n\tobjectFormat = sha1\n"],
      ["sha256", "[extensions]\n\tobjectFormat = sha256\n"],
      ["worktreeConfig_bool", "[extensions]\n\tworktreeConfig = true\n"],
      ["worktreeConfig_valueless", "[extensions]\n\tworktreeConfig\n"],
      ["relativeWorktrees", "[extensions]\n\trelativeWorktrees = true\n"],
      ["preciousObjects", "[extensions]\n\tpreciousObjects = true\n"],
      ["partialClone_origin", "[extensions]\n\tpartialClone = origin\n"],
      ["noop", "[extensions]\n\tnoop = true\n"],
      ["noop_v1", "[extensions]\n\tnoop-v1 = true\n"],
    ] as const) {
      expect(
        validateRepoLocalExtensionsFromConfigText(cfg),
        `${label}: benign pure-FS extensions`,
      ).toEqual({ ok: true });
    }

    // Defense-in-depth policy regex + scoped probe parser checks.
    const probeRe = new RegExp(DANGEROUS_CONFIG_PROBE_REGEX, "i");
    expect(probeRe.test("extensions.refstorage")).toBe(true);
    expect(probeRe.test("extensions.objectformat")).toBe(true);
    expect(probeRe.test("extensions.customext")).toBe(true);
    expect(probeRe.test("extensions.submodulepathconfig")).toBe(true);

    for (const badScoped of [
      "local\0extensions.customext\0",
      "local\0extensions.submodulepathconfig\0",
      "local\0extensions.postgres\0",
      "worktree\0extensions.sub.refstorage\0",
    ]) {
      expect(
        parseScopedDangerousGitConfigOverrides(Buffer.from(badScoped, "utf8")),
        `scoped reject: ${badScoped}`,
      ).toEqual({ ok: false, reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE });
    }
    for (const okScoped of [
      "local\0extensions.refstorage\0",
      "local\0extensions.objectformat\0",
      "local\0extensions.partialclone\0",
      "local\0extensions.worktreeconfig\0",
      "local\0extensions.relativeworktrees\0",
    ]) {
      expect(
        parseScopedDangerousGitConfigOverrides(Buffer.from(okScoped, "utf8"))
          .ok,
        `scoped allow key: ${okScoped}`,
      ).toBe(true);
    }
    expect(
      validateScopedGitExtensionValues([
        "local",
        "extensions.refstorage\nreftable",
        "local",
        "extensions.objectformat\nsha256",
        "local",
        "extensions.partialclone\norigin",
      ]),
    ).toEqual({ ok: true });
    for (const badVals of [
      ["local", `extensions.refstorage\nfiles://${victimFiles}/.git`],
      ["local", "extensions.refstorage"],
      ["local", "extensions.refstorage\nfiles "],
      ["local", "extensions.objectformat\nsha1://bad"],
      ["local", "extensions.partialclone\n../origin"],
      ["local", "extensions.partialclone\n-evil"],
      ["local", "extensions.partialclone\nfiles:///outside"],
    ]) {
      expect(validateScopedGitExtensionValues(badVals).ok).toBe(false);
    }

    // 2. End-to-end real repos for every P0 attack vector (0 git spawns, <200ms, 0 outside leak/create/hang).
    const repoAttackCases: readonly {
      readonly label: string;
      readonly appendConfig?: string;
      readonly worktreeConfig?: string;
      readonly includeBody?: string;
      readonly secretToken?: string;
    }[] = [
      {
        label: "p0_files_abs_victim",
        appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${victimFiles}/.git\n`,
        secretToken: "secret-victim-branch-3759",
      },
      {
        label: "p0_files_abs_empty",
        appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${outsideEmpty}\n`,
      },
      {
        label: "p0_files_rel_victim",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://../../victim-files/.git\n",
        secretToken: victimFilesSha,
      },
      ...(victimReftable
        ? [
            {
              label: "p0_reftable_abs_victim",
              appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://${victimReftable}/.git\n`,
              secretToken: "secret-reftable-branch-3759",
            },
          ]
        : []),
      ...(hasFifo
        ? [
            {
              label: "p0_files_outside_fifo",
              appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${outsideFifoDir}\n`,
            },
          ]
        : []),
      {
        label: "p0_reftable_empty_uri",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://\n",
      },
      {
        label: "p0_files_trailing_space_unquoted",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files \n",
      },
      {
        label: "p0_files_trailing_space_quoted",
        appendConfig:
          '\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = "files "\n',
      },
      {
        label: "p0_refstorage_valueless",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage\n",
      },
      {
        label: "p0_refstorage_multivalue",
        appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable\n\trefStorage = reftable://${outsideEmpty}\n`,
      },
      {
        label: "p0_refstorage_bs_cont",
        appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files\\\n://${victimFiles}/.git\n`,
        secretToken: "secret-victim-branch-3759",
      },
      {
        label: "p0_config_worktree_refstorage",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n",
        worktreeConfig: `[extensions]\n\trefStorage = files://${victimFiles}/.git\n`,
      },
      {
        label: "p0_include_refstorage",
        appendConfig: "\n[include]\n\tpath = ./extra-ext.cfg\n",
        includeBody: `[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${victimFiles}/.git\n`,
      },
      {
        label: "p0_objectformat_bad",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = sha1://bad\n",
      },
      {
        label: "p0_unknown_customext",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tcustomExt = true\n",
      },
      {
        label: "p0_submodulepathconfig",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tsubmodulePathConfig = true\n",
      },
      {
        label: "p0_partialclone_uri",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = files:///outside\n",
      },
      {
        label: "p0_partialclone_traversal",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = ../origin\n",
      },
      {
        label: "p0_partialclone_dash",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = -evil\n",
      },
    ];

    const { port, headers } = await startHerdrBridge(baseDir);

    for (const tc of repoAttackCases) {
      const repoDir = initRepo(baseDir, tc.label, { "a.txt": "1\n" });
      const gitDir = path.join(repoDir, ".git");
      if (tc.appendConfig) {
        writeFileSync(path.join(gitDir, "config"), tc.appendConfig, {
          flag: "a",
        });
      }
      if (tc.worktreeConfig) {
        writeFileSync(
          path.join(gitDir, "config.worktree"),
          tc.worktreeConfig,
          "utf8",
        );
      }
      if (tc.includeBody) {
        writeFileSync(
          path.join(gitDir, "extra-ext.cfg"),
          tc.includeBody,
          "utf8",
        );
      }

      const cfgRes = await validateRepoLocalConfigFiles({
        repoRootReal: repoDir,
        gitDirReal: gitDir,
        commonDirReal: gitDir,
        isVerifiedLinkedWorktree: false,
        platform: process.platform,
      });
      expect(cfgRes, `${tc.label}: validateRepoLocalConfigFiles`).toEqual({
        ok: false,
        reason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
      });

      await assertBlockedPureFsZeroSpawns(baseDir, repoDir, tc.label, {
        secretToken: tc.secretToken,
      });

      // Live HTTP POST /herdr-core/worktrees on outsideEmpty attack must reject with 403 and create 0 files outside.
      if (tc.label === "p0_files_abs_empty") {
        const postRes = await fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees`,
          {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ repo_path: repoDir, slug: "p0-escape" }),
          },
        );
        expect(postRes.status).toBe(403);
        expect(readdirSync(outsideEmpty)).toEqual([]);
      }
    }

    // 3. Benign regressions: reftable, files, sha256, worktreeConfig, relativeWorktrees, partialClone=origin ALL pass.
    if (hasReftable) {
      const rtBenign = initRepo(
        baseDir,
        "benign-reftable",
        { "rt.ts": "export const rt = 1;\n" },
        ["--ref-format=reftable"],
      );
      expect((await validateRepoDotGitBoundary(rtBenign)).ok).toBe(true);
      const rtInsp = await inspectWorkspaceGit(makeWs(rtBenign, "ws_rt"), {});
      expect(rtInsp).toMatchObject({
        ok: true,
        data: { is_git: true, branch: "main" },
      });
    }

    const filesBenign = initRepo(baseDir, "benign-files-ext", {
      "a.ts": "export const a = 1;\n",
    });
    runSetupGit(filesBenign, ["config", "core.repositoryformatversion", "1"]);
    runSetupGit(filesBenign, ["config", "extensions.refStorage", "files"]);
    runSetupGit(filesBenign, ["config", "extensions.worktreeConfig", "true"]);
    runSetupGit(filesBenign, [
      "config",
      "extensions.relativeWorktrees",
      "true",
    ]);
    runSetupGit(filesBenign, ["config", "extensions.partialClone", "origin"]);
    expect((await validateRepoDotGitBoundary(filesBenign)).ok).toBe(true);
    expect(
      await inspectWorkspaceGit(makeWs(filesBenign, "ws_files_ext"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true, branch: "main" } });

    if (supportsInitArg(baseDir, "--object-format=sha256")) {
      const sha256Benign = initRepo(
        baseDir,
        "benign-sha256",
        { "h.ts": "export const h = 256;\n" },
        ["--object-format=sha256"],
      );
      expect((await validateRepoDotGitBoundary(sha256Benign)).ok).toBe(true);
      expect(
        await inspectWorkspaceGit(makeWs(sha256Benign, "ws_sha256"), {}),
      ).toMatchObject({ ok: true, data: { is_git: true, branch: "main" } });
    }
  });

  it("P1: blocks .git/logs/** and .git/worktrees/<wt>/logs/** symlinks, hardlinks, and FIFOs with 0 git spawns and protects outside files from create/write/unlink", async () => {
    const baseDir = makeTempDir("linger-3759-p1-");
    const { service, port, headers } = await startHerdrBridge(baseDir);

    // 1. .git/logs/refs -> outsideDir symlink refuses worktree creation / outside writes.
    if (process.platform !== "win32") {
      const outsideWriteDir = path.join(baseDir, "outside-logs-write");
      mkdirSync(outsideWriteDir, { recursive: true });
      const repoSymLogs = initRepo(baseDir, "p1-logs-refs-sym", {
        "a.txt": "1\n",
      });
      rmSync(path.join(repoSymLogs, ".git", "logs", "refs"), {
        recursive: true,
        force: true,
      });
      symlinkSync(
        outsideWriteDir,
        path.join(repoSymLogs, ".git", "logs", "refs"),
      );

      await assertBlockedPureFsZeroSpawns(
        baseDir,
        repoSymLogs,
        "p1_logs_refs_sym",
      );
      const createRes = await service.createWorktree({
        repo_path: repoSymLogs,
        slug: "should-block",
      });
      expect(createRes).toMatchObject(unsafe403);
      expect(readdirSync(outsideWriteDir)).toEqual([]);

      // 2. .git/logs/refs/heads/linger -> outsideDir containing precious-doc refuses removeWorktree & preserves precious-doc.
      const outsidePreciousDir = path.join(baseDir, "outside-precious");
      mkdirSync(outsidePreciousDir, { recursive: true });
      const preciousDoc = path.join(outsidePreciousDir, "precious-doc");
      writeFileSync(preciousDoc, "DO_NOT_DELETE_3759\n", "utf8");

      const repoUnlink = initRepo(baseDir, "p1-logs-unlink", {
        "a.txt": "1\n",
      });
      const createdWt = await service.createWorktree({
        repo_path: repoUnlink,
        slug: "precious-doc",
      });
      expect(createdWt.ok).toBe(true);
      if (createdWt.ok) {
        const lingerLogDir = path.join(
          repoUnlink,
          ".git",
          "logs",
          "refs",
          "heads",
          "linger",
        );
        rmSync(lingerLogDir, { recursive: true, force: true });
        symlinkSync(outsidePreciousDir, lingerLogDir);

        await assertBlockedPureFsZeroSpawns(
          baseDir,
          repoUnlink,
          "p1_logs_unlink",
        );
        const rmHttp = await fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees/remove`,
          {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              repo_path: repoUnlink,
              path: createdWt.data.path,
              force: true,
              delete_branch: true,
            }),
          },
        );
        expect(rmHttp.status).toBe(403);
        expect(existsSync(preciousDoc)).toBe(true);
        expect(readFileSync(preciousDoc, "utf8")).toBe("DO_NOT_DELETE_3759\n");
      }

      // 3. Real mkfifo at .git/logs/refs/heads/linger/hang-test fails closed in <200ms with 0 hang.
      const repoFifoMain = initRepo(baseDir, "p1-logs-fifo-main", {
        "a.txt": "1\n",
      });
      const lingerDir = path.join(
        repoFifoMain,
        ".git",
        "logs",
        "refs",
        "heads",
        "linger",
      );
      mkdirSync(lingerDir, { recursive: true });
      if (tryMkfifo(path.join(lingerDir, "hang-test"))) {
        await assertBlockedPureFsZeroSpawns(
          baseDir,
          repoFifoMain,
          "p1_logs_fifo_main",
          { maxMs: 200 },
        );
      }

      // 4. Real mkfifo at .git/worktrees/<wt>/logs/HEAD fails closed in <200ms for BOTH main repo and linked worktree.
      const repoFifoWt = initRepo(baseDir, "p1-logs-fifo-wt-main", {
        "a.txt": "1\n",
      });
      const linkedRaw = path.join(baseDir, "p1-logs-fifo-wt-linked");
      runSetupGit(repoFifoWt, [
        "worktree",
        "add",
        "-b",
        "feat/fifo-wt",
        linkedRaw,
      ]);
      const linkedReal = realpathSync.native(linkedRaw);
      const wtAdminName = readdirSync(
        path.join(repoFifoWt, ".git", "worktrees"),
      )[0]!;
      const wtLogsHead = path.join(
        repoFifoWt,
        ".git",
        "worktrees",
        wtAdminName,
        "logs",
        "HEAD",
      );
      mkdirSync(path.dirname(wtLogsHead), { recursive: true });
      rmSync(wtLogsHead, { force: true });
      if (tryMkfifo(wtLogsHead)) {
        await assertBlockedPureFsZeroSpawns(
          baseDir,
          repoFifoWt,
          "p1_wt_logs_fifo_from_main",
          { maxMs: 200 },
        );
        await assertBlockedPureFsZeroSpawns(
          baseDir,
          linkedReal,
          "p1_wt_logs_fifo_from_wt",
          { maxMs: 200 },
        );
      }
    }

    // 5. Hardlink (nlink=2) inside .git/logs/refs/heads/main fails closed.
    const repoHlLogs = initRepo(baseDir, "p1-logs-hardlink", {
      "a.txt": "1\n",
    });
    const outsideTarget = path.join(baseDir, "outside-hl-log-target");
    writeFileSync(outsideTarget, "HARDLINK_LOG_3759\n", "utf8");
    const mainLogFile = path.join(
      repoHlLogs,
      ".git",
      "logs",
      "refs",
      "heads",
      "main",
    );
    rmSync(mainLogFile, { force: true });
    linkSync(outsideTarget, mainLogFile);
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      repoHlLogs,
      "p1_logs_hardlink",
    );

    // 5b. Hardlink (nlink=2) at .git/worktrees/<wt>/logs/HEAD fails closed.
    const repoHlWtLogs = initRepo(baseDir, "p1-wt-logs-hl-main", {
      "a.txt": "1\n",
    });
    const hlWtRaw = path.join(baseDir, "p1-wt-logs-hl-linked");
    runSetupGit(repoHlWtLogs, ["worktree", "add", "-b", "feat/hl-wt", hlWtRaw]);
    const hlWtAdmin = readdirSync(
      path.join(repoHlWtLogs, ".git", "worktrees"),
    )[0]!;
    const hlWtLogHead = path.join(
      repoHlWtLogs,
      ".git",
      "worktrees",
      hlWtAdmin,
      "logs",
      "HEAD",
    );
    mkdirSync(path.dirname(hlWtLogHead), { recursive: true });
    rmSync(hlWtLogHead, { force: true });
    linkSync(outsideTarget, hlWtLogHead);
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      repoHlWtLogs,
      "p1_wt_logs_hardlink",
    );

    // 6. Benign repo with standard .git/logs/HEAD, refs/heads/main, refs/remotes/origin/main, and linked worktree logs/HEAD passes cleanly.
    const benignMain = initRepo(baseDir, "p1-benign-logs", { "a.txt": "1\n" });
    mkdirSync(
      path.join(benignMain, ".git", "logs", "refs", "remotes", "origin"),
      {
        recursive: true,
      },
    );
    writeFileSync(
      path.join(
        benignMain,
        ".git",
        "logs",
        "refs",
        "remotes",
        "origin",
        "main",
      ),
      "0".repeat(40) +
        " " +
        runSetupGit(benignMain, ["rev-parse", "HEAD"]).trim() +
        " Tester <t@linger.dev> 1700000000 +0000\tclone\n",
    );
    const benignWtRaw = path.join(baseDir, "p1-benign-logs-wt");
    runSetupGit(benignMain, [
      "worktree",
      "add",
      "-b",
      "feat/benign-log",
      benignWtRaw,
    ]);
    const benignWt = realpathSync.native(benignWtRaw);
    expect((await validateRepoDotGitBoundary(benignMain)).ok).toBe(true);
    expect((await validateRepoDotGitBoundary(benignWt)).ok).toBe(true);
    expect(
      await inspectWorkspaceGit(makeWs(benignMain, "ws_benign_logs"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });
    expect(
      await inspectWorkspaceGit(makeWs(benignWt, "ws_benign_logs_wt"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });
  });

  it("P2-1: threads trustedWorktreesBase through inspectStatus -> inspectWorkspaceGit so deleted managed worktrees return HTTP 200 while forged outside collisions still 403", async () => {
    const baseDir = makeTempDir("linger-3759-p2-1-");
    const { service, port, headers } = await startHerdrBridge(baseDir);

    const repoDir = initRepo(baseDir, "p2-managed-repo", {
      "src/app.ts": "export const ok = true;\n",
    });
    const created = await service.createWorktree({
      repo_path: repoDir,
      slug: "deleted-managed-wt",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // Delete the managed worktree directory on disk.
    rmSync(created.data.path, { recursive: true, force: true });
    expect(existsSync(created.data.path)).toBe(false);

    // Without trustedWorktreesBase, untrusted direct inspection still fails closed (403).
    expect(
      await inspectWorkspaceGit(makeWs(repoDir, "ws_untrusted"), {}),
    ).toMatchObject(unsafe403);

    // With HerdrCoreWorktreeService (in-memory stateDir), BOTH listWorktrees and inspectStatus succeed (HTTP 200).
    expect((await service.listWorktrees(repoDir)).ok).toBe(true);
    expect(
      (await service.inspectStatus(repoDir, { includePr: false })).ok,
    ).toBe(true);

    const listHttp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees?repo_path=${encodeURIComponent(repoDir)}`,
      { headers },
    );
    expect(listHttp.status).toBe(200);

    const statusHttp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/worktrees/status?path=${encodeURIComponent(repoDir)}&include_pr=false`,
      { headers },
    );
    expect(statusHttp.status).toBe(200);
    expect(await statusHttp.json()).toMatchObject({
      is_git: true,
      branch: "main",
    });

    // Attacker colliding <outside>/<slug>-<hash>/ghost/.git STILL fails closed with 403 on BOTH endpoints and 0 git spawns.
    const attackRepo = initRepo(baseDir, "p2-forged-collide", {
      "a.txt": "1\n",
    });
    const repoHash = crypto
      .createHash("sha256")
      .update(attackRepo, "utf8")
      .digest("hex")
      .slice(0, 8);
    const outsideBase = path.join(baseDir, "attacker-outside");
    const forgedContainer = path.join(
      outsideBase,
      `p2-forged-collide-${repoHash}`,
    );
    mkdirSync(forgedContainer, { recursive: true });
    const forgedAdmin = path.join(attackRepo, ".git", "worktrees", "ghost");
    mkdirSync(forgedAdmin, { recursive: true });
    writeFileSync(path.join(forgedAdmin, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(forgedAdmin, "commondir"), "../..\n");
    writeFileSync(
      path.join(forgedAdmin, "gitdir"),
      `${path.join(forgedContainer, "ghost", ".git")}\n`,
    );

    const shim = createPosixGitSpawnShim(baseDir, "p2_forged");
    const {
      service: attackSvc,
      port: attackPort,
      headers: attackHeaders,
    } = await startHerdrBridge(baseDir, shim?.env);
    expect(await attackSvc.listWorktrees(attackRepo)).toMatchObject(unsafe403);
    expect(
      await attackSvc.inspectStatus(attackRepo, { includePr: false }),
    ).toMatchObject(unsafe403);
    expect(
      (
        await fetch(
          `http://127.0.0.1:${attackPort}/herdr-core/worktrees?repo_path=${encodeURIComponent(attackRepo)}`,
          { headers: attackHeaders },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(
          `http://127.0.0.1:${attackPort}/herdr-core/worktrees/status?path=${encodeURIComponent(attackRepo)}&include_pr=false`,
          { headers: attackHeaders },
        )
      ).status,
    ).toBe(403);
    expect(shim?.readSpawns() ?? []).toEqual([]);
  });

  it("P3-1: enforces core.commitGraph=false across staticHardenedGitConfigPairs, hardenedGitPrefixArgs, and PROBE_STATIC_CONFIG_OVERRIDES", () => {
    for (const plat of ["darwin", "linux", "win32"] as const) {
      expect(staticHardenedGitConfigPairs(plat)).toContainEqual([
        "core.commitGraph",
        "false",
      ]);
      expect(hardenedGitPrefixArgs(plat)).toContain("core.commitGraph=false");
    }
    expect(PROBE_STATIC_CONFIG_OVERRIDES).toContain("core.commitGraph=false");
  });

  it("P3-2: scans .git/hooks strictly and .git/modules with immutable-object-only hardlink allowance, blocking symlinks/FIFOs/non-object hardlinks while preserving benign hooks and submodules", async () => {
    const baseDir = makeTempDir("linger-3759-p3-2-");
    const outsideTarget = path.join(baseDir, "outside-p32-target");
    writeFileSync(outsideTarget, "OUTSIDE_P32_3759\n", "utf8");

    // 1. .git/hooks: symlink, hardlink, and FIFO all fail closed fast with 0 git spawns.
    const hooksHlRepo = initRepo(baseDir, "p32-hooks-hl", { "a.txt": "1\n" });
    mkdirSync(path.join(hooksHlRepo, ".git", "hooks"), { recursive: true });
    linkSync(outsideTarget, path.join(hooksHlRepo, ".git", "hooks", "evil-hl"));
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      hooksHlRepo,
      "p32_hooks_hardlink",
    );

    if (process.platform !== "win32") {
      const hooksSymRepo = initRepo(baseDir, "p32-hooks-sym", {
        "a.txt": "1\n",
      });
      mkdirSync(path.join(hooksSymRepo, ".git", "hooks"), { recursive: true });
      symlinkSync(
        outsideTarget,
        path.join(hooksSymRepo, ".git", "hooks", "evil-sym"),
      );
      await assertBlockedPureFsZeroSpawns(
        baseDir,
        hooksSymRepo,
        "p32_hooks_symlink",
      );

      const hooksFifoRepo = initRepo(baseDir, "p32-hooks-fifo", {
        "a.txt": "1\n",
      });
      mkdirSync(path.join(hooksFifoRepo, ".git", "hooks"), { recursive: true });
      if (tryMkfifo(path.join(hooksFifoRepo, ".git", "hooks", "evil-fifo"))) {
        await assertBlockedPureFsZeroSpawns(
          baseDir,
          hooksFifoRepo,
          "p32_hooks_fifo",
          { maxMs: 200 },
        );
      }
    }

    // 2. .git/modules: symlink, FIFO (even at an object-like path!), and hardlinked non-object files ALL fail closed.
    const hardlinkForbiddenModulePaths: readonly string[] = [
      "sub/evil",
      "sub/HEAD",
      "sub/config",
      "sub/objects/info/alternates",
      "sub/objects/pack/multi-pack-index",
    ];
    for (const rel of hardlinkForbiddenModulePaths) {
      const label = `p32_mod_hl_${rel.replace(/[^a-z0-9]/gi, "_")}`;
      const r = initRepo(baseDir, label, { "a.txt": "1\n" });
      const targetPath = path.join(r, ".git", "modules", ...rel.split("/"));
      mkdirSync(path.dirname(targetPath), { recursive: true });
      linkSync(outsideTarget, targetPath);
      await assertBlockedPureFsZeroSpawns(baseDir, r, label);
    }

    if (process.platform !== "win32") {
      const modSymRepo = initRepo(baseDir, "p32-mod-sym", { "a.txt": "1\n" });
      const symTarget = path.join(
        modSymRepo,
        ".git",
        "modules",
        "sub",
        "objects",
        "aa",
        "b".repeat(38),
      );
      mkdirSync(path.dirname(symTarget), { recursive: true });
      symlinkSync(outsideTarget, symTarget);
      await assertBlockedPureFsZeroSpawns(
        baseDir,
        modSymRepo,
        "p32_mod_symlink_object_path",
      );

      const modFifoRepo = initRepo(baseDir, "p32-mod-fifo", { "a.txt": "1\n" });
      const fifoTarget = path.join(
        modFifoRepo,
        ".git",
        "modules",
        "sub",
        "objects",
        "aa",
        "c".repeat(38),
      );
      mkdirSync(path.dirname(fifoTarget), { recursive: true });
      if (tryMkfifo(fifoTarget)) {
        await assertBlockedPureFsZeroSpawns(
          baseDir,
          modFifoRepo,
          "p32_mod_fifo_object_path",
          { maxMs: 200 },
        );
      }

      // Symlink inside .git/worktrees/<wt>/modules/sub/evil also fails closed.
      const wtModRepo = initRepo(baseDir, "p32-wt-mod-sym", { "a.txt": "1\n" });
      const wtModLinked = path.join(baseDir, "p32-wt-mod-linked");
      runSetupGit(wtModRepo, [
        "worktree",
        "add",
        "-b",
        "feat/wt-mod",
        wtModLinked,
      ]);
      const wtModAdmin = readdirSync(
        path.join(wtModRepo, ".git", "worktrees"),
      )[0]!;
      const wtModEvil = path.join(
        wtModRepo,
        ".git",
        "worktrees",
        wtModAdmin,
        "modules",
        "sub",
        "evil",
      );
      mkdirSync(path.dirname(wtModEvil), { recursive: true });
      symlinkSync(outsideTarget, wtModEvil);
      await assertBlockedPureFsZeroSpawns(
        baseDir,
        wtModRepo,
        "p32_wt_mod_sym_from_main",
      );
    }

    // 3. Benign regressions: standard .git/hooks/pre-commit.sample + confined submodules (file:// AND local-clone hardlinked objects) stay allowed.
    const subSrc = initRepo(baseDir, "p32-benign-sub-src", {
      "lib.ts": "export const lib = 1;\n",
    });
    const superFileUrl = initRepo(baseDir, "p32-benign-super-fileurl", {
      "root.ts": "export const root = 1;\n",
    });
    mkdirSync(path.join(superFileUrl, ".git", "hooks"), { recursive: true });
    writeFileSync(
      path.join(superFileUrl, ".git", "hooks", "pre-commit.sample"),
      "#!/bin/sh\nexit 0\n",
      "utf8",
    );
    runSetupGit(superFileUrl, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      pathToFileURL(subSrc).href,
      "sub",
    ]);
    runSetupGit(superFileUrl, ["commit", "-m", "chore: add submodule"]);

    expect((await validateRepoDotGitBoundary(superFileUrl)).ok).toBe(true);
    expect(
      (
        await validateGitDirInternals(
          path.join(superFileUrl, ".git"),
          path.join(superFileUrl, ".git"),
        )
      ).ok,
    ).toBe(true);
    expect(
      await inspectWorkspaceGit(makeWs(superFileUrl, "ws_p32_fileurl"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });

    const superLocalClone = initRepo(baseDir, "p32-benign-super-local", {
      "root.ts": "export const root = 2;\n",
    });
    runSetupGit(superLocalClone, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subSrc,
      "sub",
    ]);
    runSetupGit(superLocalClone, [
      "commit",
      "-m",
      "chore: add local submodule",
    ]);
    expect((await validateRepoDotGitBoundary(superLocalClone)).ok).toBe(true);
    expect(
      await inspectWorkspaceGit(makeWs(superLocalClone, "ws_p32_local"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });
  });

  it("R2 P0: blocks submodule .git/modules/**/config, .git/worktrees/<wt>/modules/**/config, and sibling submodule metadata escapes in pure FS with 0 git spawns while preserving benign submodules", async () => {
    const baseDir = makeTempDir("linger-3759-r2-submod-");
    const victimRepo = initRepo(
      baseDir,
      "r2-victim",
      { "secret.txt": "R2_VICTIM_SECRET_3759\n" },
      [],
      "r2-secret-branch-3759",
    );
    const outsideDir = path.join(baseDir, "r2-outside");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(
      path.join(outsideDir, "evil.cfg"),
      "[user]\n\tname = evil\n",
      "utf8",
    );
    const fifoDir = path.join(baseDir, "r2-outside-fifo");
    mkdirSync(fifoDir, { recursive: true });
    const hasFifo = tryMkfifo(path.join(fifoDir, "HEAD"));

    const subSrc = initRepo(baseDir, "r2-sub-src", {
      "lib.ts": "export const r2 = 1;\n",
    });

    const createSuperWithSub = (name: string): string => {
      const sup = initRepo(baseDir, name, {
        "root.ts": "export const x = 1;\n",
      });
      runSetupGit(sup, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        pathToFileURL(subSrc).href,
        "sub",
      ]);
      runSetupGit(sup, ["commit", "-m", "chore: add sub"]);
      return sup;
    };

    // 1. .git/modules/sub/config attacks: refStorage URI (files/reftable/FIFO), submodulepathconfig, dangerous keys, transitive [include]/[includeIf], core.worktree escape.
    const configAttackCases: readonly {
      readonly label: string;
      readonly appendConfig?: string;
      readonly worktreeConfig?: string;
      readonly includeBody?: string;
      readonly nestedPath?: readonly string[];
    }[] = [
      {
        label: "r2_sub_files_uri",
        appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      },
      {
        label: "r2_sub_reftable_uri",
        appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = reftable://${victimRepo}/.git\n`,
      },
      ...(hasFifo
        ? [
            {
              label: "r2_sub_fifo_uri",
              appendConfig: `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${fifoDir}\n`,
            },
          ]
        : []),
      {
        label: "r2_sub_submodulepathconfig",
        appendConfig:
          "\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\tsubmodulePathConfig = true\n",
      },
      {
        label: "r2_sub_fsmonitor",
        appendConfig: "\n[core]\n\tfsmonitor = /bin/sh\n",
      },
      {
        label: "r2_sub_sshcommand",
        appendConfig: "\n[core]\n\tsshCommand = /bin/sh\n",
      },
      {
        label: "r2_sub_hookspath",
        appendConfig: "\n[core]\n\thooksPath = /tmp/evil-hooks\n",
      },
      {
        label: "r2_sub_hook_section",
        appendConfig: '\n[hook "pwn"]\n\tcommand = /bin/sh\n',
      },
      {
        label: "r2_sub_include_outside",
        appendConfig: `\n[include]\n\tpath = ${path.join(outsideDir, "evil.cfg")}\n`,
      },
      {
        label: "r2_sub_include_transitive_refstorage",
        appendConfig: "\n[include]\n\tpath = ./extra-sub.cfg\n",
        includeBody: `[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      },
      {
        label: "r2_sub_includeif",
        appendConfig: '\n[includeIf "gitdir:/"]\n\tpath = ./ok.cfg\n',
      },
      {
        label: "r2_sub_worktree_escape",
        appendConfig: "\n[core]\n\tworktree = ../../../../r2-outside\n",
      },
      {
        label: "r2_sub_config_worktree_refstorage",
        worktreeConfig: `[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      },
      {
        label: "r2_nested_a_modules_b_config",
        nestedPath: ["a", "modules", "b", "config"],
        appendConfig: `[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      },
    ];

    for (const tc of configAttackCases) {
      const sup = createSuperWithSub(tc.label);
      const gitDir = path.join(sup, ".git");
      const subModDir = path.join(gitDir, "modules", "sub");
      if (tc.nestedPath) {
        const nestedCfg = path.join(gitDir, "modules", ...tc.nestedPath);
        mkdirSync(path.dirname(nestedCfg), { recursive: true });
        writeFileSync(nestedCfg, tc.appendConfig ?? "", "utf8");
      } else {
        if (tc.appendConfig) {
          writeFileSync(path.join(subModDir, "config"), tc.appendConfig, {
            flag: "a",
          });
        }
        if (tc.worktreeConfig) {
          writeFileSync(
            path.join(subModDir, "config.worktree"),
            tc.worktreeConfig,
            "utf8",
          );
        }
        if (tc.includeBody) {
          writeFileSync(
            path.join(subModDir, "extra-sub.cfg"),
            tc.includeBody,
            "utf8",
          );
        }
      }

      const cfgRes = await validateRepoLocalConfigFiles({
        repoRootReal: sup,
        gitDirReal: gitDir,
        commonDirReal: gitDir,
        isVerifiedLinkedWorktree: false,
        platform: process.platform,
      });
      expect(cfgRes.ok, `${tc.label}: validateRepoLocalConfigFiles`).toBe(
        false,
      );

      await assertBlockedPureFsZeroSpawns(baseDir, sup, tc.label, {
        secretToken: "r2-secret-branch-3759",
      });
    }

    // 2. Linked worktree .git/worktrees/<wt>/modules/sub/config with extensions.refStorage -> blocked from BOTH main repo and linked worktree with 0 git spawns.
    const wtMain = createSuperWithSub("r2-wt-mod-main");
    const wtLinkedRaw = path.join(baseDir, "r2-wt-mod-linked");
    runSetupGit(wtMain, ["worktree", "add", "-b", "feat/r2-wt", wtLinkedRaw]);
    const wtLinked = realpathSync.native(wtLinkedRaw);
    runSetupGit(wtLinked, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
    ]);
    const wtAdminName = readdirSync(path.join(wtMain, ".git", "worktrees"))[0]!;
    const wtSubCfg = path.join(
      wtMain,
      ".git",
      "worktrees",
      wtAdminName,
      "modules",
      "sub",
      "config",
    );
    writeFileSync(
      wtSubCfg,
      `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      { flag: "a" },
    );
    await assertBlockedPureFsZeroSpawns(baseDir, wtMain, "r2_wt_sub_from_main");
    await assertBlockedPureFsZeroSpawns(baseDir, wtLinked, "r2_wt_sub_from_wt");

    // 3. Sibling submodule metadata pointers: reftable/tables.list traversal, commondir escape, objects/info/alternates escape, multi-pack-index PNAM traversal, gitdir escape, .gitmodules escape.
    const repoSubRt = createSuperWithSub("r2-sub-reftable-trav");
    const subRtDir = path.join(repoSubRt, ".git", "modules", "sub", "reftable");
    mkdirSync(subRtDir, { recursive: true });
    writeFileSync(
      path.join(subRtDir, "tables.list"),
      "../../../../r2-victim/.git/reftable/0x0001.ref\n",
      "utf8",
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      repoSubRt,
      "r2_sub_reftable_tables_list",
    );

    const repoSubCommon = createSuperWithSub("r2-sub-commondir");
    writeFileSync(
      path.join(repoSubCommon, ".git", "modules", "sub", "commondir"),
      `${path.join(victimRepo, ".git")}\n`,
      "utf8",
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      repoSubCommon,
      "r2_sub_commondir_escape",
    );

    const repoSubAlt = createSuperWithSub("r2-sub-alternates");
    const subAltInfo = path.join(
      repoSubAlt,
      ".git",
      "modules",
      "sub",
      "objects",
      "info",
    );
    mkdirSync(subAltInfo, { recursive: true });
    writeFileSync(
      path.join(subAltInfo, "alternates"),
      `${path.join(victimRepo, ".git", "objects")}\n`,
      "utf8",
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      repoSubAlt,
      "r2_sub_alternates_escape",
    );

    const repoSubMidx = createSuperWithSub("r2-sub-midx");
    const subPackDir = path.join(
      repoSubMidx,
      ".git",
      "modules",
      "sub",
      "objects",
      "pack",
    );
    mkdirSync(subPackDir, { recursive: true });
    // Minimal invalid/truncated MIDX header fails closed in validateMultiPackIndexFiles.
    writeFileSync(
      path.join(subPackDir, "multi-pack-index"),
      Buffer.from("MIDX\x01\x01\x01\x00\x00\x00\x00\x01", "binary"),
    );
    await assertBlockedPureFsZeroSpawns(baseDir, repoSubMidx, "r2_sub_midx");

    const repoSubGitdir = createSuperWithSub("r2-sub-gitdir-ptr");
    writeFileSync(
      path.join(repoSubGitdir, ".git", "modules", "sub", "gitdir"),
      `${path.join(outsideDir, ".git")}\n`,
      "utf8",
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      repoSubGitdir,
      "r2_sub_gitdir_escape",
    );

    const repoGitmodulesEscape = createSuperWithSub("r2-gitmodules-ptr");
    writeFileSync(
      path.join(repoGitmodulesEscape, "sub", ".git"),
      `gitdir: ${path.join(victimRepo, ".git")}\n`,
      "utf8",
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      repoGitmodulesEscape,
      "r2_gitmodules_sub_dotgit_escape",
    );

    // 3b. Tracked gitlink (mode 160000 in .git/index) WITHOUT .gitmodules and WITHOUT .git/modules/!
    const createGitlinkOnlyRepo = (
      name: string,
    ): { sup: string; sub: string } => {
      const sup = initRepo(baseDir, name, {
        "root.ts": "export const g = 1;\n",
      });
      const sub = initRepo(sup, "sub", { "inner.ts": "export const i = 1;\n" });
      const subSha = runSetupGit(sub, ["rev-parse", "HEAD"]).trim();
      runSetupGit(sup, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${subSha},sub`,
      ]);
      runSetupGit(sup, [
        "commit",
        "-m",
        "chore: tracked gitlink without gitmodules",
      ]);
      return { sup, sub };
    };

    const glRefStorage = createGitlinkOnlyRepo("r2-gitlink-refstorage");
    writeFileSync(
      path.join(glRefStorage.sub, ".git", "config"),
      `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      { flag: "a" },
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      glRefStorage.sup,
      "r2_gitlink_no_gitmodules_refstorage",
      { secretToken: "r2-secret-branch-3759" },
    );

    if (hasFifo) {
      const glFifo = createGitlinkOnlyRepo("r2-gitlink-fifo");
      writeFileSync(
        path.join(glFifo.sub, ".git", "config"),
        `\n[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefStorage = files://${fifoDir}\n`,
        { flag: "a" },
      );
      await assertBlockedPureFsZeroSpawns(
        baseDir,
        glFifo.sup,
        "r2_gitlink_no_gitmodules_fifo",
        { maxMs: 200 },
      );
    }

    const glOutsideFile = createGitlinkOnlyRepo("r2-gitlink-outside-ptr");
    rmSync(path.join(glOutsideFile.sub, ".git"), {
      recursive: true,
      force: true,
    });
    writeFileSync(
      path.join(glOutsideFile.sub, ".git"),
      `gitdir: ${path.join(victimRepo, ".git")}\n`,
      "utf8",
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      glOutsideFile.sup,
      "r2_gitlink_no_gitmodules_dotgit_outside",
    );

    if (process.platform !== "win32") {
      const glSym = createGitlinkOnlyRepo("r2-gitlink-symlink");
      rmSync(path.join(glSym.sub, ".git"), { recursive: true, force: true });
      symlinkSync(path.join(victimRepo, ".git"), path.join(glSym.sub, ".git"));
      await assertBlockedPureFsZeroSpawns(
        baseDir,
        glSym.sup,
        "r2_gitlink_no_gitmodules_dotgit_symlink",
      );
    }

    // 3c. Linked worktree .git/worktrees/<wt>/config.worktree refStorage escape blocked even when inspecting main repo.
    const wtCfgMain = initRepo(baseDir, "r2-wt-cfg-main", { "a.txt": "1\n" });
    const wtCfgLinkedRaw = path.join(baseDir, "r2-wt-cfg-linked");
    runSetupGit(wtCfgMain, [
      "worktree",
      "add",
      "-b",
      "feat/wt-cfg",
      wtCfgLinkedRaw,
    ]);
    const wtCfgAdmin = readdirSync(
      path.join(wtCfgMain, ".git", "worktrees"),
    )[0]!;
    writeFileSync(
      path.join(wtCfgMain, ".git", "worktrees", wtCfgAdmin, "config.worktree"),
      `[extensions]\n\trefStorage = files://${victimRepo}/.git\n`,
      "utf8",
    );
    await assertBlockedPureFsZeroSpawns(
      baseDir,
      wtCfgMain,
      "r2_wt_config_worktree_from_main",
    );

    // 4. Benign controls: normal submodule (core.worktree = ../../../sub), inline tracked gitlink, and linked worktree with initialized submodule ALL pass cleanly.
    const benignGitlink = createGitlinkOnlyRepo("r2-benign-gitlink");
    expect((await validateRepoDotGitBoundary(benignGitlink.sup)).ok).toBe(true);
    expect(
      await inspectWorkspaceGit(makeWs(benignGitlink.sup, "ws_benign_gl"), {}),
    ).toMatchObject({ ok: true, data: { is_git: true } });

    const benignSup = createSuperWithSub("r2-benign-sub");
    const benignWtRaw = path.join(baseDir, "r2-benign-sub-wt");
    runSetupGit(benignSup, [
      "worktree",
      "add",
      "-b",
      "feat/r2-benign-wt",
      benignWtRaw,
    ]);
    const benignWt = realpathSync.native(benignWtRaw);
    runSetupGit(benignWt, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
    ]);
    for (const dir of [benignSup, benignWt, path.join(benignSup, "sub")]) {
      expect((await validateRepoDotGitBoundary(dir)).ok, `benign ${dir}`).toBe(
        true,
      );
      expect(
        await runHardenedGit(
          dir,
          ["status", "--porcelain=v2", "--branch", "--ignore-submodules=all"],
          { timeoutMs: 3_000, maxBuffer: 64 * 1024 },
        ),
        `benign status ${dir}`,
      ).toMatchObject({ ok: true });
      expect(
        await inspectWorkspaceGit(makeWs(dir, `ws_${path.basename(dir)}`), {}),
        `benign inspect ${dir}`,
      ).toMatchObject({ ok: true, data: { is_git: true } });
    }
  });
});
