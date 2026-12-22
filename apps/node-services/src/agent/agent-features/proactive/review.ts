import type { AgentLogger } from "../../observability/agent-log.js";
import type { ModelOwner } from "../../../runtime-model-call-teamhub.js";
import type { ProactiveClient, ProactiveWindow } from "./client.js";
import { promptOpenItems } from "./judge.js";
import { renderProactiveDecideWake } from "./prompt.js";
import {
  renderTriageSummaryBlock,
  type ProactiveTriageAction,
  type ProactiveTriageDecision,
  type WindowTriageClassifier,
} from "./triage.js";

/** At most this many pending windows are reviewed per accepted input. */
const MAX_WINDOWS_PER_REVIEW = 3;

export interface ReviewDeps {
  readonly client: ProactiveClient;
  readonly triage?: WindowTriageClassifier;
  readonly logger?: AgentLogger;
  readonly now?: () => Date;
}

export interface ReviewOutcome {
  readonly judgedCount: number;
  readonly action?: ProactiveTriageAction | "decide";
  readonly reason?: string;
  readonly trackingItemId?: string;
  readonly fallback?: boolean;
}

function defaultTrackingTitle(window: ProactiveWindow): string {
  for (let i = window.messages.length - 1; i >= 0; i -= 1) {
    const candidate = window.messages[i]?.text.trim();
    if (candidate) {
      return candidate.length <= 200
        ? candidate
        : `${candidate.slice(0, 199).trimEnd()}…`;
    }
  }
  return `Follow-up from room ${window.judged_count}`;
}

async function runStage1Triage(
  deps: ReviewDeps,
  owner: ModelOwner,
  roomId: string,
  agentId: string,
  window: ProactiveWindow,
  now: Date,
  signal?: AbortSignal,
): Promise<{
  readonly decision?: ProactiveTriageDecision;
  readonly fallback: boolean;
}> {
  if (!deps.triage) return { fallback: false };
  try {
    const decision = await deps.triage({
      owner,
      roomId,
      window,
      now,
      signal,
      ...(deps.logger ? { logger: deps.logger } : {}),
    });
    return { decision, fallback: false };
  } catch (error) {
    if (signal?.aborted) throw error;
    deps.logger?.log("warn", "proactive.window_triage_failed", {
      roomId,
      agentId,
      judgedCount: window.judged_count,
      fallback: "wake",
      error,
    });
    return { fallback: true };
  }
}

/**
 * Hands each complete window of twenty through the cheap Stage-1 JSON triage
 * gate when configured:
 * - `NO_REPLY`: short-circuits at 0 main-session LLM tokens and finishes window
 * - `track`: records a lightweight tracking item directly without waking AnotherMe
 * - `wake` (or safe-open triage error fallback): queues a hidden wake for
 *   AnotherMe with the compact fenced triage summary, then marks the window judged.
 */
export async function reviewRoom(
  deps: ReviewDeps,
  roomId: string,
  agentId: string,
  signal?: AbortSignal,
  owner?: ModelOwner,
): Promise<readonly ReviewOutcome[]> {
  const outcomes: ReviewOutcome[] = [];
  for (let index = 0; index < MAX_WINDOWS_PER_REVIEW; index++) {
    const window = await deps.client.window(roomId, agentId, signal);
    if (!window) break;
    const now = deps.now?.() ?? new Date();
    const { decision, fallback } =
      owner && deps.triage
        ? await runStage1Triage(
            deps,
            owner,
            roomId,
            agentId,
            window,
            now,
            signal,
          )
        : { decision: undefined, fallback: false };

    if (decision?.action === "NO_REPLY") {
      deps.logger?.log("info", "proactive.window_triaged", {
        roomId,
        agentId,
        judgedCount: window.judged_count,
        action: decision.action,
        reason: decision.reason,
        ...(decision.model ? { model: decision.model } : {}),
        mainSessionWoken: false,
      });
      outcomes.push({
        judgedCount: window.judged_count,
        action: "NO_REPLY",
        reason: decision.reason,
      });
      if (!(await deps.client.finish(roomId, agentId, window.judged_count)))
        break;
      continue;
    }

    if (decision?.action === "track" && deps.client.recordTrack) {
      const tracked = await deps.client.recordTrack(
        roomId,
        agentId,
        {
          title: decision.trackingTitle || defaultTrackingTitle(window),
          kind: "todo",
          source_key: `proactive:window:${roomId}:${window.judged_count}`,
          source_ref: `room:${roomId}:window:${window.judged_count}`,
        },
        signal,
      );
      if (tracked) {
        deps.logger?.log("info", "proactive.window_triaged", {
          roomId,
          agentId,
          judgedCount: window.judged_count,
          action: decision.action,
          reason: decision.reason,
          trackingItemId: tracked.tracking_item_id,
          ...(decision.model ? { model: decision.model } : {}),
          mainSessionWoken: false,
        });
        outcomes.push({
          judgedCount: window.judged_count,
          action: "track",
          reason: decision.reason,
          trackingItemId: tracked.tracking_item_id,
        });
        if (!(await deps.client.finish(roomId, agentId, window.judged_count)))
          break;
        continue;
      }
    }

    const triageSummaryBlock = decision?.summary
      ? renderTriageSummaryBlock(decision.summary)
      : undefined;
    // Mandates act on outside events only, so a conversation window's wake
    // leaves the mandate rules out.
    await deps.client.queueWake(
      roomId,
      agentId,
      renderProactiveDecideWake(
        window.messages,
        window.guideline.rules,
        window.guideline.shadow_rules,
        promptOpenItems(window.open_items, now),
        triageSummaryBlock,
      ),
    );
    if (decision) {
      deps.logger?.log("info", "proactive.window_triaged", {
        roomId,
        agentId,
        judgedCount: window.judged_count,
        action: decision.action,
        reason: decision.reason,
        ...(decision.model ? { model: decision.model } : {}),
        mainSessionWoken: true,
      });
    }
    outcomes.push({
      judgedCount: window.judged_count,
      ...(decision
        ? { action: decision.action, reason: decision.reason }
        : fallback
          ? { action: "wake", fallback: true }
          : {}),
    });
    if (!(await deps.client.finish(roomId, agentId, window.judged_count)))
      break;
  }
  if (outcomes.length > 0 && deps.client.checkCrew) {
    try {
      const crewCheck = await deps.client.checkCrew(roomId, agentId, signal);
      if (crewCheck) {
        deps.logger?.log("info", "proactive.crew_checked", {
          roomId,
          agentId,
          action: crewCheck.action,
          ...(crewCheck.suggestion_id
            ? { suggestionId: crewCheck.suggestion_id }
            : {}),
          ...(crewCheck.reason_code
            ? { reasonCode: crewCheck.reason_code }
            : {}),
        });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      deps.logger?.log("warn", "proactive.crew_check_failed", {
        roomId,
        agentId,
        error,
      });
    }
  }
  return outcomes;
}
