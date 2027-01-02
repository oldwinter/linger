import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import {
  chmodSync,
  cpSync,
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
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertSafeUxV3GitControlFiles,
  resolveSafeUxV3GitDirs,
} from "../herdr-core/ux-v3-git-guard.js";
import { HerdrCoreWorktreeService } from "../herdr-core/worktree-service.js";
import { silentLog } from "../test-support.js";
import { CompanionGateway } from "./gateway.js";
import {
  createGitHardeningSession,
  hasBrokenGitDirFile,
  isRegisteredLinkedWorktreeSync,
  probeDynamicGitConfigOverrides,
  runHardenedGit,
  runHardenedGitWithStderr,
  staticHardenedGitConfigPairs,
  validateRepoDotGitBoundary,
  verifyConfinedLinkedWorktreeAdmin,
} from "./git-hardening.js";
import { validateRepoLocalConfigFiles } from "./git-hardening-includes.js";
import { validateGitDirInternals } from "./git-hardening-internals.js";
import { validateWorkspaceGitControlFiles } from "./git-hardening-metadata.js";
import { validateMultiPackIndexFiles } from "./git-hardening-midx.js";
import {
  resolvePointerPathNoLexicalCollapseAsync,
  resolvePointerPathNoLexicalCollapseSync,
} from "./git-hardening-pointer-resolve.js";
import { PROBE_STATIC_CONFIG_OVERRIDES } from "./git-hardening-policy.js";
import { validateRepoLocalCoreWorktree } from "./git-hardening-worktree.js";
import { PairingManager, ensureHostId } from "./pairing.js";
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
  commitMessage = "feat: seed",
): string {
  const repoDir = path.join(baseDir, name);
  mkdirSync(repoDir, { recursive: true });
  runSetupGit(repoDir, ["init", "-b", "main", ...extraInitArgs]);
  runSetupGit(repoDir, ["config", "commit.gpgsign", "false"]);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(repoDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    runSetupGit(repoDir, ["add", "--", relPath]);
  }
  runSetupGit(repoDir, ["commit", "-m", commitMessage]);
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

function supportsReftableInit(baseDir: string): boolean {
  const probeDir = path.join(baseDir, "reftable-cap-probe");
  mkdirSync(probeDir, { recursive: true });
  try {
    runSetupGit(probeDir, ["init", "--ref-format=reftable", "-b", "main"]);
    return existsSync(path.join(probeDir, ".git", "reftable", "tables.list"));
  } catch {
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

/**
 * Builds a structurally valid Git MIDX v1 binary with custom PNAM packfile
 * names and a real SHA-1 trailing checksum so both real `git` and the static
 * validator parse it identically.
 */
function buildSyntheticMidxV1(
  packNames: readonly string[],
  options?: {
    readonly declaredPackCount?: number;
    readonly omitPnamChunk?: boolean;
    readonly rawPnamBytes?: Buffer;
    readonly version?: number;
    readonly magic?: string;
  },
): Buffer {
  const header = Buffer.alloc(12);
  header.write(options?.magic ?? "MIDX", 0, 4, "ascii");
  header[4] = options?.version ?? 1;
  header[5] = 1; // SHA-1
  const chunks: { readonly id: string; readonly data: Buffer }[] = [];

  if (!options?.omitPnamChunk) {
    let pnam: Buffer;
    if (options?.rawPnamBytes) {
      pnam = options.rawPnamBytes;
    } else {
      const raw = Buffer.from(packNames.map((n) => `${n}\0`).join(""), "utf8");
      const pad = (4 - (raw.byteLength % 4)) % 4;
      pnam = pad === 0 ? raw : Buffer.concat([raw, Buffer.alloc(pad)]);
    }
    chunks.push({ id: "PNAM", data: pnam });
  }
  // Minimal valid OIDF (256 * 4 = 1024 bytes), OIDL (0), OOFF (0) chunks.
  chunks.push({ id: "OIDF", data: Buffer.alloc(1024) });
  chunks.push({ id: "OIDL", data: Buffer.alloc(0) });
  chunks.push({ id: "OOFF", data: Buffer.alloc(0) });

  header[6] = chunks.length;
  header[7] = 0; // base count
  header.writeUInt32BE(options?.declaredPackCount ?? packNames.length, 8);

  const table = Buffer.alloc((chunks.length + 1) * 12);
  let cursor = BigInt(12 + table.byteLength);
  for (let i = 0; i < chunks.length; i += 1) {
    const ch = chunks[i]!;
    table.write(ch.id, i * 12, 4, "ascii");
    table.writeBigUInt64BE(cursor, i * 12 + 4);
    cursor += BigInt(ch.data.byteLength);
  }
  // Terminating sentinel chunk entry (id = 0x00000000, offset = end of chunks).
  table.writeUInt32BE(0, chunks.length * 12);
  table.writeBigUInt64BE(cursor, chunks.length * 12 + 4);

  const body = Buffer.concat([header, table, ...chunks.map((c) => c.data)]);
  const checksum = crypto.createHash("sha1").update(body).digest();
  return Buffer.concat([body, checksum]);
}

const unsafe403 = { ok: false, status: 403, code: "UNSAFE_GIT_CONFIG" };

describe("Issue #3708: P0 symlink/.. lexical collapse, P1-1 multi-pack-index PNAM traversal, P1-2 rebase/sequencer/rr-cache FIFO DoS, and P3-2/P3-3 hardening", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeTempDir(prefix = "linger-3708-"): string {
    const dir = realpathSync.native(
      mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function assertBlockedFastZeroSpawns(
    repoDir: string,
    label: string,
    secretToken?: string,
  ): Promise<void> {
    const t0 = Date.now();
    const boundary = await validateRepoDotGitBoundary(repoDir);
    expect(
      boundary.ok,
      `${label}: validateRepoDotGitBoundary got ${JSON.stringify(boundary)}`,
    ).toBe(false);

    const session = createGitHardeningSession();
    const probe = await probeDynamicGitConfigOverrides(repoDir, {
      probeSession: session,
    });
    expect(probe.ok, `${label}: probeDynamicGitConfigOverrides`).toBe(false);
    expect(session.probeSpawns, `${label}: 0 probe spawns`).toBe(0);

    const insp = await inspectWorkspaceGit(makeWs(repoDir, `ws_${label}`), {});
    expect(insp, `${label}: inspectWorkspaceGit 403`).toMatchObject(unsafe403);
    if (secretToken) {
      expect(JSON.stringify(insp)).not.toContain(secretToken);
    }

    await expect(
      assertSafeUxV3GitControlFiles(repoDir),
      `${label}: assertSafeUxV3GitControlFiles`,
    ).rejects.toThrow();
    await expect(
      resolveSafeUxV3GitDirs(repoDir),
      `${label}: resolveSafeUxV3GitDirs`,
    ).rejects.toThrow();

    expect(Date.now() - t0, `${label}: fast fail < 500ms`).toBeLessThan(500);
  }

  async function startCompanion(baseDir: string, repoDir: string) {
    const gwDir = path.join(baseDir, `gw-${cleanups.length}`);
    mkdirSync(gwDir, { recursive: true });
    const hostId = ensureHostId(gwDir);

    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () =>
        resolve((upstream.address() as AddressInfo).port),
      );
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
          upstream.closeAllConnections();
        }),
    );

    const gwRef: { current?: CompanionGateway } = {};
    const pairing = new PairingManager({
      directory: gwDir,
      hostId,
      getHostName: () => "Host3708",
      getTlsFingerprint: () => "",
      getTenantId: () => "tenant_3708",
      mintDeviceSession: async () => ({
        sessionCookie: "sess_3708",
        sessionMode: "dedicated",
        tenantId: "tenant_3708",
      }),
      onDeviceRevoked: (id) => gwRef.current?.revokeDeviceConnections(id),
      log: silentLog,
    });
    const gateway = new CompanionGateway({
      bindHost: "127.0.0.1",
      port: 0,
      tls: false,
      pairing,
      hostId,
      getHostName: () => "Host3708",
      desktopVersion: "0.18.0",
      hostname: "host-3708.local",
      getAddresses: () => ({
        lan: ["127.0.0.1"],
        tailscale: [],
        allIps: ["127.0.0.1"],
      }),
      getTeamHubBaseUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getDocumentRuntimeUrl: () => `http://127.0.0.1:${upstreamPort}`,
      getStatusSnapshot: () => ({
        computer_id: "comp_3708",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      getWorkspaceRoots: () => [{ path: repoDir, name: "WS3708" }],
      log: silentLog,
    });
    gwRef.current = gateway;
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    const win = pairing.openPairingWindow();
    const pairRes = await fetch(`http://127.0.0.1:${port}/companion/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: win.pair_secret,
        device_name: "Phone",
        platform: "ios",
        app_version: "1.0.0",
      }),
    });
    expect(pairRes.status).toBe(200);
    const { token } = (await pairRes.json()) as {
      token: string;
    };
    const wsRes = await fetch(
      `http://127.0.0.1:${port}/companion/v1/workspaces`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(wsRes.status).toBe(200);
    const wsBody = (await wsRes.json()) as {
      workspaces: readonly { id: string }[];
    };
    const wsId = wsBody.workspaces[0]!.id;
    return {
      fetchGit: () =>
        fetch(`http://127.0.0.1:${port}/companion/v1/workspaces/${wsId}/git`, {
          headers: { authorization: `Bearer ${token}` },
        }),
    };
  }

  it("Group 1 (P0 + P3-2): blocks symlink/.. lexical collapse across all Git pointers (.git gitdir, commondir, alternates, core.worktree, reverse gitdir) with 0 spawns and 0 index.lock writes while preserving benign controls", async () => {
    const baseDir = makeTempDir("linger-3708-p0-");
    const hostSecret = "HOST_NON_GIT_SECRET_3708_TOKEN";
    const victimSecret = "VICTIM_REPO_SECRET_3708_TOKEN";

    // Victim 1: non-Git plain host directory (PoC A5 target).
    const victimPlain = path.join(baseDir, "victim-plain");
    mkdirSync(path.join(victimPlain, "sub"), { recursive: true });
    writeFileSync(path.join(victimPlain, "host-secret.txt"), `${hostSecret}\n`);

    // Victim 2: outside Files-backend Git repository (PoC A1a/A3/A4 target).
    const victimRepo = initRepo(
      baseDir,
      "victim-repo",
      { "secret.txt": `${victimSecret}\n`, "sub/keep.txt": "ok\n" },
      [],
      `secret commit ${victimSecret}`,
    );

    // PoC A5: [core] worktree = ../jump/.. (and absolute <ws>/jump/..) -> 0 git spawns, 0 plaintext leak.
    const repoA5 = initRepo(baseDir, "ws-a5-worktree", {
      "host-secret.txt": "decoy\n",
    });
    symlinkSync(path.join(victimPlain, "sub"), path.join(repoA5, "jump"));
    writeFileSync(
      path.join(repoA5, ".git", "config"),
      "\n[core]\n\tworktree = ../jump/..\n",
      { flag: "a" },
    );
    await assertBlockedFastZeroSpawns(
      repoA5,
      "poc_a5_rel_worktree",
      hostSecret,
    );
    const compA5 = await startCompanion(baseDir, repoA5);
    const resA5 = await compA5.fetchGit();
    expect(resA5.status).toBe(403);
    expect(await resA5.text()).not.toContain(hostSecret);

    // Direct call to validateRepoLocalCoreWorktree with synthetic probe (covers lines 552 & 561).
    const directA5 = await validateRepoLocalCoreWorktree({
      cwd: repoA5,
      platform: process.platform,
      env: process.env,
      timeout: 3_000,
      execConfigProbe: async () => ({
        stdout: Buffer.from(
          "local\0file:.git/config\0core.worktree\n../jump/..\0",
        ),
        stderr: Buffer.alloc(0),
      }),
      decodeProbeEntries: (raw) => ({
        ok: true,
        entries: Buffer.from(raw).toString("utf8").split("\0").filter(Boolean),
      }),
      resolveOriginFile: async () => undefined,
      formatExecDetail: (_e, fallback) => fallback,
    });
    expect(directA5.ok).toBe(false);

    // Absolute [core] worktree = <ws>/jump/.. (raw string, no path.join lexical collapse!)
    const repoA5Abs = initRepo(baseDir, "ws-a5-abs-worktree", {
      "host-secret.txt": "decoy\n",
    });
    symlinkSync(path.join(victimPlain, "sub"), path.join(repoA5Abs, "jump"));
    writeFileSync(
      path.join(repoA5Abs, ".git", "config"),
      `\n[core]\n\tworktree = ${repoA5Abs}/jump/..\n`,
      { flag: "a" },
    );
    await assertBlockedFastZeroSpawns(
      repoA5Abs,
      "poc_a5_abs_worktree",
      hostSecret,
    );

    // External separate-gitdir config with [core] worktree = ../jump/.. (exercises resolveConfigCoreWorktreeSingleRoot).
    const sepGd = path.join(baseDir, "sep-a5-gd");
    const sepWs = path.join(baseDir, "sep-a5-ws");
    mkdirSync(sepWs, { recursive: true });
    runSetupGit(sepWs, ["init", "-b", "main", `--separate-git-dir=${sepGd}`]);
    runSetupGit(sepWs, ["config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(sepWs, "a.txt"), "seed\n");
    runSetupGit(sepWs, ["add", "."]);
    runSetupGit(sepWs, ["commit", "-m", "seed"]);
    symlinkSync(path.join(victimPlain, "sub"), path.join(baseDir, "jump-sep"));
    writeFileSync(
      path.join(sepGd, "config"),
      "\n[core]\n\tworktree = ../jump-sep/..\n",
      { flag: "a" },
    );
    await assertBlockedFastZeroSpawns(
      sepWs,
      "poc_a5_sep_gitdir_worktree",
      hostSecret,
    );

    // PoC A1a & P3-2: .git gitdir: nested/jump/../.git (relative & absolute) -> 0 spawns, 0 index.lock in victim!
    const decoyTemplate = initRepo(baseDir, "decoy-template", {
      "README.md": "benign\n",
    });
    for (const mode of ["relative", "absolute"] as const) {
      const ws = path.join(baseDir, `ws-a1a-${mode}`);
      mkdirSync(path.join(ws, "nested"), { recursive: true });
      cpSync(
        path.join(decoyTemplate, ".git"),
        path.join(ws, "nested", ".git"),
        { recursive: true },
      );
      symlinkSync(
        path.join(victimRepo, "sub"),
        path.join(ws, "nested", "jump"),
      );
      const pointerTarget =
        mode === "relative"
          ? "nested/jump/../.git"
          : `${ws}/nested/jump/../.git`;
      writeFileSync(path.join(ws, ".git"), `gitdir: ${pointerTarget}\n`);

      expect(
        await hasBrokenGitDirFile(ws),
        `a1a_${mode}: must not be treated as broken gitdir`,
      ).toBe(false);
      await assertBlockedFastZeroSpawns(ws, `poc_a1a_${mode}`, victimSecret);
      expect(
        existsSync(path.join(victimRepo, ".git", "index.lock")),
        `a1a_${mode}: zero index.lock in victim`,
      ).toBe(false);
      expect(
        isRegisteredLinkedWorktreeSync(
          ws,
          ws,
          process.platform,
          (dir) => path.resolve(dir) === path.parse(dir).root,
        ),
      ).toBe(false);
    }

    // PoC A1c: Reftable outside victim repo via gitdir: nested/jump/../.git.
    if (supportsReftableInit(baseDir)) {
      const reftableVictim = initRepo(
        baseDir,
        "victim-reftable",
        { "secret.txt": `${victimSecret}\n`, "sub/keep.txt": "ok\n" },
        ["--ref-format=reftable"],
        `reftable secret ${victimSecret}`,
      );
      const wsA1c = path.join(baseDir, "ws-a1c-reftable");
      mkdirSync(path.join(wsA1c, "nested"), { recursive: true });
      cpSync(
        path.join(decoyTemplate, ".git"),
        path.join(wsA1c, "nested", ".git"),
        { recursive: true },
      );
      symlinkSync(
        path.join(reftableVictim, "sub"),
        path.join(wsA1c, "nested", "jump"),
      );
      writeFileSync(path.join(wsA1c, ".git"), "gitdir: nested/jump/../.git\n");
      expect(await hasBrokenGitDirFile(wsA1c)).toBe(false);
      await assertBlockedFastZeroSpawns(
        wsA1c,
        "poc_a1c_reftable",
        victimSecret,
      );
      expect(existsSync(path.join(reftableVictim, ".git", "index.lock"))).toBe(
        false,
      );
    }

    // PoC A1b: .git gitdir: jump/../real_gd -> outside FIFO [include] rejected FAST (< 500ms, not 3s hang!).
    const outsideA1b = path.join(baseDir, "outside-a1b");
    mkdirSync(path.join(outsideA1b, "sub"), { recursive: true });
    cpSync(path.join(decoyTemplate, ".git"), path.join(outsideA1b, "real_gd"), {
      recursive: true,
    });
    const fifoA1b = path.join(outsideA1b, "hang.fifo");
    if (process.platform !== "win32") {
      expect(tryMkfifo(fifoA1b)).toBe(true);
      writeFileSync(
        path.join(outsideA1b, "real_gd", "config"),
        `\n[include]\n\tpath = ${fifoA1b}\n`,
        { flag: "a" },
      );
    }
    const wsA1b = path.join(baseDir, "ws-a1b-fifo");
    mkdirSync(wsA1b, { recursive: true });
    cpSync(path.join(decoyTemplate, ".git"), path.join(wsA1b, "real_gd"), {
      recursive: true,
    });
    symlinkSync(path.join(outsideA1b, "sub"), path.join(wsA1b, "jump"));
    writeFileSync(path.join(wsA1b, ".git"), "gitdir: jump/../real_gd\n");
    expect(await hasBrokenGitDirFile(wsA1b)).toBe(false);
    await assertBlockedFastZeroSpawns(wsA1b, "poc_a1b_fifo_include");

    // PoC A3: worktree commondir = ../../../jump/../.git -> rejected from both wt and main.
    const mainA3 = initRepo(baseDir, "main-a3", { "a.txt": "1\n" });
    const wtA3Raw = path.join(baseDir, "wt-a3");
    runSetupGit(mainA3, ["worktree", "add", "-b", "feat/a3", wtA3Raw]);
    const wtA3 = realpathSync.native(wtA3Raw);
    const wtA3Admin = path.join(
      mainA3,
      ".git",
      "worktrees",
      readdirSync(path.join(mainA3, ".git", "worktrees"))[0]!,
    );
    symlinkSync(path.join(victimRepo, "sub"), path.join(mainA3, "jump"));
    writeFileSync(path.join(wtA3Admin, "commondir"), "../../../jump/../.git\n");
    await assertBlockedFastZeroSpawns(
      wtA3,
      "poc_a3_commondir_wt",
      victimSecret,
    );
    await assertBlockedFastZeroSpawns(
      mainA3,
      "poc_a3_commondir_main",
      victimSecret,
    );
    const wtAdminCheckA3 = await verifyConfinedLinkedWorktreeAdmin({
      commonDirReal: path.join(mainA3, ".git"),
      targetWorktreeReal: wtA3,
      platform: process.platform,
      requireExistingBackPointer: true,
    });
    expect(wtAdminCheckA3.ok).toBe(false);
    expect(
      isRegisteredLinkedWorktreeSync(
        wtA3,
        wtA3,
        process.platform,
        (dir) => path.resolve(dir) === path.parse(dir).root,
      ),
    ).toBe(false);

    // PoC A4: objects/info/alternates = ../../jump/../.git/objects -> rejected fail-closed.
    const repoA4 = initRepo(baseDir, "repo-a4-alternates", { "a.txt": "1\n" });
    symlinkSync(path.join(victimRepo, "sub"), path.join(repoA4, "jump"));
    writeFileSync(
      path.join(repoA4, ".git", "objects", "info", "alternates"),
      "../../jump/../.git/objects\n",
    );
    await assertBlockedFastZeroSpawns(
      repoA4,
      "poc_a4_alternates",
      victimSecret,
    );

    // Worktree admin reverse gitdir pointer with symlink/.. (both absolute and relative) -> rejected across all checks.
    const mainRev = initRepo(baseDir, "main-rev-gitdir", { "a.txt": "1\n" });
    const wtRevRaw = path.join(baseDir, "wt-rev-gitdir");
    runSetupGit(mainRev, ["worktree", "add", "-b", "feat/rev", wtRevRaw]);
    const wtRev = realpathSync.native(wtRevRaw);
    const wtRevAdmin = path.join(
      mainRev,
      ".git",
      "worktrees",
      readdirSync(path.join(mainRev, ".git", "worktrees"))[0]!,
    );
    symlinkSync(path.join(victimRepo, "sub"), path.join(wtRev, "jump"));
    symlinkSync(path.join(victimRepo, "sub"), path.join(mainRev, "jump"));
    for (const [revMode, rawPointer] of [
      ["abs", `${wtRev}/jump/../.git\n`],
      ["rel", "../../../jump/../.git\n"],
    ] as const) {
      writeFileSync(path.join(wtRevAdmin, "gitdir"), rawPointer);
      await assertBlockedFastZeroSpawns(
        wtRev,
        `rev_gitdir_${revMode}_wt`,
        victimSecret,
      );
      await assertBlockedFastZeroSpawns(
        mainRev,
        `rev_gitdir_${revMode}_main`,
        victimSecret,
      );
      const wtAdminCheckRev = await verifyConfinedLinkedWorktreeAdmin({
        commonDirReal: path.join(mainRev, ".git"),
        targetWorktreeReal: wtRev,
        platform: process.platform,
        requireExistingBackPointer: true,
      });
      expect(wtAdminCheckRev.ok, `rev_gitdir_${revMode}: wtAdminCheck`).toBe(
        false,
      );
      expect(
        isRegisteredLinkedWorktreeSync(
          mainRev,
          wtRev,
          process.platform,
          (dir) => path.resolve(dir) === path.parse(dir).root,
        ),
        `rev_gitdir_${revMode}: isRegisteredLinkedWorktreeSync`,
      ).toBe(false);
    }

    // Direct resolver unit checks (sync + async): nonexistent/.., file/.., macOS /var/.. & /var/./.. rejected.
    const fileRes = await resolvePointerPathNoLexicalCollapseAsync(
      decoyTemplate,
      "README.md/..",
      process.platform,
    );
    expect(fileRes.ok).toBe(false);
    const missingDotDot = resolvePointerPathNoLexicalCollapseSync(
      decoyTemplate,
      "no-such-dir/../.git",
      process.platform,
      { allowMissingTail: true },
    );
    expect(missingDotDot.ok).toBe(false);
    if (process.platform === "darwin") {
      const varDotDot = await resolvePointerPathNoLexicalCollapseAsync(
        "/",
        "/var/..",
        "darwin",
      );
      expect(varDotDot.ok).toBe(false);
      const varDotDotViaDot = resolvePointerPathNoLexicalCollapseSync(
        "/",
        "/var/./..",
        "darwin",
      );
      expect(varDotDotViaDot.ok).toBe(false);
    }

    // Benign controls: normal linked worktree (relative & absolute), benign core.worktree, benign alternates.
    const benignMain = initRepo(baseDir, "benign-main", { "ok.txt": "ok\n" });
    const benignWtRaw = path.join(baseDir, "benign-wt");
    runSetupGit(benignMain, ["worktree", "add", "-b", "feat/ok", benignWtRaw]);
    const benignWt = realpathSync.native(benignWtRaw);
    writeFileSync(
      path.join(benignMain, ".git", "objects", "info", "alternates"),
      `${path.join(benignMain, ".git", "objects")}\n`,
    );
    writeFileSync(
      path.join(benignMain, ".git", "config"),
      "\n[core]\n\tworktree = ..\n",
      { flag: "a" },
    );

    expect((await validateRepoDotGitBoundary(benignMain)).ok).toBe(true);
    expect((await validateRepoDotGitBoundary(benignWt)).ok).toBe(true);
    const inspMain = await inspectWorkspaceGit(
      makeWs(benignMain, "ws_ok_m"),
      {},
    );
    expect(inspMain).toMatchObject({ ok: true, data: { is_git: true } });
    const inspWt = await inspectWorkspaceGit(makeWs(benignWt, "ws_ok_wt"), {});
    expect(inspWt).toMatchObject({ ok: true, data: { is_git: true } });
    expect(
      isRegisteredLinkedWorktreeSync(
        benignMain,
        benignWt,
        process.platform,
        (dir) => path.resolve(dir) === path.parse(dir).root,
      ),
    ).toBe(true);
    const compBenign = await startCompanion(baseDir, benignWt);
    const resBenign = await compBenign.fetchGit();
    expect(resBenign.status).toBe(200);
  });

  it("Group 2 (P1-1): neutralizes core.multiPackIndex=false and blocks multi-pack-index binary PNAM traversal, external FIFO .idx, and incremental multi-pack-index.d/ chain traversal while allowing real git multi-pack-index repos", async () => {
    // Layer 1: verify core.multiPackIndex=false across all platforms.
    for (const plat of ["darwin", "linux", "win32"] as const) {
      expect(staticHardenedGitConfigPairs(plat)).toContainEqual([
        "core.multiPackIndex",
        "false",
      ]);
    }
    expect(PROBE_STATIC_CONFIG_OVERRIDES).toContain(
      "core.multiPackIndex=false",
    );

    const baseDir = makeTempDir("linger-3708-p1-midx-");
    const midxSecret = "MIDX_CROSS_REPO_SECRET_3708_TOKEN";

    // Victim packed repo with secret commit and packfile.
    const victimRepo = initRepo(
      baseDir,
      "midx-victim",
      { "vault.txt": `${midxSecret}\n` },
      [],
      `secret pack ${midxSecret}`,
    );
    runSetupGit(victimRepo, ["repack", "-ad"]);
    const victimPackDir = path.join(victimRepo, ".git", "objects", "pack");
    const victimIdx = readdirSync(victimPackDir).find((f) =>
      f.endsWith(".idx"),
    );
    expect(victimIdx).toBeTruthy();

    // PoC M1: binary multi-pack-index PNAM pointing via ../../../../ to victim's .idx (0 symlinks, 0 hardlinks, 0 config).
    const repoM1 = initRepo(baseDir, "ws-m1-midx", { "app.txt": "clean\n" });
    runSetupGit(repoM1, ["repack", "-ad"]);
    const relTraversalIdx = path.posix.join(
      "..",
      "..",
      "..",
      "..",
      "midx-victim",
      ".git",
      "objects",
      "pack",
      victimIdx!,
    );
    writeFileSync(
      path.join(repoM1, ".git", "objects", "pack", "multi-pack-index"),
      buildSyntheticMidxV1([relTraversalIdx]),
    );
    await assertBlockedFastZeroSpawns(repoM1, "poc_m1_midx_pnam", midxSecret);
    const compM1 = await startCompanion(baseDir, repoM1);
    const resM1 = await compM1.fetchGit();
    expect(resM1.status).toBe(403);
    expect(await resM1.text()).not.toContain(midxSecret);

    // Linked worktree sharing hostile multi-pack-index in commonDir/objects/pack.
    const wtM1Raw = path.join(baseDir, "wt-m1-midx");
    runSetupGit(repoM1, ["worktree", "add", "-b", "feat/m1", wtM1Raw]);
    const wtM1 = realpathSync.native(wtM1Raw);
    await assertBlockedFastZeroSpawns(wtM1, "poc_m1_midx_wt", midxSecret);

    // PoC M2: external FIFO .idx referenced from binary multi-pack-index PNAM -> rejected FAST (< 500ms, not 5s hang).
    if (process.platform !== "win32") {
      const outsideFifoDir = path.join(baseDir, "outside-midx-fifo");
      mkdirSync(outsideFifoDir, { recursive: true });
      const fifoIdx = path.join(outsideFifoDir, "hang.idx");
      expect(tryMkfifo(fifoIdx)).toBe(true);
      const repoM2 = initRepo(baseDir, "ws-m2-midx-fifo", { "a.txt": "1\n" });
      runSetupGit(repoM2, ["repack", "-ad"]);
      writeFileSync(
        path.join(repoM2, ".git", "objects", "pack", "multi-pack-index"),
        buildSyntheticMidxV1(["../../../../outside-midx-fifo/hang.idx"]),
      );
      await assertBlockedFastZeroSpawns(repoM2, "poc_m2_midx_fifo");
    }

    // Incremental multi-pack-index.d/ attacks: chain traversal & .midx PNAM traversal.
    const repoChainTrav = initRepo(baseDir, "ws-midx-chain-trav", {
      "a.txt": "1\n",
    });
    runSetupGit(repoChainTrav, ["repack", "-ad"]);
    const chainDirTrav = path.join(
      repoChainTrav,
      ".git",
      "objects",
      "pack",
      "multi-pack-index.d",
    );
    mkdirSync(chainDirTrav, { recursive: true });
    writeFileSync(
      path.join(chainDirTrav, "multi-pack-index-chain"),
      "../../../../midx-victim/evil\n",
    );
    await assertBlockedFastZeroSpawns(repoChainTrav, "midx_chain_traversal");

    const repoIncrPnam = initRepo(baseDir, "ws-midx-incr-pnam", {
      "a.txt": "1\n",
    });
    runSetupGit(repoIncrPnam, ["repack", "-ad"]);
    const incrDir = path.join(
      repoIncrPnam,
      ".git",
      "objects",
      "pack",
      "multi-pack-index.d",
    );
    mkdirSync(incrDir, { recursive: true });
    const fakeHash = "a".repeat(40);
    writeFileSync(
      path.join(incrDir, `multi-pack-index-${fakeHash}.midx`),
      buildSyntheticMidxV1([relTraversalIdx]),
    );
    writeFileSync(
      path.join(incrDir, "multi-pack-index-chain"),
      `${fakeHash}\n`,
    );
    await assertBlockedFastZeroSpawns(
      repoIncrPnam,
      "midx_incremental_pnam_traversal",
      midxSecret,
    );

    // Malformed MIDX edge cases: missing PNAM, header/PNAM count mismatch, bad magic, missing .idx.
    const malRepo = initRepo(baseDir, "ws-midx-malformed", { "a.txt": "1\n" });
    runSetupGit(malRepo, ["repack", "-ad"]);
    const malPackDir = path.join(malRepo, ".git", "objects", "pack");
    const malIdx = readdirSync(malPackDir).find((f) => f.endsWith(".idx"))!;
    const malMidxPath = path.join(malPackDir, "multi-pack-index");

    for (const [label, buf] of [
      ["bad_magic", buildSyntheticMidxV1([malIdx], { magic: "NOPE" })],
      ["bad_version", buildSyntheticMidxV1([malIdx], { version: 2 })],
      ["omit_pnam", buildSyntheticMidxV1([malIdx], { omitPnamChunk: true })],
      [
        "count_mismatch",
        buildSyntheticMidxV1([malIdx], { declaredPackCount: 2 }),
      ],
      ["missing_idx", buildSyntheticMidxV1(["pack-nonexistent.idx"])],
      ["truncated", Buffer.from("MIDX\x01\x01")],
    ] as const) {
      writeFileSync(malMidxPath, buf);
      const res = await validateMultiPackIndexFiles(
        malPackDir,
        process.platform,
      );
      expect(res.ok, `malformed_${label}`).toBe(false);
    }

    // Benign controls: real `git multi-pack-index write` (1 pack, 2 packs + bitmap, and --incremental).
    const benignMidx = initRepo(baseDir, "benign-midx", { "a.txt": "one\n" });
    runSetupGit(benignMidx, ["repack", "-d"]);
    writeFileSync(path.join(benignMidx, "b.txt"), "two\n");
    runSetupGit(benignMidx, ["add", "."]);
    runSetupGit(benignMidx, ["commit", "-m", "feat: second pack"]);
    runSetupGit(benignMidx, ["repack", "-d"]);
    runSetupGit(benignMidx, ["multi-pack-index", "write", "--bitmap"]);
    expect(
      existsSync(
        path.join(benignMidx, ".git", "objects", "pack", "multi-pack-index"),
      ),
    ).toBe(true);
    expect((await validateRepoDotGitBoundary(benignMidx)).ok).toBe(true);
    const inspBenignMidx = await inspectWorkspaceGit(
      makeWs(benignMidx, "ws_benign_midx"),
      {},
    );
    expect(inspBenignMidx).toMatchObject({ ok: true, data: { is_git: true } });
    const compMidx = await startCompanion(baseDir, benignMidx);
    expect((await compMidx.fetchGit()).status).toBe(200);

    // Benign real incremental multi-pack-index.d/ repo.
    const benignIncr = initRepo(baseDir, "benign-midx-incr", {
      "a.txt": "one\n",
    });
    runSetupGit(benignIncr, ["repack", "-d"]);
    runSetupGit(benignIncr, ["multi-pack-index", "write", "--incremental"]);
    writeFileSync(path.join(benignIncr, "b.txt"), "two\n");
    runSetupGit(benignIncr, ["add", "."]);
    runSetupGit(benignIncr, ["commit", "-m", "feat: incr pack"]);
    runSetupGit(benignIncr, ["repack", "-d"]);
    runSetupGit(benignIncr, ["multi-pack-index", "write", "--incremental"]);
    expect(
      existsSync(
        path.join(
          benignIncr,
          ".git",
          "objects",
          "pack",
          "multi-pack-index.d",
          "multi-pack-index-chain",
        ),
      ),
    ).toBe(true);
    expect((await validateRepoDotGitBoundary(benignIncr)).ok).toBe(true);
    const inspIncr = await inspectWorkspaceGit(
      makeWs(benignIncr, "ws_benign_incr"),
      {},
    );
    expect(inspIncr).toMatchObject({ ok: true, data: { is_git: true } });
  });

  it("Group 3 (P1-2): blocks FIFOs, symlinks, and hardlinks inside rebase-merge, rebase-apply, sequencer, rr-cache, and worktrees/<wt>/* fast (< 500ms, 0 spawns) while allowing benign active rebase state", async () => {
    const baseDir = makeTempDir("linger-3708-p1-rebase-");
    const outsideTarget = path.join(baseDir, "outside-secret.txt");
    writeFileSync(outsideTarget, "OUTSIDE_REBASE_SECRET_3708\n");

    const stateVectors: readonly {
      readonly label: string;
      readonly relPath: readonly string[];
    }[] = [
      { label: "d1a_rebase_merge", relPath: ["rebase-merge", "head-name"] },
      {
        label: "d1a_rebase_merge_nested",
        relPath: ["rebase-merge", "rewritten", "entry"],
      },
      { label: "d1b_rebase_apply", relPath: ["rebase-apply", "head-name"] },
      { label: "d1c_sequencer", relPath: ["sequencer", "todo"] },
      { label: "rr_cache", relPath: ["rr-cache", "deadbeef", "preimage"] },
    ];

    for (const vec of stateVectors) {
      // Symlink vector
      const symRepo = initRepo(baseDir, `repo-sym-${vec.label}`, {
        "a.txt": "1\n",
      });
      const symTarget = path.join(symRepo, ".git", ...vec.relPath);
      mkdirSync(path.dirname(symTarget), { recursive: true });
      symlinkSync(outsideTarget, symTarget);
      await assertBlockedFastZeroSpawns(symRepo, `${vec.label}_symlink`);

      // Hardlink vector
      const hlRepo = initRepo(baseDir, `repo-hl-${vec.label}`, {
        "a.txt": "1\n",
      });
      const hlTarget = path.join(hlRepo, ".git", ...vec.relPath);
      mkdirSync(path.dirname(hlTarget), { recursive: true });
      linkSync(outsideTarget, hlTarget);
      await assertBlockedFastZeroSpawns(hlRepo, `${vec.label}_hardlink`);

      // FIFO vector (POSIX)
      if (process.platform !== "win32") {
        const fifoRepo = initRepo(baseDir, `repo-fifo-${vec.label}`, {
          "a.txt": "1\n",
        });
        const fifoTarget = path.join(fifoRepo, ".git", ...vec.relPath);
        mkdirSync(path.dirname(fifoTarget), { recursive: true });
        expect(tryMkfifo(fifoTarget)).toBe(true);
        await assertBlockedFastZeroSpawns(fifoRepo, `${vec.label}_fifo`);
      }
    }

    // D1d: .git/worktrees/<wt>/rebase-merge/head-name FIFO -> blocked on both linked worktree and main repo.
    if (process.platform !== "win32") {
      const mainWt = initRepo(baseDir, "main-d1d", { "a.txt": "1\n" });
      const wtRaw = path.join(baseDir, "wt-d1d");
      runSetupGit(mainWt, ["worktree", "add", "-b", "feat/d1d", wtRaw]);
      const wtDir = realpathSync.native(wtRaw);
      const wtAdmin = path.join(
        mainWt,
        ".git",
        "worktrees",
        readdirSync(path.join(mainWt, ".git", "worktrees"))[0]!,
      );
      const wtRebaseMerge = path.join(wtAdmin, "rebase-merge");
      mkdirSync(wtRebaseMerge, { recursive: true });
      expect(tryMkfifo(path.join(wtRebaseMerge, "head-name"))).toBe(true);

      await assertBlockedFastZeroSpawns(wtDir, "d1d_wt_rebase_merge_fifo");
      await assertBlockedFastZeroSpawns(mainWt, "d1d_main_rebase_merge_fifo");
    }

    // Benign control: single-link regular active rebase-merge and rr-cache files remain allowed.
    const benignRebase = initRepo(baseDir, "benign-rebase", { "a.txt": "1\n" });
    mkdirSync(path.join(benignRebase, ".git", "rebase-merge"), {
      recursive: true,
    });
    writeFileSync(
      path.join(benignRebase, ".git", "rebase-merge", "head-name"),
      "refs/heads/main\n",
    );
    mkdirSync(path.join(benignRebase, ".git", "rr-cache", "deadbeef"), {
      recursive: true,
    });
    writeFileSync(
      path.join(benignRebase, ".git", "rr-cache", "deadbeef", "preimage"),
      "conflict\n",
    );
    expect((await validateRepoDotGitBoundary(benignRebase)).ok).toBe(true);
    const inspRebase = await inspectWorkspaceGit(
      makeWs(benignRebase, "ws_benign_rebase"),
      {},
    );
    expect(inspRebase).toMatchObject({ ok: true, data: { is_git: true } });
  });

  it("Group 4 (P3-3): inspects nested sub/.git/.gitignore and sub/.git/.gitattributes hardlinks and FIFOs while skipping only root .git at depth 0", async () => {
    const baseDir = makeTempDir("linger-3708-p3-3-");
    const outsideTarget = path.join(baseDir, "outside-ignore.txt");
    writeFileSync(outsideTarget, "*.log\n");

    // Hardlink at sub/.git/.gitignore -> rejected fail-closed.
    const hlRepo = initRepo(baseDir, "repo-p3-hl-ignore", { "a.txt": "1\n" });
    mkdirSync(path.join(hlRepo, "sub", ".git"), { recursive: true });
    linkSync(outsideTarget, path.join(hlRepo, "sub", ".git", ".gitignore"));
    expect((await validateWorkspaceGitControlFiles(hlRepo)).ok).toBe(false);
    await assertBlockedFastZeroSpawns(hlRepo, "p3_3_nested_dotgit_hl_ignore");

    // Hardlink at sub/.git/.gitattributes -> rejected fail-closed.
    const attrRepo = initRepo(baseDir, "repo-p3-hl-attr", { "a.txt": "1\n" });
    mkdirSync(path.join(attrRepo, "sub", ".git"), { recursive: true });
    linkSync(
      outsideTarget,
      path.join(attrRepo, "sub", ".git", ".gitattributes"),
    );
    expect((await validateWorkspaceGitControlFiles(attrRepo)).ok).toBe(false);
    await assertBlockedFastZeroSpawns(attrRepo, "p3_3_nested_dotgit_hl_attr");

    // FIFO at sub/.git/.gitignore -> rejected fail-closed FAST (< 500ms).
    if (process.platform !== "win32") {
      const fifoRepo = initRepo(baseDir, "repo-p3-fifo-ignore", {
        "a.txt": "1\n",
      });
      mkdirSync(path.join(fifoRepo, "sub", ".git"), { recursive: true });
      expect(tryMkfifo(path.join(fifoRepo, "sub", ".git", ".gitignore"))).toBe(
        true,
      );
      expect((await validateWorkspaceGitControlFiles(fifoRepo)).ok).toBe(false);
      await assertBlockedFastZeroSpawns(
        fifoRepo,
        "p3_3_nested_dotgit_fifo_ignore",
      );
    }

    // Benign nested sub/.git/.gitignore single-link regular file -> allowed.
    const benignNested = initRepo(baseDir, "repo-p3-benign", {
      "a.txt": "1\n",
    });
    mkdirSync(path.join(benignNested, "sub", ".git"), { recursive: true });
    writeFileSync(
      path.join(benignNested, "sub", ".git", ".gitignore"),
      "*.tmp\n",
    );
    expect((await validateWorkspaceGitControlFiles(benignNested)).ok).toBe(
      true,
    );
    expect((await validateRepoDotGitBoundary(benignNested)).ok).toBe(true);
  });

  it("Group 5 (R2 P1-1): blocks missing/.., ENOTDIR, ELOOP, and outside not_found escapes in worktrees/<id>/gitdir and all sibling Git pointers with 0 spawns while preserving real linked worktrees", async () => {
    const baseDir = makeTempDir("linger-3708-r2-p1-1-");
    const outsideDir = path.join(baseDir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const outsideRepo = initRepo(
      outsideDir,
      "repo",
      { "secret.txt": "OUTSIDE_WORKTREE_SECRET_3708_R2\n" },
      [],
      "outside secret commit",
    );
    const outsidePlain = path.join(outsideDir, "plain");
    mkdirSync(outsidePlain, { recursive: true });
    writeFileSync(
      path.join(outsidePlain, "host.txt"),
      "OUTSIDE_PLAIN_SECRET_3708_R2\n",
    );
    const outsideCfg = path.join(outsideDir, "evil.gitconfig");
    writeFileSync(outsideCfg, "[user]\n\tname = Outside\n");

    const createRepoWithWorktreeAdmin = (
      name: string,
      gitdirContent: string,
      setupAdmin?: (adminDir: string, repoDir: string) => void,
    ): string => {
      const repoDir = initRepo(baseDir, name, { "a.txt": "1\n" });
      const adminDir = path.join(repoDir, ".git", "worktrees", "id");
      mkdirSync(adminDir, { recursive: true });
      writeFileSync(path.join(adminDir, "commondir"), "../..\n");
      writeFileSync(path.join(adminDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(path.join(adminDir, "gitdir"), `${gitdirContent}\n`);
      setupAdmin?.(adminDir, repoDir);
      return repoDir;
    };

    const assertWorktreeListBlocked = async (
      repoDir: string,
      label: string,
    ): Promise<void> => {
      const gitDirReal = path.join(repoDir, ".git");
      expect(
        (
          await validateGitDirInternals(
            gitDirReal,
            gitDirReal,
            process.platform,
          )
        ).ok,
        `${label}: validateGitDirInternals`,
      ).toBe(false);
      await assertBlockedFastZeroSpawns(repoDir, label, outsideRepo);

      const session = createGitHardeningSession();
      const wtList = await runHardenedGit(
        repoDir,
        ["worktree", "list", "--porcelain"],
        { timeoutMs: 3_000, maxBuffer: 64 * 1024, probeSession: session },
      );
      expect(wtList.ok, `${label}: runHardenedGit worktree list`).toBe(false);
      if (!wtList.ok) {
        expect(wtList.blocked, `${label}: blocked`).toBe(true);
      }
      expect(session.probeSpawns, `${label}: 0 spawns on worktree list`).toBe(
        0,
      );
    };

    // 1. Exact Grok R1 repro: .git/worktrees/id/gitdir = no-such/../../../../../outside/repo/.git.
    const repoNoSuch = createRepoWithWorktreeAdmin(
      "r2-wt-nosuch-dotdot",
      "no-such/../../../../../outside/repo/.git",
    );
    await assertWorktreeListBlocked(repoNoSuch, "r2_wt_nosuch_dotdot");

    // 2. ENOTDIR variant: regular-file/../../../../../outside/repo/.git.
    const repoEnotdir = createRepoWithWorktreeAdmin(
      "r2-wt-enotdir",
      "regular-file/../../../../../outside/repo/.git",
      (adminDir) => {
        writeFileSync(path.join(adminDir, "regular-file"), "not a dir\n");
      },
    );
    await assertWorktreeListBlocked(repoEnotdir, "r2_wt_enotdir");

    // 3. ELOOP symlink loop variants (both direct loop and loop/..).
    if (process.platform !== "win32") {
      const repoEloop = createRepoWithWorktreeAdmin(
        "r2-wt-eloop",
        "loop-a/.git",
        (adminDir) => {
          symlinkSync("loop-b", path.join(adminDir, "loop-a"));
          symlinkSync("loop-a", path.join(adminDir, "loop-b"));
        },
      );
      await assertWorktreeListBlocked(repoEloop, "r2_wt_eloop");

      const repoEloopDotDot = createRepoWithWorktreeAdmin(
        "r2-wt-eloop-dotdot",
        "loop-a/../../../../../outside/repo/.git",
        (adminDir) => {
          symlinkSync("loop-b", path.join(adminDir, "loop-a"));
          symlinkSync("loop-a", path.join(adminDir, "loop-b"));
        },
      );
      await assertWorktreeListBlocked(repoEloopDotDot, "r2_wt_eloop_dotdot");
    }

    // 4. Segment depth overflow (> 128 segments) in worktrees/id/gitdir.
    const repoDepthOverflow = createRepoWithWorktreeAdmin(
      "r2-wt-depth-overflow",
      `${"a/".repeat(140)}.git`,
    );
    await assertWorktreeListBlocked(repoDepthOverflow, "r2_wt_depth_overflow");

    // 5. not_found outside-boundary variants + direct unowned outside repo target.
    const repoAbsOutsideMissing = createRepoWithWorktreeAdmin(
      "r2-wt-abs-outside-missing",
      "/outside/missing/.git",
    );
    await assertWorktreeListBlocked(
      repoAbsOutsideMissing,
      "r2_wt_abs_outside_missing",
    );

    const repoSiblingMissing = createRepoWithWorktreeAdmin(
      "r2-wt-sibling-outside-missing",
      `${outsideDir}/missing/.git`,
    );
    await assertWorktreeListBlocked(
      repoSiblingMissing,
      "r2_wt_sibling_outside_missing",
    );

    const repoRelOutsideMissing = createRepoWithWorktreeAdmin(
      "r2-wt-rel-outside-missing",
      "../../../../outside/missing/.git",
    );
    await assertWorktreeListBlocked(
      repoRelOutsideMissing,
      "r2_wt_rel_outside_missing",
    );

    const repoDirectOutsideExisting = createRepoWithWorktreeAdmin(
      "r2-wt-direct-outside-existing",
      `${outsideRepo}/.git`,
    );
    await assertWorktreeListBlocked(
      repoDirectOutsideExisting,
      "r2_wt_direct_outside_existing",
    );

    if (process.platform !== "win32") {
      const repoSymMissing = createRepoWithWorktreeAdmin(
        "r2-wt-symlink-outside-missing",
        "symlink-to-outside/missing/.git",
        (adminDir) => {
          symlinkSync(outsideDir, path.join(adminDir, "symlink-to-outside"));
        },
      );
      await assertWorktreeListBlocked(
        repoSymMissing,
        "r2_wt_symlink_outside_missing",
      );
    }

    // 6. Sibling pointers: no-such/.. and regular-file/.. fail closed with 0 spawns across ALL pointer types.
    // 6a. .git gitdir: pointer (must NOT be misclassified as benign broken gitdir).
    for (const [label, target, createFile] of [
      ["dotgit_nosuch_dotdot", "no-such/../../outside/repo/.git", false],
      ["dotgit_enotdir_dotdot", "regular-file/../../outside/repo/.git", true],
    ] as const) {
      const ws = path.join(baseDir, `ws-${label}`);
      mkdirSync(ws, { recursive: true });
      if (createFile) {
        writeFileSync(path.join(ws, "regular-file"), "file\n");
      }
      writeFileSync(path.join(ws, ".git"), `gitdir: ${target}\n`);
      expect(await hasBrokenGitDirFile(ws), `${label}: not broken`).toBe(false);
      await assertBlockedFastZeroSpawns(ws, label, outsideRepo);
    }

    // 6b. commondir with no-such/..
    const mainCd = initRepo(baseDir, "r2-main-commondir", { "a.txt": "1\n" });
    const wtCdRaw = path.join(baseDir, "r2-wt-commondir");
    runSetupGit(mainCd, ["worktree", "add", "-b", "feat/r2-cd", wtCdRaw]);
    const wtCd = realpathSync.native(wtCdRaw);
    const wtCdAdmin = path.join(
      mainCd,
      ".git",
      "worktrees",
      readdirSync(path.join(mainCd, ".git", "worktrees"))[0]!,
    );
    writeFileSync(
      path.join(wtCdAdmin, "commondir"),
      "no-such/../../../../../outside/repo/.git\n",
    );
    await assertBlockedFastZeroSpawns(wtCd, "r2_commondir_nosuch_wt");
    await assertBlockedFastZeroSpawns(mainCd, "r2_commondir_nosuch_main");

    // 6c. objects/info/alternates with no-such/..
    const repoAlt = initRepo(baseDir, "r2-alternates", { "a.txt": "1\n" });
    writeFileSync(
      path.join(repoAlt, ".git", "objects", "info", "alternates"),
      "no-such/../../../../outside/repo/.git/objects\n",
    );
    await assertBlockedFastZeroSpawns(repoAlt, "r2_alternates_nosuch");

    // 6d. [core] worktree with no-such/.. and regular-file/..
    for (const [label, wtVal, createFile] of [
      ["core_worktree_nosuch", "no-such/../../../outside/plain", false],
      ["core_worktree_enotdir", "regular-file/../../../outside/plain", true],
    ] as const) {
      const repoWt = initRepo(baseDir, `r2-${label}`, { "a.txt": "1\n" });
      if (createFile) {
        writeFileSync(path.join(repoWt, ".git", "regular-file"), "file\n");
      }
      writeFileSync(
        path.join(repoWt, ".git", "config"),
        `\n[core]\n\tworktree = ${wtVal}\n`,
        { flag: "a" },
      );
      await assertBlockedFastZeroSpawns(repoWt, label);
    }

    // 6e. [include] path with no-such/.. and regular-file/..
    for (const [label, incVal, createFile] of [
      ["include_nosuch", "no-such/../../../outside/evil.gitconfig", false],
      ["include_enotdir", "regular-file/../../../outside/evil.gitconfig", true],
    ] as const) {
      const repoInc = initRepo(baseDir, `r2-${label}`, { "a.txt": "1\n" });
      if (createFile) {
        writeFileSync(path.join(repoInc, ".git", "regular-file"), "file\n");
      }
      writeFileSync(
        path.join(repoInc, ".git", "config"),
        `\n[include]\n\tpath = ${incVal}\n`,
        { flag: "a" },
      );
      await assertBlockedFastZeroSpawns(repoInc, label);
    }

    // 7. Benign regression: real linked worktree (`git worktree add`) continues to pass cleanly.
    const benignMain = initRepo(baseDir, "r2-benign-main", { "a.txt": "1\n" });
    const benignWtRaw = path.join(baseDir, "r2-benign-wt");
    runSetupGit(benignMain, [
      "worktree",
      "add",
      "-b",
      "feat/r2-benign",
      benignWtRaw,
    ]);
    const benignWt = realpathSync.native(benignWtRaw);
    expect((await validateRepoDotGitBoundary(benignMain)).ok).toBe(true);
    expect((await validateRepoDotGitBoundary(benignWt)).ok).toBe(true);
    const benignList = await runHardenedGit(
      benignMain,
      ["worktree", "list", "--porcelain"],
      { timeoutMs: 3_000, maxBuffer: 64 * 1024 },
    );
    expect(benignList.ok).toBe(true);
    if (benignList.ok) {
      expect(benignList.stdout).toContain(benignWt);
    }
  });

  it("Group 6 (R3 P1-1, P1-2, P2-1): blocks dangling external .git reverse pointer, forged colliding prunable root, and external absolute core.worktree with 0 git spawns while preserving trusted pruneWorktrees", async () => {
    const baseDir = makeTempDir("linger-3708-r3-");

    const createPosixGitSpawnShim = (name: string) => {
      if (process.platform === "win32") return undefined;
      const shimDir = path.join(baseDir, `shim-${name}`);
      const logFile = path.join(shimDir, "spawns.log");
      mkdirSync(shimDir, { recursive: true });
      const realGit = execFileSync("which", ["git"], {
        encoding: "utf8",
      }).trim();
      const script = [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> "${logFile}"`,
        `exec "${realGit}" "$@"`,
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
    };

    // 1. R3 P1-1 repro: .git/worktrees/id/gitdir pointing to an existing unowned
    // regular file <outside>/dangling-outside-wt/.git whose own gitdir: points to
    // a nonexistent path MUST fail closed with 0 git spawns and 0 worktree leak.
    const outsideDanglingWt = path.join(baseDir, "dangling-outside-wt");
    mkdirSync(outsideDanglingWt, { recursive: true });
    const outsideDanglingDotGit = path.join(outsideDanglingWt, ".git");
    writeFileSync(
      outsideDanglingDotGit,
      "gitdir: /nonexistent/r3-p1-1-target\n",
    );

    const p11Repo = initRepo(baseDir, "r3-p1-1-repo", { "a.txt": "1\n" });
    const p11GitDir = path.join(p11Repo, ".git");
    const p11Admin = path.join(p11GitDir, "worktrees", "id");
    mkdirSync(p11Admin, { recursive: true });
    writeFileSync(path.join(p11Admin, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(p11Admin, "commondir"), "../..\n");
    writeFileSync(path.join(p11Admin, "gitdir"), `${outsideDanglingDotGit}\n`);

    const p11Shim = createPosixGitSpawnShim("p11");
    expect((await validateRepoDotGitBoundary(p11Repo)).ok).toBe(false);
    expect((await validateGitDirInternals(p11GitDir, p11GitDir)).ok).toBe(
      false,
    );
    const p11Session = createGitHardeningSession();
    const p11List = await runHardenedGitWithStderr(
      p11Repo,
      ["worktree", "list", "--porcelain"],
      {
        timeoutMs: 3_000,
        maxBuffer: 64 * 1024,
        env: p11Shim?.env,
        probeSession: p11Session,
      },
    );
    expect(p11List.ok).toBe(false);
    if (!p11List.ok) {
      expect(p11List.blocked).toBe(true);
      expect(p11List.stderr).not.toContain(outsideDanglingWt);
    }
    expect(p11Session.probeSpawns).toBe(0);
    expect(p11Shim?.readSpawns() ?? []).toEqual([]);

    // 2. R3 P1-2 repro: colliding <outside>/<repoSlug>-<sha256(repoRoot)[0..8]>/ghost/.git
    // MUST fail closed even when attacker plants a forged worktrees.json ledger
    // beside it AND even when a different trusted stateDir is configured.
    const p12Repo = initRepo(baseDir, "r3-p1-2-repo", { "a.txt": "1\n" });
    const p12Hash = crypto
      .createHash("sha256")
      .update(p12Repo, "utf8")
      .digest("hex")
      .slice(0, 8);
    const attackerOutsideBase = path.join(baseDir, "attacker-outside");
    const forgedContainer = path.join(
      attackerOutsideBase,
      `r3-p1-2-repo-${p12Hash}`,
    );
    mkdirSync(forgedContainer, { recursive: true });
    const forgedGhostRoot = path.join(forgedContainer, "ghost");
    writeFileSync(
      path.join(attackerOutsideBase, "worktrees.json"),
      JSON.stringify({
        version: 1,
        entries: {
          forged: {
            id: "forged",
            repo_path: p12Repo,
            path: forgedGhostRoot,
            managed: true,
          },
        },
      }),
    );

    const p12GitDir = path.join(p12Repo, ".git");
    const p12Admin = path.join(p12GitDir, "worktrees", "ghost");
    mkdirSync(p12Admin, { recursive: true });
    writeFileSync(path.join(p12Admin, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(p12Admin, "commondir"), "../..\n");
    writeFileSync(
      path.join(p12Admin, "gitdir"),
      `${path.join(forgedGhostRoot, ".git")}\n`,
    );

    const realTrustedStateDir = path.join(baseDir, "real-trusted-state");
    mkdirSync(realTrustedStateDir, { recursive: true });
    const p12Shim = createPosixGitSpawnShim("p12");

    // 2a. Without trusted stateDir -> fail closed, 0 git spawns.
    expect((await validateRepoDotGitBoundary(p12Repo)).ok).toBe(false);
    expect((await validateGitDirInternals(p12GitDir, p12GitDir)).ok).toBe(
      false,
    );
    const p12NoStateList = await runHardenedGitWithStderr(
      p12Repo,
      ["worktree", "list", "--porcelain"],
      { timeoutMs: 3_000, maxBuffer: 64 * 1024, env: p12Shim?.env },
    );
    expect(p12NoStateList.ok).toBe(false);
    if (!p12NoStateList.ok) expect(p12NoStateList.blocked).toBe(true);

    // 2b. With a different trusted in-memory stateDir -> still fail closed, 0 git spawns.
    expect(
      (
        await validateRepoDotGitBoundary(p12Repo, process.platform, {
          trustedWorktreesBase: realTrustedStateDir,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await validateGitDirInternals(p12GitDir, p12GitDir, process.platform, {
          trustedWorktreesBase: realTrustedStateDir,
        })
      ).ok,
    ).toBe(false);
    const p12OtherStateList = await runHardenedGitWithStderr(
      p12Repo,
      ["worktree", "list", "--porcelain"],
      {
        timeoutMs: 3_000,
        maxBuffer: 64 * 1024,
        env: p12Shim?.env,
        trustedWorktreesBase: realTrustedStateDir,
      },
    );
    expect(p12OtherStateList.ok).toBe(false);
    if (!p12OtherStateList.ok) expect(p12OtherStateList.blocked).toBe(true);
    expect(p12Shim?.readSpawns() ?? []).toEqual([]);

    // 2c. Benign trusted pruneWorktrees flow with matching in-memory stateDir passes cleanly.
    const benignPruneRepo = initRepo(baseDir, "r3-benign-prune", {
      "src/app.ts": "export const ok = true;\n",
    });
    const pruneStateDir = path.join(baseDir, "benign-prune-state");
    const pruneService = new HerdrCoreWorktreeService({
      stateDir: pruneStateDir,
      detectPr: async () => null,
    });
    const createdWt = await pruneService.createWorktree({
      repo_path: benignPruneRepo,
      slug: "to-prune-r3",
    });
    expect(createdWt.ok).toBe(true);
    if (!createdWt.ok) return;
    rmSync(createdWt.data.path, { recursive: true, force: true });
    // Without trusted stateDir, the deleted external worktree is still rejected.
    expect((await validateRepoDotGitBoundary(benignPruneRepo)).ok).toBe(false);
    // With matching trusted stateDir inside HerdrCoreWorktreeService, pruneWorktrees succeeds.
    const pruned = await pruneService.pruneWorktrees(
      path.join(benignPruneRepo, "src"),
    );
    expect(pruned.ok).toBe(true);
    if (pruned.ok) {
      expect(pruned.data.removed_paths).toContain(createdWt.data.path);
    }

    // 3. R3 P2-1 repro: .git/config setting [core] worktree = <existingOutsideAbsDir>
    // MUST fail closed directly in validateRepoLocalConfigFiles and validateRepoDotGitBoundary
    // in pure FS with 0 git spawns.
    const outsideAbsDir = path.join(baseDir, "outside-abs-worktree");
    mkdirSync(outsideAbsDir, { recursive: true });
    writeFileSync(
      path.join(outsideAbsDir, "secret.txt"),
      "OUTSIDE_ABS_WORKTREE_SECRET_3708\n",
    );
    const p21Repo = initRepo(baseDir, "r3-p2-1-abs-worktree", {
      "a.txt": "1\n",
    });
    const p21GitDir = path.join(p21Repo, ".git");
    writeFileSync(
      path.join(p21GitDir, "config"),
      `\n[core]\n\tworktree = ${outsideAbsDir}\n`,
      { flag: "a" },
    );

    const p21CfgRes = await validateRepoLocalConfigFiles({
      repoRootReal: p21Repo,
      gitDirReal: p21GitDir,
      commonDirReal: p21GitDir,
      isVerifiedLinkedWorktree: false,
      platform: process.platform,
    });
    expect(p21CfgRes.ok).toBe(false);
    expect((await validateRepoDotGitBoundary(p21Repo)).ok).toBe(false);

    const p21Shim = createPosixGitSpawnShim("p21");
    const p21Session = createGitHardeningSession();
    const p21Probe = await probeDynamicGitConfigOverrides(p21Repo, {
      env: p21Shim?.env,
      probeSession: p21Session,
    });
    expect(p21Probe.ok).toBe(false);
    const p21Run = await runHardenedGitWithStderr(p21Repo, ["status"], {
      timeoutMs: 3_000,
      maxBuffer: 64 * 1024,
      env: p21Shim?.env,
      probeSession: p21Session,
    });
    expect(p21Run.ok).toBe(false);
    if (!p21Run.ok) expect(p21Run.blocked).toBe(true);
    expect(p21Session.probeSpawns).toBe(0);
    expect(p21Shim?.readSpawns() ?? []).toEqual([]);

    // 3b. Benign self-root absolute [core] worktree = <repoRootReal> stays allowed.
    const benignAbsWtRepo = initRepo(baseDir, "r3-benign-abs-wt", {
      "a.txt": "1\n",
    });
    const benignAbsWtGitDir = path.join(benignAbsWtRepo, ".git");
    runSetupGit(benignAbsWtRepo, ["config", "core.worktree", benignAbsWtRepo]);
    expect(
      (
        await validateRepoLocalConfigFiles({
          repoRootReal: benignAbsWtRepo,
          gitDirReal: benignAbsWtGitDir,
          commonDirReal: benignAbsWtGitDir,
          isVerifiedLinkedWorktree: false,
          platform: process.platform,
        })
      ).ok,
    ).toBe(true);
    expect((await validateRepoDotGitBoundary(benignAbsWtRepo)).ok).toBe(true);
    const benignAbsStatus = await runHardenedGitWithStderr(
      benignAbsWtRepo,
      ["status", "--porcelain=v2"],
      { timeoutMs: 3_000, maxBuffer: 64 * 1024 },
    );
    expect(benignAbsStatus.ok).toBe(true);
  });
});
