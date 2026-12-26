import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { applyMemoryUpdate } from "../../src/memory/apply.js";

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

  it("skips immutable evidence/*/events writes even with backslashes", async () => {
    const root = await makeRoot();
    await applyMemoryUpdate(root, {
      schema_version: 1,
      date: "2026-12-27",
      files: [
        {
          path: "agentA\\evidence\\2026-12-27\\events\\forged.md",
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
          "events",
          "forged.md",
        ),
      ),
    ).rejects.toThrow();
  });

  it("validates OKF markdown even when path uses backslashes", async () => {
    const root = await makeRoot();
    await expect(
      applyMemoryUpdate(root, {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA\\me\\corrupted.md",
            content: "INVALID NON-OKF CONTENT WITHOUT FRONTMATTER\n",
          },
        ],
        memory_log_entries: [],
      }),
    ).rejects.toThrow("Invalid OKF memory document");
    await expect(
      fs.access(path.join(root, "agentA", "memory", "me", "corrupted.md")),
    ).rejects.toThrow();

    // Valid OKF markdown using backslashes still writes cleanly.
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
