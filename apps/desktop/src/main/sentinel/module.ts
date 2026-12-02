import type { Module, ModuleContext, StopReason } from "../modules.js";
import {
  AmbientClassifier,
  type LocalModelClassifierFn,
} from "./local-classifier.js";
import { SentinelStore } from "./sentinel-store.js";
import {
  assertLoopbackUrl,
  type CompiledRule,
  type EvaluationOutcome,
  type SentinelConfig,
  type SentinelEvent,
  type SentinelRuleInput,
  type SentinelSnapshot,
  type SentinelSourceKind,
  type SentinelTriggerRecord,
  type SentinelTriggerStatus,
  type SignalCollector,
} from "./types.js";

export type SentinelConfigPatch = Partial<
  Omit<SentinelConfig, "sources" | "quietHours"> & {
    readonly sources?: Partial<SentinelConfig["sources"]>;
    readonly quietHours?: Partial<SentinelConfig["quietHours"]>;
  }
>;

export interface AmbientSentinelModuleOptions {
  readonly storeFilePath: string;
  readonly collectors?: Partial<Record<SentinelSourceKind, SignalCollector>>;
  readonly classifier?: AmbientClassifier;
  readonly modelClassifier?: LocalModelClassifierFn;
  readonly now?: () => number;
}

type TriggerListener = (trigger: SentinelTriggerRecord) => void;

const ALL_SOURCES: readonly SentinelSourceKind[] = [
  "clipboard",
  "downloads",
  "terminal",
  "browser",
];

/**
 * Desktop main-process module for Feature #6: Zero-Cost 24/7 Local Ambient Sentinel.
 * Stays strictly default-OFF until explicitly opted in by the user, enforces
 * loopback-only local small-model classification, and persists bounded trigger
 * history and filter efficiency statistics.
 */
export class AmbientSentinelModule implements Module {
  readonly name = "AmbientSentinel";
  readonly dependsOn = ["Config"] as const;

  readonly #store: SentinelStore;
  readonly #classifier: AmbientClassifier;
  readonly #collectors = new Map<SentinelSourceKind, SignalCollector>();
  readonly #activeSources = new Set<SentinelSourceKind>();
  readonly #listeners = new Set<TriggerListener>();
  readonly #now: () => number;
  #ctx: ModuleContext | undefined;
  #started = false;
  #resumeTimer: NodeJS.Timeout | undefined;
  #eventChain: Promise<unknown> = Promise.resolve();

  constructor(options: AmbientSentinelModuleOptions) {
    this.#now = options.now ?? (() => Date.now());
    this.#store = new SentinelStore({
      filePath: options.storeFilePath,
      now: this.#now,
    });
    this.#classifier =
      options.classifier ??
      new AmbientClassifier({
        modelClassifier: options.modelClassifier,
        now: this.#now,
      });
    if (options.collectors) {
      for (const source of ALL_SOURCES) {
        const collector = options.collectors[source];
        if (collector) {
          this.#collectors.set(source, collector);
        }
      }
    }
  }

  registerCollector(collector: SignalCollector): void {
    this.#collectors.set(collector.source, collector);
    if (this.#started) {
      void this.#reconcileCollectors();
    }
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#started = true;
    this.#scheduleAutoResume();
    await this.#reconcileCollectors();
    ctx.log.info("sentinel.started", {
      enabled: this.#store.config().enabled,
      paused: this.#store.isPaused(),
      active_sources: [...this.#activeSources],
      rule_count: this.#store.rules().length,
    });
  }

  async stop(reason: StopReason): Promise<void> {
    this.#started = false;
    this.#clearResumeTimer();
    await this.#stopAllCollectors();
    await this.#eventChain.catch(() => undefined);
    this.#ctx?.log.info("sentinel.stopped", { reason });
  }

  getSnapshot(): SentinelSnapshot {
    const nowMs = this.#now();
    const paused = this.#store.isPaused(nowMs);
    const config = this.#store.config();
    return {
      config,
      paused,
      pausedUntil: this.#store.pausedUntilIso(nowMs),
      running: this.#started && config.enabled && !paused,
      activeSources: [...this.#activeSources],
      rules: this.#store.rules(),
      stats: this.#store.stats(),
      recentTriggers: this.#store.triggers(),
    };
  }

  async updateConfig(patch: SentinelConfigPatch): Promise<SentinelConfig> {
    if (patch.localModelUrl !== undefined) {
      assertLoopbackUrl(patch.localModelUrl);
    }
    const updated = this.#store.updateConfig(patch);
    if (this.#started) {
      await this.#reconcileCollectors();
    }
    this.#ctx?.log.info("sentinel.config_updated", {
      enabled: updated.enabled,
      sources: updated.sources,
      quiet_hours_enabled: updated.quietHours.enabled,
    });
    return updated;
  }

  setRules(inputs: readonly SentinelRuleInput[]): readonly CompiledRule[] {
    return this.#store.setRules(inputs);
  }

  addRule(input: SentinelRuleInput): CompiledRule {
    return this.#store.addRule(input);
  }

  removeRule(ruleId: string): boolean {
    return this.#store.removeRule(ruleId);
  }

  toggleRule(ruleId: string, enabled: boolean): CompiledRule | null {
    return this.#store.toggleRule(ruleId, enabled);
  }

  async pause(durationMs?: number): Promise<void> {
    this.#store.pause(durationMs);
    await this.#stopAllCollectors();
    this.#scheduleAutoResume();
    this.#ctx?.log.info("sentinel.paused", {
      duration_ms: durationMs ?? null,
    });
  }

  async resume(): Promise<void> {
    this.#clearResumeTimer();
    this.#store.resume();
    if (this.#started) {
      await this.#reconcileCollectors();
    }
    this.#ctx?.log.info("sentinel.resumed", {});
  }

  updateTriggerStatus(
    triggerId: string,
    status: SentinelTriggerStatus,
  ): SentinelTriggerRecord | null {
    return this.#store.updateTriggerStatus(triggerId, status);
  }

  clearTriggers(): void {
    this.#store.clearTriggers();
  }

  onTrigger(listener: TriggerListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Evaluates a single signal event through the 2-stage local gate.
   * Returns `null` if the sentinel is disabled, paused, or the event's source is disabled.
   */
  ingestEvent(event: SentinelEvent): Promise<EvaluationOutcome | null> {
    const task = this.#eventChain.then(() => this.#processEvent(event));
    this.#eventChain = task.catch(() => undefined);
    return task;
  }

  async #processEvent(event: SentinelEvent): Promise<EvaluationOutcome | null> {
    const config = this.#store.config();
    const nowMs = this.#now();
    if (!config.enabled || this.#store.isPaused(nowMs)) {
      return null;
    }
    if (!config.sources[event.source]) {
      return null;
    }

    this.#store.recordEventSeen(nowMs);
    const outcome = await this.#classifier.evaluate(
      event,
      this.#store.rules(),
      config,
    );

    switch (outcome.kind) {
      case "dropped_prefilter":
        this.#store.recordPrefilterDrop();
        break;
      case "suppressed_quiet_hours":
        this.#store.recordSuppressed("quiet_hours");
        break;
      case "suppressed_cooldown":
        this.#store.recordSuppressed("cooldown");
        break;
      case "suppressed_rate_limit":
        this.#store.recordSuppressed("rate_limit");
        break;
      case "ignored_by_model":
        this.#store.recordStage2Ignored();
        break;
      case "triggered":
        this.#store.recordTrigger(outcome.trigger);
        this.#ctx?.log.info("sentinel.triggered", {
          trigger_id: outcome.trigger.id,
          source: outcome.trigger.source,
          rule_id: outcome.trigger.ruleId,
          decision: outcome.trigger.decision,
          confidence: outcome.trigger.confidence,
        });
        for (const listener of this.#listeners) {
          try {
            listener(outcome.trigger);
          } catch (error) {
            this.#ctx?.log.warn("sentinel.trigger_listener_failed", {
              error: String(error),
            });
          }
        }
        break;
    }
    return outcome;
  }

  async #reconcileCollectors(): Promise<void> {
    const config = this.#store.config();
    const shouldRun =
      this.#started && config.enabled && !this.#store.isPaused();

    for (const source of ALL_SOURCES) {
      const collector = this.#collectors.get(source);
      const wantActive = Boolean(
        collector && shouldRun && config.sources[source],
      );
      const isActive = this.#activeSources.has(source);

      if (wantActive && !isActive && collector) {
        try {
          await collector.start((event) => {
            void this.ingestEvent(event);
          });
          this.#activeSources.add(source);
        } catch (error) {
          this.#ctx?.log.warn("sentinel.collector_start_failed", {
            source,
            error: String(error),
          });
        }
      } else if (!wantActive && isActive && collector) {
        try {
          await collector.stop();
        } catch (error) {
          this.#ctx?.log.warn("sentinel.collector_stop_failed", {
            source,
            error: String(error),
          });
        } finally {
          this.#activeSources.delete(source);
        }
      }
    }
  }

  async #stopAllCollectors(): Promise<void> {
    for (const source of [...this.#activeSources]) {
      const collector = this.#collectors.get(source);
      if (collector) {
        try {
          await collector.stop();
        } catch (error) {
          this.#ctx?.log.warn("sentinel.collector_stop_failed", {
            source,
            error: String(error),
          });
        }
      }
      this.#activeSources.delete(source);
    }
  }

  #scheduleAutoResume(): void {
    this.#clearResumeTimer();
    const untilIso = this.#store.pausedUntilIso();
    if (!untilIso || !this.#started) return;
    const delayMs = Math.max(0, Date.parse(untilIso) - this.#now());
    this.#resumeTimer = setTimeout(() => {
      this.#resumeTimer = undefined;
      void this.resume();
    }, delayMs);
    this.#resumeTimer.unref?.();
  }

  #clearResumeTimer(): void {
    if (this.#resumeTimer) {
      clearTimeout(this.#resumeTimer);
      this.#resumeTimer = undefined;
    }
  }
}
