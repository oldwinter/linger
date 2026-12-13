// @vitest-environment node

import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import zhCN from "@/i18n/locales/zh-CN.json";
import type { Translate } from "@/i18n/language";
import { formatMessage } from "@/i18n/messages";

import type {
  LocalHealthStatus,
  LocalHealthVerificationVerdict,
} from "./checkup-queries";
import {
  buildExternalEngineCommands,
  canMutateOverview,
  escapeShellArg,
  extractConflictInfo,
  FORBIDDEN_SIMPLE_JARGON_RE,
  formatDiffValueWithUnit,
  formatParamDiffDisplay,
  getAmbientStatusDotTone,
  isComputerSummaryActionable,
  isExternalEngineKind,
  isHiddenCheckupOverview,
  MAX_SIMPLE_CARDS,
  projectSimpleCheckup,
  rankFindings,
  resolveBottleneckLabel,
  resolveLocalAgentComputerId,
  resolveManualInstructionText,
  selectAmbientTargetComputer,
  shouldBreakThroughSnooze,
} from "./checkup-rules";
import {
  ALL_RULE_IDS,
  makeComputerSummary,
  makeFinding,
  makeOverview,
  makeReport,
  makeSnapshot,
  makeTenantSummary,
  makeVerification,
} from "./checkup-test-support";

const enT: Translate = (msg, ...values) =>
  formatMessage(msg, "en", undefined, values[0]);
const zhT: Translate = (msg, ...values) =>
  formatMessage(msg, "zh-CN", zhCN, values[0]);

const ALL_STATUSES: readonly LocalHealthStatus[] = [
  "hidden_cloud_only",
  "collecting",
  "healthy",
  "advisory",
  "critical",
  "regressed",
];

const ALL_VERDICTS: readonly LocalHealthVerificationVerdict[] = [
  "collecting",
  "improved",
  "neutral",
  "regressed",
  "inconclusive_low_sample",
  "inconclusive_config_drifted",
  "rolled_back",
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("checkup-rules pure logic & property invariants", () => {
  it("never leaks forbidden technical jargon in Simple Mode across all rules, statuses, verdicts, and locales (fast-check)", () => {
    const ruleArb = fc.constantFrom(...ALL_RULE_IDS);
    const statusArb = fc.constantFrom(...ALL_STATUSES);
    const verdictArb = fc.constantFrom(...ALL_VERDICTS);
    const findingArb = fc.record({
      rule_id: ruleArb,
      severity: fc.constantFrom("critical" as const, "advisory" as const),
      confidence: fc.constantFrom("high" as const, "medium" as const),
      bottleneck_code: fc.constantFrom(
        "kv_cache_bound",
        "vram_pressure",
        "memory_bw_bound",
        "oom_stepdown",
        "thermal_throttled",
        "prefill_compute_bound",
        "unknown_raw_knob_Q4_K_M",
      ),
      benefit_code: fc.constantFrom(
        "eliminate_oom_stepdown",
        "improve_kv_cache_hit",
        "boost_decode_speed",
        "unknown_kv_cache_Q8_0",
      ),
      cost_code: fc.constantFrom(
        "slight_context_precision",
        "engine_reload_required",
        "unknown_n_ctx_flash_attn",
      ),
      estimated_reload_sec: fc.integer({ min: 0, max: 60 }),
      writable: fc.boolean(),
      requires_reload: fc.boolean(),
      applied: fc.boolean(),
      dismissed: fc.boolean(),
    });

    fc.assert(
      fc.property(
        statusArb,
        fc.array(findingArb, { minLength: 0, maxLength: 6 }),
        fc.option(verdictArb, { nil: null }),
        fc.boolean(),
        (status, rawFindings, verdict, rollbackRecommended) => {
          const findings = rawFindings.map((item, idx) =>
            makeFinding({
              ...item,
              finding_id: `f-${idx}`,
              param_diffs: [
                {
                  knob_key: "kv_cache_quant",
                  layer: "daemon",
                  before_value: "f16",
                  after_value: "q8_0",
                },
                {
                  knob_key: "n_parallel",
                  layer: "daemon",
                  before_value: "4",
                  after_value: "2",
                },
                {
                  knob_key: "n_ctx",
                  layer: "daemon",
                  before_value: "65536",
                  after_value: "32768",
                },
              ],
            }),
          );
          const overview = makeOverview({
            status,
            latest_report: makeReport({ findings }),
            active_verification: verdict
              ? makeVerification({
                  verdict,
                  rollback_recommended: rollbackRecommended,
                })
              : null,
            snapshots: verdict ? [makeSnapshot()] : [],
          });

          for (const translate of [enT, zhT]) {
            const projection = projectSimpleCheckup(overview, translate);
            expect(projection.cards.length).toBeLessThanOrEqual(
              MAX_SIMPLE_CARDS,
            );
            const textsToAudit = [
              projection.statusLabel,
              projection.headline,
              ...projection.cards.flatMap((c) => [c.title, c.benefit, c.cost]),
              ...(projection.verification
                ? [projection.verification.text]
                : []),
            ];
            for (const text of textsToAudit) {
              expect(text).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
            }
          }
        },
      ),
      { numRuns: 120 },
    );
  });

  it("hides pure-cloud, unsupported, and missing overviews completely", () => {
    expect(isHiddenCheckupOverview(null)).toBe(true);
    expect(isHiddenCheckupOverview(undefined)).toBe(true);
    expect(isHiddenCheckupOverview(makeOverview({ supported: false }))).toBe(
      true,
    );
    expect(
      isHiddenCheckupOverview(makeOverview({ status: "hidden_cloud_only" })),
    ).toBe(true);
    expect(isHiddenCheckupOverview(makeOverview({ status: "healthy" }))).toBe(
      false,
    );
  });

  it("enforces snooze cooldown for advisory while letting critical and regressed break through", () => {
    const now = 1_765_500_000_000;
    const snoozedFuture = now + 5 * 86_400_000;
    const snoozedPast = now - 60_000;

    expect(shouldBreakThroughSnooze("advisory", false)).toBe(false);
    expect(shouldBreakThroughSnooze("critical", false)).toBe(true);
    expect(shouldBreakThroughSnooze("regressed", false)).toBe(true);
    expect(shouldBreakThroughSnooze("advisory", true)).toBe(true);

    // Snoozed advisory stays quiet.
    expect(
      isComputerSummaryActionable(
        makeComputerSummary({
          status: "advisory",
          snoozed_until_ms: snoozedFuture,
        }),
        now,
      ),
    ).toBe(false);

    // Expired snooze re-surfaces advisory.
    expect(
      isComputerSummaryActionable(
        makeComputerSummary({
          status: "advisory",
          snoozed_until_ms: snoozedPast,
        }),
        now,
      ),
    ).toBe(true);

    // Critical & regressed ALWAYS break through active snooze.
    expect(
      isComputerSummaryActionable(
        makeComputerSummary({
          status: "critical",
          snoozed_until_ms: snoozedFuture,
        }),
        now,
      ),
    ).toBe(true);
    expect(
      isComputerSummaryActionable(
        makeComputerSummary({
          status: "regressed",
          rollback_recommended: true,
          snoozed_until_ms: snoozedFuture,
        }),
        now,
      ),
    ).toBe(true);

    // Cloud-only, healthy, collecting, and non-owner computers stay silent.
    for (const silent of [
      makeComputerSummary({ status: "hidden_cloud_only" }),
      makeComputerSummary({ status: "healthy", actionable_finding_count: 0 }),
      makeComputerSummary({
        status: "collecting",
        actionable_finding_count: 0,
      }),
      makeComputerSummary({ viewer_is_owner: false, status: "critical" }),
      makeComputerSummary({ supported: false, status: "critical" }),
    ]) {
      expect(isComputerSummaryActionable(silent, now)).toBe(false);
    }
  });

  it("prioritizes regressed > critical > advisory across computers for L1 surfaces", () => {
    const now = 1_765_500_000_000;
    const summary = makeTenantSummary({
      highest_severity: "regressed",
      regressed_count: 1,
      computers: [
        makeComputerSummary({ computer_id: "cmp-adv", status: "advisory" }),
        makeComputerSummary({ computer_id: "cmp-crit", status: "critical" }),
        makeComputerSummary({
          computer_id: "cmp-reg",
          status: "regressed",
          rollback_recommended: true,
        }),
      ],
    });
    expect(selectAmbientTargetComputer(summary, now)?.computer_id).toBe(
      "cmp-reg",
    );
    expect(getAmbientStatusDotTone(summary, now)).toBe("danger");

    const advisoryOnly = makeTenantSummary({
      computers: [
        makeComputerSummary({ computer_id: "cmp-adv", status: "advisory" }),
      ],
    });
    expect(getAmbientStatusDotTone(advisoryOnly, now)).toBe("warning");
    expect(
      getAmbientStatusDotTone(
        makeTenantSummary({
          computers: [
            makeComputerSummary({
              status: "advisory",
              snoozed_until_ms: now + 60_000,
            }),
          ],
        }),
        now,
      ),
    ).toBeUndefined();
  });

  it("escapes arbitrary shell inputs safely for external BYOK engine commands (fast-check)", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (raw) => {
        const escaped = escapeShellArg(raw);
        // Must never contain raw newlines or control chars.
        expect(escaped).not.toMatch(/[\r\n\0]/u);
        // If unquoted, only strictly safe characters may appear.
        if (!escaped.startsWith("'")) {
          expect(escaped).toMatch(/^[A-Za-z0-9_./:@%+=,-]+$/u);
        } else {
          // Single-quoted token properly closes and escapes inner single quotes.
          expect(escaped.endsWith("'")).toBe(true);
          const unquoted = escaped.slice(1, -1).replaceAll("'\\''", "'");
          // eslint-disable-next-line no-control-regex
          const expectedCleaned = raw.replace(/[\x00-\x1f\x7f]/gu, "").trim();
          expect(unquoted).toBe(expectedCleaned);
        }
      }),
      { numRuns: 150 },
    );

    const maliciousOllama = buildExternalEngineCommands(
      makeFinding({
        engine: "ollama",
        writable: false,
        manual_commands: [],
        param_diffs: [
          {
            knob_key: "kv_cache_quant",
            layer: "external",
            before_value: "f16",
            after_value: "q8_0; rm -rf / #$(whoami)",
          },
          {
            knob_key: "n_parallel",
            layer: "external",
            before_value: "4",
            after_value: "2",
          },
        ],
      }),
    );
    expect(maliciousOllama).toHaveLength(1);
    expect(maliciousOllama[0]!.command).toBe(
      "OLLAMA_KV_CACHE_TYPE='q8_0; rm -rf / #$(whoami)' OLLAMA_NUM_PARALLEL=2 ollama serve",
    );

    const lmStudio = buildExternalEngineCommands(
      makeFinding({
        engine: "lmstudio",
        model_id: "qwen/model`id`",
        writable: false,
        manual_commands: [],
        param_diffs: [
          {
            knob_key: "n_ctx",
            layer: "external",
            before_value: "65536",
            after_value: "32768",
          },
        ],
      }),
    );
    expect(lmStudio[0]!.command).toBe(
      "lms load 'qwen/model`id`' --context-length 32768",
    );

    const llamaCpp = buildExternalEngineCommands(
      makeFinding({
        engine: "llamacpp",
        writable: false,
        manual_commands: [],
        param_diffs: [
          {
            knob_key: "kv_cache_quant",
            layer: "external",
            before_value: "f16",
            after_value: "q8_0",
          },
        ],
      }),
    );
    expect(llamaCpp[0]!.command).toBe("llama-server --cache-type-k q8_0");
  });

  it("extracts 409 conflict codes, drifted keys, diff display, mutation permissions, and local agent runtime", () => {
    const manualDriftErr = new TeamHubError({
      code: "MANUAL_DRIFT_DETECTED",
      driftedKeys: ["kv_cache_quant", "n_ctx"],
      message: "Manual drift",
      status: 409,
    });
    const manualInfo = extractConflictInfo(manualDriftErr, enT);
    expect(manualInfo.kind).toBe("manual_drift");
    expect(manualInfo.driftedKeys).toEqual(["kv_cache_quant", "n_ctx"]);
    expect(manualInfo.friendlyDriftedKeys[0]).toContain("kv_cache_quant");

    const configDriftedErr = new TeamHubError({
      code: "CONFIG_DRIFTED",
      details: [{ field: "idle_ttl_sec", reason: "changed" }],
      message: "Config drifted",
      status: 409,
    });
    const driftInfo = extractConflictInfo(configDriftedErr, enT);
    expect(driftInfo.kind).toBe("config_drifted");
    expect(driftInfo.driftedKeys).toEqual(["idle_ttl_sec"]);

    expect(
      formatParamDiffDisplay({
        after_value: "300",
        before_value: "60",
        knob_key: "idle_ttl_sec",
        layer: "daemon",
        unit: "s",
      }),
    ).toEqual({ after: "300 s", before: "60 s", knob: "idle_ttl_sec" });

    expect(canMutateOverview(makeOverview(), false)).toBe(true);
    expect(canMutateOverview(makeOverview(), true)).toBe(false);
    expect(
      canMutateOverview(makeOverview({ viewer_is_owner: false }), false),
    ).toBe(false);
    expect(canMutateOverview(makeOverview({ writable: false }), false)).toBe(
      false,
    );

    expect(
      resolveLocalAgentComputerId({
        placement: { computer_id: "cmp-1", type: "local" },
      }),
    ).toBe("cmp-1");
    expect(
      resolveLocalAgentComputerId({ placement: { type: "cloud" } }),
    ).toBeUndefined();
  });

  it("maps every canonical Daemon bottleneck_code, benefit_code, cost_code, and external.ollama knob", () => {
    const healthyLabel = resolveBottleneckLabel("healthy", enT);
    for (const code of [
      "oom_stepdown",
      "vram_contention",
      "queue_contention",
      "kv_cache_thrash",
      "decode_too_slow",
      "reasoning_bloat",
      "cold_load_churn",
      "idle_memory_pressure",
      "standby_starvation",
      "engine_stall_or_errors",
      "thermal_throttling",
      "headroom_upgrade",
    ]) {
      expect(resolveBottleneckLabel(code, enT)).not.toBe(healthyLabel);
    }

    const ollamaCmds = buildExternalEngineCommands(
      makeFinding({
        engine: "ollama",
        manual_commands: [],
        param_diffs: [
          {
            knob_key: "external.ollama.num_parallel",
            layer: "external",
            before_value: "2",
            after_value: "1",
          },
          {
            knob_key: "external.ollama.kv_cache_type",
            layer: "external",
            before_value: "f16",
            after_value: "q8_0",
          },
        ],
      }),
    );
    expect(ollamaCmds[0]?.command).toContain("OLLAMA_NUM_PARALLEL=1");
    expect(ollamaCmds[0]?.command).toContain("OLLAMA_KV_CACHE_TYPE=q8_0");

    // Backward-compatible null/undefined tolerance for optional findings arrays.
    expect(rankFindings(undefined)).toEqual([]);
    expect(rankFindings(null)).toEqual([]);
  });

  it("handles singular/plural diff units (P2-1), EXTERNAL_ENGINES (P2-3), UI instructions (P2-4), and leading-dash shell args (P2-8)", () => {
    // P2-1: exact singular/plural handling
    expect(formatDiffValueWithUnit("1", "slots")).toBe("1 slot");
    expect(formatDiffValueWithUnit("2", "slots")).toBe("2 slots");
    expect(formatDiffValueWithUnit("1", "reqs")).toBe("1 req");
    expect(formatDiffValueWithUnit("1", "turns")).toBe("1 turn");
    expect(formatDiffValueWithUnit("1", "tokens")).toBe("1 token");
    expect(formatDiffValueWithUnit("1", "hours")).toBe("1 hour");
    expect(formatDiffValueWithUnit("1", "days")).toBe("1 day");
    expect(
      formatParamDiffDisplay({
        after_value: "1",
        before_value: "2",
        knob_key: "daemon.max_concurrency:qwen3-14b-q4",
        layer: "daemon",
        unit: "slots",
      }),
    ).toEqual({
      after: "1 slot",
      before: "2 slots",
      knob: "daemon.max_concurrency:qwen3-14b-q4",
    });

    // P2-3: managed llamacpp is NOT external; omlx_attached IS external
    expect(isExternalEngineKind("ollama")).toBe(true);
    expect(isExternalEngineKind("lmstudio")).toBe(true);
    expect(isExternalEngineKind("omlx_attached")).toBe(true);
    expect(isExternalEngineKind("llamacpp")).toBe(false);
    expect(isExternalEngineKind("omlx_managed")).toBe(false);

    // P2-4: UI instructions are classified distinctly and localized instead of copied as shell commands
    const uiCmds = buildExternalEngineCommands(
      makeFinding({
        engine: "lmstudio",
        manual_commands: [
          {
            command: "context_length=16384, concurrent_predictions=1",
            engine: "lmstudio",
            kind: "ui_instruction",
            label_code: "local_health.manual.lmstudio_reduce_context",
          },
        ],
      }),
    );
    expect(uiCmds).toHaveLength(1);
    expect(uiCmds[0]!.kind).toBe("ui_instruction");
    expect(resolveManualInstructionText(uiCmds[0]!, enT)).toContain(
      "LM Studio",
    );

    // P2-8: leading-dash model IDs are quoted and guarded with `--` before positional args
    expect(escapeShellArg("--gpu=off")).toBe("'--gpu=off'");
    const dashModelCmds = buildExternalEngineCommands(
      makeFinding({
        engine: "lmstudio",
        manual_commands: [],
        model_id: "--evil-flag",
        param_diffs: [
          {
            after_value: "16384",
            before_value: "32768",
            knob_key: "n_ctx",
            layer: "external",
          },
        ],
      }),
    );
    expect(dashModelCmds[0]!.command).toBe(
      "lms load --context-length 16384 -- '--evil-flag'",
    );
  });
});
