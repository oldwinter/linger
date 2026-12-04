export function needsYouInboxQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "inbox", "needs-you"] as const;
}
