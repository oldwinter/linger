// Resolves the cumulative diff baseline for a `push` CI run on main so
// coalesced or failed intermediate pushes never drop checks or cache saves.
// Uses only Node.js built-in modules because CI's `changes` job runs before
// `pnpm install`.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const ZERO_SHA = "0000000000000000000000000000000000000000";
export const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const DEFAULT_MAX_RETRY_DELAY_MS = 15_000;

function isRetryableHttpResponse(response) {
  if (response.status >= 500 || response.status === 429) {
    return true;
  }
  if (response.status !== 403) {
    return false;
  }
  const retryAfter = response.headers?.get?.("retry-after")?.trim();
  if (retryAfter) {
    return true;
  }
  const remaining = response.headers?.get?.("x-ratelimit-remaining")?.trim();
  return remaining === "0";
}

function computeRetryDelayMs(response, attempt, retryDelayMs, maxRetryDelayMs) {
  if (retryDelayMs <= 0) {
    return 0;
  }
  const backoffMs = retryDelayMs * attempt;
  const retryAfter = response.headers?.get?.("retry-after")?.trim();
  if (!retryAfter) {
    return Math.min(maxRetryDelayMs, backoffMs);
  }
  let headerMs = Number.NaN;
  if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
    headerMs = Math.ceil(Number(retryAfter) * 1000);
  } else {
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      headerMs = Math.max(0, parsedDate - Date.now());
    }
  }
  if (!Number.isFinite(headerMs) || headerMs <= 0) {
    return Math.min(maxRetryDelayMs, backoffMs);
  }
  return Math.min(maxRetryDelayMs, Math.max(backoffMs, headerMs));
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultGit(args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

// Resolves `{ mode: "diff" | "all", base: "<40-hex-sha>" }` for a push run.
// By default fails closed by throwing when a trustworthy cumulative baseline
// cannot be confirmed from GitHub Actions, preventing a subsequent push from
// advancing the baseline over an earlier failed or coalesced merge. When
// `fallbackAll` is true, API/lookup failures fail closed by returning
// `{ mode: "all", base: canonicalBefore, fallbackReason }` so main pushes run
// every check instead of aborting without coverage.
export async function resolvePushBase({
  apiUrl,
  before,
  fallbackAll = false,
  fetchImpl = globalThis.fetch,
  git = defaultGit,
  headSha,
  maxAttempts = 3,
  maxPages = 5,
  maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
  perPage = 100,
  refName,
  repo,
  retryDelayMs = 1000,
  runId,
  sleep = defaultSleep,
  timeoutMs = 10_000,
  token,
}) {
  const head = git(["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  const effectiveHead =
    headSha && SHA_PATTERN.test(headSha)
      ? headSha.toLowerCase()
      : head.toLowerCase();

  const isAncestor = (sha) => {
    if (typeof sha !== "string" || !SHA_PATTERN.test(sha) || sha === ZERO_SHA) {
      return false;
    }
    try {
      git(["merge-base", "--is-ancestor", sha, head]);
      return true;
    } catch {
      return false;
    }
  };

  // Brand-new branch, shallow clone missing `before`, or force-push where no
  // ancestor `before` commit exists in git: run every check with base=HEAD.
  if (!before || before === ZERO_SHA || !isAncestor(before)) {
    return { mode: "all", base: head };
  }

  const canonicalBefore = git([
    "rev-parse",
    "--verify",
    `${before}^{commit}`,
  ]).trim();

  const lookupError = (message, cause) => {
    if (fallbackAll) {
      return { mode: "all", base: canonicalBefore, fallbackReason: message };
    }
    throw cause ? new Error(message, { cause }) : new Error(message);
  };

  if (!token || !apiUrl || !repo || !refName) {
    return lookupError(
      "Missing GitHub Actions API environment for cumulative push baseline lookup",
    );
  }

  const baseUrl =
    `${apiUrl.replace(/\/$/, "")}/repos/${repo}/actions/workflows/ci.yml/runs` +
    `?branch=${encodeURIComponent(refName)}&event=push&status=success&per_page=${perPage}`;
  const attempts = Math.max(1, maxAttempts);
  const pageLimit = Math.max(1, maxPages);
  const currentRunId =
    runId !== undefined && runId !== null ? String(runId) : "";

  for (let page = 1; page <= pageLimit; page += 1) {
    const url = `${baseUrl}&page=${page}`;

    let response;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        response = await fetchImpl(url, {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "X-GitHub-Api-Version": "2022-11-28",
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (attempt < attempts) {
          await sleep(retryDelayMs * attempt);
          continue;
        }
        return lookupError(
          `GitHub Actions workflow runs lookup failed after ${attempts} attempts: ${error instanceof Error ? error.message : String(error)}`,
          error,
        );
      }

      if (isRetryableHttpResponse(response) && attempt < attempts) {
        await sleep(
          computeRetryDelayMs(response, attempt, retryDelayMs, maxRetryDelayMs),
        );
        continue;
      }
      break;
    }

    if (!response || !response.ok) {
      return lookupError(
        `GitHub Actions workflow runs lookup failed with HTTP ${response?.status ?? "unknown"}`,
      );
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      return lookupError(
        `GitHub Actions workflow runs lookup returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }

    if (!Array.isArray(data?.workflow_runs)) {
      return lookupError(
        "GitHub Actions workflow runs lookup returned a payload without a workflow_runs array",
      );
    }

    const runs = data.workflow_runs;
    const candidates = runs.filter((run) => {
      if (!run || typeof run !== "object") return false;
      if (currentRunId && String(run.id) === currentRunId) return false;
      if (run.conclusion !== "success") return false;
      if (
        typeof run.head_sha !== "string" ||
        !SHA_PATTERN.test(run.head_sha) ||
        run.head_sha === ZERO_SHA
      ) {
        return false;
      }
      const sha = run.head_sha.toLowerCase();
      if (sha === effectiveHead || sha === head.toLowerCase()) return false;
      return true;
    });

    for (const run of candidates) {
      if (isAncestor(run.head_sha)) {
        const base = git([
          "rev-parse",
          "--verify",
          `${run.head_sha}^{commit}`,
        ]).trim();
        return { mode: "diff", base };
      }
    }

    // All successful push runs on this branch have been exhausted without an
    // ancestor success (first CI run, shallow history missing prior success,
    // recovery after an initial failure, or all prior successes predating a
    // force-push): run every check while preserving the verified `before`
    // ancestor for changed-file gates.
    if (runs.length < perPage) {
      return { mode: "all", base: canonicalBefore };
    }
  }

  return lookupError(
    `No prior successful ancestor push run found across ${pageLimit} full pages (${pageLimit * perPage} runs); refusing to advance the baseline`,
  );
}

export function parseCliArgs(argv, env = process.env) {
  const options = {
    apiUrl: env.API_URL,
    before: env.PUSH_BEFORE,
    fallbackAll: false,
    headSha: env.HEAD_SHA,
    refName: env.REF_NAME,
    repo: env.REPO,
    runId: env.RUN_ID,
    token: env.GH_TOKEN,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      index += 1;
      if (index >= argv.length) {
        throw new Error(`${arg} requires a value`);
      }
      return argv[index];
    };
    switch (arg) {
      case "--api-url":
        options.apiUrl = nextValue();
        break;
      case "--before":
        options.before = nextValue();
        break;
      case "--head-sha":
        options.headSha = nextValue();
        break;
      case "--ref-name":
        options.refName = nextValue();
        break;
      case "--repo":
        options.repo = nextValue();
        break;
      case "--run-id":
        options.runId = nextValue();
        break;
      case "--token":
        options.token = nextValue();
        break;
      case "--fallback-all":
        options.fallbackAll = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::${message}\n`);
    process.exit(2);
  }
  try {
    const result = await resolvePushBase(options);
    if (result.fallbackReason) {
      process.stderr.write(
        `::warning::${result.fallbackReason}; failing closed to mode=all\n`,
      );
    }
    process.stdout.write(`mode=${result.mode}\nbase=${result.base}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`::error::${message}\n`);
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
