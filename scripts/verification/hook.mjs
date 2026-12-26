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
const gitStatus = (...args) =>
  spawnSync("git", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });

const [rawRoot, rawGitDir, rawIsBare, rawHeadLogPath] = git(
  "rev-parse",
  "--show-toplevel",
  "--absolute-git-dir",
  "--is-bare-repository",
  "--git-path",
  "logs/HEAD",
)
  .trimEnd()
  .split(/\r?\n/);
const root = rawRoot.trim();
const gitDir = resolve(rawGitDir.trim());
const isBareRepo = rawIsBare.trim() === "true";
const headLogPath = resolve(rawHeadLogPath.trim());
process.chdir(root);

const HEAD_REFLOG_LINE_RE =
  /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [^\t\r\n]+(?:\t([^\r\n]*))?$/;

function readReflogConfig() {
  if (isBareRepo) return { reflogEnabled: false, reflogFormat: "files" };
  const result = gitStatus(
    "config",
    "--null",
    "--get-regexp",
    "^(core\\.logallrefupdates|extensions\\.refstorage)$",
  );
  if (result.status !== 0 && result.status !== 1) {
    return { reflogEnabled: false, reflogFormat: "files" };
  }
  let logUpdates = { seen: false, hasValue: false, value: "" };
  let configuredRefFormat = "files";
  for (const record of result.stdout.split("\0")) {
    if (!record) continue;
    const newline = record.indexOf("\n");
    const key = (newline === -1 ? record : record.slice(0, newline)).trim();
    const hasValue = newline !== -1;
    const value = hasValue ? record.slice(newline + 1) : "";
    if (key === "core.logallrefupdates") {
      logUpdates = { seen: true, hasValue, value };
    } else if (key === "extensions.refstorage" && hasValue && value.trim()) {
      configuredRefFormat = value.trim().toLowerCase();
    }
  }
  let reflogFormat = "files";
  if (configuredRefFormat !== "files") {
    const actual = gitStatus("rev-parse", "--show-ref-format");
    reflogFormat = actual.status === 0 ? actual.stdout.trim() : "files";
  }
  if (!logUpdates.seen || !logUpdates.hasValue) {
    return { reflogEnabled: true, reflogFormat };
  }
  const normalized = logUpdates.value.trim().toLowerCase();
  if (
    normalized === "always" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on" ||
    normalized === "1"
  ) {
    return { reflogEnabled: true, reflogFormat };
  }
  if (
    normalized === "" ||
    normalized === "false" ||
    normalized === "no" ||
    normalized === "off" ||
    normalized === "0"
  ) {
    return { reflogEnabled: false, reflogFormat };
  }
  const parsed = gitStatus(
    "config",
    "--type=bool",
    "--get",
    "core.logAllRefUpdates",
  );
  return {
    reflogEnabled: parsed.status === 0 && parsed.stdout.trim() === "true",
    reflogFormat,
  };
}

function parseHeadLogLine(line) {
  const match = HEAD_REFLOG_LINE_RE.exec(line);
  if (!match) return null;
  return {
    oldHead: match[1],
    head: match[2],
    subject: match[3] ?? "",
    raw: line,
  };
}

function readFilesHeadReflog() {
  if (!existsSync(headLogPath) || !lstatSync(headLogPath).isFile()) return null;
  const content = readFileSync(headLogPath, "utf8");
  if (!content) return null;
  const lines = content.replace(/\r?\n$/, "").split(/\r?\n/);
  if (!lines.length) return null;
  const entries = [];
  for (const line of lines) {
    const parsed = parseHeadLogLine(line);
    if (!parsed) return null;
    entries.push(parsed);
  }
  return entries;
}

function hashReflogPrefix(entries, count) {
  const hash = createHash("sha256");
  for (let i = 0; i < count; i += 1) {
    hash.update(entries[i].raw).update("\n");
  }
  return hash.digest("hex");
}

function parseGitLogReflogEntries(raw) {
  return raw
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const firstTab = entry.indexOf("\t");
      const secondTab =
        firstTab === -1 ? -1 : entry.indexOf("\t", firstTab + 1);
      return {
        raw: entry,
        head: firstTab === -1 ? entry : entry.slice(0, firstTab),
        subject: secondTab === -1 ? "" : entry.slice(secondTab + 1),
      };
    });
}

function reflogSnapshot(head) {
  const { reflogEnabled, reflogFormat } = readReflogConfig();
  if (reflogFormat === "files") {
    const entries = readFilesHeadReflog();
    if (!entries?.length) {
      return {
        reflogEnabled,
        reflogFormat,
        reflogCount: 0,
        reflogTop: "",
        reflogDigest: "",
      };
    }
    const top = entries[entries.length - 1];
    return {
      reflogEnabled,
      reflogFormat,
      reflogCount: entries.length,
      reflogTop: top.raw,
      reflogDigest: hashReflogPrefix(entries, entries.length),
    };
  }
  if (gitStatus("reflog", "exists", "HEAD").status !== 0) {
    return {
      reflogEnabled,
      reflogFormat,
      reflogCount: 0,
      reflogTop: "",
      reflogDigest: "",
    };
  }
  const count = Number(git("rev-list", "-g", "--count", "HEAD").trim());
  if (!Number.isSafeInteger(count) || count < 1) {
    return {
      reflogEnabled,
      reflogFormat,
      reflogCount: 0,
      reflogTop: "",
      reflogDigest: "",
    };
  }
  const top = parseGitLogReflogEntries(
    git(
      "log",
      "-z",
      "-g",
      "-n",
      "1",
      "--date=raw",
      "--format=%H%x09%gd%x09%gs",
      "HEAD",
    ),
  )[0];
  return {
    reflogEnabled,
    reflogFormat,
    reflogCount: count,
    reflogTop: top?.head === head ? top.raw : "",
    reflogDigest: "",
  };
}

function isReadOnlyReflogAction(subject) {
  return (
    subject.startsWith("checkout: moving from ") ||
    subject.startsWith("reset: moving to ") ||
    /^(?:pull|merge)\b.*: Fast-forward$/.test(subject)
  );
}

function isReadOnlyHeadMove(initial, current) {
  if (!initial || typeof initial !== "object") return false;
  if (initial.dirty !== false || current.dirty !== false) return false;
  if (initial.reflogEnabled !== true || current.reflogEnabled !== true)
    return false;
  if (
    typeof initial.head !== "string" ||
    !initial.head ||
    typeof current.head !== "string" ||
    !current.head
  )
    return false;
  if (
    !Number.isSafeInteger(initial.reflogCount) ||
    initial.reflogCount < 1 ||
    !Number.isSafeInteger(current.reflogCount) ||
    current.reflogCount < 1
  )
    return false;
  if (
    typeof initial.reflogTop !== "string" ||
    !initial.reflogTop ||
    typeof current.reflogTop !== "string" ||
    !current.reflogTop
  )
    return false;
  if (
    typeof initial.reflogFormat !== "string" ||
    initial.reflogFormat !== current.reflogFormat
  )
    return false;
  const delta = current.reflogCount - initial.reflogCount;
  if (delta < 0) return false;

  if (current.reflogFormat === "files") {
    if (
      typeof initial.reflogDigest !== "string" ||
      !initial.reflogDigest ||
      typeof current.reflogDigest !== "string" ||
      !current.reflogDigest
    )
      return false;
    const initialTop = parseHeadLogLine(initial.reflogTop);
    const currentTop = parseHeadLogLine(current.reflogTop);
    if (initialTop?.head !== initial.head || currentTop?.head !== current.head)
      return false;
    if (delta === 0) {
      return (
        current.head === initial.head &&
        current.digest === initial.digest &&
        current.reflogTop === initial.reflogTop &&
        current.reflogDigest === initial.reflogDigest
      );
    }
    const entries = readFilesHeadReflog();
    if (!entries || entries.length !== current.reflogCount) return false;
    if (entries[entries.length - 1].raw !== current.reflogTop) return false;
    if (entries[initial.reflogCount - 1].raw !== initial.reflogTop)
      return false;
    if (hashReflogPrefix(entries, initial.reflogCount) !== initial.reflogDigest)
      return false;
    for (let i = initial.reflogCount; i < entries.length; i += 1) {
      if (entries[i].oldHead !== entries[i - 1].head) return false;
      if (!isReadOnlyReflogAction(entries[i].subject)) return false;
    }
    return true;
  }

  if (
    !initial.reflogTop.startsWith(initial.head + "\t") ||
    !current.reflogTop.startsWith(current.head + "\t")
  )
    return false;
  if (delta === 0) {
    return (
      current.head === initial.head &&
      current.digest === initial.digest &&
      current.reflogTop === initial.reflogTop
    );
  }
  const limit = delta + 1;
  const entries = parseGitLogReflogEntries(
    git(
      "log",
      "-z",
      "-g",
      "-n",
      String(limit),
      "--date=raw",
      "--format=%H%x09%gd%x09%gs",
      "HEAD",
    ),
  );
  if (entries.length !== limit) return false;
  if (entries[0].raw !== current.reflogTop || entries[0].head !== current.head)
    return false;
  if (
    entries[delta].raw !== initial.reflogTop ||
    entries[delta].head !== initial.head
  )
    return false;
  return entries
    .slice(0, delta)
    .every((entry) => isReadOnlyReflogAction(entry.subject));
}

function snapshot(includeReflog = false) {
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
  const dirty = Boolean(diff || staged || files.length);
  return {
    head,
    dirty,
    digest: hash.digest("hex"),
    ...(includeReflog && !dirty ? reflogSnapshot(head) : {}),
  };
}

function stop(event) {
  if (process.env.LINGER_VERIFY_ACTIVE === "1") return {};
  const key = createHash("sha256").update(event.session_id).digest("hex");
  const path = join(gitDir, "linger-verify-" + key);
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
    const previous = existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : {};
    const save = (state) => {
      writeFileSync(path + ".tmp", JSON.stringify(state));
      renameSync(path + ".tmp", path);
    };
    if (event.hook_event_name === "SessionStart") {
      if (!existsSync(path)) save({ initial: snapshot(true) });
      return {};
    }
    const before = snapshot(!previous.attempt);
    if (!before.dirty && !previous.attempt) {
      if (!previous.initial) {
        save({ initial: before });
        return {};
      }
      if (isReadOnlyHeadMove(previous.initial, before)) return {};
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
