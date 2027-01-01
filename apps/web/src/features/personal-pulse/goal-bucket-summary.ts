import type { QueryClient } from "@tanstack/react-query";

import type {
  GoalStatusFilter,
  PersonalGoal,
  PersonalGoalListResponse,
} from "./queries";
import { safeGoals } from "./v2-lingerx/personal-pulse-v2-model";

export function safeNonNegativeCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

export function hasPopulatedGoalSummary(
  summary: PersonalGoalListResponse["summary"] | undefined,
): summary is NonNullable<PersonalGoalListResponse["summary"]> {
  if (!summary) return false;
  return (
    safeNonNegativeCount(summary.active) > 0 ||
    safeNonNegativeCount(summary.achieved) > 0
  );
}

export function resolveGoalBucketCount(options: {
  readonly authEpoch: number;
  readonly bucket: "active" | "achieved";
  readonly goals: readonly PersonalGoal[];
  readonly goalsQueryData: PersonalGoalListResponse | undefined;
  readonly goalsQueryKeyForStatus: (
    status: GoalStatusFilter,
  ) => readonly unknown[];
  readonly isPlaceholderData: boolean;
  readonly principalScope: string;
  readonly queryClient: QueryClient;
  readonly statusFilter: GoalStatusFilter;
  readonly tenantId: string;
}): number {
  const {
    authEpoch,
    bucket,
    goals,
    goalsQueryData,
    goalsQueryKeyForStatus,
    isPlaceholderData,
    principalScope,
    queryClient,
    statusFilter,
    tenantId,
  } = options;
  const currentState = queryClient.getQueryState<PersonalGoalListResponse>(
    goalsQueryKeyForStatus(statusFilter),
  );
  if (
    !isPlaceholderData &&
    !currentState?.isInvalidated &&
    hasPopulatedGoalSummary(goalsQueryData?.summary)
  ) {
    return safeNonNegativeCount(goalsQueryData.summary[bucket]);
  }
  if (
    !isPlaceholderData &&
    goalsQueryData !== undefined &&
    (statusFilter === bucket || statusFilter === "all")
  ) {
    return goals.filter((g) => g.status === bucket).length;
  }
  const bucketState = queryClient.getQueryState<PersonalGoalListResponse>(
    goalsQueryKeyForStatus(bucket),
  );
  const allState = queryClient.getQueryState<PersonalGoalListResponse>(
    goalsQueryKeyForStatus("all"),
  );
  const countFromState = (
    state:
      | {
          readonly data?: PersonalGoalListResponse;
          readonly isInvalidated?: boolean;
        }
      | undefined,
  ): number => {
    if (!state?.data) return 0;
    if (!state.isInvalidated && hasPopulatedGoalSummary(state.data.summary)) {
      return safeNonNegativeCount(state.data.summary[bucket]);
    }
    return safeGoals(state.data.items).filter((g) => g.status === bucket)
      .length;
  };
  const bucketFresh = Boolean(bucketState?.data && !bucketState.isInvalidated);
  const allFresh = Boolean(allState?.data && !allState.isInvalidated);
  const bucketAt = bucketState?.data ? bucketState.dataUpdatedAt : -1;
  const allAt = allState?.data ? allState.dataUpdatedAt : -1;
  if (bucketFresh && !allFresh && bucketState?.data) {
    return countFromState(bucketState);
  }
  if (allFresh && !bucketFresh && allState?.data) {
    return countFromState(allState);
  }
  if (bucketAt >= allAt && bucketState?.data) {
    return countFromState(bucketState);
  }
  if (allState?.data) {
    return countFromState(allState);
  }
  const cachedEntries = queryClient.getQueriesData<PersonalGoalListResponse>({
    queryKey: ["personal-pulse", "goals", tenantId, authEpoch],
  });
  const summaryCandidates: Array<{
    readonly freshRank: number;
    readonly summary: NonNullable<PersonalGoalListResponse["summary"]>;
    readonly updatedAt: number;
  }> = [];
  for (const [key, data] of cachedEntries) {
    if (!hasPopulatedGoalSummary(data?.summary)) continue;
    const meta = key[4] as { readonly principalScope?: string } | undefined;
    if ((meta?.principalScope ?? "__unowned__") !== principalScope) continue;
    const st = queryClient.getQueryState<PersonalGoalListResponse>(key);
    summaryCandidates.push({
      freshRank: st && !st.isInvalidated ? 1 : 0,
      summary: data.summary,
      updatedAt: st?.dataUpdatedAt ?? 0,
    });
  }
  if (summaryCandidates.length > 0) {
    summaryCandidates.sort(
      (a, b) => b.freshRank - a.freshRank || b.updatedAt - a.updatedAt,
    );
    return safeNonNegativeCount(summaryCandidates[0]!.summary[bucket]);
  }
  if (!isPlaceholderData) {
    return goals.filter((g) => g.status === bucket).length;
  }
  return 0;
}
