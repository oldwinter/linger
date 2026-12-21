import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryLogger } from "../../src/memory/run-telemetry.js";
import { createNightlyWikiLintLane } from "../../src/memory/main.js";
import { MemoryScheduler } from "../../src/memory/scheduler.js";
import { retryDueNightlyWikiLints } from "../../src/memory/nightly-wiki-lint.js";
import {
  runMemoryTask,
  runNightlyWikiLintForSubject,
  type MemoryTaskSteps,
} from "../../src/memory/tasks.js";
import type { TeamHubWikiAccess } from "../../src/memory/teamhub-wiki.js";

const date = "2026-12-21";
const memorySubjectKey = "agent_fixture";
const page = "topics/fixture.md";
const markdown =
  "---\ntype: Topic\ntitle: Fixture\n---\n\n# Fixture\n\nA or B.\n";
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const memoryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nightly-lint-"));
  roots.push(memoryRoot);
  const log = vi.spyOn(memoryLogger(), "log");
  const state = {
    current: false,
    status: "refreshing",
    elapsed: 0,
    reads: 0,
    revalidated: 0,
    revision: "rev_new",
    httpStatus: 200,
    writeStatus: 200,
    downloadStatus: 200,
    pages: [page],
    refreshStatus: "accepted",
  };
  function publish() {
    state.current = true;
    state.status = "idle";
    state.elapsed = 0;
    state.httpStatus = 200;
  }
  const downloads: string[] = [];
  const writes: string[] = [];
  const onDownload = vi.fn();
  const onModel = vi.fn();
  const onWrite = vi.fn();
  const onRead = vi.fn();
  const call = vi.fn(async () => {
    onModel();
    return {
      model: "fixture",
      output: {
        warnings: [
          { claim: "A", concern: "B", severity: "high", source_ref: "#L1" },
        ],
      },
    };
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-22T00:00:00Z"));
  const wikiAccess: TeamHubWikiAccess = {
    baseUrl: "https://teamhub.test",
    token: "fixture",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith("/document-revision")) {
        onRead(request.signal);
        state.reads++;
        vi.setSystemTime(Date.now() + state.elapsed);
        if (state.httpStatus !== 200)
          return Response.json(
            { error: { code: "WIKI_GENERATION_FAILED" } },
            { status: state.httpStatus },
          );
        const etag = `"${state.revision}-${state.current}-${state.status}"`;
        if (request.headers.get("if-none-match") === etag) {
          state.revalidated++;
          return new Response(null, { status: 304, headers: { etag } });
        }
        return Response.json(
          {
            wiki_revision_id: state.current ? state.revision : "rev_old",
            published_at: "2026-12-22T00:00:00Z",
            wiki_state: state.status,
            is_current: state.current,
            pages: state.pages.map((key, index) => ({
              page_key: key,
              document_id: `doc_fixture_${index}`,
              document_version_id: state.current ? "v_new" : "v_old",
              media_type: "text/markdown",
              sha256: createHash("sha256").update(markdown).digest("hex"),
              size_bytes: Buffer.byteLength(markdown),
            })),
          },
          { headers: { etag } },
        );
      }
      if (url.pathname.endsWith("/content")) {
        downloads.push(url.pathname);
        onDownload();
        if (state.downloadStatus !== 200)
          return new Response(null, { status: state.downloadStatus });
        return new Response(markdown);
      }
      if (url.pathname.endsWith("/lint-warnings")) {
        const body = (await request.json()) as {
          wiki_revision_id: string;
        };
        writes.push(body.wiki_revision_id);
        onWrite();
        if (state.writeStatus !== 200)
          return new Response(null, { status: state.writeStatus });
        return Response.json({
          wiki_revision_id: body.wiki_revision_id,
          updated_pages: [page],
          skipped_pages: [],
        });
      }
      return new Response(null, { status: 404 });
    },
  };
  const steps: MemoryTaskSteps = {
    daily: vi.fn(),
    weekly: vi.fn(),
    wiki: vi.fn().mockResolvedValue({ updatedSessionCount: 0 }),
    wikiSync: async () => [
      {
        agent_id: memorySubjectKey,
        actor_id: "owner_fixture",
        memory_subject_key: memorySubjectKey,
        refresh_status: state.refreshStatus,
        wiki_id: "wiki_fixture",
      },
    ],
    wikiLint: (input) =>
      runNightlyWikiLintForSubject(
        {
          ...input,
          owner: { tenantId: "tenant_fixture", ownerActorId: "owner_fixture" },
          modelCall: { call } as unknown as NonNullable<typeof input.modelCall>,
        },
        { wikiAccess },
      ),
  };
  const run = (wikiLintSignal?: AbortSignal) =>
    runMemoryTask(
      memoryRoot,
      { task: "wiki", date, concurrency: 1, memorySubjectKey },
      steps,
      undefined,
      { nightly: true, wikiLintSignal },
    );
  const retry = () =>
    retryDueNightlyWikiLints(memoryRoot, (_, work) => work(), steps.wikiLint!);
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  return {
    run,
    retry,
    advance,
    state,
    publish,
    log,
    downloads,
    call,
    writes,
    onDownload,
    onModel,
    onRead,
    onWrite,
    memoryRoot,
  };
}

async function retryFixture() {
  const { memoryRoot, log, advance } = await fixture();
  const executed: string[] = [];
  const lint: NonNullable<MemoryTaskSteps["wikiLint"]> = async (input) => {
    executed.push(`${input.memorySubjectKey}/${input.date}`);
    return {
      scannedPages: 0,
      skippedUnchangedPages: 0,
      lintedPages: 0,
      updatedPages: 0,
      warningsWritten: 0,
      failedPages: 0,
      localOnlySkipped: false,
    };
  };
  async function pending(
    subject: string,
    day = date,
    nextAttemptAt = Date.now(),
    raw?: string,
  ) {
    const dir = path.join(
      memoryRoot,
      "updates",
      "wiki-sync",
      day,
      "lint-pending",
    );
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, subject + ".json");
    await fs.writeFile(
      file,
      raw ?? JSON.stringify({ attempt: 1, nextAttemptAt }),
    );
    return file;
  }
  const scan = (lane: Parameters<typeof retryDueNightlyWikiLints>[1]) =>
    retryDueNightlyWikiLints(memoryRoot, lane, lint);
  return { pending, scan, executed, log, advance };
}

describe("nightly retry dispatch", () => {
  it("admits later ticks without queueing duplicates and honors rebuild holds before and after enqueue", async () => {
    const f = await retryFixture();
    const scheduler = new MemoryScheduler(
      { concurrency: 1, timeZone: "UTC", weeklyDay: 1 },
      async () => {},
    );
    const holds = new Set(["agent_held"]);
    vi.spyOn(scheduler, "rebuildHolds").mockReturnValue(holds);
    const lane = createNightlyWikiLintLane(scheduler);
    let release!: () => void;
    const busy = new Promise<void>((resolve) => {
      release = resolve;
    });
    const current = scheduler.enqueue(() => busy, "agent_a");
    const enqueue = vi.spyOn(scheduler, "enqueue");
    try {
      await f.pending("agent_held");
      await f.pending("agent_a");
      await f.pending("agent_b", date, Date.now() + 60_000);
      await f.scan(lane);
      f.advance(60_000);
      await f.scan(lane);
      await vi.waitFor(() => expect(f.executed).toEqual(["agent_b/" + date]));
      expect(enqueue.mock.calls.map(([, subject]) => subject)).toEqual([
        "agent_a",
        "agent_b",
      ]);
      holds.add("agent_a");
    } finally {
      release();
      await current;
      await scheduler.idle();
    }
    expect(f.executed).toEqual(["agent_b/" + date]);
    holds.clear();
    await f.scan(lane);
    await scheduler.idle();
    expect(f.executed.sort()).toEqual([
      "agent_a/" + date,
      "agent_b/" + date,
      "agent_held/" + date,
    ]);
  });

  it("dispatches other subjects while one lane is busy and serializes each subject's dates", async () => {
    const f = await retryFixture();
    await f.pending("agent_a", "2026-12-20");
    await f.pending("agent_a");
    await f.pending("agent_b");
    await f.pending("agent_future", date, Date.now() + 60_000);
    let release!: () => void;
    const busy = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lane = vi.fn(async (subject: string, work: () => Promise<void>) => {
      if (subject === "agent_a") await busy;
      await work();
    });
    const scan = f.scan(lane);
    try {
      await vi.waitFor(() => expect(f.executed).toEqual(["agent_b/" + date]));
    } finally {
      release();
      await scan;
    }
    expect(lane).toHaveBeenCalledTimes(2);
    expect(f.executed).toEqual([
      "agent_b/" + date,
      "agent_a/2026-12-20",
      "agent_a/" + date,
    ]);
  });

  it("rechecks the current time and receipt on entry to a delayed lane", async () => {
    const f = await retryFixture();
    await f.pending("agent_a");
    await f.scan(async (subject, work) => {
      await f.pending(subject, date, Date.now() + 10_000);
      f.advance(20_000);
      await work();
    });
    expect(f.executed).toEqual(["agent_a/" + date]);
  });

  it("skips future receipts and respects a later postponement in the lane", async () => {
    const f = await retryFixture();
    await f.pending("agent_a", date, Date.now() + 5_000);
    await f.pending("agent_b");
    const lane = vi.fn(async (subject: string, work: () => Promise<void>) => {
      await f.pending(subject, date, Date.now() + 10_000);
      await work();
    });
    await f.scan(lane);
    expect(lane).toHaveBeenCalledExactlyOnceWith(
      "agent_b",
      expect.any(Function),
    );
    expect(f.executed).toEqual([]);
  });

  it("isolates invalid names and corrupt receipts once, without starving valid subjects", async () => {
    const f = await retryFixture();
    await f.pending("!bad-name");
    await f.pending("agent_a", date, 0, "{");
    await f.pending("agent_b", date, 0, '{"attempt":99,"nextAttemptAt":0}');
    await f.pending("agent_ok");
    const lane = vi.fn(async (_: string, work: () => Promise<void>) => work());
    await f.scan(lane);
    await f.scan(lane);
    expect(f.executed).toEqual(["agent_ok/" + date]);
    expect(lane).toHaveBeenCalledOnce();
    const invalid = f.log.mock.calls.filter(
      ([, event]) => event === "memory_nightly_wiki_lint_invalid_receipt",
    );
    expect(invalid).toHaveLength(3);
    expect(JSON.stringify(invalid)).not.toContain("!bad-name");
  });
});

describe("nightly publication and lint", () => {
  it("records the current publication and writes exactly once", async () => {
    const f = await fixture();
    f.publish();
    await Promise.all([f.run(), f.run()]);
    await f.run();
    expect(f.state.revalidated).toBe(2);
    expect(f.call).toHaveBeenCalledOnce();
    expect(f.writes).toEqual(["rev_new"]);
    expect(f.log).toHaveBeenCalledWith(
      "info",
      "memory_nightly_wiki_lint_completed",
      expect.objectContaining({ date, updated_pages: 1 }),
    );
  });

  it.each([
    ["idle", false, "stale"],
    ["failed", false, "generation_failed"],
    ["refreshing", false, "refreshing"],
    ["refreshing", true, "refreshing"],
    ["failed", true, "generation_failed"],
    ["unsettled", true, "stale"],
  ] as const)(
    "never lints while wiki_state=%s and is_current=%s conflict with settled publication",
    async (status, current, reason) => {
      const f = await fixture();
      f.state.status = status;
      f.state.current = current;
      f.state.elapsed = 600_000;
      await f.run();
      expect(f.downloads).toEqual([]);
      expect(f.call).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
      expect(f.log).toHaveBeenCalledWith(
        "info",
        "memory_nightly_wiki_lint_deferred",
        expect.objectContaining({ date, attempt: 1, reason }),
      );
      await expect(
        fs.stat(
          path.join(
            f.memoryRoot,
            "updates",
            "task-state",
            "wiki-lint",
            `${memorySubjectKey}.json`,
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("recovers once after the old ten-minute deadline, even with overlapping ticks", async () => {
    const f = await fixture();
    f.state.refreshStatus = "in_progress";
    f.state.elapsed = 600_000;
    await f.run();
    expect(f.state.reads).toBe(1);
    f.publish();
    await f.retry();
    expect(f.state.reads).toBe(1);
    f.advance(60_000);
    await Promise.all([f.retry(), f.retry(), f.run()]);
    f.advance(3_600_000);
    await f.retry();
    expect(f.downloads).toEqual([expect.stringContaining("/rev_new/")]);
    expect(f.call).toHaveBeenCalledOnce();
    expect(f.writes).toEqual(["rev_new"]);
    expect(f.log).toHaveBeenCalledWith(
      "info",
      "memory_nightly_wiki_lint_completed",
      expect.objectContaining({ date, attempt: 2, updated_pages: 1 }),
    );
  });

  it("stops an unfinished publication after the bounded retry schedule", async () => {
    const f = await fixture();
    f.state.elapsed = 30_000;
    f.state.status = "idle";
    await f.run();
    for (const minutes of [1, 2, 4, 8, 15, 30]) {
      const reads = f.state.reads;
      f.advance(minutes * 60_000 - 1);
      await f.retry();
      expect(f.state.reads).toBe(reads);
      f.advance(1);
      await f.retry();
    }
    expect(f.state.reads).toBe(7);
    expect(f.downloads).toEqual([]);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    expect(f.log).toHaveBeenCalledWith(
      "error",
      "memory_nightly_wiki_lint_exhausted",
      expect.objectContaining({ date, attempt: 7, reason: "stale" }),
    );
    f.publish();
    f.advance(3_600_000);
    await f.retry();
    await f.run();
    expect(f.call).not.toHaveBeenCalled();
  });

  it.each([
    [404, "unpublished"],
    [409, "generation_failed"],
    [503, "read_error"],
  ] as const)(
    "recovers after a first publication returns HTTP %s",
    async (status, reason) => {
      const f = await fixture();
      f.state.elapsed = 30_000;
      f.state.httpStatus = status;
      await f.run();
      expect(f.state.reads).toBe(1);
      expect(f.log).toHaveBeenCalledWith(
        "info",
        "memory_nightly_wiki_lint_deferred",
        expect.objectContaining({ date, reason }),
      );
      f.publish();
      f.advance(60_000);
      await f.retry();
      expect(f.writes).toEqual(["rev_new"]);
    },
  );

  it("rejects a revision that becomes stale during download before invoking the model", async () => {
    const f = await fixture();
    f.publish();
    f.onDownload.mockImplementationOnce(() => {
      f.state.current = false;
    });
    await f.run();
    expect(f.call).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
  });

  it("defers a transient freshness read error before writing anything", async () => {
    const f = await fixture();
    f.publish();
    f.onDownload.mockImplementationOnce(() => {
      f.state.httpStatus = 503;
    });
    await f.run();
    expect(f.call).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    f.publish();
    f.advance(60_000);
    await f.retry();
    expect(f.writes).toEqual(["rev_new"]);
  });

  it("discards warnings if another revision publishes during model execution", async () => {
    const f = await fixture();
    f.publish();
    f.onModel.mockImplementationOnce(() => {
      f.state.revision = "rev_next";
    });
    await f.run();
    expect(f.writes).toEqual([]);
    f.advance(60_000);
    await f.retry();
    expect(f.writes).toEqual(["rev_next"]);
  });

  it("defers a rejected 409 POST and commits only the next revision", async () => {
    const f = await fixture();
    f.publish();
    f.state.writeStatus = 409;
    await f.run();
    expect(f.log).toHaveBeenCalledWith(
      "info",
      "memory_nightly_wiki_lint_deferred",
      expect.objectContaining({ reason: "publication_changed", attempt: 1 }),
    );
    f.state.revision = "rev_next";
    f.state.writeStatus = 200;
    f.advance(60_000);
    await Promise.all([f.retry(), f.retry()]);
    await f.run();
    expect(f.writes).toEqual(["rev_new", "rev_next"]);
    expect(f.log).toHaveBeenCalledWith(
      "info",
      "memory_nightly_wiki_lint_completed",
      expect.objectContaining({ attempt: 2, updated_pages: 1 }),
    );
  });

  it("stops downloading an obsolete revision after the first 404", async () => {
    const f = await fixture();
    f.publish();
    f.state.pages.push("topics/next.md", "topics/third.md");
    f.state.downloadStatus = 404;
    f.onDownload.mockImplementationOnce(() => {
      f.state.revision = "rev_next";
    });
    await f.run();
    expect(f.downloads).toHaveLength(1);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    expect(f.log).toHaveBeenCalledWith(
      "info",
      "memory_nightly_wiki_lint_deferred",
      expect.objectContaining({ reason: "publication_changed" }),
    );
  });

  it("interrupts publication polling and recovers safely after shutdown", async () => {
    const f = await fixture();
    const stop = new AbortController();
    f.onRead.mockImplementationOnce(() => stop.abort());
    await f.run(stop.signal);
    expect(f.onRead.mock.calls[0]![0].aborted).toBe(true);
    expect(f.state.reads).toBe(1);
    expect(f.log).toHaveBeenCalledWith(
      "info",
      "memory_nightly_wiki_lint_deferred",
      expect.objectContaining({ reason: "shutdown" }),
    );
    expect(f.call).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    f.publish();
    f.advance(60_000);
    await f.retry();
    expect(f.writes).toEqual(["rev_new"]);
  });

  it("does not replay when shutdown interrupts an in-flight POST", async () => {
    const f = await fixture();
    const stop = new AbortController();
    f.publish();
    f.onWrite.mockImplementationOnce(() => {
      stop.abort();
      throw stop.signal.reason;
    });
    await f.run(stop.signal);
    f.advance(3_600_000);
    await f.retry();
    await f.run();
    expect(f.writes).toEqual(["rev_new"]);
  });

  it.each([500, 503, 504, "timeout"] as const)(
    "does not replay an ambiguous POST (%s)",
    async (status) => {
      const f = await fixture();
      f.publish();
      if (status === "timeout")
        f.onWrite.mockImplementationOnce(() => {
          throw new DOMException("Timed out", "TimeoutError");
        });
      else f.state.writeStatus = status;
      await f.run();
      f.advance(3_600_000);
      await f.retry();
      await f.run();
      expect(f.call).toHaveBeenCalledOnce();
      expect(f.writes).toEqual(["rev_new"]);
      expect(f.log).toHaveBeenCalledWith(
        "error",
        "memory_nightly_wiki_lint_failed",
        expect.objectContaining({ date }),
      );
    },
  );

  it("does not wait for a publication when the refresh reports no sources", async () => {
    const f = await fixture();
    f.state.refreshStatus = "no_sources";
    f.state.httpStatus = 404;
    f.state.elapsed = 30_000;
    await f.run();
    expect(f.state.reads).toBe(0);
    expect(f.log).toHaveBeenCalledWith(
      "info",
      "memory_nightly_wiki_lint_skipped",
      expect.objectContaining({ date, reason: "no_sources" }),
    );
  });

  it("does not retry a permanent authorization error", async () => {
    const f = await fixture();
    f.state.httpStatus = 403;
    await f.run();
    f.advance(3_600_000);
    await f.retry();
    expect(f.state.reads).toBe(1);
    expect(f.log).toHaveBeenCalledWith(
      "error",
      "memory_nightly_wiki_lint_failed",
      expect.objectContaining({ date }),
    );
  });

  it("never falls back to a local mirror for a pending TeamHub refresh", async () => {
    const f = await fixture();
    const knowledge = path.join(
      f.memoryRoot,
      memorySubjectKey,
      "memory",
      "knowledge",
    );
    await fs.mkdir(knowledge, { recursive: true });
    await fs.writeFile(path.join(knowledge, "fixture.md"), markdown);
    await expect(
      runNightlyWikiLintForSubject(
        {
          memoryRoot: f.memoryRoot,
          date,
          memorySubjectKey,
          owner: { tenantId: "tenant_fixture", ownerActorId: "owner_fixture" },
          awaitRefresh: true,
          modelCall: { call: f.call } as unknown as NonNullable<
            Parameters<typeof runNightlyWikiLintForSubject>[0]["modelCall"]
          >,
        },
        { wikiAccess: null },
      ),
    ).rejects.toThrow("without TeamHub access");
    expect(f.call).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(knowledge, "fixture.md"), "utf8")).toBe(
      markdown,
    );
  });
});
