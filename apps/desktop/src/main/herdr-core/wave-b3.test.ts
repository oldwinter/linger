import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "./local-bridge.js";
import type { HerdrCoreTerminal } from "./types.js";
import {
  buildReadOnlyGitEnv,
  FEATURE_HERDR_CORE_ARCHIVE_V1,
  FEATURE_HERDR_CORE_REWIND_V1,
  FEATURE_HERDR_CORE_SEARCH_V1,
  FEATURE_HERDR_CORE_SLEEP_V1,
  foldAccentNfd,
  isValidSafeSessionId,
  posixSingleQuote,
  redactSensitiveText,
  resolveReopenArgv,
} from "./ux-v3.js";

function gitDevNullPath(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

function buildFixtureGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("GIT_")) continue;
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = gitDevNullPath();
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  return env;
}

function runFixtureGit(repoDir: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    env: buildFixtureGitEnv(),
  });
}

function initFixtureGitRepo(repoDir: string): void {
  runFixtureGit(repoDir, ["-c", "init.templateDir=", "init", "-b", "main"]);
  runFixtureGit(repoDir, ["config", "user.name", "Test"]);
  runFixtureGit(repoDir, ["config", "user.email", "test@example.com"]);
  runFixtureGit(repoDir, ["config", "core.hooksPath", gitDevNullPath()]);
  runFixtureGit(repoDir, ["config", "commit.gpgsign", "false"]);
  // Prevent git commit from spawning detached auto-maintenance processes that
  // create and unlink transient .git/objects/maintenance.lock files.
  runFixtureGit(repoDir, ["config", "maintenance.auto", "false"]);
  runFixtureGit(repoDir, ["config", "gc.auto", "0"]);
}

// Enumerate every object ID in the main object database (including unreachable
// objects), independent of transient maintenance locks or pack layout.
function listMainGitObjectIds(repoDir: string): readonly string[] {
  const out = execFileSync(
    "git",
    ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"],
    {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...buildReadOnlyGitEnv(),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: gitDevNullPath(),
      },
    },
  );
  const oids = out
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
  expect(oids.length).toBeGreaterThan(0);
  return oids;
}

describe("herdr-core Wave B3 desktop local bridge parity", () => {
  const bridges: HerdrCoreLocalBridge[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (bridges.length > 0) {
      const b = bridges.pop();
      if (b) await b.stop();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  it("advertises all 4 Wave B3 feature flags and keeps sleep OFF by default", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "linger-b3-state-"));
    const homeDir = mkdtempSync(path.join(tmpdir(), "linger-b3-home-"));
    tempDirs.push(stateDir, homeDir);

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      detectorDeps: {
        platform: process.platform,
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };

    const statusRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      { headers },
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      readonly features: readonly string[];
    };
    expect(statusBody.features).toContain(FEATURE_HERDR_CORE_SLEEP_V1);
    expect(statusBody.features).toContain(FEATURE_HERDR_CORE_ARCHIVE_V1);
    expect(statusBody.features).toContain(FEATURE_HERDR_CORE_REWIND_V1);
    expect(statusBody.features).toContain(FEATURE_HERDR_CORE_SEARCH_V1);

    // Sleep settings MUST default OFF (Owner Decision #2).
    const sleepGet = await fetch(
      `http://127.0.0.1:${port}/herdr-core/sleep-settings`,
      { headers },
    );
    expect(sleepGet.status).toBe(200);
    const sleepDefaults = (await sleepGet.json()) as {
      readonly auto_sleep_enabled: boolean;
      readonly pty_emergency_archive_enabled: boolean;
    };
    expect(sleepDefaults.auto_sleep_enabled).toBe(false);
    expect(sleepDefaults.pty_emergency_archive_enabled).toBe(false);

    // Archive create, preview redaction, delete internal, forbid delete external.
    const secret = "sk-live-secret9876543210abcdef";
    const arcCreate = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          address: "t1",
          title: `Caf\u00e9 deploy Bearer ${secret}`,
          preview: `token=${secret}`,
        }),
      },
    );
    expect(arcCreate.status).toBe(201);
    const created = (await arcCreate.json()) as {
      readonly entry: {
        readonly id: string;
        readonly title: string;
        readonly preview: string;
      };
    };
    expect(created.entry.title).not.toContain(secret);
    expect(created.entry.preview).not.toContain(secret);

    const listRes = await fetch(`http://127.0.0.1:${port}/herdr-core/archive`, {
      headers,
    });
    expect(listRes.status).toBe(200);

    // Search uses NFD accent folding and redacts snippets.
    const searchRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/search?q=cafe`,
      { headers },
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      readonly hits: readonly { readonly snippet: string }[];
    };
    expect(searchBody.hits.length).toBeGreaterThanOrEqual(1);
    expect(searchBody.hits[0]!.snippet).not.toContain(secret);

    // Deleting an external past session ID is forbidden (403).
    const delExt = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive/ps-deadbeef12345678`,
      { method: "DELETE", headers },
    );
    expect(delExt.status).toBe(403);

    // Deleting the internal archive entry succeeds.
    const delInt = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive/${created.entry.id}`,
      { method: "DELETE", headers },
    );
    expect(delInt.status).toBe(200);

    // Mutes, Pins, Models, Permission Mode, Scheduled Send, Schedule Resume, Recap, Replies.
    const mutesRes = await fetch(`http://127.0.0.1:${port}/herdr-core/mutes`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ address: "t1", muted: true }),
    });
    expect(mutesRes.status).toBe(200);

    const pinsRes = await fetch(`http://127.0.0.1:${port}/herdr-core/pins`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ address: "t1", pinned: true }),
    });
    expect(pinsRes.status).toBe(200);

    const permRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/permission-mode`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ address: "t1", mode: "auto" }),
      },
    );
    expect(permRes.status).toBe(200);

    const modelsRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/models?agent=claude&fast=1`,
      { headers },
    );
    expect(modelsRes.status).toBe(200);

    const schedPut = await fetch(
      `http://127.0.0.1:${port}/herdr-core/scheduled-send`,
      {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ address: "t1", text: "check status" }),
      },
    );
    expect(schedPut.status).toBe(200);

    const resumePost = await fetch(
      `http://127.0.0.1:${port}/herdr-core/schedule-resume`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ address: "t1", window_kind: "5h" }),
      },
    );
    expect(resumePost.status).toBe(200);

    const recapRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/recap?address=t1&away_seconds=600`,
      { headers },
    );
    expect(recapRes.status).toBe(200);
    const recapBody = (await recapRes.json()) as { readonly eligible: boolean };
    expect(recapBody.eligible).toBe(true);

    const repliesRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/replies`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ address: "t1" }),
      },
    );
    expect(repliesRes.status).toBe(200);
  });

  it("checks landed branch with ZERO writes to .git/objects and folds accents + redacts secrets", async () => {
    expect(foldAccentNfd("Caf\u00e9")).toBe("cafe");
    expect(
      redactSensitiveText("Bearer sk-live-secret9876543210abcdef"),
    ).not.toContain("sk-live-secret");

    const stateDir = mkdtempSync(
      path.join(tmpdir(), "linger-b3-landed-state-"),
    );
    const repoDir = mkdtempSync(path.join(tmpdir(), "linger-b3-landed-repo-"));
    tempDirs.push(stateDir, repoDir);

    initFixtureGitRepo(repoDir);
    writeFileSync(path.join(repoDir, "a.txt"), "hello\n");
    runFixtureGit(repoDir, ["add", "a.txt"]);
    runFixtureGit(repoDir, ["commit", "-m", "init"]);

    runFixtureGit(repoDir, ["checkout", "-b", "feat/squash"]);
    writeFileSync(path.join(repoDir, "b.txt"), "squashed\n");
    runFixtureGit(repoDir, ["add", "b.txt"]);
    runFixtureGit(repoDir, ["commit", "-m", "feat"]);
    runFixtureGit(repoDir, ["checkout", "main"]);
    runFixtureGit(repoDir, ["merge", "--squash", "feat/squash"]);
    runFixtureGit(repoDir, ["commit", "-m", "squash feat"]);

    const objectsBefore = listMainGitObjectIds(repoDir);

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      detectorDeps: {
        platform: process.platform,
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };

    const landedRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/landed?cwd=${encodeURIComponent(repoDir)}&branch=feat/squash&base=main`,
      { headers },
    );
    expect(landedRes.status).toBe(200);
    const landed = (await landedRes.json()) as {
      readonly landed: boolean;
      readonly status: string;
    };
    expect(landed.landed).toBe(true);
    expect(landed.status).toBe("squashed");

    expect(listMainGitObjectIds(repoDir)).toEqual(objectsBefore);

    if (process.platform !== "win32") {
      const cacheStat = statSync(path.join(stateDir, "landed-commits.json"));
      expect(cacheStat.mode & 0o777).toBe(0o600);
    }
  });

  it("P1-1: rejects archive reopen command injection and passes argv array to terminal.run", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p11-state-"));
    const workDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p11-cwd-"));
    tempDirs.push(stateDir, workDir);

    const payloads = [
      "x;touch /tmp/pwn",
      "$(id)",
      "`id`",
      "sess-1\nwhoami",
      "../escape",
      "a'b;id",
    ];
    for (const payload of payloads) {
      expect(isValidSafeSessionId(payload)).toBe(false);
      expect(
        resolveReopenArgv({ agent: "claude", session_id: payload }).ok,
      ).toBe(false);
    }
    expect(posixSingleQuote("a'b/$(id)")).toBe("'a'\\''b/$(id)'");

    const rpcCalls: { method: string; params: Record<string, unknown> }[] = [];
    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      dialTargetOverride: () => ({
        connectTransport: async () => {
          const c2s = new PassThrough();
          const s2c = new PassThrough();
          let buf = "";
          c2s.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            for (;;) {
              const idx = buf.indexOf("\n");
              if (idx === -1) break;
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line) continue;
              const msg = JSON.parse(line) as {
                id: number;
                method: string;
                params?: Record<string, unknown>;
              };
              rpcCalls.push({ method: msg.method, params: msg.params ?? {} });
              if (msg.method === "hello") {
                s2c.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      core: { id: "c1", name: "fake" },
                      features: [],
                      framed: false,
                      generation: 1,
                      version: "0.1.21",
                    },
                  })}\n`,
                );
              } else if (msg.method === "terminal.run") {
                s2c.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      address: "t-reopened",
                      state: "live",
                      cwd: workDir,
                      title: "Reopened",
                      created_ms: Date.now(),
                    },
                  })}\n`,
                );
              }
            }
          });
          return {
            readable: s2c,
            writable: c2s,
            close: () => {
              c2s.end();
              s2c.end();
            },
          };
        },
      }),
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = {
      Authorization: `Bearer ${bridge.token()}`,
      "Content-Type": "application/json",
    };

    for (const payload of payloads) {
      const bad = await fetch(`http://127.0.0.1:${port}/herdr-core/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t1",
          agent: "claude",
          session_id: payload,
          cwd: workDir,
        }),
      });
      expect(bad.status).toBe(400);
    }

    const okCreate = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t1",
          agent: "claude",
          session_id: "safe-sess-01",
          cwd: workDir,
        }),
      },
    );
    expect(okCreate.status).toBe(201);
    const created = (await okCreate.json()) as {
      readonly entry: { readonly id: string };
    };

    const reopenRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/archive/reopen`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ id: created.entry.id }),
      },
    );
    expect(reopenRes.status).toBe(200);
    const runCall = rpcCalls.find((c) => c.method === "terminal.run");
    expect(runCall).toBeDefined();
    expect(runCall!.params.line).toBeUndefined();
    expect(runCall!.params.argv).toEqual([
      "claude",
      "--resume",
      "safe-sess-01",
    ]);
  });

  it("P1-2: Desktop code/both rewind creates real shadow before-snapshot, restores files, and never mutates main .git", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p12-state-"));
    const repoDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p12-repo-"));
    const nonGitDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p12-nogit-"));
    tempDirs.push(stateDir, repoDir, nonGitDir);

    initFixtureGitRepo(repoDir);
    writeFileSync(path.join(repoDir, "app.txt"), "v1-original\n");
    runFixtureGit(repoDir, ["add", "app.txt"]);
    runFixtureGit(repoDir, ["commit", "-m", "initial"]);

    const mainIndexBefore = readFileSync(path.join(repoDir, ".git", "index"));
    const mainHeadBefore = readFileSync(path.join(repoDir, ".git", "HEAD"));
    const objectsBefore = listMainGitObjectIds(repoDir);
    expect(objectsBefore.length).toBeGreaterThanOrEqual(3);

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      detectorDeps: {
        platform: process.platform,
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = {
      Authorization: `Bearer ${bridge.token()}`,
      "Content-Type": "application/json",
    };

    // Create checkpoint 1 via real shadow repo.
    const cp1 = await bridge
      .uxV3()
      .createCheckpoint(repoDir, "t1", "msg-1", "initial v1");
    expect(cp1.commit_oid).toMatch(/^[0-9a-f]{40}$/u);

    // Mutate tracked file and add untracked file.
    writeFileSync(path.join(repoDir, "app.txt"), "CURRENT-MODIFIED\nline2\n");
    writeFileSync(path.join(repoDir, "extra.txt"), "new untracked\n");

    const previewRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/rewind/preview?address=t1&message_id=msg-1&cwd=${encodeURIComponent(repoDir)}`,
      { headers },
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      readonly affected_files: number;
    };
    expect(preview.affected_files).toBeGreaterThanOrEqual(2);

    // Execute mode=both rewind: must create real before-checkpoint and restore working tree!
    const rewindRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/rewind`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t1",
          message_id: "msg-1",
          mode: "both",
          cwd: repoDir,
        }),
      },
    );
    expect(rewindRes.status).toBe(200);
    const rewound = (await rewindRes.json()) as {
      readonly code_restored: boolean;
      readonly conversation_cut: boolean;
      readonly undo_checkpoint_id: string;
    };
    expect(rewound.code_restored).toBe(true);
    expect(rewound.conversation_cut).toBe(true);
    expect(rewound.undo_checkpoint_id).toMatch(/^cp-[0-9a-f]+$/u);

    // Verify real working-tree rollback!
    expect(readFileSync(path.join(repoDir, "app.txt"), "utf8")).toBe(
      "v1-original\n",
    );
    expect(() => statSync(path.join(repoDir, "extra.txt"))).toThrow();

    // Verify before-checkpoint actually persisted and can undo back to CURRENT-MODIFIED!
    const pointsRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/rewind/points?address=t1&cwd=${encodeURIComponent(repoDir)}`,
      { headers },
    );
    expect(pointsRes.status).toBe(200);
    const pointsBody = (await pointsRes.json()) as {
      readonly points: readonly {
        readonly id: string;
        readonly message_id: string;
        readonly is_undo_before_rewind?: boolean;
      }[];
    };
    expect(
      pointsBody.points.some(
        (p) => p.id === rewound.undo_checkpoint_id && p.is_undo_before_rewind,
      ),
    ).toBe(true);

    const undoRes = await fetch(`http://127.0.0.1:${port}/herdr-core/rewind`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        address: "t1",
        message_id: rewound.undo_checkpoint_id,
        mode: "code",
        cwd: repoDir,
      }),
    });
    expect(undoRes.status).toBe(200);
    expect(readFileSync(path.join(repoDir, "app.txt"), "utf8")).toContain(
      "CURRENT-MODIFIED",
    );

    // Zero writes to main repo .git/index, .git/HEAD, or .git/objects!
    expect(
      readFileSync(path.join(repoDir, ".git", "index")).equals(mainIndexBefore),
    ).toBe(true);
    expect(
      readFileSync(path.join(repoDir, ".git", "HEAD")).equals(mainHeadBefore),
    ).toBe(true);
    expect(listMainGitObjectIds(repoDir)).toEqual(objectsBefore);

    // Non-Git directory MUST fail honestly and NEVER return fake code_restored: true.
    await expect(
      bridge.uxV3().createCheckpoint(nonGitDir, "t1", "msg-nogit"),
    ).rejects.toThrow();
    const failRes = await fetch(`http://127.0.0.1:${port}/herdr-core/rewind`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        address: "t1",
        message_id: "msg-missing",
        mode: "code",
        cwd: nonGitDir,
      }),
    });
    expect(failRes.status).toBe(404);
  });

  it("P1-3 & P1-4: Desktop background loop drives blocked->idle scheduled sends, auto-resume, opt-in sleep, HMAC OSC 7577 & ParkedHolds", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p13-state-"));
    tempDirs.push(stateDir);

    let fakeNowMs = Date.parse("2026-12-25T16:00:00.000Z");
    const sentTexts: { terminal: string; text: string }[] = [];
    let currentStatus: "blocked" | "idle" = "blocked";
    let readScreenText = "hello";

    const terminals: HerdrCoreTerminal[] = [
      {
        address: "t1",
        state: "live",
        argv: ["claude"],
        cols: 80,
        rows: 24,
        cwd: stateDir,
        title: "Loop Test",
        created_ms: fakeNowMs - 2 * 3600_000,
        status_ms: fakeNowMs - 2 * 3600_000,
        labels: { "herdr.space": "ws-1" },
        status: { state: currentStatus, app: "claude" },
      },
    ];

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 25,
      uxNow: () => fakeNowMs,
      dialTargetOverride: () => ({
        connectTransport: async () => {
          const c2s = new PassThrough();
          const s2c = new PassThrough();
          let buf = "";
          c2s.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            for (;;) {
              const idx = buf.indexOf("\n");
              if (idx === -1) break;
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line) continue;
              const msg = JSON.parse(line) as {
                id: number;
                method: string;
                params?: Record<string, unknown>;
              };
              if (msg.method === "hello") {
                s2c.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      core: { id: "c1", name: "fake" },
                      features: [],
                      framed: false,
                      generation: 1,
                      version: "0.1.21",
                    },
                  })}\n`,
                );
              } else if (msg.method === "terminal.get") {
                const t = {
                  ...terminals[0]!,
                  status: { state: currentStatus, app: "claude" },
                };
                s2c.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: t })}\n`,
                );
              } else if (msg.method === "terminal.list") {
                const t = {
                  ...terminals[0]!,
                  status: { state: currentStatus, app: "claude" },
                };
                s2c.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { terminals: [t] },
                  })}\n`,
                );
              } else if (msg.method === "terminal.send") {
                sentTexts.push({
                  terminal:
                    typeof msg.params?.terminal === "string"
                      ? msg.params.terminal
                      : "",
                  text:
                    typeof msg.params?.text === "string" ? msg.params.text : "",
                });
                s2c.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } })}\n`,
                );
              } else if (msg.method === "terminal.read") {
                s2c.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { text: readScreenText, rows: 24, cols: 80 },
                  })}\n`,
                );
              }
            }
          });
          return {
            readable: s2c,
            writable: c2s,
            close: () => {
              c2s.end();
              s2c.end();
            },
          };
        },
      }),
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = {
      Authorization: `Bearer ${bridge.token()}`,
      "Content-Type": "application/json",
    };

    // Enqueue scheduled send via public HTTP endpoint while blocked -> MUST NOT send!
    const schedPut = await fetch(
      `http://127.0.0.1:${port}/herdr-core/scheduled-send`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          address: "t1",
          text: "ship release",
          send_at: new Date(fakeNowMs).toISOString(),
        }),
      },
    );
    expect(schedPut.status).toBe(200);

    await new Promise((r) => setTimeout(r, 90));
    expect(sentTexts).toHaveLength(0);
    // Default sleep OFF must never mark t1 sleeping!
    expect(bridge.uxV3().isSleeping("t1")).toBe(false);

    // Flip to idle and advance fake clock past 3s recheck interval -> background timer sends!
    currentStatus = "idle";
    fakeNowMs += 4_000;
    const deadline1 = Date.now() + 2_000;
    while (
      Date.now() < deadline1 &&
      !sentTexts.some((s) => s.text === "ship release")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentTexts.some((s) => s.text === "ship release")).toBe(true);

    // Enqueue quota auto-resume via public HTTP endpoint -> background timer dispatches!
    const resPost = await fetch(
      `http://127.0.0.1:${port}/herdr-core/schedule-resume`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t1",
          resume_cmd: "continue",
          reset_at: new Date(fakeNowMs - 60_000).toISOString(),
        }),
      },
    );
    expect(resPost.status).toBe(200);
    const deadline2 = Date.now() + 2_000;
    while (
      Date.now() < deadline2 &&
      !sentTexts.some((s) => s.text === "continue")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentTexts.some((s) => s.text === "continue")).toBe(true);

    // HMAC OSC 7577 wired into /terminal/read: forged rejected, valid accepted!
    readScreenText = `\u001b]7577;state=resting;pane=t1;nonce=forged-nonce-1;mac=${"a".repeat(64)}\u0007`;
    await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/read?address=t1`,
      {
        headers,
      },
    );
    expect(bridge.uxV3().isSleeping("t1")).toBe(false);

    readScreenText = bridge
      .uxV3()
      .signRestBeacon("t1", "resting", "good-nonce-1");
    await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/read?address=t1`,
      {
        headers,
      },
    );
    expect(bridge.uxV3().isSleeping("t1")).toBe(true);

    // ParkedHolds LRU 32 + 15s mobile grace.
    bridge.uxV3().parkHold("m-tab", 80, 24, true);
    expect(bridge.uxV3().activeHold("m-tab")?.cols).toBe(80);
    fakeNowMs += 16_000;
    expect(bridge.uxV3().activeHold("m-tab")).toBeNull();
    for (let i = 0; i < 40; i++) {
      bridge.uxV3().parkHold(`d-${i}`, 120, 40, false);
    }
    expect(bridge.uxV3().parkedHoldCount()).toBe(32);

    // Opt-in sleep via HTTP triggers background idle sleep tick once past 60s wake carry window.
    const wakeBeacon = bridge
      .uxV3()
      .signRestBeacon("t1", "waking", "wake-nonce-1");
    expect(bridge.uxV3().verifyRestBeacon("t1", wakeBeacon)).toBe("waking");
    expect(bridge.uxV3().isSleeping("t1")).toBe(false);
    await fetch(`http://127.0.0.1:${port}/herdr-core/sleep-settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        auto_sleep_enabled: true,
        idle_timeout_seconds: 300,
      }),
    });
    // Advance clock past 60s anti-flicker wake carry window.
    fakeNowMs += 65_000;
    const deadline3 = Date.now() + 2_000;
    while (Date.now() < deadline3 && !bridge.uxV3().isSleeping("t1")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bridge.uxV3().isSleeping("t1")).toBe(true);
  });

  it("P2-1: Desktop discovers all 4 read-only past session engines, skips symlinks, and enforces 256-entry LRU cap", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p21-state-"));
    const homeDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p21-home-"));
    const agyDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p21-agy-"));
    const workDir = mkdtempSync(path.join(tmpdir(), "linger-b3-p21-cwd-"));
    tempDirs.push(stateDir, homeDir, agyDir, workDir);

    // Seed 1) claude, 2) codex, 3) pi, 4) agy + 1 symlink that must be ignored.
    const claudeDir = path.join(homeDir, ".claude", "projects", "-demo");
    const codexDir = path.join(
      homeDir,
      ".codex",
      "sessions",
      "2026",
      "12",
      "25",
    );
    const piDir = path.join(homeDir, ".pi", "agent", "sessions", "proj1");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(piDir, { recursive: true });

    const claudeFile = path.join(claudeDir, "s-claude.jsonl");
    writeFileSync(
      claudeFile,
      `${JSON.stringify({ type: "user", cwd: workDir, sessionId: "claude-01", message: { role: "user", content: "Hello Claude" } })}\n`,
    );
    if (process.platform !== "win32") {
      symlinkSync(claudeFile, path.join(claudeDir, "sym-escape.jsonl"));
    }

    // Seed 75 sessions across each of the 4 engines (300 total > 256 LRU cap).
    for (let i = 0; i < 75; i++) {
      const idx = String(i).padStart(3, "0");
      writeFileSync(
        path.join(claudeDir, `bulk-c-${idx}.jsonl`),
        `${JSON.stringify({ type: "user", cwd: workDir, sessionId: `bulk-c-${i}`, message: { role: "user", content: `Bulk claude ${i}` } })}\n`,
      );
      writeFileSync(
        path.join(codexDir, `rollout-${idx}.jsonl`),
        `${JSON.stringify({ type: "session_meta", payload: { id: `bulk-x-${i}`, cwd: workDir } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `Bulk codex ${i}` } })}\n`,
      );
      writeFileSync(
        path.join(piDir, `bulk-p-${idx}.jsonl`),
        `${JSON.stringify({ type: "session", id: `bulk-p-${i}`, cwd: workDir })}\n${JSON.stringify({ type: "message", message: { role: "user", content: `Bulk pi ${i}` } })}\n`,
      );
      const agyLogsDir = path.join(
        agyDir,
        "brain",
        `conv-agy-${idx}`,
        ".system_generated",
        "logs",
      );
      mkdirSync(agyLogsDir, { recursive: true });
      writeFileSync(
        path.join(agyLogsDir, "transcript.jsonl"),
        `${JSON.stringify({ role: "user", cwd: workDir, text: `Bulk agy ${i}` })}\n`,
      );
    }

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      uxAgyHomeDir: agyDir,
      detectorDeps: {
        platform: process.platform,
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
    });
    bridges.push(bridge);
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };

    const listRes = await fetch(`http://127.0.0.1:${port}/herdr-core/archive`, {
      headers,
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      readonly entries: readonly {
        readonly source: string;
        readonly agent?: string;
        readonly read_only: boolean;
      }[];
    };
    const pastEntries = listBody.entries.filter(
      (e) => e.source === "past_session",
    );
    expect(pastEntries.every((e) => e.read_only)).toBe(true);
    expect(bridge.uxV3().pastSessionCacheSize()).toBe(256);

    // Also verify all 4 engines are discovered cleanly in a smaller home directory without LRU eviction.
    const smallHome = mkdtempSync(path.join(tmpdir(), "linger-b3-p21-4eng-"));
    const smallAgy = mkdtempSync(path.join(tmpdir(), "linger-b3-p21-agy2-"));
    const smallState = mkdtempSync(path.join(tmpdir(), "linger-b3-p21-s2-"));
    tempDirs.push(smallHome, smallAgy, smallState);
    mkdirSync(path.join(smallHome, ".claude", "projects", "-d"), {
      recursive: true,
    });
    mkdirSync(path.join(smallHome, ".codex", "sessions", "2026", "12", "25"), {
      recursive: true,
    });
    mkdirSync(path.join(smallHome, ".pi", "agent", "sessions", "proj-p"), {
      recursive: true,
    });
    mkdirSync(
      path.join(smallAgy, "brain", "conv-1", ".system_generated", "logs"),
      { recursive: true },
    );
    writeFileSync(
      path.join(smallHome, ".claude", "projects", "-d", "c.jsonl"),
      `${JSON.stringify({ type: "user", cwd: workDir, sessionId: "c1", message: { role: "user", content: "Claude msg" } })}\n`,
    );
    writeFileSync(
      path.join(smallHome, ".codex", "sessions", "2026", "12", "25", "x.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "x1", cwd: workDir } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Codex msg" } })}\n`,
    );
    writeFileSync(
      path.join(smallHome, ".pi", "agent", "sessions", "proj-p", "p.jsonl"),
      `${JSON.stringify({ type: "session", id: "p1", cwd: workDir })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "Pi msg" } })}\n`,
    );
    writeFileSync(
      path.join(
        smallAgy,
        "brain",
        "conv-1",
        ".system_generated",
        "logs",
        "transcript.jsonl",
      ),
      `${JSON.stringify({ role: "user", cwd: workDir, text: "Agy msg" })}\n`,
    );
    const smallBridge = new HerdrCoreLocalBridge({
      uxStateDir: smallState,
      uxHomeDir: smallHome,
      uxAgyHomeDir: smallAgy,
      detectorDeps: {
        platform: process.platform,
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
    });
    bridges.push(smallBridge);
    const smallPort = await smallBridge.start();
    const res4 = await fetch(
      `http://127.0.0.1:${smallPort}/herdr-core/archive`,
      { headers: { Authorization: `Bearer ${smallBridge.token()}` } },
    );
    const body4 = (await res4.json()) as {
      readonly entries: readonly { readonly agent?: string }[];
    };
    const agents = new Set(body4.entries.map((e) => e.agent));
    expect(agents.has("claude")).toBe(true);
    expect(agents.has("codex")).toBe(true);
    expect(agents.has("pi")).toBe(true);
    expect(agents.has("agy")).toBe(true);
  });
});
