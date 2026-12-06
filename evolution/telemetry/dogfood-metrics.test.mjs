import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildReadOnlySql,
  computeDogfoodMetrics,
  SCHEMA_VERSION,
} from "./dogfood-metrics.mjs";

const CLI_PATH = fileURLToPath(
  new URL("./dogfood-metrics.mjs", import.meta.url),
);

describe("computeDogfoodMetrics", () => {
  it("returns exact zero-baseline schema on empty event input", () => {
    const now = "2026-12-05T02:00:00.000Z";
    const metrics = computeDogfoodMetrics({}, { now, windowHours: 24 });

    assert.deepEqual(metrics, {
      schema_version: SCHEMA_VERSION,
      measured_at: now,
      window_hours: 24,
      human_interventions: 0,
      completed_tasks: 0,
      human_intervention_rate: 0,
      task_reliability_rate: 0,
      task_counts: {
        completed: 0,
        failed: 0,
        canceled: 0,
        stalled: 0,
        quota_paused: 0,
      },
      approval_expiry_rate: 0,
      proactive_accept_rate: 0,
      proactive_noise_rate: 0,
      provider_ready_p50_ms: null,
      provider_ready_p95_ms: null,
      local_model_tok_per_s: null,
      kv_cache_hit_rate: null,
      memory_peak_gib: null,
      oom_count: 0,
    });
  });

  it("computes all dogfooding telemetry metrics accurately from structured events", () => {
    const now = "2026-12-05T12:00:00.000Z";
    const events = {
      tasks: [
        {
          id: "t1",
          status: "completed",
          created_at: "2026-12-05T01:00:00Z",
          finished_at: "2026-12-05T01:15:00Z",
        },
        {
          id: "t2",
          status: "completed",
          quota_paused_count: 2,
          created_at: "2026-12-05T02:00:00Z",
          finished_at: "2026-12-05T03:00:00Z",
        },
        {
          id: "t3",
          status: "completed",
          created_at: "2026-12-05T04:00:00Z",
          finished_at: "2026-12-05T04:10:00Z",
        },
        {
          id: "t4",
          status: "completed",
          created_at: "2026-12-05T05:00:00Z",
          finished_at: "2026-12-05T05:30:00Z",
        },
        {
          id: "t5",
          status: "failed",
          created_at: "2026-12-05T06:00:00Z",
          finished_at: "2026-12-05T06:05:00Z",
        },
        {
          id: "t6",
          status: "stalled",
          created_at: "2026-12-05T07:00:00Z",
        },
        {
          id: "t7",
          status: "canceled",
          created_at: "2026-12-05T08:00:00Z",
          finished_at: "2026-12-05T08:02:00Z",
        },
        {
          id: "t8",
          status: "waiting",
          wake_source: "quota_reset",
          created_at: "2026-12-05T09:00:00Z",
        },
        {
          id: "t9",
          status: "waiting",
          wake_source: "quota_reset",
          quota_paused_count: 1,
          created_at: "2026-12-05T10:00:00Z",
        },
        {
          id: "t10",
          status: "running",
          created_at: "2026-12-05T11:30:00Z",
        },
      ],
      task_inputs: [
        {
          task_id: "t1",
          cause: "human",
          is_recovery_intervention: false,
          created_at: "2026-12-05T01:00:00Z",
        },
        {
          task_id: "t2",
          cause: "human",
          is_recovery_intervention: true,
          created_at: "2026-12-05T02:20:00Z",
        },
        {
          task_id: "t5",
          cause: "human",
          created_at: "2026-12-05T06:01:00Z",
        },
        {
          task_id: "t6",
          cause: "system",
          is_recovery_intervention: true,
          created_at: "2026-12-05T07:05:00Z",
        },
        {
          task_id: "t3",
          cause: "approval",
          created_at: "2026-12-05T04:02:00Z",
        },
        {
          task_id: "t4",
          cause: "meta",
          created_at: "2026-12-05T05:05:00Z",
        },
      ],
      approval_cards: [
        { id: "a1", outcome: "approved" },
        { id: "a2", outcome: "approved" },
        { id: "a3", outcome: "denied" },
        { id: "a4", outcome: "expired" },
        { id: "a5", outcome: "pending" },
      ],
      proactive_events: [
        { id: "p1", outcome: "acted" },
        { id: "p2", outcome: "acted" },
        { id: "p3", outcome: "acknowledged" },
        { id: "p4", outcome: "dismissed" },
        { id: "p5", outcome: "muted" },
        { id: "p6", outcome: "pushed_back" },
      ],
      latency_samples: [
        { provider_ready_ms: 400 },
        { provider_ready_ms: 100 },
        { provider_ready_ms: 200 },
        { provider_ready_ms: 300 },
        { provider_ready_ms: 1000 },
      ],
      local_inference_samples: [
        {
          decode_tok_per_s: 42.5,
          prompt_tokens: 1000,
          cached_tokens: 800,
          memory_peak_gib: 18.2,
          oom: false,
        },
        {
          decode_tok_per_s: 58.0,
          prompt_tokens: 3000,
          cached_tokens: 2400,
          memory_peak_gib: 24.75,
          oom: true,
        },
        {
          decode_tok_per_s: 50.0,
          prompt_tokens: 1000,
          cached_tokens: 1200,
          memory_peak_gib: 21.1,
          oom: false,
        },
      ],
    };

    const result = computeDogfoodMetrics(events, { now, windowHours: 24 });

    assert.deepEqual(result.task_counts, {
      completed: 4,
      failed: 1,
      canceled: 1,
      stalled: 1,
      // t2 (2) + t8 (1 via wake_source) + t9 (max(1, 1) = 1, no double-count)
      quota_paused: 4,
    });
    assert.equal(result.completed_tasks, 4);
    assert.equal(result.human_interventions, 2);
    assert.equal(result.human_intervention_rate, 0.5);
    // 4 completed / (4 completed + 1 failed + 1 stalled) = 4/6 = 0.6667
    assert.equal(result.task_reliability_rate, 0.6667);
    // 1 expired / (2 approved + 1 denied + 1 expired) = 0.25 (pending ignored)
    assert.equal(result.approval_expiry_rate, 0.25);
    // 3 positive (acted+acknowledged) / 6 total = 0.5, 3 noise / 6 = 0.5
    assert.equal(result.proactive_accept_rate, 0.5);
    assert.equal(result.proactive_noise_rate, 0.5);
    // Sorted latency: [100, 200, 300, 400, 1000] -> p50 = 300, p95 = 880
    assert.equal(result.provider_ready_p50_ms, 300);
    assert.equal(result.provider_ready_p95_ms, 880);
    // Sorted decode_tok_per_s: [42.5, 50.0, 58.0] -> median 50
    assert.equal(result.local_model_tok_per_s, 50);
    // Token-weighted KV hit rate: (800 + 2400 + min(1200,1000)) / (1000+3000+1000) = 4200/5000 = 0.84
    assert.equal(result.kv_cache_hit_rate, 0.84);
    assert.equal(result.memory_peak_gib, 24.75);
    assert.equal(result.oom_count, 1);
  });

  it("filters timestamped events strictly to [now - windowHours, now] when now is anchored", () => {
    const now = "2026-12-05T12:00:00.000Z";
    const events = {
      tasks: [
        {
          id: "stale",
          status: "failed",
          created_at: "2026-12-04T11:59:59Z",
          finished_at: "2026-12-04T11:59:59Z",
        },
        {
          id: "boundary-in",
          status: "completed",
          created_at: "2026-12-04T12:00:00Z",
          finished_at: "2026-12-04T12:00:00Z",
        },
        {
          id: "long-running-finished-in",
          status: "completed",
          created_at: "2026-12-03T00:00:00Z",
          finished_at: "2026-12-05T08:00:00Z",
        },
        {
          id: "future-out",
          status: "failed",
          created_at: "2026-12-05T12:00:01Z",
        },
      ],
      task_inputs: [
        {
          task_id: "stale",
          cause: "human",
          created_at: "2026-12-04T10:00:00Z",
        },
        {
          task_id: "boundary-in",
          cause: "human_message",
          created_at: "2026-12-05T01:00:00Z",
        },
      ],
      approval_cards: [
        { id: "untimestamped", outcome: "expired" },
        { id: "old", outcome: "approved", created_at: "2026-12-01T00:00:00Z" },
      ],
    };

    const result = computeDogfoodMetrics(events, { now, windowHours: 24 });
    assert.equal(result.completed_tasks, 2);
    assert.equal(result.task_counts.failed, 0);
    assert.equal(result.human_interventions, 1);
    assert.equal(result.human_intervention_rate, 0.5);
    assert.equal(result.task_reliability_rate, 1);
    // Untimestamped approval card stays included while out-of-window card is excluded.
    assert.equal(result.approval_expiry_rate, 1);
  });

  it("avoids Infinity and NaN when zero tasks complete with human interventions", () => {
    const result = computeDogfoodMetrics(
      {
        tasks: [
          { id: "t1", status: "stalled", created_at: "2026-12-05T01:00:00Z" },
        ],
        task_inputs: [
          { task_id: "t1", cause: "human", created_at: "2026-12-05T01:05:00Z" },
          { task_id: "t1", cause: "human", created_at: "2026-12-05T01:10:00Z" },
        ],
        latency_samples: [{ provider_ready_ms: 250 }],
      },
      { now: "2026-12-05T02:00:00Z", windowHours: 24 },
    );

    assert.equal(result.completed_tasks, 0);
    assert.equal(result.human_interventions, 2);
    assert.equal(Number.isFinite(result.human_intervention_rate), true);
    assert.equal(result.human_intervention_rate, 2);
    assert.equal(result.task_reliability_rate, 0);
    assert.equal(result.provider_ready_p50_ms, 250);
    assert.equal(result.provider_ready_p95_ms, 250);
  });

  it("rejects invalid arguments", () => {
    assert.throws(() => computeDogfoodMetrics(null), TypeError);
    assert.throws(() => computeDogfoodMetrics([], {}), TypeError);
    assert.throws(
      () => computeDogfoodMetrics({}, { windowHours: 0 }),
      RangeError,
    );
    assert.throws(
      () => computeDogfoodMetrics({}, { now: "not-a-timestamp" }),
      RangeError,
    );
  });
});

describe("buildReadOnlySql", () => {
  it("builds a read-only SQL transaction referencing real TeamHub tables and columns", () => {
    const sql = buildReadOnlySql(48);

    assert.match(sql, /^BEGIN;\nSET TRANSACTION READ ONLY;/u);
    assert.match(sql, /SET LOCAL statement_timeout = '15000';/u);
    assert.match(sql, /48::double precision \* 3600\.0/u);
    assert.match(sql, /COMMIT;$/u);

    // Must never issue write statements.
    assert.doesNotMatch(
      sql,
      /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE)\b/iu,
    );

    // Must query real verified TeamHub schema tables and columns.
    for (const expectedFragment of [
      "FROM public.work_items",
      "FROM public.task_attempts",
      "stop_reason_code = 'quota_rate_limited'",
      "FROM public.task_input_revisions",
      "tir.cause = 'human_message' AND tir.input_revision > 1",
      "FROM public.decisions",
      "FROM public.agent_suggestions",
      "FROM public.agent_local_runs",
      "FROM public.local_benchmark_submissions",
      "b.decode_tok_s AS decode_tok_per_s",
    ]) {
      assert.equal(
        sql.includes(expectedFragment),
        true,
        `Expected SQL to include: ${expectedFragment}`,
      );
    }
  });

  it("rejects non-positive or non-numeric windowHours to prevent SQL injection", () => {
    assert.throws(() => buildReadOnlySql(-5), RangeError);
    assert.throws(
      () => buildReadOnlySql("24; DROP TABLE work_items;"),
      RangeError,
    );
  });
});

describe("dogfood-metrics CLI", () => {
  it("runs end-to-end against an offline JSON dump and writes --out", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "linger-dogfood-test-"));
    try {
      const inputPath = path.join(tmpDir, "events.json");
      const outPath = path.join(tmpDir, "nested", "dogfood-telemetry.json");
      writeFileSync(
        inputPath,
        JSON.stringify({
          tasks: [
            {
              id: "task-1",
              status: "completed",
              created_at: "2026-12-05T01:00:00Z",
              finished_at: "2026-12-05T01:05:00Z",
            },
          ],
          approval_cards: [{ id: "card-1", outcome: "approved" }],
          proactive_events: [{ id: "ev-1", outcome: "acted" }],
          latency_samples: [{ provider_ready_ms: 320 }],
          local_inference_samples: [
            {
              decode_tok_per_s: 64.2,
              prompt_tokens: 2000,
              cached_tokens: 1500,
              memory_peak_gib: 14.5,
              oom: false,
            },
          ],
        }),
        "utf8",
      );

      const stdout = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "--input",
          inputPath,
          "--window-hours",
          "24",
          "--now",
          "2026-12-05T02:00:00Z",
          "--out",
          outPath,
        ],
        { encoding: "utf8" },
      );

      const fromStdout = JSON.parse(stdout);
      const fromFile = JSON.parse(readFileSync(outPath, "utf8"));
      assert.deepEqual(fromFile, fromStdout);
      assert.equal(fromFile.schema_version, 1);
      assert.equal(fromFile.completed_tasks, 1);
      assert.equal(fromFile.task_reliability_rate, 1);
      assert.equal(fromFile.proactive_accept_rate, 1);
      assert.equal(fromFile.provider_ready_p50_ms, 320);
      assert.equal(fromFile.local_model_tok_per_s, 64.2);
      assert.equal(fromFile.kv_cache_hit_rate, 0.75);
      assert.equal(fromFile.memory_peak_gib, 14.5);
      assert.equal(fromFile.oom_count, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prints help cleanly and exits non-zero on missing input source", () => {
    const helpOut = execFileSync(process.execPath, [CLI_PATH, "--help"], {
      encoding: "utf8",
    });
    assert.match(helpOut, /--input <events\.json>/u);
    assert.match(helpOut, /--psql-url <url>/u);

    assert.throws(() => {
      execFileSync(process.execPath, [CLI_PATH], { stdio: "pipe" });
    });
  });
});
