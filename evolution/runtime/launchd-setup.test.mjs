import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  buildRuntimeLaunchAgents,
  escapeXml,
  initRuntimeWorktree,
  installLaunchAgents,
  uninstallLaunchAgents,
  validateLabel,
} from "./launchd-setup.mjs";

const execFileAsync = promisify(execFileCallback);

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Linger Test",
      GIT_AUTHOR_EMAIL: "test@linger.local",
      GIT_COMMITTER_NAME: "Linger Test",
      GIT_COMMITTER_EMAIL: "test@linger.local",
    },
  });
  return stdout.trim();
}

test("validateLabel and escapeXml block injection and escape XML metacharacters", () => {
  assert.equal(
    validateLabel("com.lingerx.runtime.teamhub"),
    "com.lingerx.runtime.teamhub",
  );
  for (const bad of [
    "",
    "../escape",
    "com/lingerx",
    "com.lingerx white",
    "com.lingerx<tag>",
    ".leading-dot",
  ]) {
    assert.throws(() => validateLabel(bad), TypeError);
  }
  assert.equal(
    escapeXml(`a&b<c>"d"'e'`),
    "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;",
  );
});

test("buildRuntimeLaunchAgents renders 4 secret-free plists with StartInterval and caffeinate", () => {
  const agents = buildRuntimeLaunchAgents({
    worktreePath: "/tmp/linger-runtime",
    runtimeDir: "/tmp/linger-state",
    launchAgentsDir: "/tmp/LaunchAgents",
    upgradeIntervalSeconds: 120,
    keepAwake: true,
    ingestRepo: "oldwinter/linger",
    env: {
      HOME: "/Users/test",
      PATH: "/opt/homebrew/bin:/usr/bin",
      TEAMHUB_DATABASE_URL: "postgres://super:secret@localhost/db",
      LINGER_WEB_CONTROL_TOKEN: "top-secret-token",
      GITHUB_TOKEN: "ghp_secret",
    },
  });

  assert.deepEqual(
    agents.map((a) => a.service),
    ["teamhub", "node-services", "web", "upgrader"],
  );

  for (const agent of agents) {
    assert.match(agent.xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.equal(agent.xml.includes("super:secret"), false);
    assert.equal(agent.xml.includes("top-secret-token"), false);
    assert.equal(agent.xml.includes("ghp_secret"), false);
  }

  const teamhub = agents.find((a) => a.service === "teamhub");
  assert.ok(teamhub.xml.includes("/usr/bin/caffeinate"));
  assert.ok(teamhub.xml.includes("<key>KeepAlive</key>"));

  const upgrader = agents.find((a) => a.service === "upgrader");
  assert.ok(upgrader.xml.includes("<key>StartInterval</key>"));
  assert.ok(upgrader.xml.includes("<integer>120</integer>"));
  assert.ok(upgrader.xml.includes("rolling-upgrade.mjs"));
  assert.ok(upgrader.xml.includes("oldwinter/linger"));
});

test("initRuntimeWorktree creates a dedicated main worktree and 0600 web control token", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "linger-launchd-init-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const repoDir = path.join(root, "repo");
  const worktreeDir = path.join(root, "runtime-main");
  const runtimeDir = path.join(root, "runtime-state");
  await mkdir(repoDir, { recursive: true });
  await git(repoDir, ["init", "--initial-branch=main"]);
  await writeFile(path.join(repoDir, "README.md"), "# repo\n", "utf8");
  await git(repoDir, ["add", "."]);
  await git(repoDir, ["commit", "-m", "init"]);
  // Detach or switch repoDir off main so `git worktree add ... main` can check out main cleanly.
  await git(repoDir, ["checkout", "-b", "dev-work"]);

  const dry = await initRuntimeWorktree({
    repoPath: repoDir,
    worktreePath: worktreeDir,
    runtimeDir,
    dryRun: true,
  });
  assert.equal(dry.dry_run, true);
  assert.equal(existsSync(worktreeDir), false);

  const real = await initRuntimeWorktree({
    repoPath: repoDir,
    worktreePath: worktreeDir,
    runtimeDir,
    dryRun: false,
  });
  assert.equal(real.ok, true);
  assert.equal(existsSync(path.join(worktreeDir, "README.md")), true);
  assert.equal(
    await git(worktreeDir, ["rev-parse", "--abbrev-ref", "HEAD"]),
    "main",
  );
  const tokenMode = (await stat(real.web_control_token_path)).mode & 0o777;
  assert.equal(tokenMode, 0o600);
});

test("installLaunchAgents writes 0600 plists atomically, rejects symlink targets, and uninstalls cleanly", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "linger-launchd-install-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const worktreeDir = path.join(root, "runtime-main");
  const runtimeDir = path.join(root, "runtime-state");
  const agentsDir = path.join(root, "LaunchAgents");
  await mkdir(worktreeDir, { recursive: true });
  await mkdir(agentsDir, { recursive: true });

  const installed = await installLaunchAgents({
    worktreePath: worktreeDir,
    runtimeDir,
    launchAgentsDir: agentsDir,
    load: false,
  });
  assert.equal(installed.ok, true);
  assert.equal(installed.agents.length, 4);

  for (const agent of installed.agents) {
    assert.equal(existsSync(agent.plist_path), true);
    const mode = (await stat(agent.plist_path)).mode & 0o777;
    assert.equal(mode, 0o600);
    const xml = await readFile(agent.plist_path, "utf8");
    assert.ok(xml.includes(`<string>${agent.label}</string>`));
  }

  // Symlink overwrite must be rejected.
  const victim = path.join(root, "victim.txt");
  await writeFile(victim, "keep", "utf8");
  await rm(installed.agents[0].plist_path, { force: true });
  await symlink(victim, installed.agents[0].plist_path);
  await assert.rejects(
    () =>
      installLaunchAgents({
        worktreePath: worktreeDir,
        runtimeDir,
        launchAgentsDir: agentsDir,
        load: false,
      }),
    /Refusing to overwrite symlink/,
  );

  // Remove symlink and verify uninstall removes all remaining plists.
  await rm(installed.agents[0].plist_path, { force: true });
  const removed = await uninstallLaunchAgents({
    launchAgentsDir: agentsDir,
    execCmd: async () => ({ stdout: "", stderr: "" }),
  });
  assert.equal(removed.ok, true);
  for (const agent of removed.agents) {
    assert.equal(existsSync(agent.plist_path), false);
  }
});
