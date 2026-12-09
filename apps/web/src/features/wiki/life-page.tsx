import { useQuery } from "@tanstack/react-query";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { LibrarySubpageShell } from "@/features/library/library-subpage-shell";
import { personalProfileQueryOptions } from "@/features/settings/personal-profile-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { lifeChapters } from "./life-telling";
import { LifeTellingView } from "./life-telling-view";
import { wikiSubpagesMessages as m } from "./wiki-subpages.messages";

/** The life Another Me would tell, one chapter at a time. */
export function LifePage() {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const profile = useQuery(personalProfileQueryOptions(client, tenantId));
  const timeline = profile.data?.current?.profile?.background?.timeline;
  const entries = Array.isArray(timeline) ? timeline : [];
  const chapters = lifeChapters(entries);

  return (
    <LibrarySubpageShell
      backLabel={t(m.backToProfile)}
      backTo={`/t/${encodeURIComponent(tenantId)}/library/wiki?tab=profile`}
      subtitle={t(m.lifeSubtitle)}
      title={t(m.lifeTitle)}
    >
      {profile.isPending ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(m.loadingLife)}
        </p>
      ) : profile.isError ? (
        <div className="flex flex-col items-start gap-3" role="alert">
          <p className="text-sm text-destructive">{t(m.lifeLoadFailed)}</p>
          <Button
            onClick={() => void profile.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <LifeTellingView chapters={chapters} />
      )}
    </LibrarySubpageShell>
  );
}
