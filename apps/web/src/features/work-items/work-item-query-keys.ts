/** Query key prefix shared by the Work Items dashboard and Room projection. */
export function tenantWorkItemsDashboardQueryPrefix(tenantId: string) {
  return ["teamhub", tenantId, "work-items", "dashboard"] as const;
}
