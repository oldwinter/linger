import type { Language, Translate } from "@/i18n/language";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";

import { localModelsMessages } from "../local-models.messages";
import { checkupMessages as m } from "./local-model-checkup.messages";
import {
  normalizeLocalHealthFindings,
  normalizeLocalHealthManualCommands,
  normalizeLocalHealthParamDiffs,
  normalizeLocalHealthSnapshots,
  normalizeLocalHealthVerification,
} from "./checkup-normalize";
import type {
  LocalHealthComputerSummary,
  LocalHealthEvidenceMetric,
  LocalHealthFinding,
  LocalHealthMetricDelta,
  LocalHealthOverviewResponse,
  LocalHealthParamDiff,
  LocalHealthReport,
  LocalHealthRuleId,
  LocalHealthStatus,
  LocalHealthTuningSnapshot,
  LocalHealthVerification,
  TenantLocalHealthSummaryResponse,
} from "./checkup-queries";

/**
 * Technical terms strictly forbidden in Simple Mode copy across both en and zh-CN.
 */
export const FORBIDDEN_SIMPLE_JARGON_RE =
  /(?:\b(?:KV\s*Cache|BPW|n_parallel|n_ctx|Q\d+_[A-Za-z0-9_]*|Q\d+_|UMA|TTFT|OOM|prefill|decode|flash_attn|VRAM|oMLX|GGUF)\b|tok\/s)/iu;

const EXTERNAL_ENGINES = new Set<string>([
  "ollama",
  "lmstudio",
  "omlx_attached",
]);

// eslint-disable-next-line no-control-regex
const SHELL_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/gu;
const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9_./:@%+=,][A-Za-z0-9_./:@%+=,-]*$/u;

const SINGULAR_DIFF_UNITS: Readonly<Record<string, string>> = {
  days: "day",
  hours: "hour",
  reqs: "req",
  slots: "slot",
  tokens: "token",
  turns: "turn",
};

const UI_INSTRUCTION_LABEL_CODES = new Set<string>([
  "local_health.manual.choose_lighter_quant",
  "local_health.manual.download_lighter_variant",
  "local_health.manual.lmstudio_reduce_context",
  "local_health.manual.restart_or_switch_lighter_model",
  "local_health.manual.upgrade_higher_quality_variant",
]);

export const MAX_SIMPLE_CARDS = 2;

export interface SimpleCheckupActionCard {
  readonly findingId: string;
  readonly ruleId: LocalHealthRuleId;
  readonly dedupFingerprint: string;
  readonly title: string;
  readonly benefit: string;
  readonly cost: string;
  readonly severity: LocalHealthFinding["severity"];
  readonly writable: boolean;
  readonly requiresReload: boolean;
  readonly estimatedReloadSec: number;
  readonly manualCommand?: string;
  readonly manualInstruction?: ExternalCommandItem;
}

export interface SimpleVerificationSummary {
  readonly snapshotId: string;
  readonly verdict: LocalHealthVerification["verdict"];
  readonly text: string;
  readonly canRollback: boolean;
  readonly rollbackRecommended: boolean;
  readonly observing: boolean;
  readonly turnsDone: number;
  readonly turnsTarget: number;
}

export interface SimpleCheckupProjection {
  readonly statusLabel: string;
  readonly statusTone: "danger" | "neutral" | "success" | "warning";
  readonly headline: string;
  readonly cards: readonly SimpleCheckupActionCard[];
  readonly verification: SimpleVerificationSummary | null;
}

export interface CheckupConflictInfo {
  readonly kind:
    | "apply_in_progress"
    | "config_drifted"
    | "manual_drift"
    | "rollback_in_progress"
    | "unknown";
  readonly driftedKeys: readonly string[];
  readonly friendlyDriftedKeys: readonly string[];
  readonly message: string;
}

export interface ExternalCommandItem {
  readonly engine: string;
  readonly labelCode: string;
  readonly command: string;
  readonly kind: "shell_command" | "ui_instruction";
}

export function isHiddenCheckupOverview(
  overview: LocalHealthOverviewResponse | null | undefined,
): boolean {
  if (!overview) return true;
  if (!overview.supported) return true;
  return overview.status === "hidden_cloud_only";
}

export function isExternalEngineKind(engine: string | undefined): boolean {
  return typeof engine === "string" && EXTERNAL_ENGINES.has(engine);
}

export function isOverviewExternalReadOnly(
  overview: LocalHealthOverviewResponse | null | undefined,
  forceReadOnlyExternal = false,
): boolean {
  if (forceReadOnlyExternal) return true;
  if (!overview) return false;
  return !overview.writable && isExternalEngineKind(overview.engine_kind);
}

export function canMutateOverview(
  overview: LocalHealthOverviewResponse | null | undefined,
  offline: boolean,
): boolean {
  if (!overview || !overview.supported) return false;
  return (
    overview.online && !offline && overview.viewer_is_owner && overview.writable
  );
}

export function shouldBreakThroughSnooze(
  status: LocalHealthStatus,
  rollbackRecommended: boolean,
): boolean {
  return status === "critical" || status === "regressed" || rollbackRecommended;
}

export function isComputerSummaryActionable(
  summary: LocalHealthComputerSummary | null | undefined,
  nowMs: number,
): boolean {
  if (
    !summary ||
    typeof summary !== "object" ||
    !summary.supported ||
    !summary.viewer_is_owner ||
    summary.status === "hidden_cloud_only"
  ) {
    return false;
  }
  if (shouldBreakThroughSnooze(summary.status, summary.rollback_recommended)) {
    return true;
  }
  if (summary.status !== "advisory" || summary.actionable_finding_count <= 0) {
    return false;
  }
  if (
    typeof summary.snoozed_until_ms === "number" &&
    summary.snoozed_until_ms > nowMs
  ) {
    return false;
  }
  return true;
}

function summaryPriorityRank(summary: LocalHealthComputerSummary): number {
  if (summary.status === "regressed" || summary.rollback_recommended) return 3;
  if (summary.status === "critical") return 2;
  if (summary.status === "advisory") return 1;
  return 0;
}

export function selectAmbientTargetComputer(
  summary: TenantLocalHealthSummaryResponse | null | undefined,
  nowMs: number = Date.now(),
): LocalHealthComputerSummary | null {
  if (
    !summary ||
    !Array.isArray(summary.computers) ||
    summary.computers.length === 0
  ) {
    return null;
  }
  const eligible = summary.computers.filter(
    (item): item is LocalHealthComputerSummary =>
      Boolean(item) && isComputerSummaryActionable(item, nowMs),
  );
  if (eligible.length === 0) return null;
  const sorted = [...eligible].sort((a, b) => {
    const rankDiff = summaryPriorityRank(b) - summaryPriorityRank(a);
    if (rankDiff !== 0) return rankDiff;
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.actionable_finding_count !== b.actionable_finding_count) {
      return b.actionable_finding_count - a.actionable_finding_count;
    }
    return b.updated_at_ms - a.updated_at_ms;
  });
  return sorted[0] ?? null;
}

export function getAmbientStatusDotTone(
  summary: TenantLocalHealthSummaryResponse | null | undefined,
  nowMs: number = Date.now(),
): "danger" | "warning" | undefined {
  const target = selectAmbientTargetComputer(summary, nowMs);
  if (!target) return undefined;
  if (shouldBreakThroughSnooze(target.status, target.rollback_recommended)) {
    return "danger";
  }
  return "warning";
}

export function getComputerAmbientSummary(
  summary: TenantLocalHealthSummaryResponse | null | undefined,
  computerId: string | undefined,
  nowMs: number = Date.now(),
): LocalHealthComputerSummary | null {
  if (!summary || !computerId || !Array.isArray(summary.computers)) return null;
  const match = summary.computers.find(
    (item) => Boolean(item) && item.computer_id === computerId,
  );
  if (!match || !isComputerSummaryActionable(match, nowMs)) return null;
  return match;
}

export function resolveLocalAgentComputerId(
  runtime:
    | {
        readonly placement?: {
          readonly type?: string;
          readonly computer_id?: string | null;
        } | null;
      }
    | null
    | undefined,
): string | undefined {
  if (runtime?.placement?.type !== "local") return undefined;
  const id = runtime.placement.computer_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function rankFindings(
  findings: readonly LocalHealthFinding[] | null | undefined,
): readonly LocalHealthFinding[] {
  const safeFindings = normalizeLocalHealthFindings(findings);
  if (safeFindings.length === 0) return [];
  return safeFindings
    .filter((item) => !item.dismissed)
    .sort((a, b) => {
      if (a.applied !== b.applied) return a.applied ? 1 : -1;
      if (a.severity !== b.severity) return a.severity === "critical" ? -1 : 1;
      if (a.confidence !== b.confidence) {
        return a.confidence === "high" ? -1 : 1;
      }
      if (a.writable !== b.writable) return a.writable ? -1 : 1;
      return String(a.rule_id ?? "").localeCompare(String(b.rule_id ?? ""));
    });
}

export function activeReportFindings(
  report: LocalHealthReport | null | undefined,
): readonly LocalHealthFinding[] {
  if (!report) return [];
  return rankFindings(report.findings);
}

export function actionableWritableFindings(
  report: LocalHealthReport | null | undefined,
): readonly LocalHealthFinding[] {
  return activeReportFindings(report).filter(
    (item) =>
      !item.applied && item.writable && item.action_kind === "apply_tuning",
  );
}

const SIMPLE_RULE_COPY: Record<
  LocalHealthRuleId,
  {
    readonly title: Message;
    readonly benefit: Message;
    readonly cost: Message;
    readonly summary: Message;
  }
> = {
  R01_OOM_STEPDOWN: {
    title: m.simpleRuleR01Title,
    benefit: m.simpleRuleR01Benefit,
    cost: m.simpleRuleR01Cost,
    summary: m.simpleSummaryMemoryTight,
  },
  R02_EXTERNAL_VRAM_CONTENTION: {
    title: m.simpleRuleR02Title,
    benefit: m.simpleRuleR02Benefit,
    cost: m.simpleRuleR02Cost,
    summary: m.simpleSummaryMemoryTight,
  },
  R03_QUEUE_CONTENTION: {
    title: m.simpleRuleR03Title,
    benefit: m.simpleRuleR03Benefit,
    cost: m.simpleRuleR03Cost,
    summary: m.simpleSummaryQueueBusy,
  },
  R04_KV_CACHE_THRASH: {
    title: m.simpleRuleR04Title,
    benefit: m.simpleRuleR04Benefit,
    cost: m.simpleRuleR04Cost,
    summary: m.simpleSummaryMemoryTight,
  },
  R05_DECODE_TOO_SLOW_FOR_TIER: {
    title: m.simpleRuleR05Title,
    benefit: m.simpleRuleR05Benefit,
    cost: m.simpleRuleR05Cost,
    summary: m.simpleSummarySlowReplies,
  },
  R06_REASONING_BLOAT: {
    title: m.simpleRuleR06Title,
    benefit: m.simpleRuleR06Benefit,
    cost: m.simpleRuleR06Cost,
    summary: m.simpleSummaryLongThinking,
  },
  R07_TTL_TOO_SHORT_COLD_CHURN: {
    title: m.simpleRuleR07Title,
    benefit: m.simpleRuleR07Benefit,
    cost: m.simpleRuleR07Cost,
    summary: m.simpleSummaryColdStart,
  },
  R08_TTL_TOO_LONG_MEM_PRESSURE: {
    title: m.simpleRuleR08Title,
    benefit: m.simpleRuleR08Benefit,
    cost: m.simpleRuleR08Cost,
    summary: m.simpleSummaryIdleMemory,
  },
  R09_STANDBY_BG_STARVATION: {
    title: m.simpleRuleR09Title,
    benefit: m.simpleRuleR09Benefit,
    cost: m.simpleRuleR09Cost,
    summary: m.simpleSummaryBackgroundSkipped,
  },
  R10_OMLX_STALL_OR_ERROR_SPIKE: {
    title: m.simpleRuleR10Title,
    benefit: m.simpleRuleR10Benefit,
    cost: m.simpleRuleR10Cost,
    summary: m.simpleSummaryCriticalGeneric,
  },
  R11_THERMAL_THROTTLE_SUSTAINED: {
    title: m.simpleRuleR11Title,
    benefit: m.simpleRuleR11Benefit,
    cost: m.simpleRuleR11Cost,
    summary: m.simpleSummaryThermalHot,
  },
  R12_HEADROOM_UPGRADE_OPPORTUNITY: {
    title: m.simpleRuleR12Title,
    benefit: m.simpleRuleR12Benefit,
    cost: m.simpleRuleR12Cost,
    summary: m.simpleSummaryHeadroomUpgrade,
  },
};

function getSimpleRuleCopy(
  ruleId: string | null | undefined,
): (typeof SIMPLE_RULE_COPY)[LocalHealthRuleId] | undefined {
  if (typeof ruleId !== "string") return undefined;
  return (
    SIMPLE_RULE_COPY as Partial<
      Record<string, (typeof SIMPLE_RULE_COPY)[LocalHealthRuleId]>
    >
  )[ruleId];
}

export function resolveSimpleHeadline(
  overview: LocalHealthOverviewResponse,
  t: Translate,
): string {
  if (
    overview.status === "regressed" ||
    overview.active_verification?.rollback_recommended
  ) {
    return t(m.simpleSummaryRegressed);
  }
  if (overview.status === "collecting") {
    return t(m.simpleSummaryCollecting);
  }
  if (overview.status === "healthy") {
    return t(m.simpleSummaryHealthy);
  }
  const topFinding = activeReportFindings(overview.latest_report)[0];
  if (topFinding) {
    const ruleCopy = getSimpleRuleCopy(topFinding.rule_id);
    if (ruleCopy) {
      return t(ruleCopy.summary);
    }
  }
  return overview.status === "critical"
    ? t(m.simpleSummaryCriticalGeneric)
    : t(m.simpleSummaryAdvisoryGeneric);
}

export function resolveSimpleStatus(
  status: LocalHealthStatus,
  rollbackRecommended: boolean,
  t: Translate,
): {
  readonly label: string;
  readonly tone: SimpleCheckupProjection["statusTone"];
} {
  if (status === "regressed" || rollbackRecommended) {
    return { label: t(m.simpleStatusRegressed), tone: "danger" };
  }
  switch (status) {
    case "critical":
      return { label: t(m.simpleStatusCritical), tone: "danger" };
    case "advisory":
      return { label: t(m.simpleStatusAdvisory), tone: "warning" };
    case "collecting":
      return { label: t(m.simpleStatusCollecting), tone: "neutral" };
    default:
      return { label: t(m.simpleStatusHealthy), tone: "success" };
  }
}

export function findRollbackableSnapshot(
  snapshots: readonly LocalHealthTuningSnapshot[] | null | undefined,
  preferredSnapshotId?: string,
): LocalHealthTuningSnapshot | null {
  const safeSnapshots = normalizeLocalHealthSnapshots(snapshots);
  if (safeSnapshots.length === 0) return null;
  if (preferredSnapshotId) {
    const exact = safeSnapshots.find(
      (item) => item.snapshot_id === preferredSnapshotId && item.can_rollback,
    );
    if (exact) return exact;
  }
  return safeSnapshots.find((item) => item.can_rollback) ?? null;
}

export function projectSimpleCheckup(
  overview: LocalHealthOverviewResponse,
  t: Translate,
): SimpleCheckupProjection {
  const rollbackRecommended = Boolean(
    overview.active_verification?.rollback_recommended,
  );
  const { label: statusLabel, tone: statusTone } = resolveSimpleStatus(
    overview.status,
    rollbackRecommended,
    t,
  );
  const headline = resolveSimpleHeadline(overview, t);

  const ranked = activeReportFindings(overview.latest_report).filter(
    (item) => !item.applied,
  );
  const cards: SimpleCheckupActionCard[] = ranked
    .slice(0, MAX_SIMPLE_CARDS)
    .map((finding) => {
      const ruleCopy = getSimpleRuleCopy(finding.rule_id);
      const seconds = Math.max(1, finding.estimated_reload_sec || 6);
      const title = ruleCopy
        ? t(ruleCopy.title)
        : finding.severity === "critical"
          ? t(m.simpleStatusCritical)
          : t(m.simpleStatusAdvisory);
      const benefit = ruleCopy
        ? t(ruleCopy.benefit)
        : finding.severity === "critical"
          ? t(m.simpleSummaryCriticalGeneric)
          : t(m.simpleSummaryAdvisoryGeneric);
      const cost =
        finding.rule_id === "R10_OMLX_STALL_OR_ERROR_SPIKE"
          ? t(m.simpleRuleR10Cost, { seconds })
          : ruleCopy
            ? t(ruleCopy.cost)
            : finding.requires_reload
              ? t(m.simpleRuleR10Cost, { seconds })
              : t(m.simpleBackupPromise);
      const manualCommands = !finding.writable
        ? buildExternalEngineCommands(finding)
        : [];
      const firstManual = manualCommands[0];
      return {
        findingId: finding.finding_id,
        ruleId: finding.rule_id,
        dedupFingerprint: finding.dedup_fingerprint,
        title,
        benefit,
        cost,
        severity: finding.severity,
        writable: finding.writable && finding.action_kind === "apply_tuning",
        requiresReload: finding.requires_reload,
        estimatedReloadSec: finding.estimated_reload_sec,
        ...(firstManual?.kind === "shell_command"
          ? { manualCommand: firstManual.command }
          : {}),
        ...(firstManual ? { manualInstruction: firstManual } : {}),
      };
    });

  const verification = buildSimpleVerificationSummary(overview, t);

  return {
    statusLabel,
    statusTone,
    headline,
    cards,
    verification,
  };
}

function buildSimpleVerificationSummary(
  overview: LocalHealthOverviewResponse,
  t: Translate,
): SimpleVerificationSummary | null {
  const active = normalizeLocalHealthVerification(overview.active_verification);
  if (!active) {
    const rollbackable = findRollbackableSnapshot(overview.snapshots);
    if (!rollbackable) return null;
    return {
      snapshotId: rollbackable.snapshot_id,
      verdict: "neutral",
      text: t(m.simpleVerificationNeutral),
      canRollback: rollbackable.can_rollback,
      rollbackRecommended: false,
      observing: false,
      turnsDone: 0,
      turnsTarget: 0,
    };
  }
  const snapshot = findRollbackableSnapshot(
    overview.snapshots,
    active.snapshot_id,
  );
  const canRollback = Boolean(snapshot?.can_rollback);
  let text: string;
  if (active.verdict === "regressed" || active.rollback_recommended) {
    text = t(m.simpleVerificationRegressed);
  } else if (active.verdict === "collecting") {
    text = t(m.simpleVerificationObserving, {
      minTurns: active.min_post_turns,
      turns: active.post_valid_turns,
    });
  } else if (active.verdict === "improved") {
    text = t(m.simpleVerificationImproved);
  } else {
    text = t(m.simpleVerificationNeutral);
  }
  return {
    snapshotId: active.snapshot_id,
    verdict: active.verdict,
    text,
    canRollback,
    rollbackRecommended:
      active.verdict === "regressed" || active.rollback_recommended,
    observing: active.verdict === "collecting",
    turnsDone: active.post_valid_turns,
    turnsTarget: active.min_post_turns,
  };
}

const EXPERT_RULE_COPY: Record<
  LocalHealthRuleId,
  {
    readonly title: Message;
    readonly summary: Message;
    readonly fallbackBenefit: Message;
    readonly fallbackCost: Message;
  }
> = {
  R01_OOM_STEPDOWN: {
    title: m.expertRuleR01Title,
    summary: m.expertRuleR01Summary,
    fallbackBenefit: m.benefitEliminateOom,
    fallbackCost: m.costSlightContextPrecision,
  },
  R02_EXTERNAL_VRAM_CONTENTION: {
    title: m.expertRuleR02Title,
    summary: m.expertRuleR02Summary,
    fallbackBenefit: m.benefitReduceVramContention,
    fallbackCost: m.costShorterContextWindow,
  },
  R03_QUEUE_CONTENTION: {
    title: m.expertRuleR03Title,
    summary: m.expertRuleR03Summary,
    fallbackBenefit: m.benefitReduceQueueWait,
    fallbackCost: m.costLowerConcurrency,
  },
  R04_KV_CACHE_THRASH: {
    title: m.expertRuleR04Title,
    summary: m.expertRuleR04Summary,
    fallbackBenefit: m.benefitImproveKvHit,
    fallbackCost: m.costSlightContextPrecision,
  },
  R05_DECODE_TOO_SLOW_FOR_TIER: {
    title: m.expertRuleR05Title,
    summary: m.expertRuleR05Summary,
    fallbackBenefit: m.benefitBoostDecodeSpeed,
    fallbackCost: m.costShorterContextWindow,
  },
  R06_REASONING_BLOAT: {
    title: m.expertRuleR06Title,
    summary: m.expertRuleR06Summary,
    fallbackBenefit: m.benefitTrimReasoning,
    fallbackCost: m.costLighterReasoningDefault,
  },
  R07_TTL_TOO_SHORT_COLD_CHURN: {
    title: m.expertRuleR07Title,
    summary: m.expertRuleR07Summary,
    fallbackBenefit: m.benefitReduceColdLoads,
    fallbackCost: m.costLongerIdleRetention,
  },
  R08_TTL_TOO_LONG_MEM_PRESSURE: {
    title: m.expertRuleR08Title,
    summary: m.expertRuleR08Summary,
    fallbackBenefit: m.benefitReclaimIdleMemory,
    fallbackCost: m.costFasterIdleUnload,
  },
  R09_STANDBY_BG_STARVATION: {
    title: m.expertRuleR09Title,
    summary: m.expertRuleR09Summary,
    fallbackBenefit: m.benefitFixStandbyStarvation,
    fallbackCost: m.costLongerIdleRetention,
  },
  R10_OMLX_STALL_OR_ERROR_SPIKE: {
    title: m.expertRuleR10Title,
    summary: m.expertRuleR10Summary,
    fallbackBenefit: m.benefitRecoverEngineStability,
    fallbackCost: m.costEngineReloadRequired,
  },
  R11_THERMAL_THROTTLE_SUSTAINED: {
    title: m.expertRuleR11Title,
    summary: m.expertRuleR11Summary,
    fallbackBenefit: m.benefitMitigateThermal,
    fallbackCost: m.costLowerConcurrency,
  },
  R12_HEADROOM_UPGRADE_OPPORTUNITY: {
    title: m.expertRuleR12Title,
    summary: m.expertRuleR12Summary,
    fallbackBenefit: m.benefitUpgradeHeadroom,
    fallbackCost: m.costMoreMemoryUsed,
  },
};

const BENEFIT_CODE_MAP: Readonly<Record<string, Message>> = {
  eliminate_oom_stepdown: m.benefitEliminateOom,
  reduce_oom: m.benefitEliminateOom,
  "local_health.benefit.reduce_oom_stepdowns": m.benefitEliminateOom,
  reduce_vram_contention: m.benefitReduceVramContention,
  reduce_vram_pressure: m.benefitReduceVramContention,
  "local_health.benefit.reclaim_shared_memory": m.benefitReduceVramContention,
  reduce_queue_wait: m.benefitReduceQueueWait,
  "local_health.benefit.reduce_foreground_queue_wait": m.benefitReduceQueueWait,
  improve_kv_cache_hit: m.benefitImproveKvHit,
  reduce_kv_thrash: m.benefitImproveKvHit,
  "local_health.benefit.improve_kv_prefix_reuse": m.benefitImproveKvHit,
  boost_decode_speed: m.benefitBoostDecodeSpeed,
  speed_up_decode: m.benefitBoostDecodeSpeed,
  "local_health.benefit.faster_decode_speed": m.benefitBoostDecodeSpeed,
  trim_reasoning_overhead: m.benefitTrimReasoning,
  reduce_reasoning_bloat: m.benefitTrimReasoning,
  "local_health.benefit.reduce_reasoning_latency": m.benefitTrimReasoning,
  reduce_cold_loads: m.benefitReduceColdLoads,
  "local_health.benefit.reduce_cold_reload_wait": m.benefitReduceColdLoads,
  reclaim_idle_memory: m.benefitReclaimIdleMemory,
  "local_health.benefit.release_idle_memory": m.benefitReclaimIdleMemory,
  fix_standby_starvation: m.benefitFixStandbyStarvation,
  "local_health.benefit.restore_background_tasks":
    m.benefitFixStandbyStarvation,
  recover_engine_stability: m.benefitRecoverEngineStability,
  "local_health.benefit.stabilize_inference_engine":
    m.benefitRecoverEngineStability,
  mitigate_thermal_throttle: m.benefitMitigateThermal,
  "local_health.benefit.prevent_thermal_throttling": m.benefitMitigateThermal,
  upgrade_headroom_quality: m.benefitUpgradeHeadroom,
  "local_health.benefit.higher_model_quality": m.benefitUpgradeHeadroom,
};

const COST_CODE_MAP: Readonly<Record<string, Message>> = {
  slight_context_precision: m.costSlightContextPrecision,
  kv_quant_precision: m.costSlightContextPrecision,
  "local_health.cost.earlier_soft_compaction": m.costSlightContextPrecision,
  "local_health.cost.lighter_model_precision": m.costSlightContextPrecision,
  lower_concurrency: m.costLowerConcurrency,
  "local_health.cost.lower_parallelism_or_context": m.costLowerConcurrency,
  "local_health.cost.background_staggered": m.costLowerConcurrency,
  "local_health.cost.longer_cooldown_between_jobs": m.costLowerConcurrency,
  shorter_context_window: m.costShorterContextWindow,
  "local_health.cost.close_heavy_apps_or_shorter_ttl": m.costFasterIdleUnload,
  longer_idle_retention: m.costLongerIdleRetention,
  "local_health.cost.longer_idle_memory_hold": m.costLongerIdleRetention,
  "local_health.cost.wake_or_reroute_background": m.costLongerIdleRetention,
  faster_idle_unload: m.costFasterIdleUnload,
  "local_health.cost.occasional_cold_reload": m.costFasterIdleUnload,
  lighter_reasoning_default: m.costLighterReasoningDefault,
  "local_health.cost.shorter_chain_of_thought": m.costLighterReasoningDefault,
  engine_reload_required: m.costEngineReloadRequired,
  "local_health.cost.single_slot_or_restart": m.costEngineReloadRequired,
  more_memory_used: m.costMoreMemoryUsed,
  "local_health.cost.larger_model_footprint": m.costMoreMemoryUsed,
};

const BOTTLENECK_CODE_MAP: Readonly<Record<string, Message>> = {
  healthy: m.bottleneckHealthy,
  none: m.bottleneckHealthy,
  idle: m.bottleneckIdle,
  memory_bw_bound: m.bottleneckMemoryBw,
  decode_too_slow: m.bottleneckMemoryBw,
  kv_cache_bound: m.bottleneckKvCache,
  kv_cache_thrash: m.bottleneckKvCache,
  vram_pressure: m.bottleneckVramPressure,
  vram_contention: m.bottleneckVramPressure,
  oom_stepdown: m.bottleneckVramPressure,
  external_vram_contention: m.bottleneckVramPressure,
  idle_memory_pressure: m.bottleneckVramPressure,
  thermal_throttled: m.bottleneckThermal,
  thermal_throttle: m.bottleneckThermal,
  thermal_throttling: m.bottleneckThermal,
  prefill_compute_bound: m.bottleneckPrefillCompute,
  queue_contention: m.bottleneckQueue,
  ttl_cold_churn: m.bottleneckColdLoad,
  cold_load_churn: m.bottleneckColdLoad,
  ttl_memory_pressure: m.bottleneckVramPressure,
  reasoning_bloat: m.bottleneckReasoning,
  standby_starvation: m.bottleneckStandby,
  omlx_stall: m.bottleneckEngineStability,
  engine_stall_or_errors: m.bottleneckEngineStability,
  error_spike: m.bottleneckEngineStability,
  headroom_available: m.bottleneckHeadroom,
  headroom_upgrade: m.bottleneckHeadroom,
};

const METRIC_LABEL_MAP: Readonly<Record<string, Message>> = {
  decode_tok_s: m.metricDecodeTokS,
  decode_tok_s_avg: m.metricDecodeTokS,
  decode_tok_s_p50: m.metricDecodeTokS,
  decode_tok_s_p50_14d: m.metricDecodeTokS,
  ttft_ms_p50: m.metricTtftP50,
  ttft_p50_ms: m.metricTtftP50,
  ttft_ms_p95: m.metricTtftP95,
  ttft_p95_ms: m.metricTtftP95,
  queued_ms_p95: m.metricQueueWaitP95,
  queue_wait_ms_p95: m.metricQueueWaitP95,
  cache_hit_rate_pct: m.metricCacheHitRate,
  prefix_cache_hit_rate_pct: m.metricCacheHitRate,
  error_rate_pct: m.metricErrorRate,
  error_rate_24h_pct: m.metricErrorRate,
  user_cancel_rate_pct: m.metricUserCancelRate,
  cold_load_rate_pct: m.metricColdLoadRate,
  oom_stepdown_count: m.metricOomStepdowns,
  oom_stepdown_24h: m.metricOomStepdowns,
  thermal_throttle_count: m.metricThermalThrottles,
  thermal_throttle_7d: m.metricThermalThrottles,
  omlx_stall_count: m.metricOmlxStalls,
  omlx_stall_24h: m.metricOmlxStalls,
  standby_reject_count: m.metricStandbyRejects,
  standby_reject_count_7d: m.metricStandbyRejects,
  reasoning_token_ratio_pct: m.metricReasoningRatio,
};

function getExpertRuleCopy(
  ruleId: string | null | undefined,
): (typeof EXPERT_RULE_COPY)[LocalHealthRuleId] | undefined {
  if (typeof ruleId !== "string") return undefined;
  return (
    EXPERT_RULE_COPY as Partial<
      Record<string, (typeof EXPERT_RULE_COPY)[LocalHealthRuleId]>
    >
  )[ruleId];
}

export function resolveExpertRuleTitle(
  ruleId: LocalHealthRuleId,
  t: Translate,
): string {
  const ruleCopy = getExpertRuleCopy(ruleId);
  return ruleCopy ? t(ruleCopy.title) : String(ruleId);
}

export function resolveExpertRuleSummary(
  ruleId: LocalHealthRuleId,
  t: Translate,
): string {
  const ruleCopy = getExpertRuleCopy(ruleId);
  return ruleCopy ? t(ruleCopy.summary) : t(m.simpleSummaryAdvisoryGeneric);
}

export function resolveExpertBenefit(
  finding: LocalHealthFinding,
  t: Translate,
): string {
  const mapped = BENEFIT_CODE_MAP[finding.benefit_code];
  const fallback = getExpertRuleCopy(finding.rule_id)?.fallbackBenefit;
  return t(mapped ?? fallback ?? m.simpleSummaryAdvisoryGeneric);
}

export function resolveExpertCost(
  finding: LocalHealthFinding,
  t: Translate,
): string {
  const mapped = COST_CODE_MAP[finding.cost_code];
  const fallback = getExpertRuleCopy(finding.rule_id)?.fallbackCost;
  const chosen = mapped ?? fallback;
  const paramSeconds = finding.cost_params?.seconds;
  const seconds =
    typeof paramSeconds === "number" && Number.isFinite(paramSeconds)
      ? Math.max(1, Math.round(paramSeconds))
      : Math.max(1, finding.estimated_reload_sec || 6);
  if (chosen === m.costEngineReloadRequired) {
    return t(m.costEngineReloadRequired, { seconds });
  }
  if (!chosen) {
    return finding.requires_reload
      ? t(m.costEngineReloadRequired, { seconds })
      : t(m.simpleBackupPromise);
  }
  return t(chosen);
}

export function resolveBottleneckLabel(
  code: string | null | undefined,
  t: Translate,
): string {
  if (!code) return t(m.bottleneckHealthy);
  const mapped = BOTTLENECK_CODE_MAP[code];
  return mapped ? t(mapped) : t(m.bottleneckHealthy);
}

export function resolveEngineLabel(
  engine: string | undefined,
  t: Translate,
): string {
  switch (engine) {
    case "llamacpp":
      return t(m.engineLlamaCpp);
    case "omlx_managed":
      return t(m.engineOmlxManaged);
    case "omlx_attached":
      return t(m.engineOmlxAttached);
    case "ollama":
      return t(m.engineOllama);
    case "lmstudio":
      return t(m.engineLmStudio);
    default:
      return t(m.engineByokOther);
  }
}

export function resolveMetricLabel(metricKey: string, t: Translate): string {
  const mapped = METRIC_LABEL_MAP[metricKey];
  if (mapped) return t(mapped);
  return metricKey.replaceAll("_", " ");
}

export function resolveRiskBadge(
  finding: LocalHealthFinding,
  t: Translate,
): { readonly label: string; readonly tone: "info" | "neutral" | "warning" } {
  if (
    finding.risk_level === "low" &&
    finding.apply_policy === "auto_eligible"
  ) {
    return { label: t(m.riskAutoEligible), tone: "info" };
  }
  if (finding.risk_level === "high") {
    return { label: t(m.riskHighConfirm), tone: "warning" };
  }
  if (finding.risk_level === "medium") {
    return { label: t(m.riskMediumConfirm), tone: "neutral" };
  }
  return { label: t(m.riskLowConfirm), tone: "neutral" };
}

export function formatDiffValueWithUnit(
  value: string,
  unit?: string | null,
): string {
  const trimmedVal = value.trim();
  const trimmedUnit = unit?.trim() ?? "";
  if (!trimmedUnit) return trimmedVal;
  const numeric = Number(trimmedVal);
  const resolvedUnit =
    trimmedVal.length > 0 && Number.isFinite(numeric) && numeric === 1
      ? (SINGULAR_DIFF_UNITS[trimmedUnit.toLowerCase()] ?? trimmedUnit)
      : trimmedUnit;
  return `${trimmedVal} ${resolvedUnit}`.trim();
}

export function formatParamDiffDisplay(diff: LocalHealthParamDiff): {
  readonly before: string;
  readonly after: string;
  readonly knob: string;
} {
  return {
    knob: diff.knob_key,
    before: formatDiffValueWithUnit(diff.before_value, diff.unit),
    after: formatDiffValueWithUnit(diff.after_value, diff.unit),
  };
}

export function resolveManualInstructionText(
  item: ExternalCommandItem,
  t: Translate,
): string {
  switch (item.labelCode) {
    case "local_health.manual.download_lighter_variant":
      return t(m.manualInstructionDownloadLighter, { target: item.command });
    case "local_health.manual.choose_lighter_quant":
    case "local_health.manual.restart_or_switch_lighter_model":
      return t(m.manualInstructionChooseLighterQuant, {
        target: item.command || "Q4_K_M",
      });
    case "local_health.manual.upgrade_higher_quality_variant":
      return t(m.manualInstructionUpgradeVariant, { target: item.command });
    case "local_health.manual.lmstudio_reduce_context":
      return t(m.manualInstructionLmStudioReduceContext);
    default:
      return item.command;
  }
}

/** POSIX-safe shell escaping that strips ASCII control chars and NUL/newlines. */
export function escapeShellArg(raw: string): string {
  const cleaned = raw.replace(SHELL_CONTROL_CHARS_RE, "").trim();
  if (cleaned.length === 0) return "''";
  if (SAFE_SHELL_TOKEN_RE.test(cleaned)) return cleaned;
  return `'${cleaned.replaceAll("'", "'\\''")}'`;
}

function sanitizeShellCommandLine(raw: string): string {
  return raw.replace(SHELL_CONTROL_CHARS_RE, " ").replace(/\s+/gu, " ").trim();
}

const OLLAMA_KNOB_ENV_MAP: Readonly<Record<string, string>> = {
  kv_cache_quant: "OLLAMA_KV_CACHE_TYPE",
  kv_cache_type: "OLLAMA_KV_CACHE_TYPE",
  "external.ollama.kv_cache_type": "OLLAMA_KV_CACHE_TYPE",
  n_parallel: "OLLAMA_NUM_PARALLEL",
  max_parallel: "OLLAMA_NUM_PARALLEL",
  "external.ollama.num_parallel": "OLLAMA_NUM_PARALLEL",
  flash_attn: "OLLAMA_FLASH_ATTENTION",
  idle_ttl_sec: "OLLAMA_KEEP_ALIVE",
  keep_alive: "OLLAMA_KEEP_ALIVE",
  "external.ollama.keep_alive": "OLLAMA_KEEP_ALIVE",
  n_ctx: "OLLAMA_CONTEXT_LENGTH",
  context_window: "OLLAMA_CONTEXT_LENGTH",
  "external.ollama.num_ctx": "OLLAMA_CONTEXT_LENGTH",
};

const LLAMACPP_KNOB_FLAG_MAP: Readonly<Record<string, string>> = {
  kv_cache_quant: "--cache-type-k",
  kv_cache_type: "--cache-type-k",
  n_ctx: "--ctx-size",
  context_window: "--ctx-size",
  n_parallel: "--parallel",
  max_parallel: "--parallel",
  flash_attn: "--flash-attn",
};

export function buildExternalEngineCommands(
  finding:
    | Pick<
        LocalHealthFinding,
        "engine" | "manual_commands" | "model_id" | "param_diffs"
      >
    | null
    | undefined,
): readonly ExternalCommandItem[] {
  if (!finding || typeof finding !== "object") return [];
  const manualCommands = normalizeLocalHealthManualCommands(
    finding.manual_commands,
  );
  if (manualCommands.length > 0) {
    return manualCommands
      .map((item) => ({
        engine: item.engine,
        labelCode: item.label_code,
        command: sanitizeShellCommandLine(item.command),
        kind:
          item.kind === "ui_instruction" ||
          (item.kind !== "shell_command" &&
            UI_INSTRUCTION_LABEL_CODES.has(item.label_code))
            ? ("ui_instruction" as const)
            : ("shell_command" as const),
      }))
      .filter((item) => item.command.length > 0);
  }
  const paramDiffs = normalizeLocalHealthParamDiffs(finding.param_diffs);
  if (paramDiffs.length === 0) return [];

  if (finding.engine === "ollama") {
    const envPairs: string[] = [];
    for (const diff of paramDiffs) {
      const envName = OLLAMA_KNOB_ENV_MAP[diff.knob_key];
      if (!envName) continue;
      const value =
        envName === "OLLAMA_KEEP_ALIVE" &&
        /^\d+$/u.test(diff.after_value.trim())
          ? `${diff.after_value.trim()}s`
          : diff.after_value;
      envPairs.push(`${envName}=${escapeShellArg(value)}`);
    }
    if (envPairs.length > 0) {
      return [
        {
          engine: "ollama",
          labelCode: "ollama_env",
          command: `${envPairs.join(" ")} ollama serve`,
          kind: "shell_command",
        },
      ];
    }
  }

  if (finding.engine === "lmstudio") {
    const flags: string[] = [];
    for (const diff of paramDiffs) {
      if (diff.knob_key === "n_ctx" || diff.knob_key === "context_window") {
        flags.push("--context-length", escapeShellArg(diff.after_value));
      } else if (diff.knob_key === "idle_ttl_sec") {
        flags.push("--ttl", escapeShellArg(diff.after_value));
      }
    }
    const rawModel = (finding.model_id || "current-model")
      .replace(SHELL_CONTROL_CHARS_RE, "")
      .trim();
    const modelArg = escapeShellArg(rawModel || "current-model");
    const command =
      flags.length > 0
        ? rawModel.startsWith("-")
          ? `lms load ${flags.join(" ")} -- ${modelArg}`
          : `lms load ${modelArg} ${flags.join(" ")}`
        : rawModel.startsWith("-")
          ? `lms load -- ${modelArg}`
          : `lms load ${modelArg}`;
    return [
      {
        engine: "lmstudio",
        labelCode: "lmstudio_cli",
        command,
        kind: "shell_command",
      },
    ];
  }

  if (finding.engine === "llamacpp") {
    const flags: string[] = [];
    for (const diff of paramDiffs) {
      const flag = LLAMACPP_KNOB_FLAG_MAP[diff.knob_key];
      if (!flag) continue;
      flags.push(flag, escapeShellArg(diff.after_value));
    }
    if (flags.length > 0) {
      return [
        {
          engine: "llamacpp",
          labelCode: "llamacpp_flags",
          command: `llama-server ${flags.join(" ")}`,
          kind: "shell_command",
        },
      ];
    }
  }

  const fallbackLines = paramDiffs.map((diff) => {
    const safeKey = diff.knob_key.replace(/[^A-Za-z0-9_]/gu, "_").toUpperCase();
    return `${safeKey || "PARAM"}=${escapeShellArg(diff.after_value)}`;
  });
  return [
    {
      engine: finding.engine || "byok_other",
      labelCode: "external_env",
      command: fallbackLines.join(" "),
      kind: "shell_command",
    },
  ];
}

const FRIENDLY_KNOB_NAMES: Readonly<Record<string, string>> = {
  kv_cache_quant: "KV cache quantization (kv_cache_quant)",
  kv_cache_type: "KV cache type (kv_cache_type)",
  n_ctx: "Context window (n_ctx)",
  context_window: "Context window (context_window)",
  n_parallel: "Parallel slots (n_parallel)",
  max_parallel: "Parallel slots (max_parallel)",
  idle_ttl_sec: "Idle unload TTL (idle_ttl_sec)",
  standby_policy: "Standby policy (standby_policy)",
  reasoning_effort: "Reasoning effort (reasoning_effort)",
  flash_attn: "Flash attention (flash_attn)",
  max_batch_size: "Batch size (max_batch_size)",
};

export function formatKnobKeyFriendly(knobKey: string): string {
  return FRIENDLY_KNOB_NAMES[knobKey] ?? knobKey;
}

const CHECKUP_ERROR_CODE_MESSAGES: Readonly<Record<string, Message<string>>> = {
  BAD_GATEWAY: localModelsMessages.refusalServiceUnavailable,
  COMPUTER_NOT_FOUND: localModelsMessages.refusalComputerNotFound,
  COMPUTER_NOT_OWNED: localModelsMessages.refusalForbidden,
  COMPUTER_OFFLINE: localModelsMessages.refusalOffline,
  DAEMON_UNAVAILABLE: localModelsMessages.refusalServiceUnavailable,
  FORBIDDEN: localModelsMessages.refusalForbidden,
  GATEWAY_TIMEOUT: localModelsMessages.refusalServiceUnavailable,
  INTERNAL_ERROR: teamHubErrorMessages.internal,
  LOCAL_AI_CONTROL_EXPIRED: localModelsMessages.refusalServiceUnavailable,
  LOCAL_AI_CONTROL_TIMEOUT: localModelsMessages.refusalServiceUnavailable,
  LOCAL_AI_FORBIDDEN: localModelsMessages.refusalForbidden,
  LOCAL_COMPUTER_NOT_FOUND: localModelsMessages.refusalComputerNotFound,
  LOCAL_COMPUTER_OFFLINE: localModelsMessages.refusalOffline,
  LOCAL_HEALTH_FORBIDDEN: localModelsMessages.refusalForbidden,
  RATE_LIMITED: teamHubErrorMessages.rateLimited,
  SERVICE_UNAVAILABLE: localModelsMessages.refusalServiceUnavailable,
  UNAUTHENTICATED: teamHubErrorMessages.unauthenticated,
  UPSTREAM_UNAVAILABLE: localModelsMessages.refusalServiceUnavailable,
};

export function extractConflictInfo(
  error: unknown,
  t: Translate,
): CheckupConflictInfo {
  if (error instanceof TeamHubTransportError) {
    return {
      kind: "unknown",
      driftedKeys: [],
      friendlyDriftedKeys: [],
      message: t(teamHubErrorMessages.unreachable),
    };
  }
  if (!(error instanceof TeamHubError)) {
    return {
      kind: "unknown",
      driftedKeys: [],
      friendlyDriftedKeys: [],
      message: t(m.genericActionError),
    };
  }
  const driftedFromField = Array.isArray(error.driftedKeys)
    ? error.driftedKeys.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      )
    : [];
  const driftedFromDetails = Array.isArray(error.details)
    ? error.details
        .map((item) =>
          item && typeof item === "object" && "field" in item
            ? (item as { field?: unknown }).field
            : undefined,
        )
        .filter(
          (item): item is string => typeof item === "string" && item.length > 0,
        )
    : [];
  const driftedKeys = [
    ...new Set([...driftedFromField, ...driftedFromDetails]),
  ];
  const friendlyDriftedKeys = driftedKeys.map(formatKnobKeyFriendly);
  const code =
    typeof error.code === "string" ? error.code.trim().toUpperCase() : "";

  switch (code) {
    case "APPLY_IN_PROGRESS":
      return {
        kind: "apply_in_progress",
        driftedKeys,
        friendlyDriftedKeys,
        message: t(m.conflictApplyInProgress),
      };
    case "CONFIG_DRIFTED":
      return {
        kind: "config_drifted",
        driftedKeys,
        friendlyDriftedKeys,
        message: t(m.conflictConfigDriftedBody),
      };
    case "MANUAL_DRIFT_DETECTED":
      return {
        kind: "manual_drift",
        driftedKeys,
        friendlyDriftedKeys,
        message: t(m.conflictManualDriftBody),
      };
    case "ROLLBACK_IN_PROGRESS":
      return {
        kind: "rollback_in_progress",
        driftedKeys,
        friendlyDriftedKeys,
        message: t(m.conflictRollbackInProgress),
      };
    default: {
      const mapped = Object.hasOwn(CHECKUP_ERROR_CODE_MESSAGES, code)
        ? CHECKUP_ERROR_CODE_MESSAGES[code]
        : undefined;
      return {
        kind: "unknown",
        driftedKeys,
        friendlyDriftedKeys,
        message: t(mapped ?? m.genericActionError),
      };
    }
  }
}

export function formatSignedDeltaPct(
  deltaPct: number,
  language: Language,
): string {
  if (!Number.isFinite(deltaPct)) return "0%";
  const formatted = new Intl.NumberFormat(formatLocale(language), {
    maximumFractionDigits: 1,
    minimumFractionDigits: 0,
  }).format(Math.abs(deltaPct));
  if (deltaPct > 0.05) return `+${formatted}%`;
  if (deltaPct < -0.05) return `-${formatted}%`;
  return "0%";
}

export function formatNumericWithUnit(
  value: number,
  unit: string,
  language: Language,
): string {
  if (!Number.isFinite(value)) return "—";
  const locale = formatLocale(language);
  if (unit === "ms" && value >= 1_000) {
    const sec = new Intl.NumberFormat(locale, {
      maximumFractionDigits: 2,
      minimumFractionDigits: 1,
    }).format(value / 1_000);
    return `${sec} s`;
  }
  const decimals = unit === "count" || unit === "turns" ? 0 : 1;
  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: decimals,
    minimumFractionDigits: 0,
  }).format(value);
  if (!unit || unit === "count") return formatted;
  if (unit === "%") return `${formatted}%`;
  return `${formatted} ${unit}`;
}

export function formatEvidenceChip(
  metric: LocalHealthEvidenceMetric,
  t: Translate,
  language: Language,
): string {
  return `${resolveMetricLabel(metric.key, t)} ${formatNumericWithUnit(
    metric.value,
    metric.unit,
    language,
  )}`;
}

export function formatCompactTtft(
  ttftMs: number | null | undefined,
  language: Language,
): string | null {
  if (ttftMs == null || !Number.isFinite(ttftMs) || ttftMs < 0) return null;
  if (ttftMs >= 1_000) {
    const formatted = new Intl.NumberFormat(formatLocale(language), {
      maximumFractionDigits: 2,
      minimumFractionDigits: 1,
    }).format(ttftMs / 1_000);
    return `${formatted}s`;
  }
  const formatted = new Intl.NumberFormat(formatLocale(language), {
    maximumFractionDigits: 0,
  }).format(ttftMs);
  return `${formatted} ms`;
}

export function formatCompactDecodeRate(
  tokPerSec: number | null | undefined,
  language: Language,
): string | null {
  if (tokPerSec == null || !Number.isFinite(tokPerSec) || tokPerSec <= 0) {
    return null;
  }
  const formatted = new Intl.NumberFormat(formatLocale(language), {
    maximumFractionDigits: 1,
    minimumFractionDigits: 1,
  }).format(tokPerSec);
  return `${formatted} tok/s`;
}

export function remainingVerificationHours(
  verification: LocalHealthVerification,
  nowMs: number = Date.now(),
): number {
  const targetEndMs =
    typeof verification.eval_target_end_ms === "number" &&
    Number.isFinite(verification.eval_target_end_ms)
      ? verification.eval_target_end_ms
      : nowMs;
  const remainingMs = Math.max(0, targetEndMs - nowMs);
  return Math.max(1, Math.ceil(remainingMs / 3_600_000));
}

export function deltaDirectionToneClass(
  direction: LocalHealthMetricDelta["direction"],
): string {
  if (direction === "improved") return "text-app-success";
  if (direction === "regressed") return "text-app-danger";
  return "text-muted-foreground";
}
