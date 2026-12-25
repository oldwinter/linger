import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HerdrCoreLocalBridge } from "./local-bridge.js";
import {
  FEATURE_HERDR_CORE_ARCHIVE_V1,
  FEATURE_HERDR_CORE_REWIND_V1,
  FEATURE_HERDR_CORE_SEARCH_V1,
  FEATURE_HERDR_CORE_SLEEP_V1,
  foldAccentNfd,
  redactSensitiveText,
} from "./ux-v3.js";

function countFilesRecursive(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countFilesRecursive(full);
    else count += 1;
  }
  return count;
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

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    writeFileSync(path.join(repoDir, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    execFileSync("git", ["checkout", "-b", "feat/squash"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "b.txt"), "squashed\n");
    execFileSync("git", ["add", "b.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "feat"], { cwd: repoDir });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });
    execFileSync("git", ["merge", "--squash", "feat/squash"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "squash feat"], { cwd: repoDir });

    const objectsDir = path.join(repoDir, ".git", "objects");
    const beforeCount = countFilesRecursive(objectsDir);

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

    const afterCount = countFilesRecursive(objectsDir);
    expect(afterCount).toBe(beforeCount);

    if (process.platform !== "win32") {
      const cacheStat = statSync(path.join(stateDir, "landed-commits.json"));
      expect(cacheStat.mode & 0o777).toBe(0o600);
    }
  });
});
