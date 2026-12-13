import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkTaskWikiContextAuthIsolation,
  checkVoiceMediaLiveKitHardening,
  checkWindowsSpawnHideWindowParity,
  runSecurityBoundaryRatchets,
} from "./security-boundary-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "security-boundary-ratchet.mjs");

function withFixtureRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-sec-boundary-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("evolution/guards live security boundary & Windows-spawn ratchets", () => {
  test("Task --wiki-context auth isolation passes on live repo (#946 / #1004)", () => {
    const res = checkTaskWikiContextAuthIsolation(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("VoiceMedia LiveKit Twirp HTTP hardening passes on live repo (#1076)", () => {
    const res = checkVoiceMediaLiveKitHardening(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("Windows herdrcore & worktree spawn HideWindow parity passes on live repo (#951 / #1066)", () => {
    const res = checkWindowsSpawnHideWindowParity(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(res.measured.herdrcore.execCalls >= 3);
    assert.ok(res.measured.worktree.execCalls >= 3);
  });

  test("CLI runs end-to-end with --json and exits 0", () => {
    const out = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 3);
  });
});

describe("evolution/guards security boundary synthetic regression proofs", () => {
  test("catches #946 regression if Task wiki-context drops owner/room checks or wildcard canonicalization", () => {
    withFixtureRepo(
      {
        "apps/teamhub/internal/taskdelegation/service.go": `
package taskdelegation

func createTask() {
	_, _, _ = MountPersonalWikiContextInTx(ctx, queries, tenantID, sponsorID, sel, name, req, false)
}

func resolvePersonalWikiMountAccessInTx() (string, bool, error) {
	return sponsorID, true, nil
}
`,
        "apps/teamhub/internal/taskdelegation/wiki_context.go": `
package taskdelegation

func NormalizeWikiContextSelector(raw string) (string, error) {
	return raw, nil
}
`,
      },
      (dir) => {
        const res = checkTaskWikiContextAuthIsolation(dir);
        assert.equal(res.ok, false);
        assert.match(res.violations.join("\n"), /UserArtifactOwnerActorID/);
        assert.match(
          res.violations.join("\n"),
          /multi-human Room membership check/,
        );
        assert.match(res.violations.join("\n"), /path traversal "\.\."/);
        assert.match(res.violations.join("\n"), /empty canonical key/);
      },
    );
  });

  test("catches #1076 regression if LiveKit Twirp drops redirect block or content-type validation", () => {
    withFixtureRepo(
      {
        "apps/teamhub/internal/voicemedia/livekit_twirp.go": `
package voicemedia

func disallowLiveKitRedirects() error { return nil }
func hardenLiveKitHTTPClient(in *http.Client) *http.Client { return in }
func (c *liveKitTwirpClient) doRPC() error { _, err := c.httpClient.Do(req); return err }
func isAcceptedLiveKitSuccessContentType() bool { return true }
`,
      },
      (dir) => {
        const res = checkVoiceMediaLiveKitHardening(dir);
        assert.equal(res.ok, false);
        assert.match(res.violations.join("\n"), /http\.ErrUseLastResponse/);
        assert.match(res.violations.join("\n"), /hardenLiveKitHTTPClient\(\)/);
        assert.match(
          res.violations.join("\n"),
          /allowlist Twirp\/JSON media types/,
        );
      },
    );
  });

  test("catches #951/#1066 regression if herdrcore/worktree adds unhidden exec.Command or drops CREATE_NO_WINDOW", () => {
    withFixtureRepo(
      {
        "apps/computer/local-daemon/internal/linger/herdrcore/subprocess_windows.go": `
package herdrcore
func hideSubprocessWindow(cmd *exec.Cmd) { _ = cmd }
`,
        "apps/computer/local-daemon/internal/linger/herdrcore/client.go": `
package herdrcore
func run() { _ = exec.Command("hc") }
`,
        "apps/computer/local-daemon/internal/linger/herdrcore/locate.go": `
package herdrcore
func probe() { cmd := exec.CommandContext(ctx, "hc"); hideSubprocessWindow(cmd) }
`,
        "apps/computer/local-daemon/internal/worktree/subprocess_windows.go": `
package worktree
func hideSubprocessWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
}
`,
        "apps/computer/local-daemon/internal/worktree/git.go": `
package worktree
func runGit() { _ = exec.CommandContext(ctx, "git"); _ = exec.CommandContext(ctx, "gh") }
`,
      },
      (dir) => {
        const res = checkWindowsSpawnHideWindowParity(dir);
        assert.equal(res.ok, false);
        assert.match(
          res.violations.join("\n"),
          /HideWindow = true and CREATE_NO_WINDOW/,
        );
        assert.match(
          res.violations.join("\n"),
          /client\.go has 1 exec\.Command/,
        );
        assert.match(res.violations.join("\n"), /git\.go has 2 exec\.Command/);
      },
    );
  });

  test("runSecurityBoundaryRatchets aggregates all 3 guards cleanly on live repo", () => {
    const summary = runSecurityBoundaryRatchets(REPO_ROOT);
    assert.equal(summary.ok, true, summary.violations.join("\n"));
    assert.equal(summary.checks.length, 3);
  });
});
