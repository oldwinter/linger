import { lazy, Suspense, useState } from "react";

import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { acceptanceMessages as m } from "./work-item-acceptance.messages";

const Review = lazy(() => import("./work-item-acceptance-review"));

export function WorkItemAcceptance({ item }: { item: TeamHubWorkItem }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="min-w-0 text-xs text-foreground [overflow-wrap:anywhere]"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary
        data-voice-risk="confirm"
        className="cursor-pointer py-1 font-medium text-muted-foreground hover:text-foreground"
      >
        {t(m.heading)}
      </summary>
      {open ? (
        <Suspense fallback={<p role="status">{t(commonMessages.loading)}</p>}>
          <Review item={item} key={item.id} />
        </Suspense>
      ) : null}
    </details>
  );
}
