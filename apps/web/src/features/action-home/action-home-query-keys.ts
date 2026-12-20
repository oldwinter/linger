export function actionHomeFeedQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "action-home", "feed"] as const;
}

export function actionHomeMutesQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "action-home", "mutes"] as const;
}
