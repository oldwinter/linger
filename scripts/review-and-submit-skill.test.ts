import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  DEFAULT_REPO,
  PR_COMMENTS_QUERY,
  PR_REVIEWS_QUERY,
  REVIEW_THREADS_QUERY,
  THREAD_COMMENTS_QUERY,
  buildAtomicMergePreview,
  buildReviewReport,
  collectPaginatedReviewData,
  filterIssueComments,
  filterReviewThreads,
  filterTopLevelReviews,
  formatReviewMarkdown,
  parseCliArgs,
  parseRepoSlug,
} from "../.agents/skills/review-and-submit/scripts/pr-review-threads.mjs";
import {
  DEFAULT_BUDGET,
  checkAgentContextBudget,
  extractSkillDescription,
} from "./ci/check-agent-context-budget.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const SKILL_DIR = path.join(REPO_ROOT, ".agents/skills/review-and-submit");
const SKILL_MD_PATH = path.join(SKILL_DIR, "SKILL.md");
const CLI_PATH = path.join(SKILL_DIR, "scripts/pr-review-threads.mjs");
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
const VALID_SHA = "483e7a728515e14f208c9bc6d9bcd2210ad5228c";

describe("review-and-submit skill: frontmatter, budget, links, and English-only", () => {
  it("stays within the 160B skill description cap and repository context budget", () => {
    const skillMd = readFileSync(SKILL_MD_PATH, "utf8");
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skillMd);
    expect(fmMatch).not.toBeNull();

    const frontmatter = parseYaml(fmMatch![1]) as {
      name?: string;
      description?: string;
    };
    expect(frontmatter.name).toBe("review-and-submit");

    const extracted = extractSkillDescription(skillMd);
    expect(extracted).toBe(frontmatter.description);
    const bytes = Buffer.byteLength(extracted, "utf8");
    expect(bytes).toBeGreaterThan(30);
    expect(bytes).toBeLessThanOrEqual(160);

    const budgetResult = checkAgentContextBudget(REPO_ROOT);
    expect(budgetResult.violations).toEqual([]);
    expect(budgetResult.ok).toBe(true);
    expect(budgetResult.metrics.skillDescTotalBytes).toBeLessThanOrEqual(
      DEFAULT_BUDGET.skillDescTotalMaxBytes,
    );
  });

  it("documents the 6-step delivery loop, resolves all relative links, and stays English-only", () => {
    const skillMd = readFileSync(SKILL_MD_PATH, "utf8");

    expect(skillMd).toContain("oldwinter/main");
    expect(skillMd).toContain("pr-review-threads.mjs");
    expect(skillMd).toContain("--match-head-commit");
    expect(skillMd).toContain("## ELI5");
    expect(skillMd).toContain("## Risk");
    expect(skillMd).toContain("owner explicitly authorized");

    for (const match of skillMd.matchAll(/\[[^\]]+\]\(([^)#]+)\)/g)) {
      const target = match[1];
      if (/^[a-z]+:/i.test(target)) continue;
      const resolved = path.resolve(SKILL_DIR, target);
      expect(existsSync(resolved), `Broken link target: ${target}`).toBe(true);
    }

    const checkEnglishOnly = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) checkEnglishOnly(full);
        else {
          const text = readFileSync(full, "utf8");
          expect(CJK_RE.test(text), `${full} contains CJK characters`).toBe(
            false,
          );
        }
      }
    };
    checkEnglishOnly(SKILL_DIR);
  });
});

describe("pr-review-threads: pagination, filtering, formatting, and atomic merge preview", () => {
  it("paginates reviewThreads, long thread comment histories, and PR comments deterministically", async () => {
    const calls: Array<{ query: string; variables: Record<string, unknown> }> =
      [];

    const runGraphql = async (
      query: string,
      variables: Record<string, unknown>,
    ) => {
      calls.push({ query, variables });

      if (query === REVIEW_THREADS_QUERY) {
        if (!variables.cursor) {
          return {
            data: {
              repository: {
                pullRequest: {
                  number: 3720,
                  title: "feat(pr-contract): enforce concise PR sections",
                  url: "https://github.com/oldwinter/linger/pull/3720",
                  state: "OPEN",
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  reviewDecision: null,
                  headRefName: "oldwinter/feat-pr-contract-review-skill",
                  headRefOid: VALID_SHA,
                  baseRefName: "main",
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: "thr-cursor-1" },
                    nodes: [
                      {
                        id: "PRRT_1",
                        isResolved: false,
                        isOutdated: false,
                        isCollapsed: false,
                        path: "scripts/ci/check-pr-sections.mjs",
                        line: 120,
                        originalLine: 118,
                        startLine: null,
                        diffSide: "RIGHT",
                        comments: {
                          pageInfo: {
                            hasNextPage: true,
                            endCursor: "sub-cursor-1",
                          },
                          nodes: [
                            {
                              id: "PRRC_1",
                              databaseId: 101,
                              url: "https://github.com/oldwinter/linger/pull/3720#discussion_r101",
                              body: "Handle empty tilde fences too.",
                              createdAt: "2027-01-02T05:00:00Z",
                              updatedAt: "2027-01-02T05:00:00Z",
                              author: { login: "reviewer-a" },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          };
        }

        return {
          data: {
            repository: {
              pullRequest: {
                number: 3720,
                title: "feat(pr-contract): enforce concise PR sections",
                url: "https://github.com/oldwinter/linger/pull/3720",
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                reviewDecision: null,
                headRefName: "oldwinter/feat-pr-contract-review-skill",
                headRefOid: VALID_SHA,
                baseRefName: "main",
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "PRRT_2",
                      isResolved: false,
                      isOutdated: true,
                      isCollapsed: false,
                      path: ".github/workflows/pr-contract.yml",
                      line: null,
                      originalLine: 28,
                      startLine: null,
                      diffSide: "RIGHT",
                      comments: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            id: "PRRC_3",
                            databaseId: 103,
                            url: "https://github.com/oldwinter/linger/pull/3720#discussion_r103",
                            body: "Double-check draft guard expression.",
                            createdAt: "2027-01-02T05:10:00Z",
                            updatedAt: "2027-01-02T05:10:00Z",
                            author: { login: "reviewer-b" },
                          },
                        ],
                      },
                    },
                    {
                      id: "PRRT_3",
                      isResolved: true,
                      isOutdated: false,
                      isCollapsed: true,
                      path: ".github/pull_request_template.md",
                      line: 10,
                      originalLine: 10,
                      startLine: null,
                      diffSide: "RIGHT",
                      comments: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            id: "PRRC_4",
                            databaseId: 104,
                            url: "https://github.com/oldwinter/linger/pull/3720#discussion_r104",
                            body: "Looks crisp.",
                            createdAt: "2027-01-02T05:12:00Z",
                            updatedAt: "2027-01-02T05:12:00Z",
                            author: { login: "reviewer-c" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        };
      }

      if (query === THREAD_COMMENTS_QUERY) {
        return {
          data: {
            node: {
              comments: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "PRRC_2",
                    databaseId: 102,
                    url: "https://github.com/oldwinter/linger/pull/3720#discussion_r102",
                    body: "Added unit test for tilde fences in abc1234.",
                    createdAt: "2027-01-02T05:05:00Z",
                    updatedAt: "2027-01-02T05:05:00Z",
                    author: { login: "oldwinter" },
                  },
                ],
              },
            },
          },
        };
      }

      if (query === PR_COMMENTS_QUERY) {
        if (!variables.cursor) {
          return {
            data: {
              repository: {
                pullRequest: {
                  comments: {
                    pageInfo: { hasNextPage: true, endCursor: "cmt-cursor-1" },
                    nodes: [
                      {
                        id: "IC_1",
                        databaseId: 201,
                        url: "https://github.com/oldwinter/linger/pull/3720#issuecomment-201",
                        body: "Please keep ubuntu-slim for zero 185 load.",
                        createdAt: "2027-01-02T05:15:00Z",
                        updatedAt: "2027-01-02T05:15:00Z",
                        isMinimized: false,
                        author: { login: "oldwinter" },
                      },
                    ],
                  },
                },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              pullRequest: {
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "IC_2",
                      databaseId: 202,
                      url: "https://github.com/oldwinter/linger/pull/3720#issuecomment-202",
                      body: "Outdated bot comment.",
                      createdAt: "2027-01-02T05:16:00Z",
                      updatedAt: "2027-01-02T05:16:00Z",
                      isMinimized: true,
                      author: { login: "bot" },
                    },
                  ],
                },
              },
            },
          },
        };
      }

      if (query === PR_REVIEWS_QUERY) {
        if (!variables.cursor) {
          return {
            data: {
              repository: {
                pullRequest: {
                  reviews: {
                    pageInfo: { hasNextPage: true, endCursor: "rev-cursor-1" },
                    nodes: [
                      {
                        id: "PRR_1",
                        databaseId: 301,
                        url: "https://github.com/oldwinter/linger/pull/3720#pullrequestreview-301",
                        state: "COMMENTED",
                        body: "",
                        submittedAt: "2027-01-02T05:00:00Z",
                        commit: { oid: VALID_SHA },
                        author: { login: "reviewer-a" },
                      },
                      {
                        id: "PRR_2",
                        databaseId: 302,
                        url: "https://github.com/oldwinter/linger/pull/3720#pullrequestreview-302",
                        state: "CHANGES_REQUESTED",
                        body: "Please cover desktop shell paths in check-pr-sections.",
                        submittedAt: "2027-01-02T05:18:00Z",
                        commit: { oid: VALID_SHA },
                        author: { login: "reviewer-d" },
                      },
                    ],
                  },
                },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "PRR_3",
                      databaseId: 303,
                      url: "https://github.com/oldwinter/linger/pull/3720#pullrequestreview-303",
                      state: "DISMISSED",
                      body: "Old dismissed review.",
                      submittedAt: "2027-01-02T04:50:00Z",
                      commit: { oid: VALID_SHA },
                      author: { login: "reviewer-old" },
                    },
                  ],
                },
              },
            },
          },
        };
      }

      throw new Error("Unexpected query");
    };

    const data = await collectPaginatedReviewData({
      owner: "oldwinter",
      name: "linger",
      prNumber: 3720,
      runGraphql,
    });

    expect(calls).toHaveLength(7);
    expect(data.pagination).toEqual({
      threadPages: 2,
      commentPages: 2,
      reviewPages: 2,
    });
    expect(data.reviewThreads).toHaveLength(3);
    expect(data.reviewThreads[0].comments).toHaveLength(2);
    expect(data.reviewThreads[1].line).toBe(28);
    expect(data.issueComments).toHaveLength(2);
    expect(data.reviews).toHaveLength(3);

    const report = buildReviewReport(data, { repo: "oldwinter/linger" });
    expect(report.summary).toEqual({
      totalThreads: 3,
      unresolvedCount: 2,
      unresolvedActiveCount: 1,
      unresolvedOutdatedCount: 1,
      resolvedCount: 1,
      resolvedOutdatedCount: 0,
      reviewCount: 1,
      totalReviewCount: 3,
      changesRequestedReviewCount: 1,
      issueCommentCount: 1,
      totalIssueCommentCount: 2,
    });
    expect(report.threads.map((t) => t.id)).toEqual(["PRRT_1", "PRRT_2"]);
    expect(report.threads.map((t) => t.status)).toEqual([
      "unresolved",
      "unresolved-outdated",
    ]);
    expect(report.reviews.map((r) => r.id)).toEqual(["PRR_2"]);
    expect(report.issueComments.map((c) => c.id)).toEqual(["IC_1"]);

    const md = formatReviewMarkdown(report, { includeMergePreview: true });
    expect(md).toContain("# PR #3720:");
    expect(md).toContain("`scripts/ci/check-pr-sections.mjs:120`");
    expect(md).toContain("(active, @reviewer-a [2 comments])");
    expect(md).toContain("`.github/workflows/pr-contract.yml:28`");
    expect(md).toContain("(outdated, @reviewer-b)");
    expect(md).toContain("## Top-Level Reviews");
    expect(md).toContain(
      "- [ ] `CHANGES_REQUESTED` (@reviewer-d): Please cover desktop shell paths in check-pr-sections.",
    );
    expect(md).toContain(
      `gh pr merge 3720 --repo oldwinter/linger --squash --match-head-commit ${VALID_SHA}`,
    );
    expect(md).toContain("2 unresolved review thread(s) remain");
    expect(md).toContain("owner explicitly authorizes merging");
  });

  it("supports includeResolved, outdatedOnly, and includeMinimized filters", () => {
    const sampleThreads = [
      {
        id: "t1",
        isResolved: false,
        isOutdated: false,
        path: "a.ts",
        line: 1,
        comments: [],
      },
      {
        id: "t2",
        isResolved: false,
        isOutdated: true,
        path: "b.ts",
        line: 2,
        comments: [],
      },
      {
        id: "t3",
        isResolved: true,
        isOutdated: true,
        path: "c.ts",
        line: 3,
        comments: [],
      },
    ];

    expect(
      filterReviewThreads(sampleThreads, { includeResolved: true }).threads.map(
        (t) => t.id,
      ),
    ).toEqual(["t1", "t2", "t3"]);
    expect(
      filterReviewThreads(sampleThreads, { outdatedOnly: true }).threads.map(
        (t) => t.id,
      ),
    ).toEqual(["t2"]);
    expect(
      filterReviewThreads(sampleThreads, {
        includeResolved: true,
        outdatedOnly: true,
      }).threads.map((t) => t.id),
    ).toEqual(["t2", "t3"]);

    const comments = [
      { id: "c1", isMinimized: false },
      { id: "c2", isMinimized: true },
    ];
    expect(filterIssueComments(comments).map((c) => c.id)).toEqual(["c1"]);
    expect(
      filterIssueComments(comments, { includeMinimized: true }).map(
        (c) => c.id,
      ),
    ).toEqual(["c1", "c2"]);
  });

  it("fails closed on stalled or repeating pagination cursors", async () => {
    const loopingRunner = async () => ({
      data: {
        repository: {
          pullRequest: {
            number: 1,
            headRefOid: VALID_SHA,
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: "same-cursor" },
              nodes: [],
            },
          },
        },
      },
    });

    await expect(
      collectPaginatedReviewData({
        owner: "oldwinter",
        name: "linger",
        prNumber: 1,
        runGraphql: loopingRunner,
      }),
    ).rejects.toThrow(/repeated cursor/);
  });

  it("builds read-only head-locked merge previews and detects blockers", () => {
    const ready = buildAtomicMergePreview({
      repo: "oldwinter/linger",
      prNumber: 42,
      headRefOid: VALID_SHA,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      unresolvedCount: 0,
      mergeMethod: "squash",
    });
    expect(ready).toEqual({
      readOnly: true,
      requiresOwnerAuthorization: true,
      ready: true,
      mergeMethod: "squash",
      headRefOid: VALID_SHA,
      blockers: [],
      command: `gh pr merge 42 --repo oldwinter/linger --squash --match-head-commit ${VALID_SHA}`,
    });

    const blocked = buildAtomicMergePreview({
      repo: "oldwinter/linger",
      prNumber: 42,
      headRefOid: "not-a-sha",
      state: "CLOSED",
      isDraft: true,
      mergeable: "CONFLICTING",
      reviewDecision: "CHANGES_REQUESTED",
      unresolvedCount: 3,
      mergeMethod: "rebase",
    });
    expect(blocked.readOnly).toBe(true);
    expect(blocked.ready).toBe(false);
    expect(blocked.command).toBeNull();
    expect(blocked.blockers).toHaveLength(6);
    expect(blocked.blockers.some((b) => b.includes("CHANGES_REQUESTED"))).toBe(
      true,
    );

    const unknownMergeability = buildAtomicMergePreview({
      repo: "oldwinter/linger",
      prNumber: 42,
      headRefOid: VALID_SHA,
      state: "OPEN",
      isDraft: false,
      mergeable: "UNKNOWN",
      reviewDecision: null,
      unresolvedCount: 0,
    });
    expect(unknownMergeability.ready).toBe(false);
    expect(unknownMergeability.blockers).toEqual([
      "PR mergeability is UNKNOWN (GitHub has not confirmed a clean merge yet)",
    ]);
  });

  it("blocks merge preview via buildReviewReport on CHANGES_REQUESTED, UNKNOWN mergeable, or un-superseded top-level reviews", () => {
    const basePr = {
      number: 3720,
      title: "Test PR",
      url: "https://github.com/oldwinter/linger/pull/3720",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      reviewDecision: null as string | null,
      headRefName: "feat/test",
      headRefOid: VALID_SHA,
      baseRefName: "main",
    };

    const changesRequestedDecision = buildReviewReport(
      {
        pullRequest: { ...basePr, reviewDecision: "CHANGES_REQUESTED" },
        reviewThreads: [],
        issueComments: [],
        reviews: [
          {
            id: "PRR_10",
            state: "CHANGES_REQUESTED",
            author: "reviewer-x",
            body: "Top-level blocker without inline threads.",
            url: "https://github.com/oldwinter/linger/pull/3720#pullrequestreview-10",
          },
        ],
        pagination: { threadPages: 1, commentPages: 1, reviewPages: 1 },
      },
      { repo: "oldwinter/linger" },
    );
    expect(changesRequestedDecision.mergePreview.ready).toBe(false);
    expect(changesRequestedDecision.mergePreview.blockers).toContain(
      "Review decision is CHANGES_REQUESTED",
    );
    expect(changesRequestedDecision.reviews).toHaveLength(1);

    const unknownMergeableReport = buildReviewReport(
      {
        pullRequest: { ...basePr, mergeable: "UNKNOWN" },
        reviewThreads: [],
        issueComments: [],
        reviews: [],
        pagination: { threadPages: 1, commentPages: 1, reviewPages: 1 },
      },
      { repo: "oldwinter/linger" },
    );
    expect(unknownMergeableReport.mergePreview.ready).toBe(false);
    expect(
      unknownMergeableReport.mergePreview.blockers.some((b) =>
        b.includes("UNKNOWN"),
      ),
    ).toBe(true);

    // Without branch protection, reviewDecision can be null while a reviewer
    // still has an active CHANGES_REQUESTED review; a later APPROVED review by
    // the same author clears the blocker.
    const activeReviewNoBranchProtection = buildReviewReport(
      {
        pullRequest: basePr,
        reviewThreads: [],
        issueComments: [],
        reviews: [
          {
            id: "PRR_11",
            state: "CHANGES_REQUESTED",
            author: "reviewer-y",
            body: "",
            url: "",
          },
        ],
        pagination: { threadPages: 1, commentPages: 1, reviewPages: 1 },
      },
      { repo: "oldwinter/linger" },
    );
    expect(activeReviewNoBranchProtection.mergePreview.ready).toBe(false);
    expect(activeReviewNoBranchProtection.reviews).toHaveLength(1);

    const clearedByFollowupApproval = buildReviewReport(
      {
        pullRequest: basePr,
        reviewThreads: [],
        issueComments: [],
        reviews: [
          {
            id: "PRR_11",
            state: "CHANGES_REQUESTED",
            author: "reviewer-y",
            body: "Fix edge case.",
            url: "",
          },
          {
            id: "PRR_12",
            state: "APPROVED",
            author: "reviewer-y",
            body: "LGTM now.",
            url: "",
          },
        ],
        pagination: { threadPages: 1, commentPages: 1, reviewPages: 1 },
      },
      { repo: "oldwinter/linger" },
    );
    expect(clearedByFollowupApproval.mergePreview.ready).toBe(true);
    expect(
      filterTopLevelReviews([
        { id: "r1", state: "PENDING", body: "draft" },
        { id: "r2", state: "COMMENTED", body: "   " },
        { id: "r3", state: "COMMENTED", body: "Good summary." },
        { id: "r4", state: "CHANGES_REQUESTED", body: "" },
        { id: "r5", state: "DISMISSED", body: "Dismissed." },
      ]).map((r) => r.id),
    ).toEqual(["r3", "r4"]);
  });

  it("parses CLI arguments strictly and exposes read-only --help output", () => {
    expect(parseRepoSlug("oldwinter/linger")).toEqual({
      owner: "oldwinter",
      name: "linger",
      slug: "oldwinter/linger",
    });
    expect(() => parseRepoSlug("invalid")).toThrow();

    const parsed = parseCliArgs([
      "--pr",
      "123",
      "--json",
      "--merge-preview",
      "--merge-method",
      "rebase",
    ]);
    expect(parsed).toMatchObject({
      repo: DEFAULT_REPO,
      prNumber: 123,
      format: "json",
      mergePreview: true,
      mergeMethod: "rebase",
    });

    expect(() => parseCliArgs([])).toThrow(/--pr/);
    expect(() => parseCliArgs(["--pr", "0"])).toThrow();
    expect(() =>
      parseCliArgs(["--pr", "1", "--merge-method", "fast-forward"]),
    ).toThrow();

    const helpRun = spawnSync(process.execPath, [CLI_PATH, "--help"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(helpRun.status).toBe(0);
    expect(helpRun.stdout).toContain("--match-head-commit");
    expect(helpRun.stdout).toContain("Never executes merges");
  });
});
