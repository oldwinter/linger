import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const harnessDir = path.join(repoRoot, ".agents/skills/verify/scripts");

function run(scriptName: string, args: string[]) {
  return spawnSync(
    process.execPath,
    [path.join(harnessDir, scriptName), ...args],
    {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    },
  );
}

describe("verify skill harness", () => {
  it("verify-linger.mjs --help exits 0 and lists the isolated-stack commands", () => {
    const res = run("verify-linger.mjs", ["--help"]);
    expect(res.status).toBe(0);
    for (const command of [
      "up",
      "doctor",
      "sign-in",
      "browser",
      "api",
      "sql",
      "computer",
      "down",
    ]) {
      expect(res.stdout).toContain(command);
    }
  });

  it("verify-linger.mjs doctor without --run-id exits 2", () => {
    const res = run("verify-linger.mjs", ["doctor"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("doctor requires --run-id");
  });

  it("playwright-browser-session.mjs --help exits 0", () => {
    const res = run("playwright-browser-session.mjs", ["--help"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Usage: playwright-browser-session.mjs");
    expect(res.stdout).toContain("serve");
    expect(res.stdout).toContain("exec");
  });

  it("playwright-browser-session.mjs rejects an unknown command", () => {
    const res = run("playwright-browser-session.mjs", ["nope"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Unknown command");
  });
});
