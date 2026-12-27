import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

const locks = {
  compromised: (_error: Error) => {
    void _error;
  },
  release: vi.fn(async () => {}),
};
let publishMemoryWiki: typeof import("../../src/memory/published-memory-files.js").publishMemoryWiki;

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("proper-lockfile", () => ({
    default: {
      lock: vi.fn(async (_path, options) => {
        locks.compromised = options.onCompromised;
        return locks.release;
      }),
    },
  }));
  ({ publishMemoryWiki } =
    await import("../../src/memory/published-memory-files.js"));
});

afterAll(() => {
  vi.doUnmock("proper-lockfile");
  vi.resetModules();
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  locks.release.mockClear();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});
async function fixture(name = "Guide.md") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-publish-lock-"));
  roots.push(root);
  const file = path.join(root, "alice/memory/knowledge/projects", name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, "# Guide\n\nOriginal\n");
  return { root, file };
}
const replacement = {
  page: { documentId: "guide", path: "projects/guide.md" },
  content: "# Guide\n\nReplacement\n",
};

it("does not publish a staged page after losing the directory lock", async () => {
  const { root, file } = await fixture();
  const writeFile = fs.writeFile.bind(fs);
  vi.spyOn(fs, "writeFile").mockImplementation(
    async (target, data, options) => {
      await writeFile(target, data, options);
      if (data === replacement.content)
        locks.compromised(new Error("lock ownership lost"));
    },
  );
  await expect(
    publishMemoryWiki(root, "alice", [replacement], new Map()),
  ).rejects.toThrow("lock ownership lost");
  expect(await fs.readFile(file, "utf8")).toBe("# Guide\n\nOriginal\n");
  expect(await fs.readdir(path.join(root, "alice/memory-state"))).toEqual([]);
  expect(locks.release).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  await publishMemoryWiki(root, "alice", [replacement], new Map());
  expect(await fs.readFile(file, "utf8")).toBe(replacement.content);
  expect(locks.release).toHaveBeenCalledOnce();
});

it.each(["retire", "rename case"])(
  "does not %s a page after losing the directory lock",
  async (operation) => {
    const { root, file } = await fixture("guide.md");
    const readdir = fs.readdir.bind(fs);
    let compromised = false;
    vi.spyOn(fs, "readdir").mockImplementation((async (
      target: Parameters<typeof fs.readdir>[0],
      options?: Parameters<typeof fs.readdir>[1],
    ) => {
      const entries = await (
        readdir as (
          dir: Parameters<typeof fs.readdir>[0],
          opts?: Parameters<typeof fs.readdir>[1],
        ) => Promise<unknown>
      )(target, options);
      if (
        !compromised &&
        String(target) === path.join(root, "alice/memory/knowledge")
      ) {
        compromised = true;
        locks.compromised(new Error("lock ownership lost"));
      }
      return entries;
    }) as typeof fs.readdir);
    const pages = operation === "retire" ? [] : [replacement];
    await expect(
      publishMemoryWiki(root, "alice", pages, new Map()),
    ).rejects.toThrow("lock ownership lost");
    expect(await fs.readFile(file, "utf8")).toBe("# Guide\n\nOriginal\n");
    expect(locks.release).not.toHaveBeenCalled();
  },
);
