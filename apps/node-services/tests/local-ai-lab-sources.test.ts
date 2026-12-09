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

  it("blocks intermediate directory symlink escapes outside memoryContextRoot", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-wiki-root-"));
    const outsideSecrets = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-outside-secrets-"),
    );
    tempDirs.push(root, outsideSecrets);

    // Prepare external files that an attacker tries to reach via symlinks.
    const outsideProjects = path.join(outsideSecrets, "projects");
    const outsideDaily = path.join(outsideSecrets, "daily");
    await fs.mkdir(outsideProjects, { recursive: true });
    await fs.mkdir(outsideDaily, { recursive: true });
    await fs.writeFile(
      path.join(outsideProjects, "secret.md"),
      "# Host Secret\n\nTOP_SECRET_OUTSIDE_ROOT_CONTENT",
      "utf8",
    );
    await fs.writeFile(
      path.join(outsideDaily, "2026-12-09.md"),
      "# Host Daily Secret\n\nTOP_SECRET_DAILY_ESCAPE",
      "utf8",
    );

    // 1. Intermediate symlink: actor_mid/memory/knowledge -> outsideSecrets
    const midMemory = path.join(root, "actor_mid", "memory");
    await fs.mkdir(midMemory, { recursive: true });
    await fs.symlink(outsideSecrets, path.join(midMemory, "knowledge"));
    await fs.symlink(outsideSecrets, path.join(midMemory, "timeline"));

    // 2. Leaf folder symlink: actor_leaf/memory/knowledge/projects -> outsideProjects
    const leafKnowledge = path.join(root, "actor_leaf", "memory", "knowledge");
    await fs.mkdir(leafKnowledge, { recursive: true });
    await fs.symlink(outsideProjects, path.join(leafKnowledge, "projects"));

    // 3. Memory dir symlink: actor_mem/memory -> outsideSecrets
    const memAgent = path.join(root, "actor_mem");
    await fs.mkdir(memAgent, { recursive: true });
    await fs.symlink(outsideSecrets, path.join(memAgent, "memory"));

    // 4. Legitimate confined document alongside the symlink traps must still load.
    const legitProjects = path.join(
      root,
      "actor_legit",
      "memory",
      "knowledge",
      "projects",
    );
    await fs.mkdir(legitProjects, { recursive: true });
    await fs.writeFile(
      path.join(legitProjects, "safe.md"),
      "# Safe Project\n\nStrictly confined content.",
      "utf8",
    );

    const selfRefineDocs = await loadLocalWikiDocumentsForSelfRefine(root);
    const loraDocs = await loadLocalWikiExcerptsForLoraForge(root);

    expect(selfRefineDocs).toHaveLength(1);
    expect(selfRefineDocs[0]?.title).toBe("Safe Project");
    expect(selfRefineDocs[0]?.content).not.toContain("TOP_SECRET");

    expect(loraDocs).toHaveLength(1);
    expect(loraDocs[0]?.title).toBe("Safe Project");
    expect(loraDocs[0]?.content).not.toContain("TOP_SECRET");

    // 5. Root itself being a symlink must return empty lists.
    const symlinkRootParent = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-wiki-linkroot-"),
    );
    tempDirs.push(symlinkRootParent);
    const symlinkRoot = path.join(symlinkRootParent, "linked-root");
    await fs.symlink(root, symlinkRoot);
    await expect(
      loadLocalWikiDocumentsForSelfRefine(symlinkRoot),
    ).resolves.toEqual([]);
    await expect(
      loadLocalWikiExcerptsForLoraForge(symlinkRoot),
    ).resolves.toEqual([]);
  });

  it("generates unique document IDs for distinct content at the same relative path across agents", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-wiki-ids-"));
    tempDirs.push(root);

    const agentAProjects = path.join(
      root,
      "agent_a",
      "memory",
      "knowledge",
      "projects",
    );
    const agentBProjects = path.join(
      root,
      "agent_b",
      "memory",
      "knowledge",
      "projects",
    );
    await fs.mkdir(agentAProjects, { recursive: true });
    await fs.mkdir(agentBProjects, { recursive: true });

    await fs.writeFile(
      path.join(agentAProjects, "roadmap.md"),
      "# Roadmap A\n\nAgent A specific milestones.",
      "utf8",
    );
    await fs.writeFile(
      path.join(agentBProjects, "roadmap.md"),
      "# Roadmap B\n\nAgent B specific milestones.",
      "utf8",
    );

    const docs = await loadLocalWikiDocumentsForSelfRefine(root);
    expect(docs).toHaveLength(2);
    const ids = docs.map((doc) => doc.id);
    expect(new Set(ids).size).toBe(2);
    expect(docs.map((doc) => doc.title).sort()).toEqual([
      "Roadmap A",
      "Roadmap B",
    ]);
  });

  it("parses empty YAML frontmatter without leaking delimiters or swallowing body before horizontal rules", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-wiki-fm-"));
    tempDirs.push(root);

    const projectsDir = path.join(
      root,
      "agent_fm",
      "memory",
      "knowledge",
      "projects",
    );
    await fs.mkdir(projectsDir, { recursive: true });

    await fs.writeFile(
      path.join(projectsDir, "empty-fm-simple.md"),
      "---\n---\n# Title After Empty FM\n\nBody text.",
      "utf8",
    );
    await fs.writeFile(
      path.join(projectsDir, "empty-fm-crlf.md"),
      "---\r\n---\r\n# CRLF Title\r\n\r\nCRLF body text.",
      "utf8",
    );
    await fs.writeFile(
      path.join(projectsDir, "empty-fm-with-hr.md"),
      "---\n---\n# Title Before HR\n\nSection 1 before HR.\n\n---\n\nSection 2 after HR.",
      "utf8",
    );

    const docs = await loadLocalWikiDocumentsForSelfRefine(root);
    expect(docs).toHaveLength(3);

    const byTitle = new Map(docs.map((doc) => [doc.title, doc]));
    expect(byTitle.get("Title After Empty FM")?.content).toBe(
      "# Title After Empty FM\n\nBody text.",
    );
    expect(byTitle.get("CRLF Title")?.content).toBe(
      "# CRLF Title\n\nCRLF body text.",
    );
    expect(byTitle.get("Title Before HR")?.content).toBe(
      "# Title Before HR\n\nSection 1 before HR.\n\n---\n\nSection 2 after HR.",
    );
  });

  it("does not starve active workspaces behind empty directories and guards non-finite maxDocuments", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-wiki-cap-"));
    tempDirs.push(root);

    // Create 18 non-memory workspaces alphabetically before the active workspace.
    for (let i = 1; i <= 18; i += 1) {
      const name = `agent_${String(i).padStart(2, "0")}`;
      await fs.mkdir(path.join(root, name), { recursive: true });
    }
    // Also place a workspace whose memory entry is a symlink (must not count as active).
    const symlinkTarget = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-wiki-dummy-"),
    );
    tempDirs.push(symlinkTarget);
    await fs.mkdir(path.join(root, "agent_18_symlink"), { recursive: true });
    await fs.symlink(
      symlinkTarget,
      path.join(root, "agent_18_symlink", "memory"),
    );

    // Workspace 19+ has a legitimate memory projection and must not be starved.
    const activeProjects = path.join(
      root,
      "agent_19_active",
      "memory",
      "knowledge",
      "projects",
    );
    await fs.mkdir(activeProjects, { recursive: true });
    await fs.writeFile(
      path.join(activeProjects, "survived.md"),
      "# Active Workspace 19\n\nNever starved by empty workspaces.",
      "utf8",
    );

    const loaded = await loadLocalWikiDocumentsForSelfRefine(root);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.title).toBe("Active Workspace 19");

    // NaN, Infinity, zero, and negative maxDocuments fall back to default safe caps.
    for (const invalidLimit of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -5,
      0.5,
    ]) {
      const selfRefineDocs = await loadLocalWikiDocumentsForSelfRefine(root, {
        maxDocuments: invalidLimit,
      });
      const loraDocs = await loadLocalWikiExcerptsForLoraForge(root, {
        maxDocuments: invalidLimit,
      });
      expect(selfRefineDocs).toHaveLength(1);
      expect(loraDocs).toHaveLength(1);
    }
  });
});
