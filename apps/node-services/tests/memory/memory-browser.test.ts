import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

let getMemoryEntry: typeof import("../../src/memory/memory-browser.js").getMemoryEntry;
let listMemoryEntries: typeof import("../../src/memory/memory-browser.js").listMemoryEntries;
let UnsafeDirectoryError: typeof import("../../src/memory/filesystem-lock.js").UnsafeDirectoryError;

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("../../src/memory/collector.js", () => ({
    loadWikiGraphSubjectsForActor: async () => [
      { tenantId: "tenant_1", agentManagementId: "agent_alice" },
    ],
  }));
  ({ UnsafeDirectoryError } =
    await import("../../src/memory/filesystem-lock.js"));
  ({ getMemoryEntry, listMemoryEntries } =
    await import("../../src/memory/memory-browser.js"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.doUnmock("../../src/memory/collector.js");
  vi.resetModules();
});

it("lists and reads reports beside a file with malformed metadata", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "memory-browser-"));
  try {
    const daily = path.join(
      dataRoot,
      "agent_alice",
      "memory",
      "timeline",
      "daily",
    );
    await fs.mkdir(daily, { recursive: true });
    const broken =
      "---\nsources: [unfinished\n---\n\n# Recovered report\n\nThe body remains readable.\n";
    const healthy =
      "---\ntitle: Healthy report\n---\n\n# Daily\n\nA separate report is intact.\n";
    await fs.writeFile(path.join(daily, "2026-11-18.md"), broken);
    await fs.writeFile(path.join(daily, "2026-11-19.md"), healthy);
    const input = {
      dataRoot,
      tenantId: "tenant_1",
      ownerActorId: "actor_alice",
    };
    const page = await listMemoryEntries(input);
    expect(page.items).toHaveLength(2);
    expect(page.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Recovered report",
          summary: "The body remains readable.",
          date: "2026-11-18",
        }),
        expect.objectContaining({ title: "Healthy report" }),
      ]),
    );
    for (const [title, content] of [
      ["Recovered report", broken],
      ["Healthy report", healthy],
    ]) {
      const entryId = page.items.find((item) => item.title === title)!.id;
      expect(await getMemoryEntry({ ...input, entryId })).toMatchObject({
        title,
        content,
      });
    }
    expect(await fs.readFile(path.join(daily, "2026-11-18.md"), "utf8")).toBe(
      broken,
    );
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

it("rejects hardlinked reports and post-open nlink > 1n without issuing a separate fs.stat", async () => {
  const dataRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "memory-browser-sec-"),
  );
  const outsideDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "memory-browser-outside-"),
  );
  try {
    const daily = path.join(
      dataRoot,
      "agent_alice",
      "memory",
      "timeline",
      "daily",
    );
    await fs.mkdir(daily, { recursive: true });
    const normalPath = path.join(daily, "2026-11-19.md");
    await fs.writeFile(
      normalPath,
      "---\ntitle: Safe report\n---\n\n# Safe\n\nBody.\n",
      "utf8",
    );

    const input = {
      dataRoot,
      tenantId: "tenant_1",
      ownerActorId: "actor_alice",
    };

    // 1. Positive path reads content and mtime from one opened FileHandle without fs.stat.
    const statSpy = vi.spyOn(fs, "stat");
    const page = await listMemoryEntries(input);
    expect(page.items).toHaveLength(1);
    expect(statSpy).not.toHaveBeenCalled();
    const entryId = page.items[0]!.id;
    statSpy.mockRestore();

    // 2. Post-open fstat reporting nlink > 1n rejects in getMemoryEntry and closes handle.
    const realOpen = fs.open.bind(fs);
    const closeSpy = vi.fn();
    let getEntryOpenCount = 0;
    const openSpy = vi
      .spyOn(fs, "open")
      .mockImplementation(async (candidate, flags, mode) => {
        const handle = await realOpen(candidate, flags, mode);
        if (
          typeof candidate === "string" &&
          path.basename(candidate) === "2026-11-19.md"
        ) {
          getEntryOpenCount += 1;
          if (getEntryOpenCount === 2) {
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
        }
        return handle;
      });
    try {
      await expect(
        getMemoryEntry({ ...input, entryId }),
      ).rejects.toBeInstanceOf(UnsafeDirectoryError);
      expect(closeSpy).toHaveBeenCalledOnce();
    } finally {
      openSpy.mockRestore();
    }

    // 3. Hardlinked report in timeline/daily fails closed in listMemoryEntries and getMemoryEntry.
    const outsideSecret = path.join(outsideDir, "secret.md");
    await fs.writeFile(
      outsideSecret,
      "# Outside Secret\n\ntoken=super-secret-browser\n",
      "utf8",
    );
    await fs.link(outsideSecret, path.join(daily, "2026-11-20.md"));
    await expect(listMemoryEntries(input)).rejects.toBeInstanceOf(
      UnsafeDirectoryError,
    );
    await expect(getMemoryEntry({ ...input, entryId })).rejects.toBeInstanceOf(
      UnsafeDirectoryError,
    );
    expect(await fs.readFile(outsideSecret, "utf8")).toContain(
      "token=super-secret-browser",
    );
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});

it("rounds fractional nanosecond mtime to match baseline fs.stat ISO timestamps and ordering", async () => {
  const dataRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "memory-browser-mtime-"),
  );
  try {
    const daily = path.join(
      dataRoot,
      "agent_alice",
      "memory",
      "timeline",
      "daily",
    );
    await fs.mkdir(daily, { recursive: true });
    const olderPath = path.join(daily, "2026-11-18.md");
    const newerPath = path.join(daily, "2026-11-19.md");
    await fs.writeFile(
      olderPath,
      "---\ntitle: Older\n---\n\n# Older\n",
      "utf8",
    );
    await fs.writeFile(
      newerPath,
      "---\ntitle: Newer\n---\n\n# Newer\n",
      "utf8",
    );

    // On nanosecond filesystems, 1700000000.000999s (or .001s stored as 999927ns)
    // rounds to .001Z under fs.stat; truncation would collapse both to .000Z.
    await fs.utimes(olderPath, 1700000000.0004, 1700000000.0004);
    await fs.utimes(newerPath, 1700000000.000999, 1700000000.000999);
    const expectedOlder = (await fs.stat(olderPath)).mtime.toISOString();
    const expectedNewer = (await fs.stat(newerPath)).mtime.toISOString();

    const page = await listMemoryEntries({
      dataRoot,
      tenantId: "tenant_1",
      ownerActorId: "actor_alice",
    });
    expect(page.items.map((item) => item.title)).toEqual(["Newer", "Older"]);
    expect(page.items[0]!.updated_at).toBe(expectedNewer);
    expect(page.items[1]!.updated_at).toBe(expectedOlder);
    expect(page.items[0]!.updated_at).toBe("2023-11-14T22:13:20.001Z");
    expect(page.items[1]!.updated_at).toBe("2023-11-14T22:13:20.000Z");
  } finally {
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});
