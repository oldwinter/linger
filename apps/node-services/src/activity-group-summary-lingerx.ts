/**
 * Internal Node Services endpoint (`POST /internal/v1/activity-group-summary`)
 * that generates concise bilingual one-line human summaries for collapsed Room
 * activity groups via the lightweight `triage` workload route (or strictly a
 * currently loaded trusted local Pi model under Air-Gapped / local-only mode).
 *
 * Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
 * ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
 */

import { randomUUID } from "node:crypto";
import { isRecord } from "@linger/service-kit";
import { isTrustedLocalModelTarget } from "@linger/service-kit/local-model-sampling";
import { normalizeLocalPiModel } from "@linger/service-kit/local-pi-model";
import type { components } from "@linger/wire-contracts/node-services-internal/types";
import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";

import type { RunnerGateway } from "./agent/runner-gateway/runner-gateway.js";
import { loadedLocalPiModels } from "./agent/runner-gateway/standby-policy.js";
import { isNodeAirgapBlockingOutbound } from "./airgap-runtime.js";
import { FAST_BACKGROUND_PRIORITY } from "./model-tasks.js";
import { ModelCallError, type ModelCall } from "./runtime-model-call.js";
import { redactSensitiveText } from "./sensitive-text.js";
import {
  isLocalRuntimeExplicitlyUnavailable,
  isLocalRuntimeYielded,
  isStrictPrivacyOrAirgapActive,
  onHybridPrivacyBlockChange,
  type HybridRouterBridgeProvider,
} from "./task-tier-routing.js";

export const ACTIVITY_GROUP_SUMMARY_PATH =
  "/internal/v1/activity-group-summary";

const DEFAULT_TIMEOUT_MS = 25_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_PROMPT_CHARS = 6_000;
const MAX_INSTRUCTIONS_CHARS = 4_000;

const SUMMARY_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: ["zh", "en"],
  properties: {
    zh: { type: "string" },
    en: { type: "string" },
  },
};

type GenerateRequest =
  components["schemas"]["ActivityGroupSummaryGenerateRequest"];
type GenerateResponse =
  components["schemas"]["ActivityGroupSummaryGenerateResponse"];

export type ActivitySummaryGateway = Pick<
  RunnerGateway,
  | "invokeModel"
  | "runtimeModels"
  | "supportsModelInvoke"
  | "supportsModelInvokeModel"
> & {
  localModelsSnapshot?: (computerId: string) =>
    | (Pick<Partial<LocalModelsSnapshot>, "available"> & {
        readonly models?: readonly {
          readonly state?: string;
          readonly pi_model?: string;
        }[];
      })
    | undefined;
};

export type ActivitySummaryErrorResponder = (
  status: 400 | 403 | 502 | 503 | 504,
  code: string,
  message: string,
) => Response;

function validGenerateRequest(value: unknown): value is GenerateRequest {
  if (!isRecord(value)) return false;
  const requiredStrings = [
    value.tenant_id,
    value.owner_actor_id,
    value.room_id,
    value.segment_key,
    value.prompt,
  ];
  if (
    !requiredStrings.every((v) => typeof v === "string" && v.trim().length > 0)
  ) {
    return false;
  }
  if ((value.segment_key as string).length > 96) return false;
  if ((value.prompt as string).length > MAX_PROMPT_CHARS) return false;
  if (
    value.instructions !== undefined &&
    (typeof value.instructions !== "string" ||
      value.instructions.trim().length === 0 ||
      value.instructions.length > MAX_INSTRUCTIONS_CHARS)
  ) {
    return false;
  }
  if (value.local_only !== undefined && typeof value.local_only !== "boolean") {
    return false;
  }
  if (
    value.computer_id !== undefined &&
    (typeof value.computer_id !== "string" || !value.computer_id.trim())
  ) {
    return false;
  }
  if (
    value.agent_id !== undefined &&
    (typeof value.agent_id !== "string" || !value.agent_id.trim())
  ) {
    return false;
  }
  if (
    value.timeout_ms !== undefined &&
    (!Number.isInteger(value.timeout_ms) ||
      (value.timeout_ms as number) < MIN_TIMEOUT_MS ||
      (value.timeout_ms as number) > MAX_TIMEOUT_MS)
  ) {
    return false;
  }
  return true;
}

function selectLoadedTrustedLocalModel(
  gateway: ActivitySummaryGateway | undefined,
  computerId: string | undefined,
): string | undefined {
  if (!gateway || !computerId) return undefined;
  if (
    !gateway.supportsModelInvoke(computerId, "pi") ||
    !gateway.supportsModelInvokeModel(computerId)
  ) {
    return undefined;
  }
  const snapshot = gateway.localModelsSnapshot?.(computerId);
  const loaded = loadedLocalPiModels(
    snapshot as Partial<LocalModelsSnapshot> | undefined,
  );
  if (loaded.length === 0) return undefined;
  const loadedSet = new Set(loaded.map((m) => normalizeLocalPiModel(m)));
  const runtimeCatalog = gateway.runtimeModels(computerId, "pi") ?? [];
  for (const entry of runtimeCatalog) {
    const wireModel = entry.runtimeModel?.trim();
    if (!wireModel) continue;
    if (!loadedSet.has(normalizeLocalPiModel(wireModel))) continue;
    if (
      !isTrustedLocalModelTarget("pi", wireModel, entry.link) ||
      !isTrustedLocalModelTarget("pi", entry.id, entry.link)
    ) {
      continue;
    }
    return wireModel;
  }
  return undefined;
}

function parseBilingualSummaryJson(
  rawText: string,
): { readonly zh: string; readonly en: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/iu, "")
    .replace(/\s*```$/u, "")
    .trim();
  const candidates = [unwrapped];
  const firstBrace = unwrapped.indexOf("{");
  const lastBrace = unwrapped.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = unwrapped.slice(firstBrace, lastBrace + 1);
    if (sliced !== unwrapped) candidates.push(sliced);
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (!isRecord(parsed)) continue;
      const zh = typeof parsed.zh === "string" ? parsed.zh.trim() : "";
      const en = typeof parsed.en === "string" ? parsed.en.trim() : "";
      if (zh || en) {
        return { zh, en };
      }
    } catch {
      // Try next candidate slice.
    }
  }
  return null;
}

/**
 * Handles `POST /internal/v1/activity-group-summary`.
 *
 * Security & privacy guarantees:
 * - Redacts prompt and instructions via `redactSensitiveText` before dispatch.
 * - Under Air-Gapped Mode (`isNodeAirgapBlockingOutbound()`) or explicit
 *   `local_only: true`, ONLY a currently loaded trusted local Pi model on the
 *   owner's Computer may execute (with `requireBoundLocalModel: true`);
 *   otherwise fails closed with 403 `AIRGAP_BLOCKED` and zero outbound I/O.
 * - Normal mode routes via `modelCall.call({ kind: "triage", workloadKind: "triage", effort: "none" })`
 *   so tenant-configured lightweight routes or warm local models answer without
 *   spending flagship reasoning tokens.
 */
export async function handleActivityGroupSummary(options: {
  readonly modelCall: ModelCall | undefined;
  readonly gateway: ActivitySummaryGateway | undefined;
  readonly hybridRouterBridge?: HybridRouterBridgeProvider;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly fail: ActivitySummaryErrorResponder;
}): Promise<Response> {
  const { modelCall, gateway, hybridRouterBridge, body, signal, fail } =
    options;
  if (!validGenerateRequest(body)) {
    return fail(
      400,
      "INVALID_REQUEST",
      "Invalid activity group summary request",
    );
  }

  const timeoutMs = body.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const sanitizedPrompt = redactSensitiveText(body.prompt).trim();
  const sanitizedInstructions = body.instructions
    ? redactSensitiveText(body.instructions).trim()
    : undefined;
  if (!sanitizedPrompt) {
    return fail(400, "INVALID_REQUEST", "Empty activity group summary prompt");
  }

  const strictPrivacy = isStrictPrivacyOrAirgapActive(hybridRouterBridge);
  const enforceLocalOnly = Boolean(body.local_only) || strictPrivacy;
  const headers = { "Cache-Control": "no-store" };

  if (enforceLocalOnly) {
    const localBlocked =
      isLocalRuntimeYielded(hybridRouterBridge) ||
      isLocalRuntimeExplicitlyUnavailable(hybridRouterBridge);
    const computerId = body.computer_id?.trim();
    const agentId = body.agent_id?.trim();
    const localModel = localBlocked
      ? undefined
      : selectLoadedTrustedLocalModel(gateway, computerId);
    if (!gateway || !computerId || !agentId || !localModel) {
      return strictPrivacy
        ? fail(
            403,
            "AIRGAP_BLOCKED",
            "Strict local-only privacy policy requires a non-yielded loaded local model for activity summaries",
          )
        : fail(
            503,
            "SERVICE_UNAVAILABLE",
            "Local model is unavailable or yielded for activity summaries",
          );
    }
    const localSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(timeoutMs + 5_000),
    ]);
    try {
      const combinedInput = sanitizedInstructions
        ? `${sanitizedInstructions}\n\n${sanitizedPrompt}`
        : sanitizedPrompt;
      const invoked = await gateway.invokeModel(computerId, {
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
        agentId,
        runtimeType: "pi",
        model: localModel,
        requireBoundLocalModel: true,
        mode: "text",
        reasoningEffort: "none",
        timeoutMs,
        input: combinedInput,
        queue: {
          kind: "triage",
          priority: FAST_BACKGROUND_PRIORITY,
          key: `activity-summary:${body.room_id}:${body.segment_key}:${randomUUID()}`,
        },
        signal: localSignal,
      });
      if (invoked.outcome !== "completed" || !invoked.text?.trim()) {
        return fail(
          502,
          "MODEL_OUTPUT_INVALID",
          "Local model returned no summary",
        );
      }
      const parsed = parseBilingualSummaryJson(invoked.text);
      if (!parsed) {
        return fail(
          502,
          "MODEL_OUTPUT_INVALID",
          "Local model output was not valid bilingual summary JSON",
        );
      }
      const responseBody: GenerateResponse = {
        zh: parsed.zh,
        en: parsed.en,
        model: invoked.model?.trim() || localModel,
      };
      return Response.json(responseBody, { headers });
    } catch {
      if (localSignal.aborted && !signal.aborted) {
        return fail(504, "MODEL_CALL_TIMED_OUT", "Activity summary timed out");
      }
      return fail(503, "SERVICE_UNAVAILABLE", "Local activity summary failed");
    }
  }

  if (!modelCall) {
    return fail(
      503,
      "SERVICE_UNAVAILABLE",
      "Model runtime is unavailable for activity summaries",
    );
  }

  const airgapAbort = new AbortController();
  const unsubscribeAirgap = onHybridPrivacyBlockChange(
    hybridRouterBridge,
    () => {
      airgapAbort.abort();
    },
  );
  const callSignal = AbortSignal.any([
    signal,
    airgapAbort.signal,
    AbortSignal.timeout(timeoutMs + 5_000),
  ]);

  try {
    const result = await modelCall.call({
      kind: "triage",
      workloadKind: "triage",
      taskTier: "summary_compact",
      key: `activity-summary:${body.room_id}:${body.segment_key}`,
      owner: {
        tenantId: body.tenant_id,
        ownerActorId: body.owner_actor_id,
      },
      effort: "none",
      ...(sanitizedInstructions ? { instructions: sanitizedInstructions } : {}),
      input: sanitizedPrompt,
      timeoutMs,
      schemaName: "activity_group_summary",
      outputSchema: SUMMARY_OUTPUT_SCHEMA,
      signal: callSignal,
    });
    const zh =
      typeof result.output.zh === "string" ? result.output.zh.trim() : "";
    const en =
      typeof result.output.en === "string" ? result.output.en.trim() : "";
    if (!zh && !en) {
      return fail(502, "MODEL_OUTPUT_INVALID", "Empty activity summary output");
    }
    const responseBody: GenerateResponse = {
      zh,
      en,
      ...(result.model?.trim() ? { model: result.model.trim() } : {}),
    };
    return Response.json(responseBody, { headers });
  } catch (error) {
    if (
      airgapAbort.signal.aborted ||
      isNodeAirgapBlockingOutbound() ||
      isStrictPrivacyOrAirgapActive(hybridRouterBridge)
    ) {
      return fail(
        403,
        "AIRGAP_BLOCKED",
        "Air-Gapped Mode blocked outbound model call",
      );
    }
    if (error instanceof ModelCallError) {
      if (error.kind === "timed_out") {
        return fail(504, "MODEL_CALL_TIMED_OUT", "Activity summary timed out");
      }
      if (error.kind === "invalid_output" || error.kind === "output_limited") {
        return fail(
          502,
          "MODEL_OUTPUT_INVALID",
          "Invalid activity summary output",
        );
      }
      return fail(
        503,
        "SERVICE_UNAVAILABLE",
        "Activity summary runtime unavailable",
      );
    }
    return fail(
      503,
      "SERVICE_UNAVAILABLE",
      "Activity summary generation failed",
    );
  } finally {
    unsubscribeAirgap();
  }
}
