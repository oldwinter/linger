import {
  type WorkItemDashboardFilters,
  workItemDashboardFiltersSearch,
} from "./work-item-dashboard-filters";
import { dashboardPath } from "./work-item-routes";
import {
  type WorkItemDashboardSort,
  workItemDashboardSortSearch,
} from "./work-item-sort";
import {
  DEFAULT_WORK_ITEM_VIEW_MODE,
  type WorkItemDashboardScope,
  type WorkItemViewMode,
  workItemDashboardTabSearch,
  workItemDashboardViewSearch,
} from "./work-item-view-mode";

/**
 * The absolute shareable link to one Dashboard view. Filters, sort, and scope
 * tab are serialized in a fixed order, and `view` is written explicitly so a
 * shared link opens in the exact same view regardless of each recipient's local
 * view preference.
 */
export function workItemBoardViewUrl({
  filters,
  origin,
  scope,
  sort,
  tenantId,
  viewMode = DEFAULT_WORK_ITEM_VIEW_MODE,
}: {
  filters: WorkItemDashboardFilters;
  origin: string;
  scope?: WorkItemDashboardScope;
  sort: WorkItemDashboardSort;
  tenantId: string;
  viewMode?: WorkItemViewMode;
}): string {
  const search = workItemDashboardTabSearch(
    workItemDashboardViewSearch(
      workItemDashboardSortSearch(
        workItemDashboardFiltersSearch(filters),
        sort,
      ),
      viewMode,
      { explicit: true },
    ),
    scope,
  );
  const url = `${origin}${dashboardPath(tenantId)}`;
  return search ? `${url}?${search}` : url;
}
