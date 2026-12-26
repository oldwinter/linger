// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

export const PROMPT_OPTIMIZE_MAX_CHARS = 24_000;

export type PromptOptimizeRequest =
  components["schemas"]["PromptOptimizeRequest"];
export type PromptOptimizeResponse =
  components["schemas"]["PromptOptimizeResponse"];

export type PromptOptimizeRunner = (
  request: PromptOptimizeRequest,
  signal: AbortSignal,
) => Promise<PromptOptimizeResponse>;

export function isPromptOptimizeAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

export function isLocalModelUnavailableError(error: unknown): boolean {
  if (error instanceof TeamHubError) {
    return (
      error.code === "LOCAL_MODEL_UNAVAILABLE" ||
      error.code === "AIRGAP_BLOCKED"
    );
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return code === "LOCAL_MODEL_UNAVAILABLE" || code === "AIRGAP_BLOCKED";
  }
  return false;
}

/**
 * Calls the stateless TeamHub prompt-optimization endpoint with `no-store`
 * cache discipline and cancellation support. Unsent drafts never enter query caches.
 */
export async function optimizeComposerPrompt(
  api: TeamHubApi,
  tenantId: string,
  body: PromptOptimizeRequest,
  signal: AbortSignal,
): Promise<PromptOptimizeResponse> {
  return teamHubData(
    api.POST("/v0/tenants/{tenantId}/prompt-optimize", {
      params: { path: { tenantId } },
      body,
      signal,
      cache: "no-store",
      redirect: "error",
    }),
  );
}
