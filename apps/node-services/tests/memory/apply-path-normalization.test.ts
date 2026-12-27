import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { applyMemoryUpdate } from "../../src/memory/apply.js";
import { resolveMemoryOutputPath } from "../../src/memory/paths.js";

const VALID_PROFILE = `---
type: User Profile
status: stable
memory_subject_key: agentA
---

# Profile
`;

const VALID_TIMELINE = `---
type: Daily Memory
date: 2026-12-27
status: stable
memory_subject_key: agentA
---

# Daily
`;

const tempDirs: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-backslash-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("Memory apply path normalization across separators", () => {
  it("rejects NUL in an output path before any filesystem access", () => {
    expect(() =>
      resolveMemoryOutputPath(".", "agentA/me/profile\0.md"),
    ).toThrow("Memory output path is invalid");
  });

  it.each(["\0", "\n", "\t", "\x1f", "\x7f"])(
    "rejects control character %j in write, delete and log paths before applying a batch",
    async (control) => {
      const root = await makeRoot();
      const unsafe = "agentA/me/bad" + control + ".md";
      for (const change of [
        { files: [{ path: unsafe, content: VALID_PROFILE }] },
        { deleted_paths: [unsafe] },
        { memory_log_entries: [{ memory_path: unsafe }] },
      ]) {
        await expect(
          applyMemoryUpdate(root, {
            schema_version: 1,
            date: "2026-12-27",
            files: [{ path: "agentA/me/profile.md", content: VALID_PROFILE }],
            memory_log_entries: [],
            ...change,
          }),
        ).rejects.toThrow("Memory output path is invalid");
        expect(await fs.readdir(root)).toEqual([]);
      }
    },
  );

  it.each([
    "agentA",
    "agentA/memory",
    "agentA/memory/me",
    "agentA/memory/me/profile.md",
  ])(
    "refuses a symlink at %s before snapshotting, writing or deleting",
    async (linkPath) => {
      const root = await makeRoot();
      const outside = await makeRoot();
      const link = path.join(root, linkPath);
      const suffix = path.relative(
        link,
        path.join(root, "agentA/memory/me/profile.md"),
      );
      const victim = path.join(outside, suffix || "profile.md");
      await fs.mkdir(path.dirname(victim), { recursive: true });
      await fs.writeFile(victim, "untouched\n");
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(
        suffix ? outside : victim,
        link,
        suffix ? "junction" : "file",
      );
      const target = "agentA/me/profile.md";
      for (const change of [
        { files: [{ path: target, content: VALID_PROFILE }] },
        { files: [], deleted_paths: [target] },
      ]) {
        await expect(
          applyMemoryUpdate(root, {
            schema_version: 1,
            date: "2026-12-27",
            memory_log_entries: [],
            ...change,
          }),
        ).rejects.toThrow("Unsafe Memory output");
        expect(await fs.readFile(victim, "utf8")).toBe("untouched\n");
        expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
      }
    },
  );

  it("rejects backslash write escaping allowedPathPrefixes", async () => {
    const root = await makeRoot();
    await expect(
      applyMemoryUpdate(
        root,
        {
          schema_version: 1,
          date: "2026-12-27",
          files: [
            {
              path: "agentA\\knowledge\\escaped/timeline/p.md",
              content: VALID_TIMELINE,
            },
          ],
          memory_log_entries: [],
        },
        { allowedPathPrefixes: ["timeline/"] },
      ),
    ).rejects.toThrow("outside the allowed scope");
    await expect(
      fs.access(
        path.join(
          root,
          "agentA",
          "memory",
          "knowledge",
          "escaped",
          "timeline",
          "p.md",
        ),
      ),
    ).rejects.toThrow();
  });

  it("rejects backslash delete escaping allowedDeletePathPrefixes", async () => {
    const root = await makeRoot();
    const victimPath = path.join(
      root,
      "agentA",
      "memory",
      "knowledge",
      "victim",
      "timeline",
      "secret.md",
    );
    await fs.mkdir(path.dirname(victimPath), { recursive: true });
    await fs.writeFile(victimPath, "keep-me\n", "utf8");

    await expect(
      applyMemoryUpdate(
        root,
        {
          schema_version: 1,
          date: "2026-12-27",
          files: [],
          deleted_paths: ["agentA\\knowledge\\victim/timeline/secret.md"],
          memory_log_entries: [],
        },
        { allowedDeletePathPrefixes: ["timeline/"] },
      ),
    ).rejects.toThrow("outside the allowed scope");
    expect(await fs.readFile(victimPath, "utf8")).toBe("keep-me\n");
  });

  it("rejects backslash memory_log_entries path escaping allowedPathPrefixes", async () => {
    const root = await makeRoot();
    await expect(
      applyMemoryUpdate(
        root,
        {
          schema_version: 1,
          date: "2026-12-27",
          files: [],
          memory_log_entries: [
            {
              memory_subject_key: "agentA",
              memory_path: "agentA\\knowledge\\escaped/timeline/p.md",
            },
          ],
        },
        { allowedPathPrefixes: ["timeline/"] },
      ),
    ).rejects.toThrow("outside the allowed scope");
  });

  it.each(["events", "EvEnTs"])(
    "skips immutable evidence/*/%s writes even with backslashes",
    async (events) => {
      const root = await makeRoot();
      await applyMemoryUpdate(root, {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA\\evidence\\2026-12-27\\" + events + "\\forged.md",
            content: "FORGED EVENT CONTENT\n",
          },
        ],
        memory_log_entries: [],
      });
      await expect(
        fs.access(
          path.join(
            root,
            "agentA",
            "memory-state",
            "evidence",
            "2026-12-27",
            events,
            "forged.md",
          ),
        ),
      ).rejects.toThrow();
    },
  );

  it.each(["corrupted.md", "corrupted.MD"])(
    "validates OKF for %s even when the path uses backslashes",
    async (filename) => {
      const root = await makeRoot();
      await expect(
        applyMemoryUpdate(root, {
          schema_version: 1,
          date: "2026-12-27",
          files: [
            {
              path: "agentA\\me\\" + filename,
              content: "INVALID NON-OKF CONTENT WITHOUT FRONTMATTER\n",
            },
          ],
          memory_log_entries: [],
        }),
      ).rejects.toThrow("Invalid OKF memory document");
      await expect(
        fs.access(path.join(root, "agentA", "memory", "me", filename)),
      ).rejects.toThrow();
    },
  );

  it("checks required daily metadata for mixed-case Markdown extensions", async () => {
    const root = await makeRoot();
    await expect(
      applyMemoryUpdate(root, {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA/timeline/daily/2026-12-27.Md",
            content: VALID_PROFILE,
          },
        ],
        memory_log_entries: [],
      }),
    ).rejects.toThrow("missing_memory_metadata");
  });

  it("writes valid OKF markdown using backslashes", async () => {
    const root = await makeRoot();
    await applyMemoryUpdate(root, {
      schema_version: 1,
      date: "2026-12-27",
      files: [
        {
          path: "agentA\\me\\profile.md",
          content: VALID_PROFILE,
        },
      ],
      memory_log_entries: [],
    });
    expect(
      await fs.readFile(
        path.join(root, "agentA", "memory", "me", "profile.md"),
        "utf8",
      ),
    ).toContain("type: User Profile");
  });
});
