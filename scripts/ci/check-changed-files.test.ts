import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const script = join(import.meta.dirname, "check-changed-files.sh");

function fixture(stub: string) {
  const cwd = mkdtempSync(join(tmpdir(), "changed-files-"));
  execFileSync("git", ["init", "-q"], { cwd });
  const base = execFileSync("git", ["write-tree"], {
    cwd,
    encoding: "utf8",
  }).trim();
  const bin = join(cwd, ".git");
  writeFileSync(join(bin, "pnpm"), "#!/usr/bin/env bash\n" + stub, {
    mode: 0o700,
  });
  const env = {
    ...process.env,
    PATH: bin + ":" + process.env.PATH,
    CHECK_FILES_BATCH_SIZE: "2",
    CHECK_FILES_MAX_PARALLEL: "2",
    CHECK_FILES_PRETTIER_BATCH_SIZE: "3",
  };
  return {
    cwd,
    env,
    base,
    dispose: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

it("checks every file once per tool, honors overrides and propagates a failed batch", () => {
  const f = fixture(`tool=$2
shift 2
if [[ $tool == prettier ]]; then shift; fi
printf '%s\\n' "$@" > ".git/$tool-$1"
[[ $tool != eslint || $1 != "2 file.ts" ]]
`);
  try {
    const files = Array.from({ length: 7 }, (_, i) => i + " file.ts");
    for (const file of files) writeFileSync(join(f.cwd, file), "export {};\n");
    const result = spawnSync("bash", [script, f.base, "--worktree"], {
      cwd: f.cwd,
      env: f.env,
    });
    expect(result.status).toBe(1);
    for (const [tool, size] of [
      ["prettier", 3],
      ["eslint", 2],
    ] as const) {
      for (let i = 0; i < files.length; i += size) {
        const batch = readFileSync(
          join(f.cwd, ".git", tool + "-" + files[i]),
          "utf8",
        );
        expect(batch.trimEnd().split("\n")).toEqual(files.slice(i, i + size));
      }
    }
  } finally {
    f.dispose();
  }
});

it("isolates every ESLint workspace and batches non-workspace files without skipping any file", () => {
  const f = fixture(`[[ $2 == eslint ]] || exit 0
shift 2
printf '%s\\n' "$@" > ".git/lint-$$"
`);
  try {
    const files: string[] = [];
    for (const [dir, count] of [
      [".agents/skills/verify", 1],
      ["apps/a", 49],
      ["apps/b", 161],
      ["apps/c", 34],
      ["apps/e", 3],
      ["packages/d", 64],
      ["packages/f", 11],
      ["scripts", 97],
    ] as const) {
      mkdirSync(join(f.cwd, dir), { recursive: true });
      for (let i = 0; i < count; i++) {
        const file = dir + "/" + i + " file.ts";
        writeFileSync(join(f.cwd, file), "export {};\n");
        files.push(file);
      }
    }
    const result = spawnSync("bash", [script, f.base, "--worktree"], {
      cwd: f.cwd,
      env: {
        ...f.env,
        CHECK_FILES_BATCH_SIZE: undefined,
        CHECK_FILES_PRETTIER_BATCH_SIZE: "128",
      },
    });
    expect(result.status).toBe(0);
    const batches = readdirSync(join(f.cwd, ".git"))
      .filter((name) => name.startsWith("lint-"))
      .map((name) =>
        readFileSync(join(f.cwd, ".git", name), "utf8")
          .trimEnd()
          .split("\n"),
      );
    expect(batches.flat().sort()).toEqual(files.sort());
    expect(batches.map((batch) => batch.length).sort((a, b) => a - b)).toEqual([
      2, 3, 11, 34, 49, 64, 80, 81, 96,
    ]);
    for (const dir of [
      "apps/a/",
      "apps/b/",
      "apps/c/",
      "apps/e/",
      "packages/d/",
      "packages/f/",
    ]) {
      for (const batch of batches) {
        if (batch.some((file) => file.startsWith(dir)))
          expect(batch.every((file) => file.startsWith(dir))).toBe(true);
      }
    }
  } finally {
    f.dispose();
  }
});

it("stops both active linter groups on direct cancellation without starting queued work", async () => {
  const f = fixture(`[[ $2 == eslint ]] || exit 0
trap '' TERM
sleep 60 &
echo "$$ $!" >> .git/workers
wait
`);
  for (let i = 0; i < 5; i++)
    writeFileSync(join(f.cwd, i + ".ts"), "export {};\n");
  const child = spawn("bash", [script, f.base, "--worktree"], {
    cwd: f.cwd,
    env: f.env,
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  const workers = () =>
    readFileSync(join(f.cwd, ".git/workers"), "utf8")
      .trim()
      .split(/\s+/)
      .map(Number);
  try {
    await vi.waitFor(() => expect(workers()).toHaveLength(4), {
      timeout: 3000,
    });
    child.kill("SIGTERM");
    expect(await exited).toEqual([143, null]);
    expect(workers()).toHaveLength(4);
    await vi.waitFor(() => {
      for (const pid of workers()) {
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      }
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    f.dispose();
  }
});
