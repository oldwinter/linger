import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  type ActionsCacheEntry,
  parseArgs,
  planCachePrune,
  runPrune,
} from "./prune-actions-caches.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = process.cwd();
const pruneScript = join(repoRoot, "scripts/ci/prune-actions-caches.mjs");

interface WorkflowStep {
  readonly id?: string;
  readonly name?: string;
  readonly uses?: string;
  readonly if?: string;
  readonly run?: string;
  readonly with?: Record<string, unknown>;
  readonly env?: Record<string, unknown>;
}

interface WorkflowJob {
  readonly name?: string;
  readonly "runs-on"?: string;
  readonly needs?: string | string[];
  readonly if?: string;
  readonly env?: Record<string, unknown>;
  readonly permissions?: Record<string, string>;
  readonly steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  readonly jobs: Record<string, WorkflowJob>;
}

interface ParsedAction {
  readonly inputs?: Record<string, { readonly default?: string }>;
  readonly runs: {
    readonly steps: WorkflowStep[];
  };
}

function readYaml<T>(relativePath: string): T {
  return parseYaml(readFileSync(join(repoRoot, relativePath), "utf8")) as T;
}

function makeCache(
  overrides: Partial<ActionsCacheEntry> & Pick<ActionsCacheEntry, "id" | "key">,
): ActionsCacheEntry {
  return {
    ref: "refs/heads/main",
    size_in_bytes: 100 * 1024 * 1024,
    created_at: "2026-12-06T10:00:00Z",
    last_accessed_at: "2026-12-06T10:00:00Z",
    ...overrides,
  };
}

function extractFlagValues(script: string, flag: string): string[] {
  const values: string[] = [];
  const pattern = new RegExp(`${flag}\\s+([^\\s\\\\]+)`, "g");
  for (const match of script.matchAll(pattern)) {
    const value = match[1];
    if (value) values.push(value);
  }
  return values;
}

describe("planCachePrune", () => {
  it("retains only the newest entry per prefix by created_at even if an older entry was accessed more recently", () => {
    const caches: ActionsCacheEntry[] = [
      makeCache({
        id: 10,
        key: "go-teamhub-Linux-abc-sha1",
        created_at: "2026-12-06T09:00:00Z",
        last_accessed_at: "2026-12-06T11:30:00Z",
        size_in_bytes: 390_000_000,
      }),
      makeCache({
        id: 11,
        key: "go-teamhub-Linux-abc-sha2",
        created_at: "2026-12-06T11:00:00Z",
        last_accessed_at: "2026-12-06T11:00:00Z",
        size_in_bytes: 393_000_000,
      }),
      makeCache({
        id: 12,
        key: "go-teamhub-Linux-abc-sha0",
        created_at: "2026-12-06T08:00:00Z",
        last_accessed_at: "2026-12-06T08:05:00Z",
        size_in_bytes: 395_000_000,
      }),
    ];

    const plan = planCachePrune(caches, {
      ref: "refs/heads/main",
      keep: 1,
      keepLatestPrefixes: ["go-teamhub-Linux-"],
    });

    expect(plan.kept.map((entry) => entry.id)).toEqual([11]);
    expect(plan.toDelete.map((entry) => entry.id)).toEqual([10, 12]);
    expect(plan.bytesToFree).toBe(390_000_000 + 395_000_000);
  });

  it("uses numeric id descending as tiebreaker when created_at matches", () => {
    const caches: ActionsCacheEntry[] = [
      makeCache({
        id: 201,
        key: "go-desktop-Linux-hash-sha1",
        created_at: "2026-12-06T11:00:00Z",
      }),
      makeCache({
        id: 205,
        key: "go-desktop-Linux-hash-sha2",
        created_at: "2026-12-06T11:00:00Z",
      }),
    ];

    const plan = planCachePrune(caches, {
      keep: 1,
      keepLatestPrefixes: ["go-desktop-Linux-"],
    });

    expect(plan.kept.map((entry) => entry.id)).toEqual([205]);
    expect(plan.toDelete.map((entry) => entry.id)).toEqual([201]);
  });

  it("keeps distinct OS/target prefixes isolated and matches longest prefix", () => {
    const caches: ActionsCacheEntry[] = [
      makeCache({
        id: 1,
        key: "go-computer-go-Linux-h-old",
        created_at: "2026-12-06T09:00:00Z",
      }),
      makeCache({
        id: 2,
        key: "go-computer-go-Linux-h-new",
        created_at: "2026-12-06T10:00:00Z",
      }),
      makeCache({
        id: 3,
        key: "go-computer-go-windows-h-old",
        created_at: "2026-12-06T08:00:00Z",
      }),
      makeCache({
        id: 4,
        key: "go-computer-go-windows-h-new",
        created_at: "2026-12-06T09:30:00Z",
      }),
      makeCache({
        id: 5,
        key: "gomod-Linux-X64-h1",
        created_at: "2026-12-06T10:00:00Z",
      }),
      makeCache({
        id: 6,
        key: "gomod-relay-v2-Linux-X64-h1",
        created_at: "2026-12-06T09:00:00Z",
      }),
      makeCache({
        id: 7,
        key: "go-computer-go-Linux-h-pr",
        ref: "refs/pull/422/merge",
        created_at: "2026-12-06T07:00:00Z",
      }),
    ];

    const plan = planCachePrune(caches, {
      ref: "refs/heads/main",
      keep: 1,
      keepLatestPrefixes: [
        "go-computer-go-Linux-",
        "go-computer-go-windows-",
        "gomod-",
        "gomod-relay-v2-Linux-X64-",
      ],
    });

    expect(plan.toDelete.map((entry) => entry.id)).toEqual([1, 3]);
    expect(plan.kept.map((entry) => entry.id)).toEqual([2, 4, 5, 6, 7]);
  });

  it("applies --drop-prefix unconditionally and --drop-if-present only when replacement exists", () => {
    const baseCaches: ActionsCacheEntry[] = [
      makeCache({ id: 1, key: "setup-go-Linux-x64-ubuntu26-go-1.27.3-abc" }),
      makeCache({ id: 2, key: "setup-go-Linux-x64-ubuntu24-go-1.27.3-abc" }),
      makeCache({ id: 3, key: "gomod-relay-Linux-X64-polluted" }),
      makeCache({ id: 4, key: "gomod-relay-v2-Linux-X64-clean" }),
      makeCache({ id: 5, key: "node-cache-Linux-x64-pnpm-old" }),
      makeCache({ id: 6, key: "node-modules-Linux-X64-26.5.0-hash" }),
      makeCache({ id: 7, key: "node-cache-Windows-x64-pnpm-old" }),
    ];

    const plan = planCachePrune(baseCaches, {
      ref: "refs/heads/main",
      keep: 1,
      keepLatestPrefixes: [
        "gomod-relay-v2-Linux-X64-",
        "node-modules-Linux-X64-",
        "node-modules-Windows-X64-",
      ],
      dropPrefixes: ["setup-go-Linux-x64-ubuntu26-"],
      dropIfPresent: [
        {
          dropPrefix: "gomod-relay-Linux-",
          requiredPrefix: "gomod-relay-v2-Linux-",
        },
        {
          dropPrefix: "node-cache-Linux-x64-pnpm-",
          requiredPrefix: "node-modules-Linux-X64-",
        },
        {
          dropPrefix: "node-cache-Windows-x64-pnpm-",
          requiredPrefix: "node-modules-Windows-X64-",
        },
        {
          dropPrefix: "setup-go-Linux-x64-ubuntu24-",
          requiredPrefix: "mobile-go-Linux-X64-",
        },
      ],
    });

    // id 1 dropped unconditionally; ids 3 and 5 dropped because replacements
    // (ids 4 and 6) are present; ids 2 and 7 kept because their replacements
    // (mobile-go-Linux-X64- and node-modules-Windows-X64-) are absent.
    expect(plan.toDelete.map((entry) => entry.id)).toEqual([1, 3, 5]);
    expect(plan.kept.map((entry) => entry.id)).toEqual([2, 4, 6, 7]);
  });

  it("prunes stale tag-scoped caches while preserving currentRef and main", () => {
    const caches: ActionsCacheEntry[] = [
      makeCache({
        id: 1,
        ref: "refs/heads/main",
        key: "desktop-gobuild-linux-x64-1.26.5-h-main",
      }),
      makeCache({
        id: 2,
        ref: "refs/tags/v0.3.3",
        key: "desktop-gobuild-linux-x64-1.26.5-h-oldtag",
      }),
      makeCache({
        id: 3,
        ref: "refs/tags/v0.3.4",
        key: "desktop-gobuild-linux-x64-1.26.5-h-curtag",
      }),
      makeCache({
        id: 4,
        ref: "refs/tags/v0.3.3",
        key: "unrelated-tag-cache",
      }),
    ];

    const plan = planCachePrune(caches, {
      ref: "refs/heads/main",
      keep: 1,
      keepLatestPrefixes: ["desktop-gobuild-linux-x64-"],
      pruneTagCaches: true,
      currentRef: "refs/tags/v0.3.4",
    });

    expect(plan.toDelete.map((entry) => entry.id)).toEqual([2]);
    expect(plan.kept.map((entry) => entry.id)).toEqual([1, 3, 4]);
  });

  it("prunes closed-PR, deleted-branch, and stale non-main caches while protecting main, tags, open PRs, and active branches", () => {
    const caches: ActionsCacheEntry[] = [
      makeCache({
        id: 1,
        ref: "refs/heads/main",
        key: "node-modules-Linux-X64-main",
        created_at: "2026-12-01T00:00:00Z",
        last_accessed_at: "2026-12-01T00:00:00Z",
      }),
      makeCache({
        id: 2,
        ref: "refs/pull/1538/merge",
        key: "toolcache-go-Windows-X64-1.26.5",
        created_at: "2026-12-15T10:00:00Z",
        last_accessed_at: "2026-12-15T10:00:00Z",
      }),
      makeCache({
        id: 3,
        ref: "refs/pull/1581/merge",
        key: "node-cache-Windows-x64-pnpm-open-fresh",
        created_at: "2026-12-15T09:00:00Z",
        last_accessed_at: "2026-12-15T10:30:00Z",
      }),
      makeCache({
        id: 4,
        ref: "refs/pull/1478/merge",
        key: "node-cache-Windows-x64-pnpm-open-stale",
        created_at: "2026-12-13T00:00:00Z",
        last_accessed_at: "2026-12-14T08:00:00Z",
      }),
      makeCache({
        id: 5,
        ref: "refs/heads/oldwinter/release-cleanup-plan-a",
        key: "desktop-gobuild-win32-x64-orphan",
        created_at: "2026-12-15T09:00:00Z",
        last_accessed_at: "2026-12-15T09:00:00Z",
      }),
      makeCache({
        id: 6,
        ref: "refs/heads/oldwinter/active-branch",
        key: "node-cache-Linux-x64-pnpm-active-fresh",
        created_at: "2026-12-15T08:00:00Z",
        last_accessed_at: "2026-12-15T08:00:00Z",
      }),
      makeCache({
        id: 7,
        ref: "refs/heads/oldwinter/active-branch",
        key: "node-cache-Linux-x64-pnpm-active-stale",
        created_at: "2026-12-13T00:00:00Z",
        last_accessed_at: "2026-12-13T12:00:00Z",
      }),
      makeCache({
        id: 8,
        ref: "refs/tags/v0.7.0",
        key: "desktop-downloads-darwin-arm64-tag",
        created_at: "2026-12-01T00:00:00Z",
        last_accessed_at: "2026-12-01T00:00:00Z",
      }),
    ];

    const plan = planCachePrune(caches, {
      ref: "refs/heads/main",
      keep: 1,
      pruneOrphanedRefs: true,
      activeBranchRefs: [
        "refs/heads/main",
        "refs/heads/oldwinter/active-branch",
      ],
      openPullNumbers: ["1581", "1478"],
      nonRefMaxAgeHours: 24,
      now: "2026-12-15T12:00:00Z",
    });

    expect(plan.toDelete.map((entry) => [entry.id, entry.reason])).toEqual([
      [2, "closed-pr:refs/pull/1538/merge"],
      [4, "stale-non-ref:refs/pull/1478/merge"],
      [5, "deleted-branch:refs/heads/oldwinter/release-cleanup-plan-a"],
      [7, "stale-non-ref:refs/heads/oldwinter/active-branch"],
    ]);
    expect(plan.kept.map((entry) => entry.id)).toEqual([1, 3, 6, 8]);
  });
});

describe("parseArgs", () => {
  it("parses repeated prefixes, drop rules, and flags", () => {
    const options = parseArgs([
      "--ref",
      "refs/heads/main",
      "--keep",
      "2",
      "--keep-latest",
      "go-teamhub-Linux-",
      "--keep-latest",
      "go-relay-Linux-",
      "--drop-prefix",
      "setup-go-Linux-x64-ubuntu26-",
      "--drop-if-present",
      "gomod-relay-Linux-:gomod-relay-v2-Linux-",
      "--prune-tag-caches",
      "--prune-orphaned-refs",
      "--prune-non-ref-max-age-hours",
      "24",
      "--current-ref",
      "refs/tags/v1.0.0",
      "--dry-run",
      "--strict",
    ]);

    expect(options).toEqual({
      ref: "refs/heads/main",
      keep: 2,
      keepLatestPrefixes: ["go-teamhub-Linux-", "go-relay-Linux-"],
      dropPrefixes: ["setup-go-Linux-x64-ubuntu26-"],
      dropIfPresent: [
        {
          dropPrefix: "gomod-relay-Linux-",
          requiredPrefix: "gomod-relay-v2-Linux-",
        },
      ],
      pruneTagCaches: true,
      pruneOrphanedRefs: true,
      nonRefMaxAgeHours: 24,
      currentRef: "refs/tags/v1.0.0",
      dryRun: true,
      strict: true,
    });
  });

  it("rejects invalid arguments", () => {
    expect(() => parseArgs([])).toThrow(/At least one/);
    expect(() =>
      parseArgs(["--keep", "0", "--keep-latest", "go-teamhub-"]),
    ).toThrow(/--keep/);
    expect(() => parseArgs(["--prune-non-ref-max-age-hours", "0"])).toThrow(
      /--prune-non-ref-max-age-hours/,
    );
    expect(() => parseArgs(["--drop-if-present", "missing-colon"])).toThrow(
      /--drop-if-present/,
    );
    expect(() => parseArgs(["--unknown"])).toThrow(/Unknown argument/);
  });
});

describe("runPrune and CLI against local HTTP server", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers
        .splice(0)
        .map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve())),
        ),
    );
  });

  async function startStubApi(
    pages: ActionsCacheEntry[][],
    deleteStatuses: Record<number, number> = {},
    extras: {
      branches?: Array<{ name: string }> | { status: number };
      pulls?: Array<{ number: number }> | { status: number };
    } = {},
  ) {
    const requests: Array<{
      method: string;
      url: string;
      authorization: string | undefined;
    }> = [];
    const server = http.createServer((req, res) => {
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
      });

      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        req.method === "GET" &&
        parsed.pathname === "/repos/oldwinter/linger/actions/caches"
      ) {
        const page = Number(parsed.searchParams.get("page") ?? "1");
        const items = pages[page - 1] ?? [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ total_count: items.length, actions_caches: items }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        parsed.pathname === "/repos/oldwinter/linger/branches" &&
        extras.branches !== undefined
      ) {
        if (!Array.isArray(extras.branches)) {
          res.writeHead(extras.branches.status, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ message: "branch error" }));
          return;
        }
        const page = Number(parsed.searchParams.get("page") ?? "1");
        const items = page === 1 ? extras.branches : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(items));
        return;
      }

      if (
        req.method === "GET" &&
        parsed.pathname === "/repos/oldwinter/linger/pulls" &&
        extras.pulls !== undefined
      ) {
        if (!Array.isArray(extras.pulls)) {
          res.writeHead(extras.pulls.status, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ message: "pulls error" }));
          return;
        }
        const page = Number(parsed.searchParams.get("page") ?? "1");
        const items = page === 1 ? extras.pulls : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(items));
        return;
      }

      const deleteMatch = parsed.pathname.match(
        /^\/repos\/oldwinter\/linger\/actions\/caches\/(\d+)$/,
      );
      if (req.method === "DELETE" && deleteMatch) {
        const id = Number(deleteMatch[1]);
        const status = deleteStatuses[id] ?? 204;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(status >= 400 ? JSON.stringify({ message: "err" }) : "");
        return;
      }

      res.writeHead(404);
      res.end();
    });

    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address() as AddressInfo;
    return {
      apiUrl: `http://127.0.0.1:${address.port}`,
      requests,
    };
  }

  it("paginates full cache lists, handles 404 idempotently, and warns on 500 without aborting", async () => {
    const page1: ActionsCacheEntry[] = Array.from({ length: 100 }, (_, i) =>
      makeCache({
        id: i + 1,
        key: `unrelated-${i + 1}`,
        size_in_bytes: 1_000_000,
      }),
    );
    const page2: ActionsCacheEntry[] = [
      makeCache({
        id: 201,
        key: "go-teamhub-Linux-h-oldest",
        created_at: "2026-12-06T08:00:00Z",
        size_in_bytes: 300_000_000,
      }),
      makeCache({
        id: 202,
        key: "go-teamhub-Linux-h-gone",
        created_at: "2026-12-06T09:00:00Z",
        size_in_bytes: 310_000_000,
      }),
      makeCache({
        id: 203,
        key: "go-teamhub-Linux-h-transient-500",
        created_at: "2026-12-06T10:00:00Z",
        size_in_bytes: 320_000_000,
      }),
      makeCache({
        id: 204,
        key: "go-teamhub-Linux-h-newest",
        created_at: "2026-12-06T11:00:00Z",
        size_in_bytes: 330_000_000,
      }),
    ];

    const { apiUrl, requests } = await startStubApi([page1, page2], {
      202: 404,
      203: 500,
    });
    const logs: string[] = [];
    const warnings: string[] = [];

    const result = await runPrune(
      {
        ref: "refs/heads/main",
        keep: 1,
        keepLatestPrefixes: ["go-teamhub-Linux-"],
      },
      {
        apiUrl,
        repository: "oldwinter/linger",
        token: "test-token",
        log: (line) => logs.push(line),
        warn: (line) => warnings.push(line),
      },
    );

    expect(result.deletedCount).toBe(1);
    expect(result.alreadyDeletedCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(result.freedBytes).toBe(300_000_000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("id=203");
    expect(requests.filter((r) => r.method === "GET")).toHaveLength(2);
    expect(
      requests.filter((r) => r.method === "DELETE").map((r) => r.url),
    ).toEqual([
      "/repos/oldwinter/linger/actions/caches/201",
      "/repos/oldwinter/linger/actions/caches/202",
      "/repos/oldwinter/linger/actions/caches/203",
    ]);
    expect(requests.every((r) => r.authorization === "Bearer test-token")).toBe(
      true,
    );
  });

  it("supports --dry-run via CLI without issuing DELETE requests", async () => {
    const { apiUrl, requests } = await startStubApi([
      [
        makeCache({
          id: 1,
          key: "go-relay-Linux-h-old",
          created_at: "2026-12-06T08:00:00Z",
        }),
        makeCache({
          id: 2,
          key: "go-relay-Linux-h-new",
          created_at: "2026-12-06T10:00:00Z",
        }),
      ],
    ]);

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        pruneScript,
        "--ref",
        "refs/heads/main",
        "--keep",
        "1",
        "--keep-latest",
        "go-relay-Linux-",
        "--dry-run",
      ],
      {
        env: {
          ...process.env,
          GITHUB_API_URL: apiUrl,
          GITHUB_REPOSITORY: "oldwinter/linger",
          GH_TOKEN: "cli-token",
        },
      },
    );

    expect(stdout).toContain("[dry-run] delete id=1");
    expect(requests.filter((r) => r.method === "DELETE")).toEqual([]);
  });

  it("queries active branches and open PRs for --prune-orphaned-refs and degrades safely on API error", async () => {
    const caches: ActionsCacheEntry[] = [
      makeCache({
        id: 10,
        ref: "refs/heads/main",
        key: "go-teamhub-Linux-main",
      }),
      makeCache({
        id: 11,
        ref: "refs/pull/1538/merge",
        key: "toolcache-go-Windows-X64-1.26.5",
      }),
      makeCache({
        id: 12,
        ref: "refs/pull/1581/merge",
        key: "node-cache-Windows-x64-pnpm-open",
      }),
      makeCache({
        id: 13,
        ref: "refs/heads/oldwinter/merged-branch",
        key: "desktop-gobuild-win32-x64-old",
      }),
    ];

    const okStub = await startStubApi(
      [caches],
      {},
      {
        branches: [{ name: "main" }],
        pulls: [{ number: 1581 }],
      },
    );
    const okResult = await runPrune(
      { ref: "refs/heads/main", keep: 1, pruneOrphanedRefs: true },
      {
        apiUrl: okStub.apiUrl,
        repository: "oldwinter/linger",
        token: "test-token",
        log: () => {},
        warn: () => {},
      },
    );
    expect(okResult.plan.toDelete.map((entry) => entry.id)).toEqual([11, 13]);
    expect(okResult.deletedCount).toBe(2);

    const errStub = await startStubApi(
      [caches],
      {},
      {
        branches: { status: 403 },
        pulls: { status: 403 },
      },
    );
    const warnings: string[] = [];
    const errResult = await runPrune(
      { ref: "refs/heads/main", keep: 1, pruneOrphanedRefs: true },
      {
        apiUrl: errStub.apiUrl,
        repository: "oldwinter/linger",
        token: "test-token",
        log: () => {},
        warn: (line) => warnings.push(line),
      },
    );
    expect(errResult.plan.toDelete).toEqual([]);
    expect(warnings).toHaveLength(2);
  });
});

describe("GitHub Actions cache hygiene and Windows CLI cache policy (#422)", () => {
  const ci = readYaml<ParsedWorkflow>(".github/workflows/ci.yml");
  const mobileCi = readYaml<ParsedWorkflow>(".github/workflows/mobile-ci.yml");
  const release = readYaml<ParsedWorkflow>(".github/workflows/release.yml");
  const desktopRelease = readYaml<ParsedWorkflow>(
    ".github/workflows/desktop-release.yml",
  );
  const setupAction = readYaml<ParsedAction>(
    ".github/actions/setup/action.yml",
  );
  const checkAction = readYaml<ParsedAction>(
    ".github/actions/check/action.yml",
  );
  const desktopBuildAction = readYaml<ParsedAction>(
    ".github/actions/desktop-build/action.yml",
  );

  it("covers every rolling github.sha cache prefix in CI and Release prune-caches jobs", () => {
    const ciPrune = ci.jobs["prune-caches"];
    const releasePrune = release.jobs["prune-caches"];
    const desktopReleasePrune = desktopRelease.jobs["prune-caches"];
    const mobilePrune = mobileCi.jobs["prune-caches"];

    for (const [name, job] of [
      ["ci.yml", ciPrune],
      ["release.yml", releasePrune],
      ["desktop-release.yml", desktopReleasePrune],
      ["mobile-ci.yml", mobilePrune],
    ] as const) {
      expect(job, `${name} prune-caches`).toBeDefined();
      expect(job?.permissions?.actions, `${name} actions: write`).toBe("write");
    }

    const ciPruneRun = (ciPrune?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    const ciKeepPrefixes = extractFlagValues(ciPruneRun, "--keep-latest");
    for (const requiredPrefix of [
      "go-teamhub-Linux-",
      "go-teamhub-race-Linux-",
      "go-desktop-Linux-",
      "go-computer-go-Linux-",
      "go-computer-go-race-Linux-",
      "go-computer-go-windows-",
      "go-relay-Linux-",
      "go-contracts-Linux-",
      "golangci-lint-Linux-",
      "web-eslint-Linux-",
      "web-tsbuildinfo-Linux-",
      "formal-tlc-Linux-",
      "desktop-gobuild-darwin-arm64-",
      "desktop-gobuild-linux-x64-",
      "desktop-gobuild-win32-x64-",
      "desktop-downloads-darwin-arm64-",
      "desktop-downloads-linux-x64-",
      "desktop-downloads-win32-x64-",
    ]) {
      expect(ciKeepPrefixes, `ci.yml missing ${requiredPrefix}`).toContain(
        requiredPrefix,
      );
    }
    expect(ciPrune?.permissions?.["pull-requests"]).toBe("read");
    expect(ciPruneRun).toContain("--drop-prefix localmodels-test-kit-");
    expect(ciPruneRun).toContain("--prune-orphaned-refs");
    expect(ciPruneRun).toContain("--prune-non-ref-max-age-hours 24");

    const releasePruneRun = (releasePrune?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    const releaseKeepPrefixes = extractFlagValues(
      releasePruneRun,
      "--keep-latest",
    );
    for (const requiredPrefix of [
      "desktop-gobuild-darwin-arm64-",
      "desktop-gobuild-linux-x64-",
      "desktop-gobuild-win32-x64-",
    ]) {
      expect(
        releaseKeepPrefixes,
        `release.yml missing ${requiredPrefix}`,
      ).toContain(requiredPrefix);
    }
  });

  it("isolates Relay gomod cache from the root gomod prefix (CI-01.2)", () => {
    const relaySteps = ci.jobs.relay?.steps ?? [];
    const gomodStep = relaySteps.find((step) => step.id === "gomod");
    expect(gomodStep).toBeDefined();
    expect(String(gomodStep?.with?.key ?? "")).toContain("gomod-relay-v2-");
    const restoreKeys = String(gomodStep?.with?.["restore-keys"] ?? "");
    expect(restoreKeys).not.toMatch(/^gomod-\$\{\{/m);
    expect(restoreKeys).toContain("gomod-relay-v2-");
  });

  it("reuses CI's node-modules cache in desktop-build instead of unconditional pnpm store caching (CI-01.3)", () => {
    const setupNodeModules = setupAction.runs.steps.find(
      (step) => step.id === "node-modules",
    );
    const desktopNodeModules = desktopBuildAction.runs.steps.find(
      (step) => step.id === "node-modules",
    );
    expect(setupNodeModules).toBeDefined();
    expect(desktopNodeModules).toBeDefined();
    expect(desktopNodeModules?.with?.path).toEqual(
      setupNodeModules?.with?.path,
    );
    expect(desktopNodeModules?.with?.key).toBe(setupNodeModules?.with?.key);
    expect(String(desktopNodeModules?.if ?? "")).toContain(
      "runner.os != 'Windows'",
    );

    const desktopSetupNode = desktopBuildAction.runs.steps.find((step) =>
      String(step.uses ?? "").startsWith("actions/setup-node@"),
    );
    expect(desktopSetupNode).toBeDefined();
    expect(desktopSetupNode?.with?.cache).not.toBe("pnpm");
    expect(String(desktopSetupNode?.with?.cache ?? "")).toContain(
      "steps.node-modules.outputs.cache-hit != 'true'",
    );
    expect(String(desktopSetupNode?.with?.cache ?? "")).toContain(
      "runner.os == 'Windows'",
    );
  });

  it("unifies Mobile CI and Release Linux runners on ubuntu-24.04 with single-writer Go cache (CI-01.4)", () => {
    const androidJobs = new Set([
      "mobile-android-debug",
      "mobile-android-release",
    ]);
    const isUbuntu24Fallback = (
      jobName: string,
      runsOn: string | undefined,
    ) => {
      if (runsOn === "ubuntu-24.04") return true;
      const expectedVar = androidJobs.has(jobName)
        ? "vars.CI_ANDROID_LINUX_RUNNER"
        : "vars.CI_LINUX_RUNNER";
      const text = String(runsOn ?? "");
      return (
        text.includes(expectedVar) &&
        text.includes("'ubuntu-24.04'") &&
        text.includes(
          "github.event.pull_request.head.repo.full_name == github.repository",
        )
      );
    };

    for (const [jobName, job] of Object.entries(mobileCi.jobs)) {
      if (jobName === "prune-caches") {
        continue;
      }
      if (jobName === "mobile-android-hybrid-v2-build") {
        expect(job["runs-on"], `mobile-ci.yml ${jobName}`).toBe("ubuntu-slim");
        continue;
      }
      expect(
        isUbuntu24Fallback(jobName, job["runs-on"]),
        `mobile-ci.yml ${jobName} (${job["runs-on"]})`,
      ).toBe(true);
    }
    expect(release.jobs["build-android"]?.["runs-on"]).toBe("ubuntu-24.04");

    const allMobileSetupGoSteps = [
      ...Object.entries(mobileCi.jobs).flatMap(([jobName, job]) =>
        (job.steps ?? [])
          .filter((step) =>
            String(step.uses ?? "").startsWith("actions/setup-go@"),
          )
          .map((step) => ({ source: `mobile-ci.yml:${jobName}`, step })),
      ),
      ...(release.jobs["build-android"]?.steps ?? [])
        .filter((step) =>
          String(step.uses ?? "").startsWith("actions/setup-go@"),
        )
        .map((step) => ({ source: "release.yml:build-android", step })),
    ];

    expect(allMobileSetupGoSteps.length).toBeGreaterThanOrEqual(4);
    for (const { source, step } of allMobileSetupGoSteps) {
      expect(step.with?.cache, `${source} must disable setup-go cache`).toBe(
        false,
      );
    }

    const linuxGoSaveJobs = Object.entries(mobileCi.jobs)
      .filter(([jobName, job]) => isUbuntu24Fallback(jobName, job["runs-on"]))
      .filter(([, job]) =>
        (job.steps ?? []).some(
          (step) =>
            String(step.uses ?? "").startsWith("actions/cache/save@") &&
            String(step.with?.key ?? "").includes("mobile-go-cache"),
        ),
      )
      .map(([jobName]) => jobName);

    expect(linuxGoSaveJobs).toEqual(["mobile-go-test"]);

    const crossStackSaves = (
      mobileCi.jobs["companion-cross-stack-e2e"]?.steps ?? []
    ).filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache/save@"),
    );
    expect(crossStackSaves).toEqual([]);
  });

  it("avoids Windows node_modules tar caching while keeping pnpm store, pnpm-verified, and Go caches in teamhub_cli_windows (CI-02)", () => {
    expect(setupAction.inputs?.["go-version-file"]?.default).toBe(
      "apps/teamhub/go.mod",
    );
    expect(setupAction.inputs?.["save-pnpm-verified"]?.default).toBe("false");

    const setupNodeModulesRestore = setupAction.runs.steps.find(
      (step) => step.id === "node-modules",
    );
    expect(String(setupNodeModulesRestore?.if ?? "")).toContain(
      "runner.os != 'Windows'",
    );
    const setupNodeModulesSave = setupAction.runs.steps.find(
      (step) =>
        String(step.uses ?? "").startsWith("actions/cache/save@") &&
        String(step.with?.key ?? "").includes(
          "steps.node-modules.outputs.cache-primary-key",
        ),
    );
    expect(setupNodeModulesSave).toBeDefined();
    expect(String(setupNodeModulesSave?.if ?? "")).toContain(
      "runner.os != 'Windows'",
    );
    const setupPnpmVerifiedSave = setupAction.runs.steps.find(
      (step) =>
        String(step.uses ?? "").startsWith("actions/cache/save@") &&
        String(step.with?.key ?? "").includes(
          "steps.pnpm-verified.outputs.cache-primary-key",
        ),
    );
    expect(setupPnpmVerifiedSave).toBeDefined();
    expect(String(setupPnpmVerifiedSave?.if ?? "")).toContain(
      "inputs.save-pnpm-verified == 'true'",
    );
    const setupNodeStep = setupAction.runs.steps.find((step) =>
      String(step.uses ?? "").startsWith("actions/setup-node@"),
    );
    expect(String(setupNodeStep?.with?.cache ?? "")).toContain(
      "runner.os == 'Windows'",
    );

    const setupVersionsRun =
      setupAction.runs.steps.find((step) => step.id === "versions")?.run ?? "";
    expect(setupVersionsRun).toContain("go-toolcache-root");
    expect(setupVersionsRun).toContain('[Cc]:*) go_toolcache_root="D:');
    const linkWindowsGoRun =
      setupAction.runs.steps.find(
        (step) => step.id === "link-windows-go-toolcache",
      )?.run ?? "";
    expect(linkWindowsGoRun).toContain("New-Item -ItemType Junction");
    expect(linkWindowsGoRun).toContain("$arch_dir.complete");

    const winCliSteps = ci.jobs.teamhub_cli_windows?.steps ?? [];
    const winCliSetup = winCliSteps.find(
      (step) => step.uses === "./.github/actions/setup",
    );
    expect(winCliSetup?.with?.["save-node-modules"]).toBeUndefined();
    expect(winCliSetup?.with?.["save-pnpm-verified"]).toBe(
      "${{ github.event_name == 'push' }}",
    );
    expect(winCliSetup?.with?.go).toBe(true);
    expect(winCliSetup?.with?.["go-version-file"]).toBe(
      "apps/computer/local-daemon/go.mod",
    );
    expect(winCliSetup?.with?.["pnpm-filters"]).toBe(
      ". @linger/service-kit... @linger/teamhub-cli...",
    );

    const ciPruneRun = (ci.jobs["prune-caches"]?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    const ciKeepPrefixes = extractFlagValues(ciPruneRun, "--keep-latest");
    const ciDropPrefixes = extractFlagValues(ciPruneRun, "--drop-prefix");
    const ciDropIfPresent = extractFlagValues(ciPruneRun, "--drop-if-present");
    expect(ciKeepPrefixes).toContain("node-cache-Windows-x64-pnpm-");
    expect(ciKeepPrefixes).toContain("pnpm-verified-Windows-");
    expect(ciKeepPrefixes).not.toContain("node-modules-Windows-X64-");
    expect(ciDropPrefixes).toContain("node-modules-Windows-X64-");
    expect(
      ciDropIfPresent.some((rule) =>
        rule.startsWith("node-cache-Windows-x64-pnpm-:"),
      ),
    ).toBe(false);

    const winCliRestoreKeys = winCliSteps
      .filter((step) =>
        String(step.uses ?? "").startsWith("actions/cache/restore@"),
      )
      .map((step) => String(step.with?.key ?? ""));
    expect(
      winCliRestoreKeys.some((key) => key.startsWith("gomod-Windows-")),
    ).toBe(true);
    expect(
      winCliRestoreKeys.some((key) =>
        key.startsWith("go-computer-go-windows-"),
      ),
    ).toBe(true);

    const winCliRun = winCliSteps.map((s) => s.run ?? "").join("\n");
    expect(winCliRun).toContain(
      "CGO_ENABLED=0 go build -trimpath -o ../../teamhub-cli/dist/teamhub.exe ./cmd/linger-teamhub-launcher",
    );

    const winComputerSteps = ci.jobs.computer_go_windows?.steps ?? [];
    const winComputerSetup = winComputerSteps.find(
      (step) => step.uses === "./.github/actions/setup",
    );
    expect(winComputerSetup?.with?.["go-version-file"]).toBe(
      "apps/computer/local-daemon/go.mod",
    );
    expect(ci.jobs.computer_go_windows?.env?.CGO_ENABLED).toBe("0");
    const winComputerRuns = winComputerSteps.map((s) => s.run ?? "").join("\n");
    expect(winComputerRuns).toContain(
      "go test -trimpath -run '^$' \"${complement[@]}\"",
    );
    expect(winComputerRuns).toContain("go list ./...");
  });

  it("avoids PR cache writes in setup/check actions and drops dead localmodels-test-kit cache", () => {
    const setupCombinedCaches = setupAction.runs.steps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache@"),
    );
    expect(setupCombinedCaches).toEqual([]);

    const nodeToolcacheRestore = setupAction.runs.steps.find(
      (step) => step.id === "node-toolcache",
    );
    const goToolcacheRestore = setupAction.runs.steps.find(
      (step) => step.id === "go-toolcache",
    );
    expect(nodeToolcacheRestore?.uses).toBe("actions/cache/restore@v6");
    expect(goToolcacheRestore?.uses).toBe("actions/cache/restore@v6");

    const toolcacheSaves = setupAction.runs.steps.filter(
      (step) =>
        step.uses === "actions/cache/save@v6" &&
        String(step.with?.key ?? "").includes("toolcache"),
    );
    expect(toolcacheSaves).toHaveLength(2);
    for (const saveStep of toolcacheSaves) {
      expect(String(saveStep.if ?? "")).toContain(
        "github.event_name == 'push'",
      );
      expect(String(saveStep.if ?? "")).toContain("refs/heads/main");
    }

    const setupNodeStep = setupAction.runs.steps.find((step) =>
      String(step.uses ?? "").startsWith("actions/setup-node@"),
    );
    expect(String(setupNodeStep?.with?.cache ?? "")).toContain(
      "refs/heads/main",
    );

    const checkCombinedCaches = checkAction.runs.steps.filter((step) =>
      String(step.uses ?? "").startsWith("actions/cache@"),
    );
    expect(checkCombinedCaches).toEqual([]);
    const deadKitSteps = checkAction.runs.steps.filter((step) =>
      String(step.with?.key ?? "").includes("localmodels-test-kit"),
    );
    expect(deadKitSteps).toEqual([]);
  });
});
