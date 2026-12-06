import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";

import type {
  BattleCategory,
  BattleVote,
  BlindBattlePendingState,
  BlindBattleRevealedState,
  CategoryScoreboardView,
  CyberDebateResultView,
  DatasetFormat,
  DatasetScrubSummaryView,
  LoraAdapterVersionView,
  LoraBackendKind,
  LoraForgeOverviewView,
  RunCyberDebateInput,
  SandboxRunView,
  SandboxVote,
  SelfRefineProposalView,
  StartBattleRequest,
  TrainingJobProgressView,
} from "./types";

export class ModelArenaForgeApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly requestId?: string;

  constructor(options: {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
    readonly requestId?: string;
  }) {
    super(options.message);
    this.name = "ModelArenaForgeApiError";
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
  }
}

export interface BuildDatasetRequest {
  readonly format: DatasetFormat;
  readonly sources: {
    readonly wiki: boolean;
    readonly pocketNotes: boolean;
    readonly myRules: boolean;
    readonly blindBattles: boolean;
  };
}

export interface StartTrainingRequest {
  readonly backend: LoraBackendKind;
  readonly baseModelId: string;
  readonly datasetFormat: DatasetFormat;
}

export interface RunSandboxRequest {
  readonly adapterId: string;
  readonly prompts: readonly string[];
}

export interface ModelArenaForgeClient {
  runCyberDebate(
    input: RunCyberDebateInput,
    signal?: AbortSignal,
  ): Promise<CyberDebateResultView>;
  startBlindBattle(
    input: StartBattleRequest,
    signal?: AbortSignal,
  ): Promise<BlindBattlePendingState>;
  submitBattleVote(
    battleId: string,
    vote: BattleVote,
  ): Promise<BlindBattleRevealedState>;
  getScoreboard(
    category: BattleCategory | "overall",
    signal?: AbortSignal,
  ): Promise<CategoryScoreboardView>;
  listSelfRefineProposals(
    signal?: AbortSignal,
  ): Promise<readonly SelfRefineProposalView[]>;
  runSelfRefinePass(
    modelId: string,
  ): Promise<readonly SelfRefineProposalView[]>;
  acceptSelfRefineProposal(
    proposalId: string,
    variantId: string,
  ): Promise<SelfRefineProposalView>;
  dismissSelfRefineProposal(
    proposalId: string,
    reason?: string,
  ): Promise<SelfRefineProposalView>;
  getLoraForgeOverview(signal?: AbortSignal): Promise<LoraForgeOverviewView>;
  buildPersonalDataset(
    input: BuildDatasetRequest,
  ): Promise<DatasetScrubSummaryView>;
  startLoraTraining(
    input: StartTrainingRequest,
  ): Promise<TrainingJobProgressView>;
  cancelLoraTraining(jobId: string): Promise<TrainingJobProgressView>;
  activateAdapter(adapterId: string): Promise<LoraAdapterVersionView>;
  rollbackAdapter(baseModelId: string): Promise<{
    readonly baseModelId: string;
    readonly activeAdapter: LoraAdapterVersionView | null;
  }>;
  runSandboxComparison(
    input: RunSandboxRequest,
    signal?: AbortSignal,
  ): Promise<SandboxRunView>;
  rateSandboxPrompt(
    runId: string,
    promptId: string,
    rating: SandboxVote,
  ): Promise<SandboxRunView>;
}

export interface CreateModelArenaForgeClientOptions {
  /** Optional TeamHub API base URL (defaults to resolveTeamHubBaseUrl()). */
  readonly baseUrl?: string;
  /** Base path prefix proxied by TeamHub (default "/v0"). */
  readonly basePath?: string;
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function buildEndpointUrl(
  base: URL,
  basePath: string,
  endpointPath: string,
): string {
  const normalizedPrefix = basePath.replace(/^\/+|\/+$/gu, "");
  const normalizedEndpoint = endpointPath.replace(/^\/+/u, "");
  const relativePath = normalizedPrefix
    ? `${normalizedPrefix}/${normalizedEndpoint}`
    : normalizedEndpoint;
  return new URL(relativePath, base).toString();
}

async function requestJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetchImpl(url, {
    credentials: "include",
    ...init,
    headers: {
      accept: "application/json",
      ...(init?.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    let message = `Request failed (${String(response.status)})`;
    let code: string | undefined;
    let requestId: string | undefined;
    try {
      const payload: unknown = await response.json();
      if (isRecord(payload) && isRecord(payload.error)) {
        if (typeof payload.error.message === "string") {
          message = payload.error.message;
        }
        if (typeof payload.error.code === "string") {
          code = payload.error.code;
        }
        if (typeof payload.error.request_id === "string") {
          requestId = payload.error.request_id;
        }
      }
    } catch {
      // Keep fallback status message.
    }
    throw new ModelArenaForgeApiError({
      status: response.status,
      message,
      code,
      requestId,
    });
  }
  return (await response.json()) as T;
}

/**
 * Typed HTTP client targeting Wave-2 TeamHub proxy endpoints for Local Arena
 * and LoRA Forge. Uses zero browser storage and supports fetch injection.
 */
export function createModelArenaForgeClient(
  options: CreateModelArenaForgeClientOptions = {},
): ModelArenaForgeClient {
  const base = resolveTeamHubBaseUrl(options.baseUrl);
  const basePath = options.basePath ?? "/v0";
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const endpoint = (path: string) => buildEndpointUrl(base, basePath, path);

  return {
    runCyberDebate(input, signal) {
      return requestJson<CyberDebateResultView>(
        fetchImpl,
        endpoint("/local-arena/debates"),
        {
          method: "POST",
          body: JSON.stringify(input),
          signal,
        },
      );
    },
    startBlindBattle(input, signal) {
      return requestJson<BlindBattlePendingState>(
        fetchImpl,
        endpoint("/local-arena/battles"),
        {
          method: "POST",
          body: JSON.stringify(input),
          signal,
        },
      );
    },
    submitBattleVote(battleId, vote) {
      return requestJson<BlindBattleRevealedState>(
        fetchImpl,
        endpoint(`/local-arena/battles/${encodeURIComponent(battleId)}/vote`),
        {
          method: "POST",
          body: JSON.stringify({ vote }),
        },
      );
    },
    getScoreboard(category, signal) {
      return requestJson<CategoryScoreboardView>(
        fetchImpl,
        endpoint(
          `/local-arena/scoreboard?category=${encodeURIComponent(category)}`,
        ),
        { method: "GET", signal },
      );
    },
    async listSelfRefineProposals(signal) {
      const payload = await requestJson<{
        readonly proposals: readonly SelfRefineProposalView[];
      }>(fetchImpl, endpoint("/local-arena/self-refine/proposals"), {
        method: "GET",
        signal,
      });
      return payload.proposals;
    },
    async runSelfRefinePass(modelId) {
      const payload = await requestJson<{
        readonly proposalsCreated: readonly SelfRefineProposalView[];
      }>(fetchImpl, endpoint("/local-arena/self-refine/run"), {
        method: "POST",
        body: JSON.stringify({ modelId }),
      });
      return payload.proposalsCreated;
    },
    acceptSelfRefineProposal(proposalId, variantId) {
      return requestJson<SelfRefineProposalView>(
        fetchImpl,
        endpoint(
          `/local-arena/self-refine/proposals/${encodeURIComponent(proposalId)}/accept`,
        ),
        {
          method: "POST",
          body: JSON.stringify({ variantId }),
        },
      );
    },
    dismissSelfRefineProposal(proposalId, reason) {
      return requestJson<SelfRefineProposalView>(
        fetchImpl,
        endpoint(
          `/local-arena/self-refine/proposals/${encodeURIComponent(proposalId)}/dismiss`,
        ),
        {
          method: "POST",
          body: JSON.stringify({ reason }),
        },
      );
    },
    getLoraForgeOverview(signal) {
      return requestJson<LoraForgeOverviewView>(
        fetchImpl,
        endpoint("/lora-forge/overview"),
        { method: "GET", signal },
      );
    },
    buildPersonalDataset(input) {
      return requestJson<DatasetScrubSummaryView>(
        fetchImpl,
        endpoint("/lora-forge/datasets/build"),
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },
    startLoraTraining(input) {
      return requestJson<TrainingJobProgressView>(
        fetchImpl,
        endpoint("/lora-forge/jobs"),
        {
          method: "POST",
          body: JSON.stringify(input),
        },
      );
    },
    cancelLoraTraining(jobId) {
      return requestJson<TrainingJobProgressView>(
        fetchImpl,
        endpoint(`/lora-forge/jobs/${encodeURIComponent(jobId)}/cancel`),
        { method: "POST" },
      );
    },
    activateAdapter(adapterId) {
      return requestJson<LoraAdapterVersionView>(
        fetchImpl,
        endpoint(
          `/lora-forge/adapters/${encodeURIComponent(adapterId)}/activate`,
        ),
        { method: "POST" },
      );
    },
    rollbackAdapter(baseModelId) {
      return requestJson<{
        readonly baseModelId: string;
        readonly activeAdapter: LoraAdapterVersionView | null;
      }>(fetchImpl, endpoint("/lora-forge/adapters/rollback"), {
        method: "POST",
        body: JSON.stringify({ baseModelId }),
      });
    },
    runSandboxComparison(input, signal) {
      return requestJson<SandboxRunView>(
        fetchImpl,
        endpoint("/lora-forge/sandbox/run"),
        {
          method: "POST",
          body: JSON.stringify(input),
          signal,
        },
      );
    },
    rateSandboxPrompt(runId, promptId, rating) {
      return requestJson<SandboxRunView>(
        fetchImpl,
        endpoint(`/lora-forge/sandbox/${encodeURIComponent(runId)}/rate`),
        {
          method: "POST",
          body: JSON.stringify({ promptId, rating }),
        },
      );
    },
  };
}
