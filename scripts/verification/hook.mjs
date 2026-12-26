import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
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

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const canonicalRoot = canonicalPath(root);
const HEX_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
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

function isFastForwardReflogAction(subject) {
  return /^(?:pull|merge)\b.*: Fast-forward$/.test(subject);
}

function isReadOnlyReflogAction(subject) {
  return (
    subject.startsWith("checkout: moving from ") ||
    subject.startsWith("reset: moving to ") ||
    isFastForwardReflogAction(subject)
  );
}

function isRemoteFetchReflogAction(subject) {
  return /^(?:fetch|pull)\b.*: (?:fast-forward|forced-update|storing head)$/.test(
    subject,
  );
}

function listOtherWorktreeBranches() {
  const result = gitStatus("worktree", "list", "--porcelain");
  if (result.status !== 0) return null;
  const branches = new Set();
  let currentPath = "";
  let currentBranch = "";
  const flush = () => {
    if (
      currentPath &&
      currentBranch &&
      canonicalPath(currentPath) !== canonicalRoot
    ) {
      branches.add(currentBranch);
    }
    currentPath = "";
    currentBranch = "";
  };
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) {
      flush();
    } else if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line.startsWith("branch ")) {
      currentBranch = line.slice("branch ".length);
    }
  }
  flush();
  return [...branches].sort();
}

function readRemotesSnapshot() {
  const listResult = gitStatus("remote");
  if (listResult.status !== 0) return null;
  const remotes = Object.create(null);
  for (const rawName of listResult.stdout.split(/\r?\n/)) {
    const name = rawName.trim();
    if (!name) continue;
    const urlResult = gitStatus("remote", "get-url", "--all", "--", name);
    if (urlResult.status !== 0) return null;
    const urls = urlResult.stdout.trim();
    if (!urls) return null;
    remotes[name] = urls;
  }
  return remotes;
}

function readRefsSnapshot(head) {
  const otherWorktreeBranches = listOtherWorktreeBranches();
  if (!otherWorktreeBranches) return null;
  const remotes = readRemotesSnapshot();
  if (!remotes) return null;
  const otherSet = new Set(otherWorktreeBranches);
  const result = gitStatus(
    "for-each-ref",
    "--format=%(refname)%09%(objectname)%09%(objecttype)%09%(*objectname)%09%(*objecttype)",
    "refs/heads",
    "refs/tags",
    "refs/stash",
    "refs/remotes",
  );
  if (result.status !== 0) return null;
  const localRefs = Object.create(null);
  const knownTips = new Set([head]);
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [refname, oid, objType, peeledOid, peeledType] = line.split("\t");
    if (!refname || !oid) continue;
    const isLocalRef =
      refname.startsWith("refs/heads/") ||
      refname.startsWith("refs/tags/") ||
      refname === "refs/stash";
    if (isLocalRef && !otherSet.has(refname)) {
      localRefs[refname] = oid;
    }
    if (refname !== "refs/stash") {
      if (objType === "commit") {
        knownTips.add(oid);
      } else if (objType === "tag" && peeledType === "commit" && peeledOid) {
        knownTips.add(peeledOid);
      }
    }
  }
  return {
    otherWorktreeBranches,
    localRefs,
    knownTips: [...knownTips].sort(),
    remotes,
  };
}

function isValidStringArray(value) {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

function isValidOidArray(value) {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && HEX_OID_RE.test(entry))
  );
}

function isValidStringMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([key, entry]) =>
      typeof key === "string" &&
      Boolean(key) &&
      typeof entry === "string" &&
      Boolean(entry),
  );
}

function isValidRefMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([refname, oid]) =>
      typeof refname === "string" &&
      Boolean(refname) &&
      typeof oid === "string" &&
      HEX_OID_RE.test(oid),
  );
}

function isAncestor(ancestor, descendant) {
  if (ancestor === descendant) return true;
  return (
    gitStatus("merge-base", "--is-ancestor", ancestor, descendant).status === 0
  );
}

function readTopReflogEntry(refname) {
  if (gitStatus("reflog", "exists", refname).status !== 0) return null;
  const result = gitStatus(
    "log",
    "-z",
    "-g",
    "-n",
    "1",
    "--date=raw",
    "--format=%H%x09%gd%x09%gs",
    refname,
  );
  if (result.status !== 0) return null;
  return parseGitLogReflogEntries(result.stdout)[0] ?? null;
}

function validateHeadReflogMoves(initial, current) {
  if (
    !Number.isSafeInteger(initial.reflogCount) ||
    initial.reflogCount < 1 ||
    !Number.isSafeInteger(current.reflogCount) ||
    current.reflogCount < 1
  )
    return null;
  if (
    typeof initial.reflogTop !== "string" ||
    !initial.reflogTop ||
    typeof current.reflogTop !== "string" ||
    !current.reflogTop
  )
    return null;
  if (
    typeof initial.reflogFormat !== "string" ||
    initial.reflogFormat !== current.reflogFormat
  )
    return null;
  const delta = current.reflogCount - initial.reflogCount;
  if (delta < 0) return null;

  if (current.reflogFormat === "files") {
    if (
      typeof initial.reflogDigest !== "string" ||
      !initial.reflogDigest ||
      typeof current.reflogDigest !== "string" ||
      !current.reflogDigest
    )
      return null;
    const initialTop = parseHeadLogLine(initial.reflogTop);
    const currentTop = parseHeadLogLine(current.reflogTop);
    if (initialTop?.head !== initial.head || currentTop?.head !== current.head)
      return null;
    if (delta === 0) {
      return current.head === initial.head &&
        current.digest === initial.digest &&
        current.reflogTop === initial.reflogTop &&
        current.reflogDigest === initial.reflogDigest
        ? []
        : null;
    }
    const entries = readFilesHeadReflog();
    if (!entries || entries.length !== current.reflogCount) return null;
    if (entries[entries.length - 1].raw !== current.reflogTop) return null;
    if (entries[initial.reflogCount - 1].raw !== initial.reflogTop) return null;
    if (hashReflogPrefix(entries, initial.reflogCount) !== initial.reflogDigest)
      return null;
    const moves = [];
    for (let i = initial.reflogCount; i < entries.length; i += 1) {
      if (entries[i].oldHead !== entries[i - 1].head) return null;
      if (!isReadOnlyReflogAction(entries[i].subject)) return null;
      moves.push(entries[i]);
    }
    return moves;
  }

  if (
    !initial.reflogTop.startsWith(initial.head + "\t") ||
    !current.reflogTop.startsWith(current.head + "\t")
  )
    return null;
  if (delta === 0) {
    return current.head === initial.head &&
      current.digest === initial.digest &&
      current.reflogTop === initial.reflogTop
      ? []
      : null;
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
  if (entries.length !== limit) return null;
  if (entries[0].raw !== current.reflogTop || entries[0].head !== current.head)
    return null;
  if (
    entries[delta].raw !== initial.reflogTop ||
    entries[delta].head !== initial.head
  )
    return null;
  const moves = entries.slice(0, delta);
  return moves.every((entry) => isReadOnlyReflogAction(entry.subject))
    ? moves
    : null;
}

function isAllowedFastForwardBranchMove(
  refname,
  initialSha,
  currentSha,
  current,
  headMoves,
) {
  if (!refname.startsWith("refs/heads/")) return false;
  if (!current.headSymref || refname !== current.headSymref) return false;
  if (typeof initialSha !== "string" || typeof currentSha !== "string")
    return false;
  if (currentSha !== current.head || !headMoves.length) return false;
  const ffMoves = headMoves.filter((entry) =>
    isFastForwardReflogAction(entry.subject),
  );
  if (!ffMoves.length) return false;
  if (current.reflogFormat === "files") {
    let tip = initialSha;
    for (const entry of ffMoves) {
      if (entry.oldHead === tip) tip = entry.head;
    }
    if (tip !== currentSha) return false;
  } else if (!ffMoves.some((entry) => entry.head === currentSha)) {
    return false;
  }
  if (!isAncestor(initialSha, currentSha)) return false;
  const refTop = readTopReflogEntry(refname);
  return Boolean(
    refTop &&
    refTop.head === currentSha &&
    isFastForwardReflogAction(refTop.subject),
  );
}

function validateLocalRefs(initial, current, headMoves) {
  const ignoredBranches = new Set([
    ...initial.otherWorktreeBranches,
    ...current.otherWorktreeBranches,
  ]);
  const allRefs = new Set([
    ...Object.keys(initial.localRefs),
    ...Object.keys(current.localRefs),
  ]);
  for (const refname of allRefs) {
    if (ignoredBranches.has(refname)) continue;
    const initialSha = Object.hasOwn(initial.localRefs, refname)
      ? initial.localRefs[refname]
      : undefined;
    const currentSha = Object.hasOwn(current.localRefs, refname)
      ? current.localRefs[refname]
      : undefined;
    if (initialSha === currentSha) continue;
    if (
      !isAllowedFastForwardBranchMove(
        refname,
        initialSha,
        currentSha,
        current,
        headMoves,
      )
    ) {
      return false;
    }
  }
  return true;
}

function isReachableFromTips(shas, tips) {
  if (!shas.length) return true;
  if (!tips.length) return false;
  const result = spawnSync("git", ["rev-list", "-n", "1", "--stdin"], {
    encoding: "utf8",
    input: [...shas, "--not", ...tips].join("\n") + "\n",
    maxBuffer: 128 * 1024 * 1024,
  });
  return result.status === 0 && result.stdout.trim() === "";
}

function matchConfiguredRemote(refname, sortedInitialRemoteNames) {
  for (const remote of sortedInitialRemoteNames) {
    if (refname.startsWith("refs/remotes/" + remote + "/")) return remote;
  }
  return "";
}

function listRemoteAdvertisedOids(remote, remoteOidsCache) {
  if (remoteOidsCache.has(remote)) return remoteOidsCache.get(remote);
  const result = spawnSync("git", ["ls-remote", "--quiet", "--", remote], {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error || result.status !== 0) {
    remoteOidsCache.set(remote, null);
    return null;
  }
  const oids = new Set();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    const oid = (tab === -1 ? line : line.slice(0, tab)).trim();
    if (HEX_OID_RE.test(oid)) oids.add(oid);
  }
  const entry = { oids, localCommits: null };
  remoteOidsCache.set(remote, entry);
  return entry;
}

function filterLocalCommitOids(oids) {
  if (!oids.length) return [];
  const result = spawnSync(
    "git",
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    {
      encoding: "utf8",
      input: oids.map((oid) => oid + "^{commit}").join("\n") + "\n",
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  if (result.status !== 0) return [];
  const commits = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.endsWith(" commit")) continue;
    const oid = line.slice(0, line.indexOf(" "));
    if (HEX_OID_RE.test(oid)) commits.push(oid);
  }
  return commits;
}

function isReachableFromVerifiedRemote(
  sha,
  initialRemotes,
  currentRemotes,
  sortedInitialRemoteNames,
  remoteOidsCache,
) {
  if (!sortedInitialRemoteNames.length) return false;
  const result = gitStatus(
    "for-each-ref",
    "--contains",
    sha,
    "--format=%(refname)%09%(objectname)%09%(symref)",
    "refs/remotes",
  );
  if (result.status !== 0) return false;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [refname, tipOid, symref] = line.split("\t");
    if (!refname || !tipOid || symref || !refname.startsWith("refs/remotes/"))
      continue;
    const remote = matchConfiguredRemote(refname, sortedInitialRemoteNames);
    if (!remote) continue;
    if (
      !Object.hasOwn(currentRemotes, remote) ||
      currentRemotes[remote] !== initialRemotes[remote]
    )
      continue;
    const top = readTopReflogEntry(refname);
    if (!top || top.head !== tipOid || !isRemoteFetchReflogAction(top.subject))
      continue;
    const remoteEntry = listRemoteAdvertisedOids(remote, remoteOidsCache);
    if (!remoteEntry) continue;
    if (remoteEntry.oids.has(tipOid) || remoteEntry.oids.has(sha)) {
      return true;
    }
    if (remoteEntry.localCommits === null) {
      remoteEntry.localCommits = filterLocalCommitOids([...remoteEntry.oids]);
    }
    if (isReachableFromTips([sha], remoteEntry.localCommits)) {
      return true;
    }
  }
  return false;
}

function areCommitsReachableFromTrustedTips(
  visitedHeads,
  initialKnownTips,
  initialRemotes,
  currentRemotes,
) {
  const initialTipSet = new Set(initialKnownTips);
  const unchecked = [...new Set(visitedHeads)].filter(
    (sha) => !initialTipSet.has(sha),
  );
  if (!unchecked.length) return true;
  if (isReachableFromTips(unchecked, initialKnownTips)) return true;
  const sortedInitialRemoteNames = Object.keys(initialRemotes).sort(
    (a, b) => b.length - a.length,
  );
  const remoteOidsCache = new Map();
  for (const sha of unchecked) {
    if (unchecked.length > 1 && isReachableFromTips([sha], initialKnownTips)) {
      continue;
    }
    if (
      !isReachableFromVerifiedRemote(
        sha,
        initialRemotes,
        currentRemotes,
        sortedInitialRemoteNames,
        remoteOidsCache,
      )
    ) {
      return false;
    }
  }
  return true;
}

function isReadOnlyHeadMove(initial, current) {
  if (!initial || typeof initial !== "object") return false;
  if (initial.dirty !== false || current.dirty !== false) return false;
  if (initial.reflogEnabled !== true || current.reflogEnabled !== true)
    return false;
  if (
    typeof initial.head !== "string" ||
    !HEX_OID_RE.test(initial.head) ||
    typeof current.head !== "string" ||
    !HEX_OID_RE.test(current.head)
  )
    return false;
  if (
    typeof initial.headSymref !== "string" ||
    typeof current.headSymref !== "string" ||
    !isValidStringArray(initial.otherWorktreeBranches) ||
    !isValidStringArray(current.otherWorktreeBranches) ||
    !isValidRefMap(initial.localRefs) ||
    !isValidRefMap(current.localRefs) ||
    !isValidStringMap(initial.remotes) ||
    !isValidStringMap(current.remotes) ||
    !isValidOidArray(initial.knownTips) ||
    !initial.knownTips.length
  )
    return false;
  const headMoves = validateHeadReflogMoves(initial, current);
  if (!headMoves) return false;
  if (!validateLocalRefs(initial, current, headMoves)) return false;
  if (!headMoves.length) return true;
  return areCommitsReachableFromTrustedTips(
    headMoves.map((entry) => entry.head),
    initial.knownTips,
    initial.remotes,
    current.remotes,
  );
}

function snapshot(includeReflog = false) {
  const [rawHead, rawSymref = ""] = git(
    "rev-parse",
    "HEAD",
    "--symbolic-full-name",
    "HEAD",
  )
    .trimEnd()
    .split(/\r?\n/);
  const head = rawHead.trim();
  const symref = rawSymref.trim();
  const headSymref = symref.startsWith("refs/heads/") ? symref : "";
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
    ...(includeReflog && !dirty
      ? {
          headSymref,
          ...reflogSnapshot(head),
          ...(readRefsSnapshot(head) ?? {}),
        }
      : {}),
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
