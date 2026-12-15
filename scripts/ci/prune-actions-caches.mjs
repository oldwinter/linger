#!/usr/bin/env node
// Prunes stale GitHub Actions caches to keep repository cache usage well under
// the 10 GiB quota and prevent cross-workflow LRU eviction storms.
//
// Uses only Node builtins so it can run on lightweight runners (ubuntu-slim)
// without extra dependencies.
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_API_URL = "https://api.github.com";
const DEFAULT_PER_PAGE = 100;
const MAX_PAGES = 50;

function parseTimestamp(value) {
  if (typeof value !== "string" || value.length === 0) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareNewestFirst(a, b) {
  const createdDiff =
    parseTimestamp(b.created_at) - parseTimestamp(a.created_at);
  if (createdDiff !== 0) return createdDiff;
  return Number(b.id ?? 0) - Number(a.id ?? 0);
}

function findLongestPrefix(key, prefixes) {
  let matched = null;
  for (const prefix of prefixes) {
    if (key.startsWith(prefix)) {
      if (matched === null || prefix.length > matched.length) {
        matched = prefix;
      }
    }
  }
  return matched;
}

function parseNowMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.getTime();
  }
  if (typeof value === "string") {
    const parsed = parseTimestamp(value);
    if (parsed > 0) return parsed;
  }
  return Date.now();
}

/**
 * Computes which caches to keep and which to delete without performing I/O.
 */
export function planCachePrune(caches, options) {
  const {
    ref = "refs/heads/main",
    keep = 1,
    keepLatestPrefixes = [],
    dropPrefixes = [],
    dropIfPresent = [],
    pruneTagCaches = false,
    pruneOrphanedRefs = false,
    activeBranchRefs = null,
    openPullNumbers = null,
    nonRefMaxAgeHours = null,
    now = Date.now(),
    currentRef = "",
  } = options;

  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error(`--keep must be an integer >= 1 (got ${keep})`);
  }

  const normalizedKeepPrefixes = [...new Set(keepLatestPrefixes)].filter(
    Boolean,
  );
  const normalizedDropPrefixes = [...new Set(dropPrefixes)].filter(Boolean);

  const buckets = new Map();
  for (const prefix of normalizedKeepPrefixes) {
    buckets.set(prefix, []);
  }

  const keptIds = new Set();
  const deleteById = new Map();
  let totalBytesBefore = 0;

  for (const cache of caches) {
    totalBytesBefore += Number(cache.size_in_bytes ?? 0);
  }

  // 1. Group target-ref caches by their longest matching --keep-latest prefix.
  for (const cache of caches) {
    if (cache.ref !== ref) continue;
    const key = String(cache.key ?? "");
    const prefix = findLongestPrefix(key, normalizedKeepPrefixes);
    if (prefix !== null) {
      buckets.get(prefix).push(cache);
    }
  }

  for (const [prefix, entries] of buckets.entries()) {
    entries.sort(compareNewestFirst);
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (index < keep) {
        keptIds.add(entry.id);
      } else {
        deleteById.set(entry.id, {
          ...entry,
          reason: `superseded:${prefix}`,
        });
      }
    }
  }

  // Track keys present on target ref after step 1 (all kept or unmanaged keys)
  // so --drop-if-present only removes a legacy cache when its replacement is
  // actually retained on the target ref.
  const retainedTargetRefKeys = [];
  for (const cache of caches) {
    if (cache.ref !== ref) continue;
    if (deleteById.has(cache.id)) continue;
    retainedTargetRefKeys.push(String(cache.key ?? ""));
  }

  // 2. Drop unconditionally retired prefixes on target ref (excluding any key
  // matched by an active --keep-latest prefix).
  for (const cache of caches) {
    if (cache.ref !== ref) continue;
    if (deleteById.has(cache.id)) continue;
    const key = String(cache.key ?? "");
    if (findLongestPrefix(key, normalizedKeepPrefixes) !== null) continue;
    const dropPrefix = findLongestPrefix(key, normalizedDropPrefixes);
    if (dropPrefix !== null) {
      deleteById.set(cache.id, {
        ...cache,
        reason: `retired:${dropPrefix}`,
      });
    }
  }

  // 3. Drop legacy prefixes on target ref only when a replacement prefix exists.
  for (const rule of dropIfPresent) {
    const hasReplacement = retainedTargetRefKeys.some((key) =>
      key.startsWith(rule.requiredPrefix),
    );
    if (!hasReplacement) continue;
    for (const cache of caches) {
      if (cache.ref !== ref) continue;
      if (deleteById.has(cache.id)) continue;
      const key = String(cache.key ?? "");
      if (findLongestPrefix(key, normalizedKeepPrefixes) !== null) continue;
      if (key.startsWith(rule.dropPrefix)) {
        deleteById.set(cache.id, {
          ...cache,
          reason: `replaced:${rule.dropPrefix}->${rule.requiredPrefix}`,
        });
      }
    }
  }

  // 4. Optionally prune stale tag-scoped caches for managed or retired
  // prefixes. Tag caches cannot be restored by subsequent tags or branches.
  if (pruneTagCaches) {
    const managedTagPrefixes = [
      ...normalizedKeepPrefixes,
      ...normalizedDropPrefixes,
    ];
    for (const cache of caches) {
      const cacheRef = String(cache.ref ?? "");
      if (!cacheRef.startsWith("refs/tags/")) continue;
      if (currentRef && cacheRef === currentRef) continue;
      if (deleteById.has(cache.id)) continue;
      const key = String(cache.key ?? "");
      const matched = findLongestPrefix(key, managedTagPrefixes);
      if (matched !== null) {
        deleteById.set(cache.id, {
          ...cache,
          reason: `stale-tag:${matched}`,
        });
      }
    }
  }

  // 5. Optionally prune orphaned non-target refs (closed/merged PRs and deleted
  // branches) and stale non-target ref caches past nonRefMaxAgeHours so PR and
  // feature-branch caches cannot accumulate past GitHub's 10 GiB quota.
  const activeBranchSet =
    pruneOrphanedRefs && activeBranchRefs !== null
      ? new Set(activeBranchRefs)
      : null;
  const openPullSet =
    pruneOrphanedRefs && openPullNumbers !== null
      ? new Set([...openPullNumbers].map((num) => String(num)))
      : null;
  const maxAgeMs =
    typeof nonRefMaxAgeHours === "number" &&
    Number.isFinite(nonRefMaxAgeHours) &&
    nonRefMaxAgeHours > 0
      ? nonRefMaxAgeHours * 60 * 60 * 1000
      : null;
  const nowMs = maxAgeMs !== null ? parseNowMs(now) : 0;

  if (activeBranchSet !== null || openPullSet !== null || maxAgeMs !== null) {
    for (const cache of caches) {
      if (deleteById.has(cache.id)) continue;
      const cacheRef = String(cache.ref ?? "");
      if (!cacheRef || cacheRef === ref) continue;
      if (currentRef && cacheRef === currentRef) continue;
      if (cacheRef.startsWith("refs/tags/")) continue;

      const pullMatch = /^refs\/pull\/(\d+)\//.exec(cacheRef);
      if (pullMatch) {
        if (openPullSet !== null && !openPullSet.has(pullMatch[1])) {
          deleteById.set(cache.id, {
            ...cache,
            reason: `closed-pr:${cacheRef}`,
          });
          continue;
        }
      } else if (cacheRef.startsWith("refs/heads/")) {
        if (activeBranchSet !== null && !activeBranchSet.has(cacheRef)) {
          deleteById.set(cache.id, {
            ...cache,
            reason: `deleted-branch:${cacheRef}`,
          });
          continue;
        }
      }

      if (maxAgeMs !== null) {
        const lastActivityMs = Math.max(
          parseTimestamp(cache.last_accessed_at),
          parseTimestamp(cache.created_at),
        );
        if (lastActivityMs > 0 && nowMs - lastActivityMs >= maxAgeMs) {
          deleteById.set(cache.id, {
            ...cache,
            reason: `stale-non-ref:${cacheRef}`,
          });
        }
      }
    }
  }

  const toDelete = [...deleteById.values()].sort(
    (a, b) => Number(a.id ?? 0) - Number(b.id ?? 0),
  );
  const kept = caches.filter((cache) => !deleteById.has(cache.id));
  const bytesToFree = toDelete.reduce(
    (sum, cache) => sum + Number(cache.size_in_bytes ?? 0),
    0,
  );

  return {
    kept,
    toDelete,
    keptManagedCount: keptIds.size,
    totalBytesBefore,
    bytesToFree,
  };
}

function buildHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "linger-ci-prune-actions-caches",
  };
}

export async function listCaches({
  apiUrl = DEFAULT_API_URL,
  repository,
  token,
  fetchImpl = fetch,
}) {
  const baseUrl = apiUrl.replace(/\/+$/, "");
  const caches = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${baseUrl}/repos/${repository}/actions/caches?per_page=${DEFAULT_PER_PAGE}&page=${page}`;
    const response = await fetchImpl(url, {
      method: "GET",
      headers: buildHeaders(token),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Failed to list Actions caches (HTTP ${response.status}): ${body.slice(0, 300)}`,
      );
    }
    const payload = await response.json();
    const pageCaches = Array.isArray(payload?.actions_caches)
      ? payload.actions_caches
      : [];
    caches.push(...pageCaches);
    if (pageCaches.length < DEFAULT_PER_PAGE) break;
  }
  return caches;
}

async function listPaginatedArray({
  apiUrl = DEFAULT_API_URL,
  endpoint,
  token,
  fetchImpl = fetch,
  label,
}) {
  const baseUrl = apiUrl.replace(/\/+$/, "");
  const separator = endpoint.includes("?") ? "&" : "?";
  const items = [];
  let complete = false;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${baseUrl}${endpoint}${separator}per_page=${DEFAULT_PER_PAGE}&page=${page}`;
    const response = await fetchImpl(url, {
      method: "GET",
      headers: buildHeaders(token),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Failed to list ${label} (HTTP ${response.status}): ${body.slice(0, 300)}`,
      );
    }
    const pageItems = await response.json();
    if (!Array.isArray(pageItems)) {
      throw new Error(`Unexpected response listing ${label}`);
    }
    items.push(...pageItems);
    if (pageItems.length < DEFAULT_PER_PAGE) {
      complete = true;
      break;
    }
  }
  return { items, complete };
}

export async function listActiveBranchRefs({
  apiUrl = DEFAULT_API_URL,
  repository,
  token,
  fetchImpl = fetch,
}) {
  const { items, complete } = await listPaginatedArray({
    apiUrl,
    endpoint: `/repos/${repository}/branches`,
    token,
    fetchImpl,
    label: "repository branches",
  });
  const refs = new Set();
  for (const branch of items) {
    if (typeof branch?.name === "string" && branch.name.length > 0) {
      refs.add(`refs/heads/${branch.name}`);
    }
  }
  return { refs, complete };
}

export async function listOpenPullNumbers({
  apiUrl = DEFAULT_API_URL,
  repository,
  token,
  fetchImpl = fetch,
}) {
  const { items, complete } = await listPaginatedArray({
    apiUrl,
    endpoint: `/repos/${repository}/pulls?state=open`,
    token,
    fetchImpl,
    label: "open pull requests",
  });
  const pullNumbers = new Set();
  for (const pull of items) {
    if (typeof pull?.number === "number" && Number.isInteger(pull.number)) {
      pullNumbers.add(String(pull.number));
    }
  }
  return { pullNumbers, complete };
}

export async function deleteCache({
  apiUrl = DEFAULT_API_URL,
  repository,
  token,
  id,
  fetchImpl = fetch,
}) {
  const baseUrl = apiUrl.replace(/\/+$/, "");
  const url = `${baseUrl}/repos/${repository}/actions/caches/${encodeURIComponent(String(id))}`;
  const response = await fetchImpl(url, {
    method: "DELETE",
    headers: buildHeaders(token),
  });
  if (response.status === 200 || response.status === 204) {
    return { status: "deleted", httpStatus: response.status };
  }
  if (response.status === 404) {
    return { status: "already-deleted", httpStatus: 404 };
  }
  const body = await response.text().catch(() => "");
  return {
    status: "failed",
    httpStatus: response.status,
    error: body.slice(0, 300),
  };
}

export function parseArgs(argv) {
  const options = {
    ref: "refs/heads/main",
    keep: 1,
    keepLatestPrefixes: [],
    dropPrefixes: [],
    dropIfPresent: [],
    pruneTagCaches: false,
    pruneOrphanedRefs: false,
    nonRefMaxAgeHours: null,
    currentRef: "",
    dryRun: false,
    strict: false,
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
      case "--ref":
        options.ref = nextValue();
        break;
      case "--keep": {
        const raw = nextValue();
        if (!/^\d+$/.test(raw)) {
          throw new Error(`--keep must be a positive integer (got ${raw})`);
        }
        options.keep = Number.parseInt(raw, 10);
        if (options.keep < 1) {
          throw new Error(`--keep must be >= 1 (got ${raw})`);
        }
        break;
      }
      case "--keep-latest":
        options.keepLatestPrefixes.push(nextValue());
        break;
      case "--drop-prefix":
        options.dropPrefixes.push(nextValue());
        break;
      case "--drop-if-present": {
        const pair = nextValue();
        const separator = pair.indexOf(":");
        if (separator <= 0 || separator === pair.length - 1) {
          throw new Error(
            `--drop-if-present expects <dropPrefix>:<requiredPrefix> (got ${pair})`,
          );
        }
        options.dropIfPresent.push({
          dropPrefix: pair.slice(0, separator),
          requiredPrefix: pair.slice(separator + 1),
        });
        break;
      }
      case "--prune-tag-caches":
        options.pruneTagCaches = true;
        break;
      case "--prune-orphaned-refs":
        options.pruneOrphanedRefs = true;
        break;
      case "--prune-non-ref-max-age-hours": {
        const raw = nextValue();
        const hours = Number(raw);
        if (!Number.isFinite(hours) || hours <= 0) {
          throw new Error(
            `--prune-non-ref-max-age-hours must be a positive number (got ${raw})`,
          );
        }
        options.nonRefMaxAgeHours = hours;
        break;
      }
      case "--current-ref":
        options.currentRef = nextValue();
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--strict":
        options.strict = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (
    options.keepLatestPrefixes.length === 0 &&
    options.dropPrefixes.length === 0 &&
    options.dropIfPresent.length === 0 &&
    !options.pruneOrphanedRefs &&
    options.nonRefMaxAgeHours === null
  ) {
    throw new Error(
      "At least one of --keep-latest, --drop-prefix, --drop-if-present, --prune-orphaned-refs, or --prune-non-ref-max-age-hours is required",
    );
  }

  return options;
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export async function runPrune(
  options,
  {
    apiUrl = process.env.GITHUB_API_URL || DEFAULT_API_URL,
    repository = process.env.GITHUB_REPOSITORY || "",
    token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "",
    fetchImpl = fetch,
    log = console.log,
    warn = console.warn,
  } = {},
) {
  if (!repository) {
    throw new Error("GITHUB_REPOSITORY is required");
  }
  if (!token) {
    throw new Error("GH_TOKEN or GITHUB_TOKEN is required");
  }

  const caches = await listCaches({ apiUrl, repository, token, fetchImpl });

  let activeBranchRefs = options.activeBranchRefs ?? null;
  let openPullNumbers = options.openPullNumbers ?? null;
  const targetRef = options.ref ?? "refs/heads/main";
  if (options.pruneOrphanedRefs) {
    if (activeBranchRefs === null) {
      try {
        const result = await listActiveBranchRefs({
          apiUrl,
          repository,
          token,
          fetchImpl,
        });
        if (
          result.complete &&
          (!targetRef.startsWith("refs/heads/") || result.refs.has(targetRef))
        ) {
          activeBranchRefs = result.refs;
        } else {
          warn(
            "::warning::Skipping deleted-branch cache pruning because branch listing was incomplete.",
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warn(`::warning::Skipping deleted-branch cache pruning: ${message}`);
      }
    }
    if (openPullNumbers === null) {
      try {
        const result = await listOpenPullNumbers({
          apiUrl,
          repository,
          token,
          fetchImpl,
        });
        if (result.complete) {
          openPullNumbers = result.pullNumbers;
        } else {
          warn(
            "::warning::Skipping closed-PR cache pruning because open PR listing was incomplete.",
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warn(`::warning::Skipping closed-PR cache pruning: ${message}`);
      }
    }
  }

  const plan = planCachePrune(caches, {
    ...options,
    activeBranchRefs,
    openPullNumbers,
  });

  log(
    `Actions cache inventory: ${caches.length} entries (${formatMiB(plan.totalBytesBefore)}), planned deletions: ${plan.toDelete.length} (${formatMiB(plan.bytesToFree)}).`,
  );

  let deletedCount = 0;
  let alreadyDeletedCount = 0;
  let failedCount = 0;
  let freedBytes = 0;

  for (const entry of plan.toDelete) {
    const sizeBytes = Number(entry.size_in_bytes ?? 0);
    if (options.dryRun) {
      log(
        `[dry-run] delete id=${entry.id} ref=${entry.ref} size=${formatMiB(sizeBytes)} reason=${entry.reason} key=${entry.key}`,
      );
      continue;
    }
    const result = await deleteCache({
      apiUrl,
      repository,
      token,
      id: entry.id,
      fetchImpl,
    });
    if (result.status === "deleted") {
      deletedCount += 1;
      freedBytes += sizeBytes;
      log(
        `Deleted cache id=${entry.id} ref=${entry.ref} size=${formatMiB(sizeBytes)} reason=${entry.reason} key=${entry.key}`,
      );
    } else if (result.status === "already-deleted") {
      alreadyDeletedCount += 1;
    } else {
      failedCount += 1;
      warn(
        `::warning::Failed to delete cache id=${entry.id} (${entry.key}): HTTP ${result.httpStatus} ${result.error ?? ""}`.trim(),
      );
    }
  }

  const estimatedRemaining = Math.max(0, plan.totalBytesBefore - freedBytes);
  if (!options.dryRun) {
    log(
      `Cache prune complete: deleted=${deletedCount}, alreadyDeleted=${alreadyDeletedCount}, failed=${failedCount}, freed=${formatMiB(freedBytes)}, estimatedRemaining=${formatMiB(estimatedRemaining)}.`,
    );
  }

  if (options.strict && failedCount > 0) {
    throw new Error(`Failed to delete ${failedCount} cache entry(ies)`);
  }

  return {
    plan,
    deletedCount,
    alreadyDeletedCount,
    failedCount,
    freedBytes,
    estimatedRemaining,
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  try {
    await runPrune(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.strict) {
      console.error(message);
      process.exit(1);
    }
    console.warn(`::warning::Actions cache pruning skipped: ${message}`);
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectExecution()) {
  await main();
}
