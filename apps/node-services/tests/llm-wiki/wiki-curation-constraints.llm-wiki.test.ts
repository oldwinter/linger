import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  LlmWikiGenerateRequest,
  WikiPageAnnotation,
} from "../../src/llm-wiki/backend.js";
import {
  findMissingPinnedFacts,
  inspectWikiCandidate,
  normalizeWikiAnnotationPageKey,
} from "../../src/llm-wiki/wiki-candidate-validation.js";
import {
  WikiRefreshCandidateError,
  WikiRefreshCandidateService,
} from "../../src/llm-wiki/wiki-refresh-candidates.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Wiki curation annotations in candidate generation and validation", () => {
  it("normalizes annotation page keys and detects missing pinned facts on changed pages", async () => {
    expect(normalizeWikiAnnotationPageKey("/projects/lingerx.md")).toBe(
      "projects/lingerx",
    );
    expect(
      findMissingPinnedFacts(
        "---\ntitle: LingerX\n---\n\n# LingerX\n\nPrimary deployment target is macOS Apple Silicon 24GB.\n",
        [
          {
            content: "Primary deployment target is macOS Apple Silicon 24GB.",
            targetSection: "Overview",
          },
        ],
      ),
    ).toEqual([]);

    const root = await mkdtemp(join(tmpdir(), "wiki-pinned-validate-"));
    tempDirs.push(root);
    await mkdir(join(root, "projects"), { recursive: true });
    await writeFile(
      join(root, "index.md"),
      "---\nokf_version: 1\ntitle: Wiki Index\n---\n\n# Wiki Index\n\n- [LingerX](projects/lingerx.md)\n",
    );
    const pageMarkdown = [
      "---",
      "type: Project",
      "title: LingerX",
      "description: Personal workspace platform.",
      "project_name: LingerX",
      "project_slug: lingerx",
      "aliases: []",
      "status: stable",
      "sources:",
      "  - id: R1",
      "    resource: teamhub://documents/doc_1/versions/ver_1",
      "relations: {}",
      "---",
      "",
      "# LingerX",
      "",
      "## Overview",
      "",
      "LingerX is an experimental desktop workspace with collaborative rooms [R1].",
      "",
    ].join("\n");
    await writeFile(join(root, "projects", "lingerx.md"), pageMarkdown);

    const pinnedFactsByPage = new Map([
      [
        "projects/lingerx",
        [
          {
            content: "Primary deployment target is macOS Apple Silicon 24GB.",
            targetSection: "Overview",
          },
        ],
      ],
    ]);

    const missingResult = await inspectWikiCandidate(root, {
      pinnedFactsByPage,
    });
    expect(missingResult.issues).toContainEqual(
      expect.objectContaining({
        code: "missing_pinned_fact",
        page: "projects/lingerx.md",
      }),
    );

    await writeFile(
      join(root, "projects", "lingerx.md"),
      pageMarkdown.replace(
        "collaborative rooms [R1].",
        "collaborative rooms [R1]. Primary deployment target is macOS Apple Silicon 24GB.",
      ),
    );
    const preservedResult = await inspectWikiCandidate(root, {
      pinnedFactsByPage,
    });
    expect(
      preservedResult.issues.filter(
        (issue) => issue.code === "missing_pinned_fact",
      ),
    ).toEqual([]);
  });

  it("parses optional annotations in candidate requests and forwards them to the backend", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "wiki-cand-anno-"));
    tempDirs.push(dataDirectory);
    let capturedAnnotations: readonly WikiPageAnnotation[] | undefined;

    const service = new WikiRefreshCandidateService({
      dataDirectory,
      runtime: {
        id: "test-backend",
        generationKey: "test-key",
        async generate(request: LlmWikiGenerateRequest) {
          capturedAnnotations = request.annotations;
          await mkdir(request.outputDirectory, { recursive: true });
          await writeFile(
            join(request.outputDirectory, "index.md"),
            "# Index\n",
          );
          return { pageCount: 1, unsettled: [], deferred: [] };
        },
      },
    });
    await service.start();

    const sourceBytes = Buffer.from("# Notes\n\nLingerX details.\n", "utf8");
    const sourceSha = createHash("sha256").update(sourceBytes).digest("hex");
    const validPayload = {
      wiki_refresh_id: "refresh_1",
      tenant_id: "tenant_1",
      generator_agent_actor_id: "actor_1",
      mode: "initialize",
      base_pages: [],
      changes: {
        added: [
          {
            document_id: "doc_1",
            document_version_id: "ver_1",
            filename: "notes.md",
            size_bytes: sourceBytes.byteLength,
            sha256: sourceSha,
            content: sourceBytes.toString("base64"),
          },
        ],
        modified: [],
        removed: [],
      },
      annotations: [
        {
          id: "wanno_1",
          page_key: "/projects/lingerx.md",
          kind: "pinned_fact",
          target_section: "Overview",
          content: "Primary deployment target is macOS Apple Silicon 24GB.",
        },
      ],
    };

    const result = await service.generate("refresh_1", validPayload);
    expect(result.pages).toHaveLength(1);
    expect(capturedAnnotations).toEqual([
      {
        id: "wanno_1",
        pageKey: "projects/lingerx",
        kind: "pinned_fact",
        targetSection: "Overview",
        content: "Primary deployment target is macOS Apple Silicon 24GB.",
      },
    ]);

    await expect(
      service.generate("refresh_1", {
        ...validPayload,
        annotations: [
          {
            id: "wanno_bad",
            page_key: "../escape",
            kind: "pinned_fact",
            content: "Bad key",
          },
        ],
      }),
    ).rejects.toBeInstanceOf(WikiRefreshCandidateError);
  });
});
