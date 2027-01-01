import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  keepPreviousData,
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { actionHomeFeedQueryKey } from "@/features/action-home/action-home-query-keys";
import { collectTeamHubCursorPages } from "@/features/teamhub/teamhub-cursor-pages";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import {
  idempotencyHeader,
  teamHubData,
  teamHubDone,
} from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { needsYouInboxQueryKey } from "@/features/rooms/action-center/needs-you-query-key";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubWorkItem,
  TeamHubWorkItemExternalLink,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import {
  workItemDashboardListFilterSearch,
  workItemDashboardListQuery,
  type WorkItemDashboardFilters,
} from "./work-item-dashboard-filters";
import { tenantWorkItemsDashboardQueryPrefix } from "./work-item-query-keys";
import { workItemsMessages as m } from "./work-items.messages";

export { tenantWorkItemsDashboardQueryPrefix };

export type TeamHubWorkItemComment = components["schemas"]["WorkItemComment"];

/** Normalizes nullable collection and text fields on wire Work Item payloads. */
export function normalizeWorkItem(item: TeamHubWorkItem): TeamHubWorkItem {
  const rawAssignees = Array.isArray(item.assignees) ? item.assignees : [];
  const hasInvalidAssignee = rawAssignees.some(
    (assignee) => !assignee?.actor || typeof assignee.actor.id !== "string",
  );
  const assignees = hasInvalidAssignee
    ? rawAssignees.filter(
        (assignee) =>
          Boolean(assignee?.actor) && typeof assignee.actor.id === "string",
      )
    : rawAssignees;
  const description =
    typeof item.description === "string" ? item.description : "";
  if (assignees === item.assignees && description === item.description) {
    return item;
  }
  return { ...item, assignees, description };
}

export function tenantWorkItemTargetQueryKey(
  tenantId: string,
  workItemId: string,
) {
  return ["teamhub", tenantId, "work-items", "target", workItemId] as const;
}

export function tenantWorkItemTargetQueryPrefix(tenantId: string) {
  return ["teamhub", tenantId, "work-items", "target"] as const;
}

export function tenantWorkItemTargetQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  workItemId: string,
) {
  return queryOptions({
    queryFn: async () => {
      const item = await teamHubData(
        client.api.GET("/v0/work-items/{workItemId}", {
          params: { path: { workItemId } },
        }),
      );
      if (
        !isRecord(item) ||
        typeof item.id !== "string" ||
        item.id !== workItemId ||
        item.tenant_id !== tenantId
      ) {
        throw new TeamHubError({
          code: "WORK_ITEM_NOT_FOUND",
          // Shown on the Dashboard, worded when the check fails.
          message: translate(m.workItemUnavailable),
          status: 404,
        });
      }
      return normalizeWorkItem(item);
    },
    queryKey: tenantWorkItemTargetQueryKey(tenantId, workItemId),
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
}

export function tenantWorkItemCommentsQueryKey(
  tenantId: string,
  workItemId: string,
) {
  return ["teamhub", tenantId, "work-items", "comments", workItemId] as const;
}

export function tenantWorkItemCommentsQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  workItemId: string,
) {
  return queryOptions({
    queryFn: async () => {
      const page = await collectTeamHubCursorPages(async (pagination) => {
        const res = await teamHubData(
          client.api.GET("/v0/work-items/{workItemId}/comments", {
            params: { path: { workItemId }, query: pagination },
          }),
        );
        return isRecord(res) ? res : { items: [], page: { has_more: false } };
      });
      const comments = Array.isArray(page.items)
        ? page.items.filter(
            (comment): comment is TeamHubWorkItemComment =>
              isRecord(comment) &&
              typeof comment.id === "string" &&
              isRecord(comment.author) &&
              typeof comment.author.id === "string",
          )
        : [];
      if (
        comments.some(
          (comment) =>
            comment.tenant_id !== tenantId ||
            comment.work_item_id !== workItemId,
        )
      ) {
        throw new Error("Work Item Comments do not match the requested Item.");
      }
      return comments;
    },
    queryKey: tenantWorkItemCommentsQueryKey(tenantId, workItemId),
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
}

export function tenantWorkItemTimelineQueryKey(
  tenantId: string,
  workItemId: string,
) {
  return ["teamhub", tenantId, "work-items", "timeline", workItemId] as const;
}

export function tenantWorkItemTimelineQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  workItemId: string,
) {
  return queryOptions({
    queryFn: async () => {
      const page = await collectTeamHubCursorPages(async (pagination) => {
        const res = await teamHubData(
          client.api.GET("/v0/work-items/{workItemId}/timeline", {
            params: { path: { workItemId }, query: pagination },
          }),
        );
        return isRecord(res) ? res : { items: [], page: { has_more: false } };
      });
      return Array.isArray(page.items)
        ? page.items.filter(
            (entry) =>
              isRecord(entry) &&
              ((entry.type === "comment" && isRecord(entry.comment)) ||
                (entry.type === "activity" && isRecord(entry.activity))),
          )
        : [];
    },
    queryKey: tenantWorkItemTimelineQueryKey(tenantId, workItemId),
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
}

interface WorkItemCommentInput {
  body: string;
  idempotencyKey: string;
}

/**
 * A comment appears in the peek's comment list and again as a timeline entry,
 * so both queries refetch rather than merging the answer into either.
 */
export function useCreateWorkItemComment(tenantId: string, workItemId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: WorkItemCommentInput) =>
      teamHubData(
        client.api.POST("/v0/work-items/{workItemId}/comments", {
          body: {
            body: input.body,
            segments: [{ content: input.body, type: "text" }],
          },
          params: {
            header: idempotencyHeader(input.idempotencyKey),
            path: { workItemId },
          },
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemCommentsQueryKey(tenantId, workItemId),
      });
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemTimelineQueryKey(tenantId, workItemId),
      });
    },
  });
}

let workItemTransitionFailureForTest: (() => Promise<never>) | undefined;

/** Test-only seam so a transition catch can observe a native TypeError. */
export function setWorkItemTransitionFailureForTest(
  failure: (() => Promise<never>) | undefined,
) {
  workItemTransitionFailureForTest = failure;
}

function readWorkItemTransitionFailureForTest() {
  return workItemTransitionFailureForTest?.();
}

interface WorkItemTransitionInput {
  expectedVersion: number;
  force?: boolean;
  forceReason?: string;
  resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
  state: TeamHubWorkItem["state"];
  waitReason?: string;
  wakeSource?: string;
}

/**
 * A transition changes both the board and the open peek, so the answer replaces
 * the target cache and both lists refetch. The timeline gains its state entry.
 */
export function useWorkItemTransition(tenantId: string, workItemId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: WorkItemTransitionInput) =>
      readWorkItemTransitionFailureForTest() ??
      teamHubData(
        client.api.POST("/v0/work-items/{workItemId}/transitions", {
          body: {
            expected_version: input.expectedVersion,
            force: input.force,
            force_reason: input.forceReason,
            resolution: input.resolution,
            state: input.state,
            wait_reason: input.waitReason,
            wake_source: input.wakeSource,
          },
          params: {
            header: idempotencyHeader(createTeamHubIdempotencyKey()),
            path: { workItemId },
          },
        }),
      ),
    onSuccess: (item) => {
      if (isRecord(item)) {
        queryClient.setQueryData(
          tenantWorkItemTargetQueryKey(tenantId, workItemId),
          normalizeWorkItem(item),
        );
      }
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "work-items", "room"],
      });
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemTargetQueryKey(tenantId, workItemId),
      });
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemTimelineQueryKey(tenantId, workItemId),
      });
      void queryClient.invalidateQueries({
        queryKey: needsYouInboxQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: actionHomeFeedQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "goals", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

interface WorkItemUpdateInput {
  clearSnooze?: boolean;
  description?: string;
  /** The revision the person saw, so a concurrent change conflicts. */
  expectedVersion: number;
  externalLinks?: TeamHubWorkItemExternalLink[];
  priority?: TeamHubWorkItem["priority"];
  snoozedUntil?: string;
  title?: string;
  waitReason?: string;
  wakeSource?: string;
}

/**
 * An update changes the facts the peek shows and the cards the board renders,
 * so the answer replaces the target cache and both lists refetch. The timeline
 * gains its metadata entry.
 */
export function useUpdateWorkItem(tenantId: string, workItemId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: WorkItemUpdateInput) =>
      teamHubData(
        client.api.PATCH("/v0/work-items/{workItemId}", {
          body: {
            ...(input.clearSnooze ? { clear_snooze: true } : {}),
            description: input.description,
            expected_version: input.expectedVersion,
            external_links: input.externalLinks,
            priority: input.priority,
            ...(input.snoozedUntil
              ? { snoozed_until: input.snoozedUntil }
              : {}),
            title: input.title,
            wait_reason: input.waitReason,
            wake_source: input.wakeSource,
          },
          params: {
            header: idempotencyHeader(createTeamHubIdempotencyKey()),
            path: { workItemId },
          },
        }),
      ),
    onSuccess: (item) => {
      if (isRecord(item)) {
        queryClient.setQueryData(
          tenantWorkItemTargetQueryKey(tenantId, workItemId),
          normalizeWorkItem(item),
        );
      }
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "work-items", "room"],
      });
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemTargetQueryKey(tenantId, workItemId),
      });
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemTimelineQueryKey(tenantId, workItemId),
      });
      void queryClient.invalidateQueries({
        queryKey: needsYouInboxQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: actionHomeFeedQueryKey(tenantId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "goals", tenantId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["personal-pulse", "moments", tenantId],
      });
    },
  });
}

/**
 * An archive or unarchive changes the board's membership and the open peek, and
 * each timeline gains its entry, so the answers replace the target caches and
 * the board and timelines refetch. The board refetches once for the whole batch,
 * and no Item is copied into local state that could drift.
 */
export function refreshWorkItemsAfterArchive(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  items: readonly TeamHubWorkItem[],
) {
  for (const rawItem of items) {
    if (!isRecord(rawItem) || typeof rawItem.id !== "string") continue;
    const item = normalizeWorkItem(rawItem);
    queryClient.setQueryData(
      tenantWorkItemTargetQueryKey(tenantId, item.id),
      item,
    );
    void queryClient.invalidateQueries({
      queryKey: tenantWorkItemTargetQueryKey(tenantId, item.id),
    });
    void queryClient.invalidateQueries({
      queryKey: tenantWorkItemTimelineQueryKey(tenantId, item.id),
    });
  }
  void queryClient.invalidateQueries({
    queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
  });
  void queryClient.invalidateQueries({
    queryKey: actionHomeFeedQueryKey(tenantId),
  });
  void queryClient.invalidateQueries({
    queryKey: ["personal-pulse", "goals", tenantId],
  });
  void queryClient.invalidateQueries({
    queryKey: ["personal-pulse", "moments", tenantId],
  });
}

/** The one archive request, so a bulk archive runs the same path per Item. */
export function archiveWorkItemRequest(
  client: Pick<TeamHubClient, "api">,
  workItemId: string,
  expectedVersion: number,
) {
  return teamHubData(
    client.api.POST("/v0/work-items/{workItemId}/archive", {
      body: { expected_version: expectedVersion },
      params: {
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
        path: { workItemId },
      },
    }),
  );
}

/** The one unarchive request, used by Undo after single or bulk archive. */
export function unarchiveWorkItemRequest(
  client: Pick<TeamHubClient, "api">,
  workItemId: string,
  expectedVersion: number,
) {
  return teamHubData(
    client.api.POST("/v0/work-items/{workItemId}/unarchive", {
      body: { expected_version: expectedVersion },
      params: {
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
        path: { workItemId },
      },
    }),
  );
}

/** The one transition request, so single and bulk Mark Complete share the same path. */
export function transitionWorkItemRequest(
  client: Pick<TeamHubClient, "api">,
  workItemId: string,
  input: WorkItemTransitionInput,
) {
  return teamHubData(
    client.api.POST("/v0/work-items/{workItemId}/transitions", {
      body: {
        expected_version: input.expectedVersion,
        ...(input.force !== undefined ? { force: input.force } : {}),
        ...(input.forceReason !== undefined
          ? { force_reason: input.forceReason }
          : {}),
        resolution: input.resolution,
        state: input.state,
        wait_reason: input.waitReason,
        wake_source: input.wakeSource,
      },
      params: {
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
        path: { workItemId },
      },
    }),
  );
}

/** Updates target caches and invalidates Dashboard + Needs You after bulk transitions. */
export function refreshWorkItemsAfterTransition(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  items: readonly TeamHubWorkItem[],
) {
  refreshWorkItemsAfterArchive(queryClient, tenantId, items);
  void queryClient.invalidateQueries({
    queryKey: needsYouInboxQueryKey(tenantId),
  });
}

export function useArchiveWorkItem(tenantId: string, workItemId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (expectedVersion: number) =>
      archiveWorkItemRequest(client, workItemId, expectedVersion),
    onSuccess: (item) =>
      refreshWorkItemsAfterArchive(queryClient, tenantId, [item]),
  });
}

export function useUnarchiveWorkItem(tenantId: string, workItemId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (expectedVersion: number) =>
      unarchiveWorkItemRequest(client, workItemId, expectedVersion),
    onSuccess: (item) =>
      refreshWorkItemsAfterArchive(queryClient, tenantId, [item]),
  });
}

/**
 * An Assignment is one Actor's durable fact, shown by the peek's Assignees row
 * and filtered by the board, so both refetch instead of either keeping a local
 * copy of the list. The timeline gains the assignment activity.
 */
function refreshAfterAssignment(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  workItemId: string,
) {
  void queryClient.invalidateQueries({
    queryKey: tenantWorkItemTargetQueryKey(tenantId, workItemId),
  });
  void queryClient.invalidateQueries({
    queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
  });
  void queryClient.invalidateQueries({
    queryKey: actionHomeFeedQueryKey(tenantId),
  });
  void queryClient.invalidateQueries({
    queryKey: tenantWorkItemTimelineQueryKey(tenantId, workItemId),
  });
}

interface WorkItemAssignmentInput {
  actorId: string;
  /**
   * The person's one choice to assign this Actor. A retry of the same choice
   * reuses it; a different Actor gets a new one.
   */
  idempotencyKey?: string;
}

export function useAssignWorkItem(tenantId: string, workItemId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: WorkItemAssignmentInput) =>
      teamHubData(
        client.api.PUT("/v0/work-items/{workItemId}/assignments/{actorId}", {
          params: {
            header: idempotencyHeader(
              input.idempotencyKey ?? createTeamHubIdempotencyKey(),
            ),
            path: { actorId: input.actorId, workItemId },
          },
        }),
      ),
    onSuccess: () => refreshAfterAssignment(queryClient, tenantId, workItemId),
  });
}

export function useUnassignWorkItem(tenantId: string, workItemId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (actorId: string) =>
      teamHubDone(
        client.api.DELETE("/v0/work-items/{workItemId}/assignments/{actorId}", {
          params: {
            header: idempotencyHeader(createTeamHubIdempotencyKey()),
            path: { actorId, workItemId },
          },
        }),
      ),
    onSuccess: () => refreshAfterAssignment(queryClient, tenantId, workItemId),
  });
}

export function tenantWorkItemsDashboardQueryKey(
  tenantId: string,
  filters: WorkItemDashboardFilters,
) {
  return [
    ...tenantWorkItemsDashboardQueryPrefix(tenantId),
    workItemDashboardListFilterSearch(filters),
  ] as const;
}

export function tenantAgentWorkItemsQueryKey(
  tenantId: string,
  agentActorId: string,
) {
  return ["teamhub", tenantId, "work-items", "agent", agentActorId] as const;
}

function workItemRows(items: TeamHubWorkItem[]) {
  return Array.isArray(items)
    ? items.filter(
        (item): item is TeamHubWorkItem =>
          isRecord(item) && typeof item.id === "string",
      )
    : [];
}

export function tenantAgentWorkItemsQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  agentActorId: string,
) {
  return queryOptions({
    queryFn: async () => {
      const page = await collectTeamHubCursorPages(async (pagination) => {
        const res = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/work-items", {
            params: {
              path: { tenantId },
              query: { ...pagination, scope: "tenant" },
            },
          }),
        );
        return isRecord(res) ? res : { items: [], page: { has_more: false } };
      });
      const rawItems = workItemRows(page.items);
      if (rawItems.some((item) => item.tenant_id !== tenantId)) {
        throw new Error(translate(m.agentListTenantMismatch));
      }
      const normalized = rawItems.map(normalizeWorkItem);
      return {
        ...page,
        items: normalized.filter((item) =>
          item.assignees.some(
            (assignment) => assignment?.actor?.id === agentActorId,
          ),
        ),
      };
    },
    queryKey: tenantAgentWorkItemsQueryKey(tenantId, agentActorId),
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
}

export function tenantWorkItemsDashboardQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  filters: WorkItemDashboardFilters,
  currentActorId?: string,
) {
  return queryOptions({
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const page = await collectTeamHubCursorPages(async (pagination) => {
        const res = await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/work-items", {
            params: {
              path: { tenantId },
              query: {
                ...pagination,
                ...workItemDashboardListQuery(filters, currentActorId),
                scope: "personal",
              },
            },
          }),
        );
        return isRecord(res) ? res : { items: [], page: { has_more: false } };
      });
      const rawItems = workItemRows(page.items);
      if (rawItems.some((item) => item.tenant_id !== tenantId)) {
        throw new Error(translate(m.dashboardTenantMismatch));
      }
      return {
        ...page,
        items: rawItems.map(normalizeWorkItem),
      };
    },
    queryKey: tenantWorkItemsDashboardQueryKey(tenantId, filters),
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
}

export function createWorkItemComment(
  client: Pick<TeamHubClient, "api">,
  workItemId: string,
  body: string,
  idempotencyKey: string,
) {
  const content = body.trim();
  return teamHubData(
    client.api.POST("/v0/work-items/{workItemId}/comments", {
      body: {
        body: content,
        segments: [{ content, type: "text" }],
      },
      params: {
        header: idempotencyHeader(idempotencyKey),
        path: { workItemId },
      },
    }),
  );
}
