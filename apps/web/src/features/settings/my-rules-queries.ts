import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubProactiveMandate,
  TeamHubProactiveRuleBook,
} from "@/features/teamhub/teamhub-types";

/**
 * Ensures rule-book collections are always arrays so partial or malformed
 * responses degrade cleanly to empty states instead of crashing render paths.
 */
export function normalizeRuleBook(
  raw: Partial<TeamHubProactiveRuleBook> | null | undefined,
): TeamHubProactiveRuleBook {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    ...(source as TeamHubProactiveRuleBook),
    rules: Array.isArray(source.rules) ? source.rules : [],
    clues: Array.isArray(source.clues) ? source.clues : [],
    divergences: Array.isArray(source.divergences) ? source.divergences : [],
    mandates: Array.isArray(source.mandates) ? source.mandates : [],
  };
}

export const myRulesQueryKey = (tenantId: string) =>
  ["teamhub", "proactive-rules", tenantId] as const;

export function myRulesQueryOptions(client: TeamHubClient, tenantId: string) {
  return queryOptions({
    queryKey: myRulesQueryKey(tenantId),
    queryFn: async () =>
      normalizeRuleBook(
        await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/me/proactive-rules", {
            params: { path: { tenantId } },
          }),
        ),
      ),
    // Nightly learning and Another Me's judgments change it while away.
    staleTime: 0,
  });
}

/** Creates one active Human-authored permanent rule and returns the updated rule book. */
export async function createMyPermanentRule(
  client: TeamHubClient,
  tenantId: string,
  input: { readonly text: string; readonly note?: string },
): Promise<TeamHubProactiveRuleBook> {
  return normalizeRuleBook(
    await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/me/proactive-rules", {
        body: {
          text: input.text,
          ...(input.note ? { note: input.note } : {}),
        },
        params: { path: { tenantId } },
      }),
    ),
  );
}

/** One rule command; each answers with the whole rule book after it. */
export type MyRulesCommand =
  | { kind: "pin"; ruleId: string; pinned: boolean }
  | { kind: "edit"; ruleId: string; text: string }
  | { kind: "delete"; ruleId: string }
  | { kind: "promote"; ruleId: string }
  | { kind: "mandate"; ruleId: string; mandate: TeamHubProactiveMandate };

export async function runMyRulesCommand(
  client: TeamHubClient,
  tenantId: string,
  command: MyRulesCommand,
): Promise<TeamHubProactiveRuleBook> {
  const path = { tenantId, ruleId: command.ruleId };
  switch (command.kind) {
    case "pin":
      return normalizeRuleBook(
        await teamHubData(
          client.api.PUT(
            "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}/pin",
            {
              body: { pinned: command.pinned },
              params: { path },
            },
          ),
        ),
      );
    case "edit":
      return normalizeRuleBook(
        await teamHubData(
          client.api.PATCH(
            "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}",
            {
              body: { text: command.text },
              params: { path },
            },
          ),
        ),
      );
    case "delete":
      return normalizeRuleBook(
        await teamHubData(
          client.api.DELETE(
            "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}",
            {
              params: { path },
            },
          ),
        ),
      );
    case "mandate":
      return normalizeRuleBook(
        await teamHubData(
          client.api.PUT(
            "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}/mandate",
            { body: { mandate: command.mandate }, params: { path } },
          ),
        ),
      );
    case "promote":
      return normalizeRuleBook(
        await teamHubData(
          client.api.POST(
            "/v0/tenants/{tenantId}/me/proactive-rules/{ruleId}/promotion",
            { params: { path } },
          ),
        ),
      );
  }
}
