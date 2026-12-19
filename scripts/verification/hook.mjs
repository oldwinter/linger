import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { editDecision } from "./contracts.mjs";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
const root = git("rev-parse", "--show-toplevel").trim();
process.chdir(root);

function snapshot() {
  const head = git("rev-parse", "HEAD").trim();
  const diff = git(
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--binary",
    "HEAD",
  );
  const files = git("ls-files", "-zo", "--exclude-standard")
    .split("\0")
    .filter(Boolean);
  const hash = createHash("sha256").update(head).update(diff);
  for (const file of files) {
    const stat = lstatSync(file);
    hash.update(JSON.stringify([file, stat.mode, stat.size]));
    hash.update(
      stat.isSymbolicLink() ? readlinkSync(file) : readFileSync(file),
    );
  }
  return {
    head,
    dirty: Boolean(diff || files.length),
    digest: hash.digest("hex"),
  };
}

function stop(event) {
  if (process.env.LINGER_VERIFY_ACTIVE === "1") return {};
  const key = createHash("sha256").update(event.session_id).digest("hex");
  const path = join(
    resolve(git("rev-parse", "--absolute-git-dir").trim()),
    "linger-verify-" + key,
  );
  const before = snapshot();
  const previous = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : {};
  if (event.hook_event_name === "SessionStart") {
    if (!previous.head)
      writeFileSync(path, JSON.stringify({ head: before.head }));
    return {};
  }
  if (!before.dirty && (!previous.head || previous.head === before.head))
    return {};
  if (
    previous.digest === before.digest &&
    (previous.passed || event.stop_hook_active)
  )
    return {};
  const lock = path + ".lock";
  writeFileSync(lock, String(process.pid), { flag: "wx" });
  try {
    writeFileSync(
      path,
      JSON.stringify({
        head: previous.head,
        digest: before.digest,
        passed: false,
      }),
    );
    const result = spawnSync("pnpm", ["verify:quick"], {
      cwd: root,
      encoding: "utf8",
      timeout: 540_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LINGER_VERIFY_ACTIVE: "1" },
    });
    const current = snapshot();
    if (result.status === 0 && before.digest === current.digest) {
      writeFileSync(path, JSON.stringify({ ...current, passed: true }));
      return {};
    }
    return {
      decision: "block",
      reason:
        "Fix and rerun pnpm verify:quick. " +
        (before.digest !== current.digest
          ? "Files changed while checking. "
          : "") +
        [result.error?.message, result.signal, result.stdout, result.stderr]
          .filter(Boolean)
          .join("\n")
          .slice(-3000),
    };
  } finally {
    unlinkSync(lock);
  }
}

try {
  const event = JSON.parse(readFileSync(0, "utf8"));
  const output =
    event.hook_event_name === "PreToolUse"
      ? editDecision(event, root)
      : stop(event);
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  process.stderr.write(
    "Verification hook failed. Run pnpm verify:quick. " + error.message + "\n",
  );
  process.exitCode = 2;
}
