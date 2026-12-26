import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { editDecision } from "./contracts.mjs";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
const root = git("rev-parse", "--show-toplevel").trim();
process.chdir(root);

function reflogCount() {
  const count = Number(git("rev-list", "-g", "--count", "HEAD").trim());
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function parseReflogEntries(raw) {
  return raw
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      return {
        head: tab === -1 ? entry : entry.slice(0, tab),
        subject: tab === -1 ? "" : entry.slice(tab + 1),
      };
    });
}

function isReadOnlyReflogAction(subject) {
  return (
    subject.startsWith("checkout: moving from ") ||
    subject.startsWith("reset: moving to ") ||
    /^(?:pull|merge)\b.*: Fast-forward$/.test(subject)
  );
}

function isReadOnlyHeadMove(initial, current) {
  if (Number.isSafeInteger(initial.reflogCount) && initial.reflogCount >= 0) {
    const delta = current.reflogCount - initial.reflogCount;
    if (delta === 0) return current.head === initial.head;
    if (delta < 0) return false;
    const limit = initial.reflogCount > 0 ? delta + 1 : delta;
    const entries = parseReflogEntries(
      git("log", "-z", "-g", "-n", String(limit), "--format=%H%x09%gs", "HEAD"),
    );
    if (entries.length !== limit || entries[0].head !== current.head)
      return false;
    if (initial.reflogCount > 0 && entries[delta].head !== initial.head)
      return false;
    return entries
      .slice(0, delta)
      .every((entry) => isReadOnlyReflogAction(entry.subject));
  }
  // Support state files persisted before reflogCount was recorded.
  if (current.head === initial.head) return true;
  const entries = parseReflogEntries(
    git("log", "-z", "-g", "-n", "64", "--format=%H%x09%gs", "HEAD"),
  );
  if (entries[0]?.head !== current.head) return false;
  const anchor = entries.findIndex(
    (entry, index) => index > 0 && entry.head === initial.head,
  );
  if (anchor < 1) return false;
  return entries
    .slice(0, anchor)
    .every((entry) => isReadOnlyReflogAction(entry.subject));
}

function snapshot() {
  const head = git("rev-parse", "HEAD").trim();
  const diff = git(
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--binary",
    "HEAD",
  );
  const staged = git(
    "diff",
    "--cached",
    "--no-ext-diff",
    "--no-textconv",
    "--binary",
    "HEAD",
  );
  const files = git("ls-files", "-zo", "--exclude-standard")
    .split("\0")
    .filter(Boolean);
  const hash = createHash("sha256")
    .update(head)
    .update("\0")
    .update(diff)
    .update("\0")
    .update(staged);
  for (const file of files) {
    const stat = lstatSync(file);
    hash.update(JSON.stringify([file, stat.mode, stat.size]));
    hash.update(
      stat.isSymbolicLink() ? readlinkSync(file) : readFileSync(file),
    );
  }
  return {
    head,
    dirty: Boolean(diff || staged || files.length),
    digest: hash.digest("hex"),
    reflogCount: reflogCount(),
  };
}

function stop(event) {
  if (process.env.LINGER_VERIFY_ACTIVE === "1") return {};
  const key = createHash("sha256").update(event.session_id).digest("hex");
  const path = join(
    resolve(git("rev-parse", "--absolute-git-dir").trim()),
    "linger-verify-" + key,
  );
  const busy = () =>
    event.stop_hook_active
      ? {}
      : {
          decision: "block",
          reason:
            "Verification is already running. Wait for it to finish and run pnpm verify:quick if interrupted.",
        };
  // A kernel-backed SQLite writer lock serializes stale PID recovery and state
  // updates. Even SIGKILL releases it without a timeout or a stale-lock race.
  const guard = new DatabaseSync(path + ".guard");
  const lock = path + ".lock";
  try {
    try {
      guard.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (error.errcode === 5) return busy();
      throw error;
    }
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, "utf8"));
      if (!Number.isSafeInteger(pid) || pid < 1)
        throw new Error("Invalid hook owner in " + lock);
      try {
        process.kill(pid, 0);
        return busy();
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        unlinkSync(lock);
      }
    }
    const before = snapshot();
    const previous = existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : {};
    const save = (state) => {
      writeFileSync(path + ".tmp", JSON.stringify(state));
      renameSync(path + ".tmp", path);
    };
    if (event.hook_event_name === "SessionStart") {
      if (!existsSync(path)) save({ initial: before });
      return {};
    }
    if (!before.dirty && !previous.attempt) {
      if (!previous.initial) {
        save({ initial: before });
        return {};
      }
      if (
        previous.initial.digest === before.digest ||
        isReadOnlyHeadMove(previous.initial, before)
      )
        return {};
    }
    if (
      previous.passed === before.digest ||
      (event.stop_hook_active && previous.failed === before.digest)
    )
      return {};
    const state = { initial: previous.initial, attempt: before.digest };
    save(state);
    writeFileSync(lock + ".tmp", String(process.pid));
    renameSync(lock + ".tmp", lock);
    try {
      const result = spawnSync("pnpm", ["verify:quick"], {
        cwd: root,
        encoding: "utf8",
        timeout: 540_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, LINGER_VERIFY_ACTIVE: "1" },
      });
      const current = snapshot();
      if (result.status === 0 && before.digest === current.digest) {
        save({ ...state, passed: current.digest });
        return {};
      }
      save({ ...state, failed: before.digest });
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
  } finally {
    guard.close();
  }
}

let event;
try {
  event = JSON.parse(readFileSync(0, "utf8"));
  const output =
    event.hook_event_name === "PreToolUse"
      ? editDecision(event, root)
      : stop(event);
  process.stdout.write(JSON.stringify(output));
} catch (error) {
  process.stderr.write(
    "Verification hook failed. Run pnpm verify:quick. " + error.message + "\n",
  );
  if (event?.stop_hook_active) process.stdout.write("{}");
  else process.exitCode = 2;
}
