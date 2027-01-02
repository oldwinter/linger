#!/usr/bin/env node
// Paginates GitHub GraphQL reviewThreads and issue comments for a pull request,
// emits structured JSON or a concise Markdown checklist, and optionally builds
// a read-only `--match-head-commit` atomic merge command preview.
//
// Uses only Node.js built-ins + `gh api graphql`. Never executes `gh pr merge`.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_REPO = "oldwinter/linger";
export const DEFAULT_MAX_PAGES = 20;
export const SHA_PATTERN = /^[0-9a-f]{40}$/i;
export const ALLOWED_MERGE_METHODS = new Set(["squash", "merge", "rebase"]);

export const REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      title
      url
      state
      isDraft
      mergeable
      reviewDecision
      headRefName
      headRefOid
      baseRefName
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          isCollapsed
          path
          line
          originalLine
          startLine
          diffSide
          comments(first: 50) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              databaseId
              url
              body
              createdAt
              updatedAt
              author {
                login
              }
            }
          }
        }
      }
    }
  }
}
`;

export const THREAD_COMMENTS_QUERY = `
query($threadId: ID!, $cursor: String) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          databaseId
          url
          body
          createdAt
          updatedAt
          author {
            login
          }
        }
      }
    }
  }
}
`;

export const PR_COMMENTS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          databaseId
          url
          body
          createdAt
          updatedAt
          isMinimized
          author {
            login
          }
        }
      }
    }
  }
}
`;

export const PR_REVIEWS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviews(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          databaseId
          url
          state
          body
          submittedAt
          commit {
            oid
          }
          author {
            login
          }
        }
      }
    }
  }
}
`;

export function parseRepoSlug(repo) {
  const trimmed = String(repo ?? "").trim();
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid --repo value "${repo}" (expected "<owner>/<name>")`,
    );
  }
  return { owner: match[1], name: match[2], slug: `${match[1]}/${match[2]}` };
}

export function defaultRunGraphql(query, variables = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "number" || typeof value === "boolean") {
      args.push("-F", `${key}=${value}`);
    } else {
      args.push("-f", `${key}=${String(value)}`);
    }
  }

  const stdout = execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });

  const parsed = JSON.parse(stdout);
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    const messages = parsed.errors
      .map((err) => err?.message ?? String(err))
      .join("; ");
    throw new Error(`GitHub GraphQL error: ${messages}`);
  }
  return parsed;
}

function advanceCursor(pageInfo, seenCursors, label) {
  if (!pageInfo?.hasNextPage) return null;
  const nextCursor = pageInfo.endCursor;
  if (typeof nextCursor !== "string" || nextCursor.length === 0) {
    throw new Error(
      `Pagination error for ${label}: hasNextPage is true without endCursor`,
    );
  }
  if (seenCursors.has(nextCursor)) {
    throw new Error(
      `Pagination error for ${label}: repeated cursor "${nextCursor}"`,
    );
  }
  seenCursors.add(nextCursor);
  return nextCursor;
}

function normalizeComment(raw) {
  return {
    id: raw?.id ?? "",
    databaseId: raw?.databaseId ?? null,
    url: raw?.url ?? "",
    author: raw?.author?.login ?? "ghost",
    body: String(raw?.body ?? ""),
    createdAt: raw?.createdAt ?? "",
    updatedAt: raw?.updatedAt ?? "",
    ...(typeof raw?.isMinimized === "boolean"
      ? { isMinimized: raw.isMinimized }
      : {}),
  };
}

function normalizeReview(raw) {
  return {
    id: raw?.id ?? "",
    databaseId: raw?.databaseId ?? null,
    url: raw?.url ?? "",
    state: raw?.state ?? "COMMENTED",
    author: raw?.author?.login ?? "ghost",
    body: String(raw?.body ?? ""),
    submittedAt: raw?.submittedAt ?? "",
    commitOid: raw?.commit?.oid ?? "",
  };
}

/**
 * Paginates all reviewThreads (including multi-page thread comment histories),
 * top-level PR comments, and top-level PR reviews via an injectable GraphQL
 * runner.
 */
export async function collectPaginatedReviewData({
  owner,
  name,
  prNumber,
  runGraphql = defaultRunGraphql,
  maxPages = DEFAULT_MAX_PAGES,
}) {
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`PR number must be a positive integer (got ${prNumber})`);
  }

  let pullRequest = null;
  const rawThreads = [];
  const seenThreadCursors = new Set();
  let threadCursor = null;
  let threadPages = 0;

  while (true) {
    threadPages += 1;
    if (threadPages > maxPages) {
      throw new Error(
        `Exceeded maxPages (${maxPages}) while paginating reviewThreads for PR #${prNumber}`,
      );
    }

    const response = await runGraphql(REVIEW_THREADS_QUERY, {
      owner,
      name,
      number: prNumber,
      cursor: threadCursor,
    });
    const pr = response?.data?.repository?.pullRequest;
    if (!pr) {
      throw new Error(`Pull request ${owner}/${name}#${prNumber} not found`);
    }

    if (!pullRequest) {
      pullRequest = {
        number: pr.number,
        title: pr.title ?? "",
        url: pr.url ?? "",
        state: pr.state ?? "UNKNOWN",
        isDraft: Boolean(pr.isDraft),
        mergeable: pr.mergeable ?? "UNKNOWN",
        reviewDecision: pr.reviewDecision ?? null,
        headRefName: pr.headRefName ?? "",
        headRefOid: pr.headRefOid ?? "",
        baseRefName: pr.baseRefName ?? "",
      };
    }

    const connection = pr.reviewThreads;
    const nodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
    for (const node of nodes) {
      if (!node) continue;
      const threadComments = Array.isArray(node.comments?.nodes)
        ? [...node.comments.nodes]
        : [];
      const seenSubCursors = new Set();
      let subCursor = advanceCursor(
        node.comments?.pageInfo,
        seenSubCursors,
        `thread ${node.id ?? "unknown"} comments`,
      );
      let subPages = 1;
      while (subCursor) {
        subPages += 1;
        if (subPages > maxPages) {
          throw new Error(
            `Exceeded maxPages (${maxPages}) while paginating comments on thread ${node.id}`,
          );
        }
        const subResponse = await runGraphql(THREAD_COMMENTS_QUERY, {
          threadId: node.id,
          cursor: subCursor,
        });
        const subConn = subResponse?.data?.node?.comments;
        const subNodes = Array.isArray(subConn?.nodes) ? subConn.nodes : [];
        threadComments.push(...subNodes);
        subCursor = advanceCursor(
          subConn?.pageInfo,
          seenSubCursors,
          `thread ${node.id ?? "unknown"} comments`,
        );
      }

      rawThreads.push({
        id: node.id ?? "",
        isResolved: Boolean(node.isResolved),
        isOutdated: Boolean(node.isOutdated),
        isCollapsed: Boolean(node.isCollapsed),
        path: node.path ?? "",
        line: node.line ?? node.originalLine ?? null,
        originalLine: node.originalLine ?? null,
        startLine: node.startLine ?? null,
        diffSide: node.diffSide ?? null,
        comments: threadComments.map(normalizeComment),
      });
    }

    threadCursor = advanceCursor(
      connection?.pageInfo,
      seenThreadCursors,
      `PR #${prNumber} reviewThreads`,
    );
    if (!threadCursor) break;
  }

  const issueComments = [];
  const seenCommentCursors = new Set();
  let commentCursor = null;
  let commentPages = 0;

  while (true) {
    commentPages += 1;
    if (commentPages > maxPages) {
      throw new Error(
        `Exceeded maxPages (${maxPages}) while paginating PR comments for PR #${prNumber}`,
      );
    }

    const response = await runGraphql(PR_COMMENTS_QUERY, {
      owner,
      name,
      number: prNumber,
      cursor: commentCursor,
    });
    const connection = response?.data?.repository?.pullRequest?.comments;
    const nodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
    for (const node of nodes) {
      if (node) issueComments.push(normalizeComment(node));
    }

    commentCursor = advanceCursor(
      connection?.pageInfo,
      seenCommentCursors,
      `PR #${prNumber} issue comments`,
    );
    if (!commentCursor) break;
  }

  const reviews = [];
  const seenReviewCursors = new Set();
  let reviewCursor = null;
  let reviewPages = 0;

  while (true) {
    reviewPages += 1;
    if (reviewPages > maxPages) {
      throw new Error(
        `Exceeded maxPages (${maxPages}) while paginating PR reviews for PR #${prNumber}`,
      );
    }

    const response = await runGraphql(PR_REVIEWS_QUERY, {
      owner,
      name,
      number: prNumber,
      cursor: reviewCursor,
    });
    const connection = response?.data?.repository?.pullRequest?.reviews;
    const nodes = Array.isArray(connection?.nodes) ? connection.nodes : [];
    for (const node of nodes) {
      if (node) reviews.push(normalizeReview(node));
    }

    reviewCursor = advanceCursor(
      connection?.pageInfo,
      seenReviewCursors,
      `PR #${prNumber} reviews`,
    );
    if (!reviewCursor) break;
  }

  return {
    pullRequest,
    reviewThreads: rawThreads,
    issueComments,
    reviews,
    pagination: {
      threadPages,
      commentPages,
      reviewPages,
    },
  };
}

export function classifyThreadStatus(thread) {
  if (thread.isResolved) {
    return thread.isOutdated ? "resolved-outdated" : "resolved";
  }
  return thread.isOutdated ? "unresolved-outdated" : "unresolved";
}

export function filterReviewThreads(threads, options = {}) {
  const { includeResolved = false, outdatedOnly = false } = options;

  const summary = {
    totalThreads: threads.length,
    unresolvedCount: 0,
    unresolvedActiveCount: 0,
    unresolvedOutdatedCount: 0,
    resolvedCount: 0,
    resolvedOutdatedCount: 0,
  };

  const enriched = threads.map((thread) => {
    const status = classifyThreadStatus(thread);
    if (thread.isResolved) {
      summary.resolvedCount += 1;
      if (thread.isOutdated) summary.resolvedOutdatedCount += 1;
    } else {
      summary.unresolvedCount += 1;
      if (thread.isOutdated) summary.unresolvedOutdatedCount += 1;
      else summary.unresolvedActiveCount += 1;
    }

    const comments = Array.isArray(thread.comments) ? thread.comments : [];
    const firstComment = comments[0] ?? null;
    const latestComment = comments[comments.length - 1] ?? null;

    return {
      ...thread,
      status,
      commentCount: comments.length,
      url: firstComment?.url ?? "",
      firstAuthor: firstComment?.author ?? "unknown",
      latestAuthor: latestComment?.author ?? "unknown",
      firstComment,
      latestComment,
    };
  });

  const filtered = enriched.filter((thread) => {
    if (!includeResolved && thread.isResolved) return false;
    if (outdatedOnly && !thread.isOutdated) return false;
    return true;
  });

  return { threads: filtered, summary };
}

export function filterIssueComments(comments, options = {}) {
  const { includeMinimized = false } = options;
  return comments.filter((comment) => includeMinimized || !comment.isMinimized);
}

export function filterTopLevelReviews(reviews, options = {}) {
  const { includeDismissed = false, includeEmpty = false } = options;
  return (Array.isArray(reviews) ? reviews : []).filter((review) => {
    if (review.state === "PENDING") return false;
    if (!includeDismissed && review.state === "DISMISSED") return false;
    if (includeEmpty) return true;
    return (
      String(review.body ?? "").trim().length > 0 ||
      review.state === "CHANGES_REQUESTED"
    );
  });
}

function countActiveChangesRequestedAuthors(reviews) {
  const latestDecisionByAuthor = new Map();
  for (const review of Array.isArray(reviews) ? reviews : []) {
    if (
      review.state === "APPROVED" ||
      review.state === "CHANGES_REQUESTED" ||
      review.state === "DISMISSED"
    ) {
      latestDecisionByAuthor.set(review.author ?? "ghost", review.state);
    }
  }
  let count = 0;
  for (const state of latestDecisionByAuthor.values()) {
    if (state === "CHANGES_REQUESTED") count += 1;
  }
  return count;
}

/**
 * Generates a read-only `gh pr merge --match-head-commit <sha>` command preview
 * plus merge-readiness blockers. Never executes any mutating command.
 */
export function buildAtomicMergePreview({
  repo,
  prNumber,
  headRefOid,
  state = "OPEN",
  isDraft = false,
  mergeable = "MERGEABLE",
  reviewDecision = null,
  unresolvedCount = 0,
  activeChangesRequestedReviews = 0,
  mergeMethod = "squash",
}) {
  if (!ALLOWED_MERGE_METHODS.has(mergeMethod)) {
    throw new Error(
      `Invalid merge method "${mergeMethod}" (expected squash, merge, or rebase)`,
    );
  }
  const { slug } = parseRepoSlug(repo);
  const sha = String(headRefOid ?? "").trim();
  const hasValidSha = SHA_PATTERN.test(sha);
  const blockers = [];

  if (state !== "OPEN") {
    blockers.push(`PR state is ${state} (expected OPEN)`);
  }
  if (isDraft) {
    blockers.push("PR is still marked as Draft");
  }
  if (reviewDecision === "CHANGES_REQUESTED") {
    blockers.push("Review decision is CHANGES_REQUESTED");
  } else if (reviewDecision === "REVIEW_REQUIRED") {
    blockers.push(
      "Review decision is REVIEW_REQUIRED (approving review required before merge)",
    );
  } else if (
    reviewDecision !== "APPROVED" &&
    activeChangesRequestedReviews > 0
  ) {
    blockers.push(
      `${activeChangesRequestedReviews} reviewer(s) have an active CHANGES_REQUESTED review`,
    );
  }
  if (unresolvedCount > 0) {
    blockers.push(`${unresolvedCount} unresolved review thread(s) remain`);
  }
  if (mergeable === "CONFLICTING") {
    blockers.push("PR has merge conflicts against the base branch");
  } else if (mergeable === "UNKNOWN") {
    blockers.push(
      "PR mergeability is UNKNOWN (GitHub has not confirmed a clean merge yet)",
    );
  } else if (mergeable !== "MERGEABLE") {
    blockers.push(`PR mergeable state is ${mergeable} (expected MERGEABLE)`);
  }
  if (!hasValidSha) {
    blockers.push("Missing a valid 40-character head commit SHA");
  }

  const command = hasValidSha
    ? `gh pr merge ${prNumber} --repo ${slug} --${mergeMethod} --match-head-commit ${sha}`
    : null;

  return {
    readOnly: true,
    requiresOwnerAuthorization: true,
    ready: blockers.length === 0,
    mergeMethod,
    headRefOid: sha,
    blockers,
    command,
  };
}

function summarizeSnippet(body, maxLength = 140) {
  const singleLine = String(body ?? "")
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\s+/g, " ")
    .trim();
  if (!singleLine) return "(empty comment)";
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, maxLength - 3)}...`;
}

export function buildReviewReport(data, options = {}) {
  const {
    repo,
    includeResolved = false,
    outdatedOnly = false,
    includeMinimized = false,
    mergeMethod = "squash",
  } = options;

  const { threads, summary } = filterReviewThreads(data.reviewThreads, {
    includeResolved,
    outdatedOnly,
  });
  const issueComments = filterIssueComments(data.issueComments, {
    includeMinimized,
  });
  const rawReviews = Array.isArray(data.reviews) ? data.reviews : [];
  const reviews = filterTopLevelReviews(rawReviews);
  const activeChangesRequestedReviews =
    countActiveChangesRequestedAuthors(rawReviews);
  const mergePreview = buildAtomicMergePreview({
    repo,
    prNumber: data.pullRequest.number,
    headRefOid: data.pullRequest.headRefOid,
    state: data.pullRequest.state,
    isDraft: data.pullRequest.isDraft,
    mergeable: data.pullRequest.mergeable,
    reviewDecision: data.pullRequest.reviewDecision ?? null,
    unresolvedCount: summary.unresolvedCount,
    activeChangesRequestedReviews,
    mergeMethod,
  });

  return {
    repo,
    pullRequest: data.pullRequest,
    summary: {
      ...summary,
      reviewCount: reviews.length,
      totalReviewCount: rawReviews.length,
      changesRequestedReviewCount: activeChangesRequestedReviews,
      issueCommentCount: issueComments.length,
      totalIssueCommentCount: data.issueComments.length,
    },
    pagination: data.pagination,
    threads,
    reviews,
    issueComments,
    mergePreview,
  };
}

export function formatReviewMarkdown(report, options = {}) {
  const { includeMergePreview = false, includeResolved = false } = options;
  const pr = report.pullRequest;
  const s = report.summary;
  const reviews = Array.isArray(report.reviews) ? report.reviews : [];
  const reviewCount = s.reviewCount ?? reviews.length;
  const totalReviewCount = s.totalReviewCount ?? reviews.length;
  const lines = [
    `# PR #${pr.number}: ${pr.title}`,
    "",
    `- **Repository**: \`${report.repo}\``,
    `- **URL**: ${pr.url || "(unavailable)"}`,
    `- **State**: \`${pr.state}\`${pr.isDraft ? " (draft)" : ""} | **Mergeable**: \`${pr.mergeable}\` | **Review decision**: \`${pr.reviewDecision ?? "NONE"}\` | **Head SHA**: \`${pr.headRefOid}\``,
    `- **Review threads**: ${s.unresolvedCount} unresolved (${s.unresolvedActiveCount} active, ${s.unresolvedOutdatedCount} outdated) / ${s.totalThreads} total`,
    `- **Top-level reviews**: ${reviewCount} non-empty/actionable (${totalReviewCount} total)`,
    `- **PR comments**: ${s.issueCommentCount} active (${s.totalIssueCommentCount} total)`,
    "",
    includeResolved
      ? "## Review Threads"
      : "## Unresolved Review Threads Checklist",
    "",
  ];

  if (report.threads.length === 0) {
    lines.push("- None.");
  } else {
    for (const thread of report.threads) {
      const box = thread.isResolved ? "x" : " ";
      const location = thread.line
        ? `${thread.path}:${thread.line}`
        : thread.path || "(general)";
      const tag = thread.isOutdated ? "outdated" : "active";
      const snippet = summarizeSnippet(thread.firstComment?.body);
      const linkSuffix = thread.url ? ` ([thread](${thread.url}))` : "";
      const repliesNote =
        thread.commentCount > 1 ? ` [${thread.commentCount} comments]` : "";
      lines.push(
        `- [${box}] \`${location}\` (${tag}, @${thread.firstAuthor}${repliesNote}): ${snippet}${linkSuffix}`,
      );
    }
  }

  lines.push("", "## Top-Level Reviews", "");
  if (reviews.length === 0) {
    lines.push("- None.");
  } else {
    for (const review of reviews) {
      const snippet = review.body.trim()
        ? summarizeSnippet(review.body)
        : "(changes requested with no summary text)";
      const linkSuffix = review.url ? ` ([review](${review.url}))` : "";
      const prefix = review.state === "CHANGES_REQUESTED" ? "- [ ]" : "-";
      lines.push(
        `${prefix} \`${review.state}\` (@${review.author}): ${snippet}${linkSuffix}`,
      );
    }
  }

  lines.push("", "## PR Comments", "");
  if (report.issueComments.length === 0) {
    lines.push("- None.");
  } else {
    for (const comment of report.issueComments) {
      const snippet = summarizeSnippet(comment.body);
      const linkSuffix = comment.url ? ` ([comment](${comment.url}))` : "";
      lines.push(`- @${comment.author}: ${snippet}${linkSuffix}`);
    }
  }

  if (includeMergePreview) {
    const mp = report.mergePreview;
    lines.push("", "## Atomic Merge Preview (Read-Only)", "");
    lines.push(
      `- **Ready**: ${mp.ready ? "Yes (subject to green CI and owner authorization)" : "No"}`,
    );
    if (mp.blockers.length > 0) {
      for (const blocker of mp.blockers) {
        lines.push(`- **Blocker**: ${blocker}`);
      }
    }
    if (mp.command) {
      lines.push(
        "",
        "Run only after CI is green and the owner explicitly authorizes merging:",
        "",
        "```bash",
        mp.command,
        "```",
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function parseCliArgs(argv) {
  const opts = {
    repo: DEFAULT_REPO,
    prNumber: null,
    format: "markdown",
    includeResolved: false,
    outdatedOnly: false,
    includeMinimized: false,
    mergePreview: false,
    mergeMethod: "squash",
    maxPages: DEFAULT_MAX_PAGES,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case "--repo":
        opts.repo = parseRepoSlug(next()).slug;
        break;
      case "--pr": {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--pr must be a positive integer");
        }
        opts.prNumber = value;
        break;
      }
      case "--format": {
        const value = next();
        if (value !== "markdown" && value !== "json") {
          throw new Error(
            `--format must be "markdown" or "json" (got "${value}")`,
          );
        }
        opts.format = value;
        break;
      }
      case "--json":
        opts.format = "json";
        break;
      case "--include-resolved":
        opts.includeResolved = true;
        break;
      case "--outdated-only":
        opts.outdatedOnly = true;
        break;
      case "--include-minimized":
        opts.includeMinimized = true;
        break;
      case "--merge-preview":
        opts.mergePreview = true;
        break;
      case "--merge-method": {
        const value = next();
        if (!ALLOWED_MERGE_METHODS.has(value)) {
          throw new Error(
            `--merge-method must be squash, merge, or rebase (got "${value}")`,
          );
        }
        opts.mergeMethod = value;
        break;
      }
      case "--max-pages": {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--max-pages must be a positive integer");
        }
        opts.maxPages = value;
        break;
      }
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!opts.help && opts.prNumber === null) {
    throw new Error("--pr <number> is required");
  }

  return opts;
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node .agents/skills/review-and-submit/scripts/pr-review-threads.mjs --pr <number> [options]",
      "",
      "Read-only GraphQL review thread and PR comment inspector. Never executes merges.",
      "",
      "Options:",
      `  --repo <owner/name>            Target repository (default: ${DEFAULT_REPO})`,
      "  --pr <number>                  Pull request number (required)",
      "  --format <markdown|json>       Output format (default: markdown)",
      "  --json                         Shorthand for --format json",
      "  --include-resolved             Include resolved review threads",
      "  --outdated-only                Show only outdated review threads",
      "  --include-minimized            Include minimized top-level PR comments",
      "  --merge-preview                Include read-only --match-head-commit merge command preview",
      "  --merge-method <squash|merge|rebase>  Merge flag for preview command (default: squash)",
      `  --max-pages <n>                Maximum GraphQL pages per connection (default: ${DEFAULT_MAX_PAGES})`,
      "  -h, --help                     Show this help message",
      "",
    ].join("\n"),
  );
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `pr-review-threads: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }

  if (opts.help) {
    printUsage();
    return;
  }

  try {
    const { owner, name, slug } = parseRepoSlug(opts.repo);
    const data = await collectPaginatedReviewData({
      owner,
      name,
      prNumber: opts.prNumber,
      maxPages: opts.maxPages,
    });
    const report = buildReviewReport(data, {
      repo: slug,
      includeResolved: opts.includeResolved,
      outdatedOnly: opts.outdatedOnly,
      includeMinimized: opts.includeMinimized,
      mergeMethod: opts.mergeMethod,
    });
    if (opts.format === "json") {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        formatReviewMarkdown(report, {
          includeMergePreview: opts.mergePreview,
          includeResolved: opts.includeResolved,
        }),
      );
    }
  } catch (error) {
    process.stderr.write(
      `pr-review-threads: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  await main();
}
