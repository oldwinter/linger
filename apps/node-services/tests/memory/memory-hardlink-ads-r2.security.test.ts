import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMemoryUpdate } from "../../src/memory/apply.js";
import { UnsafeDirectoryError } from "../../src/memory/filesystem-lock.js";
import {
  ensureDir,
  pathExists,
  readSafeTextFile,
  removeSafeRegularFile,
  safeRegularFileExists,
  writeAtomicTextFile,
} from "../../src/memory/fs-utils.js";
import {
  OMLXDescriptorWatcher,
  readOMLXRuntimeDescriptor,
} from "../../src/memory/local-retrieval-client.js";
import { agentWorkspaceRoot, memoryFilePath } from "../../src/memory/paths.js";
import { stagePocketNote } from "../../src/memory/pocket-note-source.js";
import {
  ensureSafeDirectory,
  listRawSources,
  readRawSource,
  readWorkspaceText,
  storeSessionSource,
} from "../../src/memory/search/source-store.js";
import {
  loadWeeklyMemoryFiles,
  stageSessionRawForWiki,
} from "../../src/memory/sync-runners.js";
import {
  filesystemMemoryTaskState,
  wikiPendingPath,
} from "../../src/memory/task-state.js";
import type { SessionlyCollection } from "../../src/memory/types.js";
import { trySymlinkFile } from "./symlink-directory.js";

const SECRET_MD = `---
type: User Profile
status: stable
memory_subject_key: agentA
---

# Outside Secret

TOKEN=outside-r2-secret-9999
`;

const VALID_PROFILE = `---
type: User Profile
status: stable
memory_subject_key: agentA
---

# Profile

Safe updated profile.
`;

const DATE = "2026-12-28";

async function listTmpEntries(dir: string): Promise<string[]> {
  return (await fs.readdir(dir).catch(() => [])).filter((name) =>
    name.endsWith(".tmp"),
  );
}

function makeSessionCollection(
  memoryRoot: string,
  roomId = "room_r2",
): SessionlyCollection {
  return {
    schemaVersion: 1,
    date: DATE,
    timeZone: "Asia/Shanghai",
    generatedAt: "2026-12-28T00:00:00Z",
    source: {
      teamhubDatabaseUrlSet: false,
      memoryRoot,
    },
    subjects: [
      {
        tenantId: "tenant_1",
        agentActorId: "actor_agent",
        agentManagementId: "agentA",
        agentDisplayName: "Agent A",
        representedHumanActorId: "actor_human",
        representedHumanDisplayName: "Alice",
        representedHumanAccountId: null,
        memorySubjectKey: "agentA",
      },
    ],
    rooms: [
      {
        tenantId: "tenant_1",
        roomId,
        roomName: "Security Room",
        agentActorId: "actor_agent",
        agentManagementId: "agentA",
        representedHumanActorId: "actor_human",
        memorySubjectKey: "agentA",
        relation: {
          agentIsMember: true,
          representedHumanIsMember: true,
          agentIsCreator: false,
          representedHumanIsCreator: false,
          includedBecause: ["agent_member"],
        },
        messages: [
          {
            id: "msg_1",
            roomId,
            authorActorId: "actor_human",
            authorDisplayName: "Alice",
            authorKind: "human",
            messageKind: "text",
            createdAt: "2026-12-28T09:00:00+08:00",
            body: "Verified R2 security check.",
            attachments: [],
          },
        ],
      },
    ],
    sourceCursor: {
      after: {
        messageId: "msg_1",
        createdAt: "2026-12-28T09:00:00+08:00",
      },
    },
  };
}

describe("Memory R2 hardening regression suite (#2982)", () => {
  let memoryRoot: string;
  let outsideDir: string;

  beforeEach(async () => {
    memoryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "memory-r2-root-"));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-r2-outside-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(memoryRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  describe("[P1-1] Same-handle bigint nlink === 1n verification across read callers", () => {
    it("rejects hardlinked and post-open nlink > 1n targets in apply.ts while preserving valid apply flows", async () => {
      const outsideSecret = path.join(outsideDir, "outside-profile.md");
      await fs.writeFile(outsideSecret, SECRET_MD, "utf8");

      const profilePath = memoryFilePath(memoryRoot, "agentA", "me/profile.md");
      await fs.mkdir(path.dirname(profilePath), { recursive: true });
      await fs.link(outsideSecret, profilePath);

      // 1. Hardlinked write target fails closed during snapshot/write without modifying outside target.
      await expect(
        applyMemoryUpdate(memoryRoot, {
          schema_version: 1,
          date: DATE,
          files: [{ path: "agentA/me/profile.md", content: VALID_PROFILE }],
          memory_log_entries: [],
        }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);

      // 2. Hardlinked delete target fails closed without unlinking or modifying outside target.
      await expect(
        applyMemoryUpdate(memoryRoot, {
          schema_version: 1,
          date: DATE,
          files: [],
          deleted_paths: ["agentA/me/profile.md"],
          memory_log_entries: [],
        }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);

      // 3. ADS output path fails closed before touching disk.
      await expect(
        applyMemoryUpdate(memoryRoot, {
          schema_version: 1,
          date: DATE,
          files: [
            { path: "agentA/me/profile.md:hidden", content: VALID_PROFILE },
          ],
          memory_log_entries: [],
        }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);

      expect(await fs.readFile(outsideSecret, "utf8")).toBe(SECRET_MD);
      expect((await fs.lstat(profilePath)).isFile()).toBe(true);

      // Replace hardlink with a legitimate single-link file.
      await fs.unlink(profilePath);
      await applyMemoryUpdate(memoryRoot, {
        schema_version: 1,
        date: DATE,
        files: [{ path: "agentA/me/profile.md", content: VALID_PROFILE }],
        memory_log_entries: [],
      });
      expect(
        await readSafeTextFile(profilePath, { rootDir: memoryRoot }),
      ).toContain("Safe updated profile.");

      // 4. Post-open TOCTOU nlink === 2n on apply.ts snapshot read fails closed and closes handle.
      const realOpen = fs.open.bind(fs);
      const closeSpy = vi.fn();
      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "profile.md"
          ) {
            const realStat = handle.stat.bind(handle);
            const realClose = handle.close.bind(handle);
            handle.close = async () => {
              closeSpy();
              return realClose();
            };
            handle.stat = (async (opts?: { bigint?: boolean }) => {
              const st = await realStat(opts as never);
              if (typeof st.nlink === "bigint") {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(st)),
                  st,
                  { nlink: 2n },
                );
              }
              return st;
            }) as typeof handle.stat;
          }
          return handle;
        });
      try {
        await expect(
          applyMemoryUpdate(memoryRoot, {
            schema_version: 1,
            date: DATE,
            files: [],
            deleted_paths: ["agentA/me/profile.md"],
            memory_log_entries: [],
          }),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(closeSpy).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
      }
      // File must still exist because snapshot read failed closed before delete.
      expect(
        await safeRegularFileExists(profilePath, { rootDir: memoryRoot }),
      ).toBe(true);

      // 5. Positive delete of single-link file succeeds cleanly.
      await applyMemoryUpdate(memoryRoot, {
        schema_version: 1,
        date: DATE,
        files: [],
        deleted_paths: ["agentA/me/profile.md"],
        memory_log_entries: [],
      });
      expect(
        await safeRegularFileExists(profilePath, { rootDir: memoryRoot }),
      ).toBe(false);
    });

    it("rejects hardlinked and post-open nlink > 1n files in source-store.ts and closes handles", async () => {
      const workspace = agentWorkspaceRoot(memoryRoot, "agentA");
      const collection = makeSessionCollection(memoryRoot);
      const anchorRelative = `memory-state/evidence/${DATE}/sessions/room_r2.md`;
      const anchorPath = path.join(workspace, anchorRelative);
      await fs.mkdir(path.dirname(anchorPath), { recursive: true });
      await fs.writeFile(anchorPath, "# Anchor\n\nVerified content.\n", "utf8");
      await storeSessionSource(memoryRoot, collection);

      const identity = {
        agent_id: "agentA",
        tenant_id: "tenant_1",
        user_artifact_owner_actor_id: "actor_human",
      };
      const sources = await listRawSources(workspace, identity);
      expect(sources).toHaveLength(1);
      expect(await readRawSource(workspace, sources[0]!)).toContain(
        "Verified R2 security check.",
      );

      // 1. Post-open TOCTOU fstat reporting nlink === 2n in readSafeWorkspaceFile returns undefined and closes handle.
      const realOpen = fs.open.bind(fs);
      const closeSpy = vi.fn();
      const openSpy = vi
        .spyOn(fs, "open")
        .mockImplementation(async (candidate, flags, mode) => {
          const handle = await realOpen(candidate, flags, mode);
          if (
            typeof candidate === "string" &&
            path.basename(candidate) === "room_r2.md"
          ) {
            const realStat = handle.stat.bind(handle);
            const realClose = handle.close.bind(handle);
            handle.close = async () => {
              closeSpy();
              return realClose();
            };
            handle.stat = (async (opts?: { bigint?: boolean }) => {
              const st = await realStat(opts as never);
              if (typeof st.nlink === "bigint") {
                return Object.assign(
                  Object.create(Object.getPrototypeOf(st)),
                  st,
                  { nlink: 2n },
                );
              }
              return st;
            }) as typeof handle.stat;
          }
          return handle;
        });
      try {
        expect(
          await readWorkspaceText(workspace, anchorRelative),
        ).toBeUndefined();
        expect(closeSpy).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
      }

      // 2. Hardlinked anchor file fails closed in readWorkspaceText and readRawSource.
      const outsideSecret = path.join(outsideDir, "anchor-secret.md");
      await fs.writeFile(outsideSecret, "SECRET_RAW_ANCHOR\n", "utf8");
      await fs.unlink(anchorPath);
      await fs.link(outsideSecret, anchorPath);
      expect(
        await readWorkspaceText(workspace, anchorRelative),
      ).toBeUndefined();
      expect(await readRawSource(workspace, sources[0]!)).toBeUndefined();

      // 3. ADS paths rejected in readWorkspaceText and ensureSafeDirectory.
      expect(
        await readWorkspaceText(workspace, `${anchorRelative}:hidden`),
      ).toBeUndefined();
      await expect(
        ensureSafeDirectory(workspace, "memory-state/raw/2026:ads"),
      ).rejects.toThrow("Invalid source directory");
      await expect(
        ensureSafeDirectory(
          path.join(memoryRoot, "ws:ads"),
          "memory-state/raw",
        ),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    });

    it("rejects hardlinked descriptors/key files and ADS paths in local-retrieval-client.ts", async () => {
      const outsideKey = path.join(outsideDir, "outside.key");
      await fs.writeFile(outsideKey, "secret-key-value\n", "utf8");
      const hardKey = path.join(memoryRoot, "omlx.key");
      await fs.link(outsideKey, hardKey);

      const descriptorPath = path.join(memoryRoot, "omlx-runtime.json");
      const normalKey = path.join(memoryRoot, "normal.key");
      await fs.writeFile(normalKey, "valid-local-key\n", "utf8");
      await fs.writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          base_url: "http://127.0.0.1:8000",
          api_key_file: normalKey,
        }),
        "utf8",
      );

      // Positive: single-link descriptor and single-link key file load cleanly.
      const valid = readOMLXRuntimeDescriptor(descriptorPath);
      expect(valid).toMatchObject({
        version: 1,
        baseUrl: "http://127.0.0.1:8000",
        apiKey: "valid-local-key",
      });

      // Negative: hardlinked key file is not read.
      await fs.writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          base_url: "http://127.0.0.1:8000",
          api_key_file: hardKey,
        }),
        "utf8",
      );
      expect(readOMLXRuntimeDescriptor(descriptorPath)?.apiKey).toBeUndefined();

      // Negative: hardlinked descriptor file is rejected by both reader and watcher.
      const outsideDescriptor = path.join(outsideDir, "outside-runtime.json");
      await fs.writeFile(
        outsideDescriptor,
        JSON.stringify({ version: 1, base_url: "http://127.0.0.1:8000" }),
        "utf8",
      );
      const hardDescriptor = path.join(memoryRoot, "hard-runtime.json");
      await fs.link(outsideDescriptor, hardDescriptor);
      expect(readOMLXRuntimeDescriptor(hardDescriptor)).toBeUndefined();
      const watcher = new OMLXDescriptorWatcher({
        descriptorPath: hardDescriptor,
        refreshIntervalMs: 0,
      });
      expect(watcher.refresh(true).descriptor).toBeUndefined();

      // Negative: ADS path is rejected.
      expect(
        readOMLXRuntimeDescriptor("C:\\tmp\\omlx-runtime.json:hidden"),
      ).toBeUndefined();
    });

    it("rejects hardlinked daily files in sync-runners.ts loadWeeklyMemoryFiles", async () => {
      const outsideSecret = path.join(outsideDir, "daily-secret.md");
      await fs.writeFile(outsideSecret, "# Secret Daily\n", "utf8");
      const dailyPath = memoryFilePath(
        memoryRoot,
        "agentA",
        "timeline",
        "daily",
        `${DATE}.md`,
      );
      await fs.mkdir(path.dirname(dailyPath), { recursive: true });
      await fs.link(outsideSecret, dailyPath);

      await expect(
        loadWeeklyMemoryFiles(memoryRoot, "agentA", DATE),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
    });
  });

  describe("[P1-2] Checked single-link/non-ADS write, delete, mkdir, and access helpers", () => {
    it("blocks hardlinked, symlinked, and ADS targets in sync-runners.ts stageSessionRawForWiki", async () => {
      const outsideSecret = path.join(outsideDir, "session-secret.md");
      await fs.writeFile(outsideSecret, "OUTSIDE_SESSION_SECRET\n", "utf8");

      const collection = makeSessionCollection(memoryRoot, "room_stage");
      const targetPath = memoryFilePath(
        memoryRoot,
        "agentA",
        "evidence",
        DATE,
        "sessions",
        "room_stage.md",
      );
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.link(outsideSecret, targetPath);

      const cliOptions = {
        date: DATE,
        memoryRoot,
        concurrency: 1,
      };
      await expect(
        stageSessionRawForWiki(cliOptions, collection),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(await fs.readFile(outsideSecret, "utf8")).toBe(
        "OUTSIDE_SESSION_SECRET\n",
      );
      expect(await listTmpEntries(path.dirname(targetPath))).toEqual([]);

      // Symlinked target also fails closed.
      await fs.unlink(targetPath);
      if (await trySymlinkFile(outsideSecret, targetPath)) {
        await expect(
          stageSessionRawForWiki(cliOptions, collection),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect(await fs.readFile(outsideSecret, "utf8")).toBe(
          "OUTSIDE_SESSION_SECRET\n",
        );
        await fs.unlink(targetPath);
      }

      // ADS memoryRoot fails closed before creating directories or files.
      const adsRoot = path.join(memoryRoot, "root:ads");
      const mkdirSpy = vi.spyOn(fs, "mkdir");
      await expect(
        stageSessionRawForWiki(
          { ...cliOptions, memoryRoot: adsRoot },
          makeSessionCollection(adsRoot, "room_stage"),
        ),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(mkdirSpy).not.toHaveBeenCalled();
      mkdirSpy.mockRestore();

      // Positive: single-link stage succeeds cleanly.
      const staged = await stageSessionRawForWiki(cliOptions, collection);
      expect(staged.content).toContain("Verified R2 security check.");
      expect(
        await readSafeTextFile(targetPath, { rootDir: memoryRoot }),
      ).toContain("Verified R2 security check.");
    });

    it("blocks hardlinked, symlinked, and ADS writes and unlinks in pocket-note-source.ts", async () => {
      const subject = {
        agentManagementId: "agentA",
        memorySubjectKey: "agentA",
        representedHumanActorId: "actor_human",
        tenantId: "tenant_1",
      };
      const outsideSecret = path.join(outsideDir, "pocket-secret.md");
      await fs.writeFile(outsideSecret, "OUTSIDE_POCKET_SECRET\n", "utf8");

      const targetPath = memoryFilePath(
        memoryRoot,
        "agentA",
        "evidence",
        DATE,
        "sessions",
        "pocket-note.md",
      );
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.link(outsideSecret, targetPath);

      // 1. Hardlinked write target rejected, outside secret untouched.
      await expect(
        stagePocketNote(memoryRoot, subject, DATE, async () => "new note"),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(await fs.readFile(outsideSecret, "utf8")).toBe(
        "OUTSIDE_POCKET_SECRET\n",
      );

      // 2. Hardlinked withdraw/unlink target rejected, hardlink NOT unlinked.
      await expect(
        stagePocketNote(memoryRoot, subject, DATE, async () => undefined),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect((await fs.lstat(targetPath)).isFile()).toBe(true);
      expect(await fs.readFile(outsideSecret, "utf8")).toBe(
        "OUTSIDE_POCKET_SECRET\n",
      );

      // 3. Symlinked target rejected on both write and withdraw.
      await fs.unlink(targetPath);
      if (await trySymlinkFile(outsideSecret, targetPath)) {
        await expect(
          stagePocketNote(memoryRoot, subject, DATE, async () => "overwrite"),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        await expect(
          stagePocketNote(memoryRoot, subject, DATE, async () => undefined),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect((await fs.lstat(targetPath)).isSymbolicLink()).toBe(true);
        expect(await fs.readFile(outsideSecret, "utf8")).toBe(
          "OUTSIDE_POCKET_SECRET\n",
        );
        await fs.unlink(targetPath);
      }

      // 4. ADS memoryRoot rejected before filesystem calls.
      const mkdirSpy = vi.spyOn(fs, "mkdir");
      await expect(
        stagePocketNote(
          path.join(memoryRoot, "ads:root"),
          subject,
          DATE,
          async () => "note",
        ),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(mkdirSpy).not.toHaveBeenCalled();
      mkdirSpy.mockRestore();

      // 5. Positive stage + withdraw cycle succeeds cleanly.
      await expect(
        stagePocketNote(memoryRoot, subject, DATE, async () => "fresh note"),
      ).resolves.toBe(true);
      expect(
        await readSafeTextFile(targetPath, { rootDir: memoryRoot }),
      ).toContain("fresh note");
      await expect(
        stagePocketNote(memoryRoot, subject, DATE, async () => undefined),
      ).resolves.toBe(false);
      expect(
        await safeRegularFileExists(targetPath, { rootDir: memoryRoot }),
      ).toBe(false);
    });

    it("blocks hardlinked, symlinked, and ADS pending files in task-state.ts", async () => {
      const outsideSecret = path.join(outsideDir, "pending-secret.json");
      await fs.writeFile(outsideSecret, '{"secret":true}\n', "utf8");

      // 1. Date-level hardlinked pending file rejected by hasWikiPending and clearWikiPending.
      const datePending = wikiPendingPath(memoryRoot, DATE);
      await fs.mkdir(path.dirname(datePending), { recursive: true });
      await fs.link(outsideSecret, datePending);
      await expect(
        filesystemMemoryTaskState.hasWikiPending(memoryRoot, DATE),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        filesystemMemoryTaskState.clearWikiPending(memoryRoot, DATE),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect((await fs.lstat(datePending)).isFile()).toBe(true);
      await fs.unlink(datePending);

      // 2. Subject-level hardlinked pending file rejected when clearing date-wide or checking.
      const subjectPending = wikiPendingPath(memoryRoot, DATE, "agentA");
      await fs.mkdir(path.dirname(subjectPending), { recursive: true });
      await fs.link(outsideSecret, subjectPending);
      await expect(
        filesystemMemoryTaskState.hasWikiPending(memoryRoot, DATE),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        filesystemMemoryTaskState.clearWikiPending(memoryRoot, DATE),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect((await fs.lstat(subjectPending)).isFile()).toBe(true);
      await fs.unlink(subjectPending);

      // 3. Symlinked pending file rejected without unlinking.
      if (await trySymlinkFile(outsideSecret, subjectPending)) {
        await expect(
          filesystemMemoryTaskState.hasWikiPending(memoryRoot, DATE, "agentA"),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        await expect(
          filesystemMemoryTaskState.clearWikiPending(
            memoryRoot,
            DATE,
            "agentA",
          ),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
        expect((await fs.lstat(subjectPending)).isSymbolicLink()).toBe(true);
        await fs.unlink(subjectPending);
      }

      // 4. ADS date or root rejected before mkdir/access/unlink.
      const mkdirSpy = vi.spyOn(fs, "mkdir");
      const accessSpy = vi.spyOn(fs, "access");
      await expect(
        filesystemMemoryTaskState.markWikiPending(memoryRoot, `${DATE}:ads`),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        filesystemMemoryTaskState.hasWikiPending(memoryRoot, `${DATE}:ads`),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      await expect(
        filesystemMemoryTaskState.clearWikiPending(memoryRoot, `${DATE}:ads`),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(accessSpy).not.toHaveBeenCalled();
      mkdirSpy.mockRestore();
      accessSpy.mockRestore();

      // 5. Positive lifecycle succeeds for date-level and subject-level pending state.
      await filesystemMemoryTaskState.markWikiPending(
        memoryRoot,
        DATE,
        "agentA",
      );
      expect(
        await filesystemMemoryTaskState.hasWikiPending(
          memoryRoot,
          DATE,
          "agentA",
        ),
      ).toBe(true);
      expect(
        await filesystemMemoryTaskState.hasWikiPending(memoryRoot, DATE),
      ).toBe(true);
      await filesystemMemoryTaskState.clearWikiPending(memoryRoot, DATE);
      expect(
        await filesystemMemoryTaskState.hasWikiPending(memoryRoot, DATE),
      ).toBe(false);
      expect(await fs.readFile(outsideSecret, "utf8")).toBe(
        '{"secret":true}\n',
      );
    });

    it("rejects ADS colon paths before mkdir/access/lstat in ensureDir, pathExists, and removeSafeRegularFile", async () => {
      const mkdirSpy = vi.spyOn(fs, "mkdir");
      const accessSpy = vi.spyOn(fs, "access");
      const lstatSpy = vi.spyOn(fs, "lstat");
      const unlinkSpy = vi.spyOn(fs, "unlink");

      const adsPaths = [
        path.join(memoryRoot, "sub:ads"),
        path.join(memoryRoot, "normal.json:hidden"),
        "C:\\root\\sub:ads",
        "C:\\root\\normal.json:hidden:$DATA",
        "\\\\?\\C:\\root\\state.json:ads",
        "C:evil",
        "",
        "   ",
      ];
      for (const candidate of adsPaths) {
        await expect(ensureDir(candidate)).rejects.toBeInstanceOf(
          UnsafeDirectoryError,
        );
        await expect(pathExists(candidate)).rejects.toBeInstanceOf(
          UnsafeDirectoryError,
        );
        await expect(
          removeSafeRegularFile(candidate, { ignoreMissing: true }),
        ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      }

      expect(mkdirSpy).not.toHaveBeenCalled();
      expect(accessSpy).not.toHaveBeenCalled();
      expect(lstatSpy).not.toHaveBeenCalled();
      expect(unlinkSpy).not.toHaveBeenCalled();

      // Positive: normal directory creation, existence check, and safe removal work.
      const okDir = path.join(memoryRoot, "clean-sub");
      await ensureDir(okDir);
      expect(await pathExists(okDir)).toBe(true);
      const okFile = path.join(okDir, "ok.txt");
      await writeAtomicTextFile(okFile, "hello\n", { rootDir: memoryRoot });
      expect(await pathExists(okFile)).toBe(true);
      expect(await removeSafeRegularFile(okFile, { rootDir: memoryRoot })).toBe(
        true,
      );
      expect(await pathExists(okFile)).toBe(false);
    });
  });
});
