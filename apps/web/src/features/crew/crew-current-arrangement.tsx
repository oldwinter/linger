import { Layers01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { findScenariosWithArchivedHelpers } from "./crew-effective-plan";
import { lifeAreaMessage } from "./crew-life-wheel-model";
import type { CrewOverview, CrewRevisionSummary } from "./crew-model";
import { CREW_JADE_BADGE_STYLE, CREW_JADE_TEXT_STYLE } from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

export function CrewCurrentArrangementSection({
  latestActiveRevision,
  onOpenRevision,
  overview,
  pendingReviewCandidate,
}: {
  readonly latestActiveRevision?: CrewRevisionSummary;
  readonly onOpenRevision: (revisionId: string) => void;
  readonly overview: CrewOverview;
  readonly pendingReviewCandidate?: CrewRevisionSummary;
}) {
  const t = useT();
  const helpersById = new Map(
    overview.helpers.map((helper) => [helper.actor_id, helper]),
  );
  const archivedScenarioIds = findScenariosWithArchivedHelpers(
    overview.scenarios,
    helpersById,
  );
  return (
    <section
      className="space-y-2 rounded-xl border border-border bg-muted/30 p-3.5 text-xs"
      data-testid="crew-current-arrangement"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-foreground">
          <span style={CREW_JADE_TEXT_STYLE}>
            <Icon icon={Layers01Icon} size={14} />
          </span>
          <span>{t(m.currentCrewHeading)}</span>
          <span className="text-muted-foreground">
            ·{" "}
            {t(m.currentGroupsCount, {
              count: overview.groups.length,
            })}
            {" · "}
            {t(m.currentScenariosCount, {
              count: overview.scenarios.length,
            })}
          </span>
        </div>
        {pendingReviewCandidate ? (
          <Button
            data-testid="crew-open-recent-review"
            onClick={() => onOpenRevision(pendingReviewCandidate.id)}
            size="compact"
            tone="secondary"
          >
            {t(m.openRecentReview)}
          </Button>
        ) : latestActiveRevision ? (
          <Button
            data-testid="crew-open-latest-revision"
            onClick={() => onOpenRevision(latestActiveRevision.id)}
            size="compact"
            tone="secondary"
          >
            {t(m.openLatestAdjustment)}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {overview.groups.map((group) => (
          <span
            className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-xs text-foreground"
            data-crew-group-key={group.group_key}
            key={group.id}
          >
            <span className="font-medium">{group.name}</span>
            {group.focus_area ? (
              <span
                className="rounded-full px-1.5 py-0.5 text-xs"
                style={CREW_JADE_BADGE_STYLE}
              >
                {t(lifeAreaMessage(group.focus_area))}
              </span>
            ) : null}
            {group.purpose_slot === "finished_shelf" ? (
              <span className="text-muted-foreground">
                · {t(m.purposeSlotFinishedShelf)}
              </span>
            ) : null}
          </span>
        ))}
        {overview.scenarios.map((scenario) => (
          <span
            className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-xs text-foreground"
            data-crew-scenario-key={scenario.scenario_key}
            key={scenario.id}
          >
            <span className="font-medium">{scenario.name}</span>
            {scenario.focus_area ? (
              <span
                className="rounded-full px-1.5 py-0.5 text-xs"
                style={CREW_JADE_BADGE_STYLE}
              >
                {t(lifeAreaMessage(scenario.focus_area))}
              </span>
            ) : null}
            <span className="text-muted-foreground">
              ·{" "}
              {t(m.scenarioRolesCount, {
                count: scenario.roles.length,
              })}
            </span>
            {archivedScenarioIds.has(scenario.id) ? (
              <span
                className="text-(--app-status-warning-text)"
                data-crew-scenario-archived-warning={scenario.id}
              >
                · {t(m.scenarioHasArchivedHelperNote)}
              </span>
            ) : null}
          </span>
        ))}
      </div>
    </section>
  );
}
