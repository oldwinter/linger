import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  applyMemoryUpdate,
  parseMemoryUpdateOutput,
  safeMemoryPath,
  validateMemoryUpdate,
} from "../../src/memory/apply.js";
import {
  assertValidMemoryMarkdown,
  inspectMemoryMarkdown,
} from "../../src/memory/okf-validation.js";
import {
  memoryFilePath,
  resolveMemoryOutputPath,
} from "../../src/memory/paths.js";

const roots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "memory-path-norm-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});

const VALID_DAILY_CONTENT = `---
type: Daily Memory
title: Daily 2026-12-27
status: stable
date: 2026-12-27
memory_subject_key: agentA
---

# Daily 2026-12-27
`;

const VALID_KNOWLEDGE_CONTENT = `---
type: Project Memory
title: Escaped
status: stable
project_name: Escaped
project_slug: escaped
memory_subject_key: agentA
---

# Escaped
`;

const VALID_PROFILE_CONTENT = `---
type: User Profile
title: User Profile
status: stable
---

# User Profile
`;

describe("memory path normalization security", () => {
  it("rejects backslash write escaping allowedPathPrefixes", async () => {
    const root = await temporaryRoot();
    const escapedTarget = path.join(
      root,
      "agentA",
      "memory",
      "knowledge",
      "escaped",
      "timeline",
      "p.md",
    );

    await expect(
      applyMemoryUpdate(
        root,
        {
          schema_version: 1,
          date: "2026-12-27",
          files: [
            {
              path: "agentA\\knowledge\\escaped/timeline/p.md",
              content: VALID_KNOWLEDGE_CONTENT,
            },
          ],
          memory_log_entries: [],
        },
        {
          allowedSubjectKeys: ["agentA"],
          allowedPathPrefixes: ["timeline/"],
        },
      ),
    ).rejects.toThrow(/separator|invalid|outside/iu);

    await expect(fs.access(escapedTarget)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("rejects backslash delete escaping allowedDeletePathPrefixes", async () => {
    const root = await temporaryRoot();
    const victim = path.join(
      root,
      "agentA",
      "memory",
      "knowledge",
      "victim",
      "timeline",
      "secret.md",
    );
    await fs.mkdir(path.dirname(victim), { recursive: true });
    await fs.writeFile(victim, "TOP SECRET\n", "utf8");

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
        {
          allowedSubjectKeys: ["agentA"],
          allowedDeletePathPrefixes: ["timeline/"],
        },
      ),
    ).rejects.toThrow(/separator|invalid|outside/iu);

    await expect(fs.readFile(victim, "utf8")).resolves.toBe("TOP SECRET\n");
  });

  it("rejects backslash writes into immutable evidence/*/events", async () => {
    const root = await temporaryRoot();
    const forged = path.join(
      root,
      "agentA",
      "memory-state",
      "evidence",
      "2026-12-27",
      "events",
      "forged.md",
    );

    await expect(
      applyMemoryUpdate(root, {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA\\evidence\\2026-12-27\\events\\forged.md",
            content: VALID_KNOWLEDGE_CONTENT,
          },
        ],
        memory_log_entries: [],
      }),
    ).rejects.toThrow(/separator|invalid/iu);

    await expect(fs.access(forged)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await expect(
      applyMemoryUpdate(root, {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA/evidence/2026-12-27\\events/forged.md",
            content: VALID_KNOWLEDGE_CONTENT,
          },
        ],
        memory_log_entries: [],
      }),
    ).rejects.toThrow(/separator|invalid/iu);

    await expect(fs.access(forged)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("protects immutable evidence/*/events against canonical writes, case variants, and deletes", async () => {
    const root = await temporaryRoot();
    const existing = path.join(
      root,
      "agentA",
      "memory-state",
      "evidence",
      "2026-12-27",
      "events",
      "event-1.md",
    );
    await fs.mkdir(path.dirname(existing), { recursive: true });
    await fs.writeFile(existing, "IMMUTABLE EVENT\n", "utf8");

    await applyMemoryUpdate(root, {
      schema_version: 1,
      date: "2026-12-27",
      files: [
        {
          path: "agentA/evidence/2026-12-27/events/forged.md",
          content: "FORGED\n",
        },
        {
          path: "agentA/evidence/2026-12-27/EVENTS/forged-upper.md",
          content: "FORGED UPPER\n",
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
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      fs.access(
        path.join(
          root,
          "agentA",
          "memory-state",
          "evidence",
          "2026-12-27",
          "EVENTS",
          "forged-upper.md",
        ),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });

    await expect(
      applyMemoryUpdate(root, {
        schema_version: 1,
        date: "2026-12-27",
        files: [],
        deleted_paths: ["agentA/evidence/2026-12-27/events/event-1.md"],
        memory_log_entries: [],
      }),
    ).rejects.toThrow(/immutable/iu);

    await expect(fs.readFile(existing, "utf8")).resolves.toBe(
      "IMMUTABLE EVENT\n",
    );
  });

  it("rejects backslash OKF bypass and validates case-variant markdown extensions", async () => {
    const root = await temporaryRoot();
    const corrupted = path.join(root, "agentA", "memory", "me", "corrupted.md");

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
    ).rejects.toThrow(/separator|invalid|OKF/iu);

    await expect(fs.access(corrupted)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await expect(
      applyMemoryUpdate(root, {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA/me/corrupted.MD",
            content: "INVALID NON-OKF CONTENT WITHOUT FRONTMATTER\n",
          },
        ],
        memory_log_entries: [],
      }),
    ).rejects.toThrow("Invalid OKF memory document");

    expect(() =>
      assertValidMemoryMarkdown(
        "me\\corrupted.md",
        "INVALID NON-OKF CONTENT\n",
      ),
    ).toThrow("Invalid OKF memory document");
    expect(
      inspectMemoryMarkdown(
        "timeline\\daily\\2026-12-27.MD",
        "---\ntype: Daily Memory\nstatus: stable\n---\n",
      ).issues.map(({ code }) => code),
    ).toContain("missing_memory_metadata");
  });

  it.each([
    [
      "backslash inside allowed prefix",
      "agentA\\timeline\\daily\\2026-12-27.md",
    ],
    ["mixed separator", "agentA/timeline\\daily/2026-12-27.md"],
    ["NUL byte", "agentA/me/profile.md\0.txt"],
    ["newline control char", "agentA/me/profile\n.md"],
    ["carriage return control char", "agentA/me/profile\r.md"],
    ["tab control char", "agentA/me/profile\t.md"],
    ["DEL control char", "agentA/me/profile\x7f.md"],
    ["POSIX absolute path", "/agentA/me/profile.md"],
    ["Windows drive slash prefix", "C:/agentA/me/profile.md"],
    ["Windows drive relative prefix", "C:agentA/me/profile.md"],
    ["Windows drive backslash prefix", "C:\\agentA\\me\\profile.md"],
    ["UNC forward-slash prefix", "//server/share/me/profile.md"],
    ["UNC backslash prefix", "\\\\server\\share\\me\\profile.md"],
    ["parent traversal", "agentA/timeline/../knowledge/secret.md"],
    ["dot segment", "agentA/timeline/./daily/2026-12-27.md"],
    ["double slash", "agentA//timeline/daily/2026-12-27.md"],
    ["trailing slash", "agentA/timeline/daily/"],
    ["leading parent traversal", "../agentA/me/profile.md"],
    ["leading dot traversal", "./agentA/me/profile.md"],
  ])(
    "rejects hostile path across all path entrypoints: %s",
    async (_label, hostilePath) => {
      const root = await temporaryRoot();

      expect(() => resolveMemoryOutputPath(root, hostilePath)).toThrow();
      expect(() => safeMemoryPath(root, hostilePath)).toThrow();

      await expect(
        validateMemoryUpdate(root, {
          schema_version: 1,
          date: "2026-12-27",
          files: [{ path: hostilePath, content: VALID_PROFILE_CONTENT }],
          memory_log_entries: [],
        }),
      ).rejects.toThrow();

      expect(() =>
        parseMemoryUpdateOutput(
          JSON.stringify({
            schema_version: 1,
            date: "2026-12-27",
            files: [{ path: hostilePath, content: VALID_PROFILE_CONTENT }],
            deleted_paths: [],
            memory_log_entries: [],
          }),
          ["agentA"],
        ),
      ).toThrow();

      expect(() =>
        parseMemoryUpdateOutput(
          JSON.stringify({
            schema_version: 1,
            date: "2026-12-27",
            files: [{ path: hostilePath, content: VALID_PROFILE_CONTENT }],
            deleted_paths: [],
            memory_log_entries: [],
          }),
        ),
      ).toThrow();
    },
  );

  it("rejects hostile memory_log_entries paths and prefix boundary evasions", async () => {
    const root = await temporaryRoot();

    await expect(
      validateMemoryUpdate(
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
        {
          allowedSubjectKeys: ["agentA"],
          allowedPathPrefixes: ["timeline/"],
        },
      ),
    ).rejects.toThrow(/separator|invalid|outside/iu);

    await expect(
      validateMemoryUpdate(
        root,
        {
          schema_version: 1,
          date: "2026-12-27",
          files: [
            {
              path: "agentA/me/profile.md.bak",
              content: VALID_PROFILE_CONTENT,
            },
          ],
          memory_log_entries: [],
        },
        {
          allowedSubjectKeys: ["agentA"],
          allowedPathPrefixes: ["me/profile.md"],
        },
      ),
    ).rejects.toThrow("outside the allowed scope");
  });

  it("rejects hostile segments in memoryFilePath", async () => {
    const root = await temporaryRoot();

    expect(() =>
      memoryFilePath(root, "agentA", "evidence\\2026-12-27\\events\\forged.md"),
    ).toThrow();
    expect(() =>
      memoryFilePath(root, "agentA", "..", "other", "me", "profile.md"),
    ).toThrow();
    expect(() => memoryFilePath(root, "agentA", "me/profile.md\0")).toThrow();
    expect(() => memoryFilePath(root, "agentA", "C:/evil.md")).toThrow();
    expect(() => memoryFilePath(root, "agentA")).toThrow();
  });

  it("preserves legitimate canonical memory reads, writes, and scoped deletes", async () => {
    const root = await temporaryRoot();
    const dailyTarget = memoryFilePath(
      root,
      "agentA",
      "timeline/daily/2026-12-27.md",
    );
    const obsoleteDaily = memoryFilePath(
      root,
      "agentA",
      "timeline",
      "daily",
      "2026-12-20.md",
    );
    await fs.mkdir(path.dirname(obsoleteDaily), { recursive: true });
    await fs.writeFile(obsoleteDaily, VALID_DAILY_CONTENT, "utf8");

    await applyMemoryUpdate(
      root,
      {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA/timeline/daily/2026-12-27.md",
            content: VALID_DAILY_CONTENT,
          },
        ],
        deleted_paths: ["agentA/timeline/daily/2026-12-20.md"],
        memory_log_entries: [
          {
            memory_subject_key: "agentA",
            memory_path: "agentA/timeline/daily/2026-12-27.md",
          },
        ],
      },
      {
        allowedSubjectKeys: ["agentA"],
        allowedPathPrefixes: ["timeline/"],
        allowedDeletePathPrefixes: ["timeline/"],
      },
    );

    await expect(fs.readFile(dailyTarget, "utf8")).resolves.toContain(
      "# Daily 2026-12-27",
    );
    await expect(fs.access(obsoleteDaily)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await applyMemoryUpdate(
      root,
      {
        schema_version: 1,
        date: "2026-12-27",
        files: [
          {
            path: "agentA/me/profile.md",
            content: VALID_PROFILE_CONTENT,
          },
        ],
        memory_log_entries: [],
      },
      {
        allowedSubjectKeys: ["agentA"],
        allowedPathPrefixes: ["me/profile.md"],
      },
    );

    await expect(
      fs.readFile(memoryFilePath(root, "agentA", "me/profile.md"), "utf8"),
    ).resolves.toContain("# User Profile");
  });
});
