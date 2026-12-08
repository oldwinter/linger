import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  loadLocalWikiDocumentsForSelfRefine,
  loadLocalWikiExcerptsForLoraForge,
} from "../src/local-ai-lab-sources.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("local-ai-lab-sources", () => {
  it("returns empty lists gracefully when the memory context root is absent", async () => {
    const missing = path.join(
      os.tmpdir(),
      `linger-missing-wiki-${String(Date.now())}`,
    );
    await expect(loadLocalWikiDocumentsForSelfRefine(missing)).resolves.toEqual(
      [],
    );
    await expect(loadLocalWikiExcerptsForLoraForge(missing)).resolves.toEqual(
      [],
    );
  });

  it("loads frontmatter, links, tags, deduplicates mirrored agents, skips symlinks and index files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-wiki-src-"));
    tempDirs.push(root);

    const agent1Projects = path.join(
      root,
      "actor_1",
      "memory",
      "knowledge",
      "projects",
    );
    const agent1Daily = path.join(
      root,
      "actor_1",
      "memory",
      "timeline",
      "daily",
    );
    const agent2Projects = path.join(
      root,
      "actor_2",
      "memory",
      "knowledge",
      "projects",
    );
    await fs.mkdir(agent1Projects, { recursive: true });
    await fs.mkdir(agent1Daily, { recursive: true });
    await fs.mkdir(agent2Projects, { recursive: true });

    const projectDoc = [
      "---",
      'title: "LingerX Local-First Plan"',
      "tags: [local-ai, omlx]",
      "---",
      "# LingerX Local-First Plan",
      "",
      "We run Qwen locally via [oMLX Guide](../topics/omlx.md) and [[Privacy Airlock]].",
    ].join("\n");

    const projectPath = path.join(agent1Projects, "local-first.md");
    await fs.writeFile(projectPath, projectDoc, "utf8");
    // Mirror the exact same page under a second agent to verify deduplication.
    await fs.writeFile(
      path.join(agent2Projects, "local-first.md"),
      projectDoc,
      "utf8",
    );
    // Index and dotfiles must be skipped.
    await fs.writeFile(
      path.join(agent1Projects, "index.md"),
      "# Index\nAll projects",
      "utf8",
    );
    await fs.writeFile(
      path.join(agent1Projects, ".hidden.md"),
      "secret draft",
      "utf8",
    );

    const dailyPath = path.join(agent1Daily, "2026-12-08.md");
    await fs.writeFile(
      dailyPath,
      "# Daily Notes 2026-12-08\nReviewed 24GB unified memory budget.",
      "utf8",
    );

    // Symlink escaping outside root must be ignored.
    const outsideFile = path.join(root, "outside.md");
    await fs.writeFile(outsideFile, "never read via symlink", "utf8");
    await fs.symlink(outsideFile, path.join(agent1Projects, "linked.md"));

    // Make daily note strictly newer than project page to test recency ordering.
    const older = new Date("2026-12-07T08:00:00Z");
    const newer = new Date("2026-12-08T10:00:00Z");
    await fs.utimes(projectPath, older, older);
    await fs.utimes(dailyPath, newer, newer);

    const selfRefineDocs = await loadLocalWikiDocumentsForSelfRefine(root);
    expect(selfRefineDocs).toHaveLength(2);
    expect(selfRefineDocs[0]).toMatchObject({
      kind: "draft_note",
      title: "Daily Notes 2026-12-08",
    });
    expect(selfRefineDocs[1]).toMatchObject({
      kind: "wiki",
      title: "LingerX Local-First Plan",
      existingLinks: ["../topics/omlx.md", "Privacy Airlock"],
    });
    expect(selfRefineDocs[1]?.content).not.toContain("tags: [local-ai");

    const wikiExcerpts = await loadLocalWikiExcerptsForLoraForge(root, {
      maxDocuments: 10,
    });
    expect(wikiExcerpts).toHaveLength(2);
    expect(wikiExcerpts[1]).toMatchObject({
      title: "LingerX Local-First Plan",
      tags: ["projects", "local-ai", "omlx"],
    });
  });
});
