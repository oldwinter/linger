import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  appendConfinedFile,
  ConfinedFileTooLargeError,
  pinParentDir,
  pinParentDirSync,
  readConfinedRegularFile,
  readConfinedRegularFileSync,
  renameConfinedSiblingFile,
  statConfinedRegularFileSync,
  verifyLinuxFdConfinement,
  verifyLinuxFdConfinementSync,
  verifyParentConfinement,
  verifyParentConfinementSync,
  writeConfinedFileAtomic,
  writeConfinedFileAtomicSync,
} from "./confined-file-io.js";

const fsHooks = vi.hoisted(() => ({
  onBeforeHandleRead: undefined as (() => void) | undefined,
  onHandleCloseBeforeRename: undefined as (() => void) | undefined,
  reset(): void {
    this.onBeforeHandleRead = undefined;
    this.onHandleCloseBeforeRename = undefined;
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: new Proxy(actual.open, {
      async apply(target, thisArg, argArray) {
        const handle = await Reflect.apply(target, thisArg, argArray);
        if (fsHooks.onBeforeHandleRead) {
          const origRead = handle.read.bind(handle);
          handle.read = ((...args: Parameters<typeof handle.read>) => {
            const cb = fsHooks.onBeforeHandleRead;
            fsHooks.onBeforeHandleRead = undefined;
            cb?.();
            return origRead(...args);
          }) as typeof handle.read;
        }
        if (fsHooks.onHandleCloseBeforeRename) {
          const origClose = handle.close.bind(handle);
          handle.close = async () => {
            await origClose();
            const cb = fsHooks.onHandleCloseBeforeRename;
            fsHooks.onHandleCloseBeforeRename = undefined;
            cb?.();
          };
        }
        return handle;
      },
    }),
  };
});

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-confined-io-"));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return fs.readdirSync(fdDir).length;
}

afterEach(async () => {
  fsHooks.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("confined-file-io Linux /proc/self/fd dentry confinement", () => {
  const expectedPath = "/var/lib/linger/state/memory-arbiter-event.json";
  const expectedTmpPath =
    "/var/lib/linger/state/.savings-ledger.json.abc123.tmp";

  it("verifies exact match and (deleted) suffix for async and sync reads while rejecting outside paths and prefix spoofing", async () => {
    const seenPaths: string[] = [];
    const mockReadlink = async (target: string): Promise<string> => {
      seenPaths.push(target);
      return expectedPath;
    };
    const mockReadlinkSync = (target: string): string => {
      seenPaths.push(target);
      return expectedPath;
    };

    // Exact match passes.
    await expect(
      verifyLinuxFdConfinement(42, expectedPath, {
        mode: "read",
        platform: "linux",
        readlink: mockReadlink,
      }),
    ).resolves.toBeUndefined();
    expect(() =>
      verifyLinuxFdConfinementSync(43, expectedPath, {
        mode: "read",
        platform: "linux",
        readlinkSync: mockReadlinkSync,
      }),
    ).not.toThrow();
    expect(seenPaths).toEqual(["/proc/self/fd/42", "/proc/self/fd/43"]);

    // Exact path with " (deleted)" passes in read mode.
    await expect(
      verifyLinuxFdConfinement(42, expectedPath, {
        mode: "read",
        platform: "linux",
        readlink: async () => `${expectedPath} (deleted)`,
      }),
    ).resolves.toBeUndefined();
    expect(() =>
      verifyLinuxFdConfinementSync(42, expectedPath, {
        mode: "read",
        platform: "linux",
        readlinkSync: () => `${expectedPath} (deleted)`,
      }),
    ).not.toThrow();

    // Outside paths, outside deleted paths, and prefix spoofing MUST fail closed.
    const rejectedReadTargets = [
      "/outside/secret.json",
      "/outside/secret.json (deleted)",
      `${expectedPath}2`,
      `${expectedPath}2 (deleted)`,
      `${expectedPath}/nested`,
      `${expectedPath} (deleted) `,
      "",
    ];
    for (const badTarget of rejectedReadTargets) {
      await expect(
        verifyLinuxFdConfinement(42, expectedPath, {
          mode: "read",
          platform: "linux",
          readlink: async () => badTarget,
        }),
      ).rejects.toThrow(/escaped confined path/i);
      expect(() =>
        verifyLinuxFdConfinementSync(42, expectedPath, {
          mode: "read",
          platform: "linux",
          readlinkSync: () => badTarget,
        }),
      ).toThrow(/escaped confined path/i);
    }

    // readlink errors fail closed on Linux.
    await expect(
      verifyLinuxFdConfinement(42, expectedPath, {
        mode: "read",
        platform: "linux",
        readlink: async () => {
          throw new Error("EACCES");
        },
      }),
    ).rejects.toThrow(/confinement check failed/i);

    // Non-Linux platforms are a no-op.
    let calledOnDarwin = false;
    await verifyLinuxFdConfinement(42, expectedPath, {
      mode: "read",
      platform: "darwin",
      readlink: async () => {
        calledOnDarwin = true;
        return "/outside/nope";
      },
    });
    expect(calledOnDarwin).toBe(false);
  });

  it("requires strict exact match (no (deleted) suffix) for exclusive temp writes", async () => {
    await expect(
      verifyLinuxFdConfinement(19, expectedTmpPath, {
        mode: "exclusive_write",
        platform: "linux",
        readlink: async () => expectedTmpPath,
      }),
    ).resolves.toBeUndefined();

    for (const badTarget of [
      `${expectedTmpPath} (deleted)`,
      "/outside/.savings-ledger.json.abc123.tmp",
      `${expectedTmpPath}2`,
    ]) {
      await expect(
        verifyLinuxFdConfinement(19, expectedTmpPath, {
          mode: "exclusive_write",
          platform: "linux",
          readlink: async () => badTarget,
        }),
      ).rejects.toThrow(/escaped confined path/i);
      expect(() =>
        verifyLinuxFdConfinementSync(19, expectedTmpPath, {
          mode: "exclusive_write",
          platform: "linux",
          readlinkSync: () => badTarget,
        }),
      ).toThrow(/escaped confined path/i);
    }
  });
});

describe.skipIf(process.platform === "win32")(
  "confined-file-io POSIX end-to-end invariants",
  () => {
    it("enforces bounded reads on TOCTOU size growth past maxBytes without leaking FDs", async () => {
      const dir = await makeTempDir();
      const targetPath = path.join(dir, "growing.json");
      await writeFile(targetPath, '{"ok":true}', "utf8");

      // Grow the file ONLY right before handle.read() runs so preStat, fdStat,
      // and postStat all observe 11 bytes (<= 32), proving the bounded read
      // loop itself enforces the maxBytes cap.
      let grewBeforeRead = false;
      fsHooks.onBeforeHandleRead = () => {
        grewBeforeRead = true;
        fs.appendFileSync(targetPath, " ".repeat(120), "utf8");
      };

      const fdsBefore = countOpenFds();
      await expect(
        readConfinedRegularFile(targetPath, { maxBytes: 32, label: "Test" }),
      ).rejects.toBeInstanceOf(ConfinedFileTooLargeError);
      expect(grewBeforeRead).toBe(true);
      expect(countOpenFds() - fdsBefore).toBe(0);
    });

    it("gates writeConfinedFileAtomic rename and error-cleanup unlink on pinned parent confinement", async () => {
      const baseDir = await makeTempDir();
      const stateDir = path.join(baseDir, "state");
      const movedStateDir = path.join(baseDir, "state.saved");
      const outsideDir = path.join(baseDir, "outside");
      await mkdir(stateDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const targetPath = path.join(stateDir, "ledger.json");
      const victimPath = path.join(outsideDir, "ledger.json");
      await writeFile(victimPath, "outside-victim-intact", "utf8");

      // Swap stateDir -> symlink(outsideDir) right after temp handle closes,
      // immediately before pre-rename confinement verification.
      fsHooks.onHandleCloseBeforeRename = () => {
        fs.renameSync(stateDir, movedStateDir);
        fs.symlinkSync(outsideDir, stateDir);
      };

      await expect(
        writeConfinedFileAtomic(targetPath, '{"updated":true}\n', {
          maxBytes: 1024,
          label: "Test ledger",
        }),
      ).rejects.toThrow(/symlink|parent|confined/i);

      // Outside victim file MUST remain completely untouched and no extra file created in outsideDir.
      expect(await readFile(victimPath, "utf8")).toBe("outside-victim-intact");
      expect(await readdir(outsideDir)).toEqual(["ledger.json"]);

      // Restore stateDir and verify atomic write + confined read + sibling quarantine work cleanly.
      await unlink(stateDir);
      await rename(movedStateDir, stateDir);
      await writeConfinedFileAtomic(targetPath, '{"clean":true}\n', {
        maxBytes: 1024,
        label: "Test ledger",
      });
      const readBack = await readConfinedRegularFile(targetPath, {
        maxBytes: 1024,
        label: "Test ledger",
      });
      expect(readBack.content).toBe('{"clean":true}\n');

      const syncReadBack = readConfinedRegularFileSync(targetPath, {
        maxBytes: 1024,
        label: "Test ledger",
      });
      expect(syncReadBack.content).toBe('{"clean":true}\n');

      expect(
        await renameConfinedSiblingFile(targetPath, "ledger.bak", "Test"),
      ).toBe(true);
      expect(fs.existsSync(path.join(stateDir, "ledger.bak"))).toBe(true);
    });

    it("pins parent dirs, enforces injected Linux fd check end-to-end, and leaks 0 FDs across repeated error and success cycles", async () => {
      const dir = await makeTempDir();
      const canonicalDir = await realpath(dir);
      const benignPath = path.join(dir, "benign.json");
      const hardlinkPath = path.join(dir, "hardlinked.json");
      const symlinkPath = path.join(dir, "symlink.json");
      const fifoPath = path.join(dir, "trap.fifo");

      await writeFile(benignPath, '{"ok":1}', "utf8");
      await link(benignPath, hardlinkPath);
      await symlink(benignPath, symlinkPath);
      execFileSync("mkfifo", [fifoPath], { windowsHide: true });

      const pinnedAsync = await pinParentDir(dir, "Test");
      const pinnedSync = pinParentDirSync(dir, "Test");
      expect(pinnedAsync.canonicalPath).toBe(canonicalDir);
      expect(pinnedSync.ino).toBe(pinnedAsync.ino);
      await verifyParentConfinement(dir, pinnedAsync, "Test");
      verifyParentConfinementSync(dir, pinnedSync, "Test");

      // Single-link benign file for Linux fd check and FD leak sweep.
      const singlePath = path.join(dir, "single.json");
      await writeFile(singlePath, '{"single":true}', "utf8");
      const canonicalSingle = path.join(canonicalDir, "single.json");

      // Warm up once before measuring baseline open FD count.
      await readConfinedRegularFile(singlePath, {
        maxBytes: 1024,
        linuxFdCheck: {
          platform: "linux",
          readlink: async () => canonicalSingle,
        },
      });
      readConfinedRegularFileSync(singlePath, {
        maxBytes: 1024,
        linuxFdCheck: {
          platform: "linux",
          readlinkSync: () => canonicalSingle,
        },
      });

      const fdsBefore = countOpenFds();
      for (let i = 0; i < 25; i += 1) {
        const asyncRes = await readConfinedRegularFile(singlePath, {
          maxBytes: 1024,
          linuxFdCheck: {
            platform: "linux",
            readlink: async () => canonicalSingle,
          },
        });
        expect(asyncRes.content).toBe('{"single":true}');

        const syncRes = readConfinedRegularFileSync(singlePath, {
          maxBytes: 1024,
          linuxFdCheck: {
            platform: "linux",
            readlinkSync: () => canonicalSingle,
          },
        });
        expect(syncRes.content).toBe('{"single":true}');

        await expect(
          readConfinedRegularFile(singlePath, {
            maxBytes: 1024,
            linuxFdCheck: {
              platform: "linux",
              readlink: async () => "/outside/escaped.json",
            },
          }),
        ).rejects.toThrow(/escaped confined path/i);

        expect(() =>
          readConfinedRegularFileSync(singlePath, {
            maxBytes: 1024,
            linuxFdCheck: {
              platform: "linux",
              readlinkSync: () => "/outside/escaped.json",
            },
          }),
        ).toThrow(/escaped confined path/i);

        await expect(
          readConfinedRegularFile(hardlinkPath, { maxBytes: 1024 }),
        ).rejects.toThrow(/hard-?link/i);
        await expect(
          readConfinedRegularFile(symlinkPath, { maxBytes: 1024 }),
        ).rejects.toThrow(/symlink/i);
        await expect(
          readConfinedRegularFile(fifoPath, { maxBytes: 1024 }),
        ).rejects.toThrow(/regular file/i);
        expect(() =>
          readConfinedRegularFileSync(fifoPath, { maxBytes: 1024 }),
        ).toThrow(/regular file/i);
      }
      expect(countOpenFds() - fdsBefore).toBe(0);
    });

    it("enforces confinedRoot containment for sync/async reads and stats without touching outside paths", async () => {
      const baseDir = await makeTempDir();
      const stateDir = path.join(baseDir, "state");
      const nestedDir = path.join(stateDir, "sub");
      const siblingPrefixDir = path.join(baseDir, "state-evil");
      const outsideDir = path.join(baseDir, "outside");
      await mkdir(nestedDir, { recursive: true });
      await mkdir(siblingPrefixDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const sameDirKey = path.join(stateDir, "omlx.key");
      const nestedKey = path.join(nestedDir, "nested.key");
      const siblingKey = path.join(siblingPrefixDir, "secret.key");
      const outsideKey = path.join(outsideDir, "git-credentials");
      await writeFile(sameDirKey, "same-dir-key\n", { mode: 0o600 });
      await writeFile(nestedKey, "nested-dir-key\n", { mode: 0o600 });
      await writeFile(siblingKey, "sibling-secret\n", { mode: 0o600 });
      await writeFile(outsideKey, "outside-secret\n", { mode: 0o600 });

      const symlinkSub = path.join(stateDir, "linked-sub");
      await symlink(outsideDir, symlinkSub);

      const pinnedRoot = pinParentDirSync(stateDir, "State");

      // Benign: direct child and non-symlink nested child both succeed.
      expect(
        readConfinedRegularFileSync(sameDirKey, {
          maxBytes: 1024,
          confinedRoot: pinnedRoot,
        }).content,
      ).toBe("same-dir-key\n");
      expect(
        (
          await readConfinedRegularFile(nestedKey, {
            maxBytes: 1024,
            confinedRoot: pinnedRoot,
          })
        ).content,
      ).toBe("nested-dir-key\n");
      expect(
        statConfinedRegularFileSync(sameDirKey, {
          maxBytes: 1024,
          confinedRoot: pinnedRoot,
        }).stat.isFile(),
      ).toBe(true);

      // Negative: outside absolute, sibling prefix spoof, .. traversal, relative, symlink subdir.
      const rejectedPaths = [
        outsideKey,
        siblingKey,
        path.join(stateDir, "..", "outside", "git-credentials"),
        "omlx.key",
        "../outside/git-credentials",
        path.join(symlinkSub, "git-credentials"),
      ];
      for (const badPath of rejectedPaths) {
        expect(() =>
          readConfinedRegularFileSync(badPath, {
            maxBytes: 1024,
            confinedRoot: pinnedRoot,
          }),
        ).toThrow(/confined|symlink/i);
        expect(() =>
          statConfinedRegularFileSync(badPath, {
            maxBytes: 1024,
            confinedRoot: pinnedRoot,
          }),
        ).toThrow(/confined|symlink/i);
        await expect(
          readConfinedRegularFile(badPath, {
            maxBytes: 1024,
            confinedRoot: pinnedRoot,
          }),
        ).rejects.toThrow(/confined|symlink/i);
      }
    });

    it("protects writeConfinedFileAtomicSync and appendConfinedFile against hardlinks, symlinks, FIFOs, and fd escapes with 0 FD leaks", async () => {
      const baseDir = await makeTempDir();
      const workDir = path.join(baseDir, "work");
      const outsideDir = path.join(baseDir, "outside");
      await mkdir(workDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const victimSync = path.join(outsideDir, "victim-sync.conf");
      const victimAppend = path.join(outsideDir, "victim-append.log");
      await writeFile(victimSync, "SYNC_VICTIM_INTACT\n", "utf8");
      await writeFile(victimAppend, "APPEND_VICTIM_INTACT\n", "utf8");

      const hardSync = path.join(workDir, "hard-sync.json");
      const symSync = path.join(workDir, "sym-sync.json");
      const fifoSync = path.join(workDir, "fifo-sync.json");
      await link(victimSync, hardSync);
      await symlink(victimSync, symSync);
      execFileSync("mkfifo", [fifoSync], { windowsHide: true });

      const hardAppend = path.join(workDir, "hard-append.jsonl");
      const symAppend = path.join(workDir, "sym-append.jsonl");
      const fifoAppend = path.join(workDir, "fifo-append.jsonl");
      await link(victimAppend, hardAppend);
      await symlink(victimAppend, symAppend);
      execFileSync("mkfifo", [fifoAppend], { windowsHide: true });

      const fdsBefore = countOpenFds();

      // Sync atomic write rejects hardlink/symlink/FIFO without modifying victims or blocking.
      expect(() =>
        writeConfinedFileAtomicSync(hardSync, "OVERWRITE", { label: "Sync" }),
      ).toThrow(/hard-?link/i);
      expect(() =>
        writeConfinedFileAtomicSync(symSync, "OVERWRITE", { label: "Sync" }),
      ).toThrow(/symlink/i);
      const fifoSyncStart = performance.now();
      expect(() =>
        writeConfinedFileAtomicSync(fifoSync, "OVERWRITE", { label: "Sync" }),
      ).toThrow(/regular file/i);
      expect(performance.now() - fifoSyncStart).toBeLessThan(50);
      expect(await readFile(victimSync, "utf8")).toBe("SYNC_VICTIM_INTACT\n");

      // Benign sync atomic write creates 0o600 file and replaces cleanly.
      const cleanSync = path.join(workDir, "clean-sync.json");
      writeConfinedFileAtomicSync(cleanSync, '{"v":1}\n', {
        label: "Sync",
        fileMode: 0o600,
      });
      writeConfinedFileAtomicSync(cleanSync, '{"v":2}\n', {
        label: "Sync",
        fileMode: 0o600,
      });
      expect(await readFile(cleanSync, "utf8")).toBe('{"v":2}\n');
      expect(fs.lstatSync(cleanSync).mode & 0o777).toBe(0o600);

      // Async confined append rejects hardlink/symlink/FIFO/Linux fd escape without writing bytes.
      await expect(
        appendConfinedFile(hardAppend, "LEAK\n", { label: "Append" }),
      ).rejects.toThrow(/hard-?link/i);
      await expect(
        appendConfinedFile(symAppend, "LEAK\n", { label: "Append" }),
      ).rejects.toThrow(/symlink/i);
      const fifoAppendStart = performance.now();
      await expect(
        appendConfinedFile(fifoAppend, "LEAK\n", { label: "Append" }),
      ).rejects.toThrow(/regular file/i);
      expect(performance.now() - fifoAppendStart).toBeLessThan(50);

      // Even with a live non-blocking reader attached to the FIFO, append rejects with 0 bytes written.
      const readerFd = fs.openSync(
        fifoAppend,
        fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
      );
      try {
        await expect(
          appendConfinedFile(fifoAppend, "LIVE_READER_SECRET_LEAK\n", {
            label: "Append",
          }),
        ).rejects.toThrow(/regular file/i);
        const probeBuf = Buffer.alloc(64);
        let leakedBytes = 0;
        try {
          leakedBytes = fs.readSync(
            readerFd,
            probeBuf,
            0,
            probeBuf.length,
            null,
          );
        } catch {
          leakedBytes = 0;
        }
        expect(leakedBytes).toBe(0);
      } finally {
        fs.closeSync(readerFd);
      }
      expect(await readFile(victimAppend, "utf8")).toBe(
        "APPEND_VICTIM_INTACT\n",
      );

      // Linux /proc/self/fd escape check aborts append BEFORE writing any bytes.
      const cleanAppend = path.join(workDir, "clean-append.jsonl");
      await writeFile(cleanAppend, "line-0\n", { mode: 0o600 });
      await expect(
        appendConfinedFile(cleanAppend, "SHOULD_NOT_APPEND\n", {
          label: "Append",
          linuxFdCheck: {
            platform: "linux",
            readlink: async () => "/outside/escaped.jsonl",
          },
        }),
      ).rejects.toThrow(/escaped confined path/i);
      expect(await readFile(cleanAppend, "utf8")).toBe("line-0\n");

      // Benign multi-append preserves order without overwriting byte 0.
      await appendConfinedFile(cleanAppend, "line-1\n", { label: "Append" });
      await appendConfinedFile(cleanAppend, "line-2\n", { label: "Append" });
      expect(await readFile(cleanAppend, "utf8")).toBe(
        "line-0\nline-1\nline-2\n",
      );
      expect(fs.lstatSync(cleanAppend).mode & 0o777).toBe(0o600);

      expect(countOpenFds() - fdsBefore).toBe(0);
    });
  },
);
