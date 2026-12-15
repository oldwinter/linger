import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";

export const ENTITY_CATEGORIES = [
  "API_KEY",
  "PRIVATE_KEY",
  "JWT",
  "BEARER_TOKEN",
  "INTERNAL_IP",
  "EMAIL",
  "PHONE",
  "CREDIT_CARD",
  "SSN",
  "SECRET",
  "PERSON",
  "COMPANY",
  "CUSTOM_TERM",
  "SOURCE_CODE",
  "CONTRACT",
] as const;

export type EntityCategory = (typeof ENTITY_CATEGORIES)[number];

export const PRIVACY_POLICY_MODES = [
  "standard",
  "strict",
  "permissive",
  "off",
] as const;

export type PrivacyPolicyMode = (typeof PRIVACY_POLICY_MODES)[number];

export type DecisionChoice =
  | "pseudonymize_and_send"
  | "fallback_local"
  | "abort";

export const HYBRID_TASK_KINDS = [
  "background_memory",
  "wiki_refresh",
  "proactive_shadow",
  "meeting_notes",
  "title_generation",
  "tool_review",
  "interactive_chat",
  "deep_coding",
  "task_delegation",
] as const;

export type HybridTaskKind = (typeof HYBRID_TASK_KINDS)[number];

export interface GlossaryEntry {
  readonly term: string;
  readonly category: EntityCategory;
  readonly case_sensitive?: boolean;
  readonly whole_word?: boolean;
}

export const PRIVACY_CLASSIFIER_ENGINES = ["l1_only", "hot_llm"] as const;

export type PrivacyClassifierEngine =
  (typeof PRIVACY_CLASSIFIER_ENGINES)[number];

export interface PrivacyPolicyState {
  readonly mode: PrivacyPolicyMode;
  readonly block_categories: readonly EntityCategory[];
  readonly max_high_risk_before_block: number;
  readonly local_classifier_enabled: boolean;
  readonly classifier_engine?: PrivacyClassifierEngine;
}

export interface PrivacyClassifierStatus {
  readonly active_engine: PrivacyClassifierEngine;
  readonly hot_llm_available: boolean;
  readonly hot_llm_model?: string;
  readonly hot_llm_endpoint?: string;
}

export interface PrivacyClassifierCompareSpan {
  readonly start_utf16: number;
  readonly end_utf16: number;
  readonly category: string;
  readonly label: string;
  readonly placeholder: string;
  readonly risk: string;
  readonly confidence: number;
  readonly source: string;
}

export interface PrivacyClassifierCompareTrack {
  readonly engine: PrivacyClassifierEngine;
  readonly available: boolean;
  readonly degraded: boolean;
  readonly model_id?: string;
  readonly detail?: string;
  readonly latency_ms: number;
  readonly finding_count: number;
  readonly entity_counts: Readonly<Record<string, number>>;
  readonly spans: readonly PrivacyClassifierCompareSpan[];
  readonly masked_text: string;
}

export interface PrivacyClassifierCompareDiff {
  readonly l1_baseline_count: number;
  readonly hot_llm_count: number;
  readonly only_hot_llm_count: number;
}

export interface PrivacyClassifierCompareResponse {
  readonly input_chars: number;
  readonly tracks: Readonly<
    Partial<Record<PrivacyClassifierEngine, PrivacyClassifierCompareTrack>>
  >;
  readonly diff: PrivacyClassifierCompareDiff;
  readonly classifier_status: PrivacyClassifierStatus;
}

export function normalizeClassifierEngine(
  policy:
    | Pick<PrivacyPolicyState, "classifier_engine" | "local_classifier_enabled">
    | null
    | undefined,
): PrivacyClassifierEngine {
  const raw = policy?.classifier_engine as string | undefined;
  if (raw === "l1_only") return "l1_only";
  if (raw === "hot_llm" || raw === "dedicated_ner" || raw === "cascade") {
    return "hot_llm";
  }
  return policy?.local_classifier_enabled ? "hot_llm" : "l1_only";
}

export interface SessionAuditSummary {
  readonly session_id: string;
  readonly total_requests: number;
  readonly pseudonymized_count: number;
  readonly blocked_count: number;
  readonly allowed_count: number;
  readonly total_masked: number;
  readonly total_rehydrated: number;
  readonly entity_counts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly last_activity: string;
}

export interface PendingAirlockDecision {
  readonly decision_id: string;
  readonly session_id: string;
  readonly endpoint: string;
  readonly reason: string;
  readonly entity_counts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly choices: readonly DecisionChoice[];
  readonly in_flight?: boolean;
  readonly created_at: string;
}

export interface AirlockAuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly action: "pseudonymize" | "block" | "allow";
  readonly endpoint?: string;
  readonly total_masked: number;
  readonly rehydrated_count: number;
  readonly entity_counts?: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly blocked_reason?: string;
  readonly decision_choice?: string;
  readonly route_from?: string;
  readonly route_to?: string;
  readonly engine_used?: PrivacyClassifierEngine;
}

export interface ModelPricingRate {
  readonly modelId: string;
  readonly displayName: string;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
}

export interface TaskSavingsBreakdown {
  readonly taskKind: HybridTaskKind;
  readonly localCalls: number;
  readonly cloudCalls: number;
  readonly escalatedCalls: number;
  readonly localInputTokens: number;
  readonly localOutputTokens: number;
  readonly cloudInputTokens: number;
  readonly cloudOutputTokens: number;
  readonly savedUsd: number;
  readonly cloudSpentUsd: number;
}

export interface SavingsCockpitSnapshot {
  readonly monthKey: string;
  readonly referenceModelId: string;
  readonly month_saved_usd: number;
  readonly total_saved_tokens: number;
  readonly local_offload_ratio_pct: number;
  readonly month_cloud_spent_usd: number;
  readonly total_local_calls: number;
  readonly total_cloud_calls: number;
  readonly total_escalated_calls: number;
  readonly per_task: readonly TaskSavingsBreakdown[];
  readonly updated_at: string;
}

export interface HybridRuntimeAvailability {
  readonly localModelAvailable: boolean;
  readonly memoryArbiterYielded: boolean;
  readonly effectiveLocalAvailable: boolean;
  readonly privacyAirlockEnabled: boolean;
  readonly activeLocalModelId: string | null;
  readonly activeLocalModelBytes: number;
  readonly updatedAt: string;
}

export interface PrivacyRouterOverview {
  readonly computer_id: string;
  readonly policy: PrivacyPolicyState;
  readonly glossary: readonly GlossaryEntry[];
  readonly session_audit: SessionAuditSummary;
  readonly pending_decisions: readonly PendingAirlockDecision[];
  readonly recent_events?: readonly AirlockAuditEvent[];
  readonly savings: SavingsCockpitSnapshot;
  readonly pricing_models: readonly ModelPricingRate[];
  readonly runtime_availability?: HybridRuntimeAvailability;
  readonly classifier_status?: PrivacyClassifierStatus;
}

export class PrivacyRouterApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(options: {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
  }) {
    super(options.message);
    this.name = "PrivacyRouterApiError";
    this.status = options.status;
    this.code = options.code;
  }
}

export interface PrivacyRouterClient {
  getOverview(signal?: AbortSignal): Promise<PrivacyRouterOverview>;
  updatePrivacyPolicy(
    patch: Partial<PrivacyPolicyState>,
  ): Promise<PrivacyPolicyState>;
  updateGlossary(
    entries: readonly GlossaryEntry[],
  ): Promise<readonly GlossaryEntry[]>;
  purgeSessionVault(sessionId: string): Promise<void>;
  submitDecision(decisionId: string, choice: DecisionChoice): Promise<void>;
  setReferenceModel(modelId: string): Promise<SavingsCockpitSnapshot>;
  compareClassifiers?(text: string): Promise<PrivacyClassifierCompareResponse>;
}

export interface PrivacyRouterClientOptions {
  readonly tenantId: string;
  readonly computerId: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function buildRouteBase(
  baseUrl: string | undefined,
  tenantId: string,
  computerId: string,
): string {
  const base = resolveTeamHubBaseUrl(baseUrl);
  const path = `v0/tenants/${encodeURIComponent(tenantId)}/local-computers/${encodeURIComponent(computerId)}/privacy-router`;
  return new URL(path, base).toString().replace(/\/+$/, "");
}

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let code: string | undefined;
    let message = `Request failed with HTTP ${String(response.status)}`;
    try {
      const payload = (await response.json()) as {
        readonly error?: { readonly code?: string; readonly message?: string };
      };
      if (payload.error?.message) {
        message = payload.error.message;
      }
      if (payload.error?.code) {
        code = payload.error.code;
      }
    } catch {
      // Fall back to status-based message when error body is not JSON.
    }
    throw new PrivacyRouterApiError({
      status: response.status,
      message,
      code,
    });
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

export function normalizePrivacyRouterOverview(
  raw: PrivacyRouterOverview | null | undefined,
): PrivacyRouterOverview {
  const policy = raw?.policy;
  const savings = raw?.savings;
  return {
    ...(raw ?? {}),
    computer_id: typeof raw?.computer_id === "string" ? raw.computer_id : "",
    glossary: Array.isArray(raw?.glossary) ? raw.glossary.filter(Boolean) : [],
    pending_decisions: Array.isArray(raw?.pending_decisions)
      ? raw.pending_decisions.filter(Boolean)
      : [],
    policy: {
      ...(policy ?? {
        block_categories: [],
        local_classifier_enabled: false,
        max_high_risk_before_block: 0,
        mode: "standard",
      }),
      block_categories: Array.isArray(policy?.block_categories)
        ? policy.block_categories
        : [],
    },
    pricing_models: Array.isArray(raw?.pricing_models)
      ? raw.pricing_models.filter(Boolean)
      : [],
    recent_events: Array.isArray(raw?.recent_events)
      ? raw.recent_events.filter(Boolean)
      : [],
    savings: savings
      ? {
          ...savings,
          per_task: Array.isArray(savings.per_task) ? savings.per_task : [],
        }
      : savings,
  } as PrivacyRouterOverview;
}

export function createPrivacyRouterClient(
  options: PrivacyRouterClientOptions,
): PrivacyRouterClient {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const routeBase = buildRouteBase(
    options.baseUrl,
    options.tenantId,
    options.computerId,
  );

  async function requestJson<T>(
    suffix: string,
    init?: RequestInit,
  ): Promise<T> {
    const response = await fetchFn(`${routeBase}${suffix}`, {
      credentials: "include",
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    return parseJsonOrThrow<T>(response);
  }

  return {
    async getOverview(signal?: AbortSignal) {
      return normalizePrivacyRouterOverview(
        await requestJson<PrivacyRouterOverview>("", {
          method: "GET",
          signal,
        }),
      );
    },
    updatePrivacyPolicy(patch: Partial<PrivacyPolicyState>) {
      return requestJson<PrivacyPolicyState>("/policy", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    },
    updateGlossary(entries: readonly GlossaryEntry[]) {
      return requestJson<readonly GlossaryEntry[]>("/glossary", {
        method: "PUT",
        body: JSON.stringify({ entries }),
      });
    },
    async purgeSessionVault(sessionId: string) {
      await requestJson<void>(
        `/sessions/${encodeURIComponent(sessionId)}/vault`,
        {
          method: "DELETE",
        },
      );
    },
    async submitDecision(decisionId: string, choice: DecisionChoice) {
      await requestJson<void>(`/decisions/${encodeURIComponent(decisionId)}`, {
        method: "POST",
        body: JSON.stringify({ choice }),
      });
    },
    setReferenceModel(modelId: string) {
      return requestJson<SavingsCockpitSnapshot>("/savings/reference-model", {
        method: "PUT",
        body: JSON.stringify({ model_id: modelId }),
      });
    },
    compareClassifiers(text: string) {
      return requestJson<PrivacyClassifierCompareResponse>("/compare", {
        method: "POST",
        body: JSON.stringify({ text }),
      });
    },
  };
}
