import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

export type LifeAlchemyOverview =
  components["schemas"]["LifeAlchemyOverviewResponse"];
export type LifeTicket = components["schemas"]["LifeTicket"];
export type LifeTicketHighlight = components["schemas"]["LifeTicketHighlight"];
export type LifeTicketStampKind = components["schemas"]["LifeTicketStampKind"];
export type LifeTicketSourceKind =
  components["schemas"]["LifeTicketSourceKind"];
export type LifeSlowFlashback = components["schemas"]["LifeSlowFlashback"];
export type LifeUndercurrentSummary =
  components["schemas"]["LifeUndercurrentSummary"];
export type LifeUndercurrentExperiment =
  components["schemas"]["LifeUndercurrentExperiment"];
export type LifeUndercurrentActionKind =
  components["schemas"]["LifeUndercurrentActionKind"];
export type LifeFlashbackActionKind =
  components["schemas"]["LifeFlashbackActionKind"];

export const LIFE_ALCHEMY_STAMP_KINDS: readonly LifeTicketStampKind[] = [
  "paper",
  "compass",
  "lantern",
  "sprout",
  "archive",
  "spark",
] as const;

export function lifeAlchemyOverviewQueryKey(
  tenantId: string,
  redact: boolean,
  months = 6,
) {
  return ["life-alchemy", "overview", tenantId, { months, redact }] as const;
}

export function isSensitiveLifeAlchemyError(error: unknown): boolean {
  return error instanceof TeamHubError && error.status === 422;
}

const EMPTY_TICKET_STATS: LifeTicket["stats_json"] = {
  active_days: 0,
  daily_reports: 0,
  meetings: 0,
  pocket_notes: 0,
  tasks_resolved: 0,
  tracking_done: 0,
  weekly_reports: 0,
};

function finiteNum(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function normalizeLifeTicket(raw: LifeTicket): LifeTicket {
  const s = raw.stats_json as
    | Partial<LifeTicket["stats_json"]>
    | null
    | undefined;
  return {
    ...raw,
    flipped_note: typeof raw.flipped_note === "string" ? raw.flipped_note : "",
    generated_at: typeof raw.generated_at === "string" ? raw.generated_at : "",
    highlights: Array.isArray(raw.highlights) ? raw.highlights : [],
    month_key: typeof raw.month_key === "string" ? raw.month_key : "",
    redaction_count: finiteNum(raw.redaction_count),
    serial_no: typeof raw.serial_no === "string" ? raw.serial_no : "",
    stats_json: {
      ...EMPTY_TICKET_STATS,
      active_days: finiteNum(s?.active_days),
      daily_reports: finiteNum(s?.daily_reports),
      meetings: finiteNum(s?.meetings),
      pocket_notes: finiteNum(s?.pocket_notes),
      tasks_resolved: finiteNum(s?.tasks_resolved),
      tracking_done: finiteNum(s?.tracking_done),
      weekly_reports: finiteNum(s?.weekly_reports),
    },
    subtitle: typeof raw.subtitle === "string" ? raw.subtitle : "",
    title: typeof raw.title === "string" ? raw.title : "",
  };
}

export function normalizeLifeAlchemyOverview(
  raw: LifeAlchemyOverview | null | undefined,
): LifeAlchemyOverview {
  const tickets = Array.isArray(raw?.tickets)
    ? raw.tickets
        .filter((item): item is LifeTicket => Boolean(item))
        .map(normalizeLifeTicket)
    : [];
  const rawUnder = raw?.undercurrent;
  const rawExp = rawUnder?.experiment ?? undefined;
  const normalizedExp: LifeUndercurrentExperiment | undefined = rawExp
    ? {
        ...rawExp,
        evidence_days: finiteNum(rawExp.evidence_days),
        evidence_summary:
          typeof rawExp.evidence_summary === "string"
            ? rawExp.evidence_summary
            : "",
        hypothesis:
          typeof rawExp.hypothesis === "string" ? rawExp.hypothesis : "",
        signal: rawExp.signal ?? {},
        title: typeof rawExp.title === "string" ? rawExp.title : "",
      }
    : undefined;
  const undercurrent: LifeUndercurrentSummary = {
    ...(rawUnder ?? ({} as LifeUndercurrentSummary)),
    evidence_days: finiteNum(rawUnder?.evidence_days),
    experiment: normalizedExp,
    muted_experiment_id:
      typeof rawUnder?.muted_experiment_id === "string" &&
      rawUnder.muted_experiment_id.trim()
        ? rawUnder.muted_experiment_id.trim()
        : undefined,
    required_days: finiteNum(rawUnder?.required_days, 14),
    status: rawUnder?.status ?? "collecting",
  };
  return {
    ...(raw ?? ({} as LifeAlchemyOverview)),
    redacted: raw?.redacted ?? true,
    sample_preview: Boolean(raw?.sample_preview),
    slow_flashback: raw?.slow_flashback ?? undefined,
    tickets,
    undercurrent,
  };
}

/**
 * Fetches `GET /v0/tenants/{tenantId}/life-alchemy/overview` with `redact=true`
 * enforced by default so screenshot-safe masking is always active first.
 */
export function useLifeAlchemyOverview(
  tenantId: string,
  redact = true,
  months = 6,
) {
  const runtime = useOptionalTeamHubRuntime();
  const enabled = Boolean(runtime && tenantId);

  return useQuery<LifeAlchemyOverview>({
    enabled,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const raw = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/life-alchemy/overview", {
          params: {
            path: { tenantId },
            query: { months, redact },
          },
          signal,
        }),
      );
      return normalizeLifeAlchemyOverview(raw);
    },
    queryKey: lifeAlchemyOverviewQueryKey(tenantId, redact, months),
    refetchOnWindowFocus: false,
    retry: (failureCount, error) => {
      if (error instanceof TeamHubError && error.status < 500) {
        return false;
      }
      return failureCount < 1;
    },
    staleTime: 30_000,
  });
}

export function useGenerateLifeTicket(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: { monthKey?: string; redact?: boolean }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/life-alchemy/tickets/generate",
          {
            body: {
              month_key: input.monthKey,
              redact: input.redact ?? true,
            },
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
    },
  });
}

export function useUpdateLifeTicket(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: {
      ticketId: string;
      flippedNote?: string;
      stampKind?: LifeTicketStampKind;
      redact?: boolean;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/life-alchemy/tickets/{ticketId}",
          {
            body: {
              flipped_note: input.flippedNote,
              redact: input.redact ?? true,
              stamp_kind: input.stampKind,
            },
            params: { path: { tenantId, ticketId: input.ticketId } },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
    },
  });
}

export function useFlashbackAction(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: {
      sourceRef: string;
      action: LifeFlashbackActionKind;
      flashbackDate?: string;
      noteExcerpt?: string;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/life-alchemy/flashback/action",
          {
            body: {
              action: input.action,
              flashback_date: input.flashbackDate,
              note_excerpt: input.noteExcerpt,
              source_ref: input.sourceRef,
            },
            params: { path: { tenantId } },
          },
        ),
      );
    },
    onSuccess: async (_data, variables) => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
      if (variables.action === "save_note") {
        await queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "pocket-notes"],
        });
      }
    },
  });
}

export function useUndercurrentAction(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: {
      experimentId: string;
      action: LifeUndercurrentActionKind;
      feedbackNote?: string;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/life-alchemy/undercurrents/{experimentId}/action",
          {
            body: {
              action: input.action,
              feedback_note: input.feedbackNote,
            },
            params: {
              path: { experimentId: input.experimentId, tenantId },
            },
          },
        ),
      );
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["life-alchemy", "overview", tenantId],
      });
    },
  });
}
