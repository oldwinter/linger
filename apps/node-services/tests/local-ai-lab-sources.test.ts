import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  applyLocalWikiSelfRefineRewrite,
  loadLocalMyRulesCorrectionsForLoraForge,
  loadLocalPocketNotesForLoraForge,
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

  it("writes Self-Refine rewrites atomically inside memoryContextRoot, preserves frontmatter, and blocks traversal or symlink escapes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "linger-refine-wb-"));
    const outside = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-refine-outside-"),
    );
    tempDirs.push(root, outside);

    const projectsDir = path.join(
      root,
      "actor_owner",
      "memory",
      "knowledge",
      "projects",
    );
    const dailyDir = path.join(
      root,
      "actor_owner",
      "memory",
      "timeline",
      "daily",
    );
    await fs.mkdir(projectsDir, { recursive: true });
    await fs.mkdir(dailyDir, { recursive: true });

    const wikiPath = path.join(projectsDir, "local-llm.md");
    await fs.writeFile(
      wikiPath,
      [
        "---",
        'title: "Local LLM Strategy"',
        "tags: [omlx, memory]",
        "---",
        "# Local LLM Strategy",
        "",
        "Old rough draft content.",
      ].join("\n"),
      "utf8",
    );
    const dailyPath = path.join(dailyDir, "2026-12-09.md");
    await fs.writeFile(
      dailyPath,
      "# 2026-12-09 Daily\n\nOriginal daily note.",
      "utf8",
    );

    const docs = await loadLocalWikiDocumentsForSelfRefine(root);
    const wikiDoc = docs.find((doc) => doc.kind === "wiki")!;
    const dailyDoc = docs.find((doc) => doc.kind === "draft_note")!;
    expect(wikiDoc).toBeDefined();
    expect(dailyDoc).toBeDefined();

    // Writeback preserves existing YAML frontmatter and replaces body atomically.
    await applyLocalWikiSelfRefineRewrite(root, {
      documentId: wikiDoc.id,
      documentKind: "wiki",
      rewrittenContent:
        "# Local LLM Strategy\n\nRefined 24GB unified memory architecture.",
    });
    const updatedWiki = await fs.readFile(wikiPath, "utf8");
    expect(updatedWiki).toBe(
      [
        "---",
        'title: "Local LLM Strategy"',
        "tags: [omlx, memory]",
        "---",
        "# Local LLM Strategy",
        "",
        "Refined 24GB unified memory architecture.",
        "",
      ].join("\n"),
    );

    // Draft note without frontmatter writes cleanly.
    await applyLocalWikiSelfRefineRewrite(root, {
      documentId: dailyDoc.id,
      documentKind: "draft_note",
      rewrittenContent: "# 2026-12-09 Daily\n\nRefined daily summary.",
    });
    expect(await fs.readFile(dailyPath, "utf8")).toBe(
      "# 2026-12-09 Daily\n\nRefined daily summary.\n",
    );

    // Invalid ID, traversal, wrong documentKind, null bytes, and oversized body are rejected.
    await expect(
      applyLocalWikiSelfRefineRewrite(root, {
        documentId: "../outside.md",
        documentKind: "wiki",
        rewrittenContent: "evil",
      }),
    ).rejects.toThrow(/Invalid Self-Refine documentId/i);

    await expect(
      applyLocalWikiSelfRefineRewrite(root, {
        documentId: wikiDoc.id,
        documentKind: "draft_note",
        rewrittenContent: "wrong kind",
      }),
    ).rejects.toThrow(/not found/i);

    await expect(
      applyLocalWikiSelfRefineRewrite(root, {
        documentId: wikiDoc.id,
        documentKind: "wiki",
        rewrittenContent: "A".repeat(140 * 1024),
      }),
    ).rejects.toThrow(/maximum size/i);

    // Replacing target file with a symlink escaping outside root must fail without touching outside file.
    const outsideTarget = path.join(outside, "victim.md");
    await fs.writeFile(outsideTarget, "UNTOUCHED_OUTSIDE", "utf8");
    await fs.unlink(wikiPath);
    await fs.symlink(outsideTarget, wikiPath);
    await expect(
      applyLocalWikiSelfRefineRewrite(root, {
        documentId: wikiDoc.id,
        documentKind: "wiki",
        rewrittenContent: "ESCAPED_WRITE",
      }),
    ).rejects.toThrow(/unreadable|escaped|not found/i);
    expect(await fs.readFile(outsideTarget, "utf8")).toBe("UNTOUCHED_OUTSIDE");
  });

  it("loads bounded, symlink-safe pocketNotes and myRulesCorrections across Memory storage conventions", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-sources-all-"),
    );
    const outside = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-sources-out-"),
    );
    tempDirs.push(root, outside);

    // 1. Canonical Pocket Notes under memory-state/evidence/<date>/sessions/pocket-note.md
    const pocketSession1 = path.join(
      root,
      "actor_1",
      "memory-state",
      "evidence",
      "2026-12-08",
      "sessions",
    );
    const pocketSession2 = path.join(
      root,
      "actor_1",
      "memory-state",
      "evidence",
      "2026-12-09",
      "sessions",
    );
    const mirroredPocket = path.join(
      root,
      "actor_2",
      "memory-state",
      "evidence",
      "2026-12-09",
      "sessions",
    );
    const projectedPocket = path.join(
      root,
      "actor_1",
      "memory",
      "pocket-notes",
    );
    await fs.mkdir(pocketSession1, { recursive: true });
    await fs.mkdir(pocketSession2, { recursive: true });
    await fs.mkdir(mirroredPocket, { recursive: true });
    await fs.mkdir(projectedPocket, { recursive: true });

    const stagedNote = [
      "---",
      "type: Session Evidence",
      'title: "2026-12-09 Pocket Note"',
      "date: 2026-12-09",
      "source_kind: pocket_note",
      "---",
      "",
      "# 2026-12-09 Pocket Note",
      "",
      "## Authoritative Raw Evidence",
      "",
      "Cap local MLX context window to 32k on 24GB Macs.",
    ].join("\n");
    await fs.writeFile(
      path.join(pocketSession2, "pocket-note.md"),
      stagedNote,
      "utf8",
    );
    // Exact duplicate under second agent must deduplicate.
    await fs.writeFile(
      path.join(mirroredPocket, "pocket-note.md"),
      stagedNote,
      "utf8",
    );
    await fs.writeFile(
      path.join(pocketSession1, "pocket-note.md"),
      "---\ndate: 2026-12-08\n---\nKeep daily standups under 3 bullet points.",
      "utf8",
    );
    await fs.writeFile(
      path.join(projectedPocket, "2026-12-07.md"),
      "Always verify CI green before merging.",
      "utf8",
    );

    // Symlink pocket note trap escaping outside must be skipped.
    const outsideSecret = path.join(outside, "secret.md");
    await fs.writeFile(outsideSecret, "OUTSIDE_POCKET_SECRET", "utf8");
    await fs.symlink(
      outsideSecret,
      path.join(projectedPocket, "2026-12-10.md"),
    );

    const pocketNotes = await loadLocalPocketNotesForLoraForge(root);
    expect(pocketNotes).toHaveLength(3);
    expect(pocketNotes.map((note) => note.date)).toEqual([
      "2026-12-09",
      "2026-12-08",
      "2026-12-07",
    ]);
    expect(pocketNotes[0]?.content).toBe(
      "Cap local MLX context window to 32k on 24GB Macs.",
    );
    expect(
      pocketNotes.some((note) =>
        note.content.includes("OUTSIDE_POCKET_SECRET"),
      ),
    ).toBe(false);

    // 2. My Rules & Corrections from memory/me/memory.md, my-rules.json, and rules.md
    const meDir = path.join(root, "actor_1", "memory", "me");
    await fs.mkdir(meDir, { recursive: true });
    await fs.writeFile(
      path.join(meDir, "memory.md"),
      [
        "# Memory",
        "",
        "## Profile",
        "- Systems engineer [2026-12-01]",
        "",
        "## Communication & Working Style",
        "- Lead with the conclusion first and keep replies brief [2026-12-05]",
        "- Avoid filler greetings in technical updates [2026-12-08]",
        "",
        "## Career",
        "- Building local-first AI runtimes [2026-12-01]",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(meDir, "my-rules.json"),
      JSON.stringify({
        corrections: [
          {
            id: "corr_1",
            ruleText: "Use direct status updates without filler.",
            prompt: "Summarize deploy status",
            originalReply: "Certainly! I would be happy to summarize!",
            correctedReply: "Deploy is live; error rate is nominal.",
          },
        ],
      }),
      "utf8",
    );

    // Symlink rules trap must be ignored.
    const outsideRules = path.join(outside, "evil-rules.json");
    await fs.writeFile(
      outsideRules,
      JSON.stringify([
        {
          ruleText: "OUTSIDE_RULE_SECRET",
          prompt: "p",
          originalReply: "a",
          correctedReply: "b",
        },
      ]),
      "utf8",
    );
    await fs.symlink(outsideRules, path.join(meDir, "corrections.json"));

    const rules = await loadLocalMyRulesCorrectionsForLoraForge(root);
    expect(rules).toHaveLength(3);
    expect(rules.some((r) => r.id === "corr_1" && r.originalReply !== "")).toBe(
      true,
    );
    expect(
      rules.some((r) => r.ruleText.includes("Lead with the conclusion first")),
    ).toBe(true);
    expect(rules.some((r) => r.ruleText.includes("OUTSIDE_RULE_SECRET"))).toBe(
      false,
    );
  });
});
