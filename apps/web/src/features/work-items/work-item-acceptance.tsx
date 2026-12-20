import { lazy } from "react";

import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { WorkItemDoneMeansCard } from "./clarity-lingerx/work-item-done-means-card";
import { acceptanceMessages as m } from "./work-item-acceptance.messages";

const Review = lazy(() => import("./work-item-acceptance-review"));

export function WorkItemAcceptance({ item }: { item: TeamHubWorkItem }) {
  const t = useT();
  return (
    <WorkItemDoneMeansCard
      heading={t(m.heading)}
      item={item}
      renderReview={() => <Review item={item} key={item.id} />}
    />
  );
}
