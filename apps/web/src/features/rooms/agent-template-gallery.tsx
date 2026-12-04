import {
  Download01Icon,
  Search01Icon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { queryOptions } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { agentPackageMessages } from "@/features/agents/package/agent-package.messages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentTemplateCategory,
  TeamHubAgentTemplatePackage,
} from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { agentTemplateMessages } from "./agent-template-gallery.messages";
import { ActorAvatar } from "./members/actor-avatar";
import { teamHubQueryRoot } from "./room-queries";

export function tenantAgentTemplatesQueryKey(tenantId: string) {
  return [...teamHubQueryRoot, tenantId, "agent-templates"] as const;
}

export function tenantAgentTemplatesQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
) {
  return queryOptions({
    queryKey: tenantAgentTemplatesQueryKey(tenantId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agent-templates", {
          params: { path: { tenantId } },
        }),
      ),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

type CategoryFilter = "all" | TeamHubAgentTemplateCategory;

const CATEGORY_TABS: readonly (readonly [CategoryFilter, Message<string>])[] = [
  ["all", agentTemplateMessages.categoryAll],
  ["coding", agentTemplateMessages.categoryCoding],
  ["releases", agentTemplateMessages.categoryReleases],
  ["support", agentTemplateMessages.categorySupport],
  ["planning", agentTemplateMessages.categoryPlanning],
  ["ops", agentTemplateMessages.categoryOps],
  ["personal", agentTemplateMessages.categoryPersonal],
];

const TEMPLATE_NAME_MESSAGES: Record<string, Message<string>> = {
  "code-reviewer": agentTemplateMessages.tplCodeReviewerName,
  "pr-review": agentTemplateMessages.tplPrReviewName,
  "bug-reproducer": agentTemplateMessages.tplBugReproducerName,
  "dependency-watch": agentTemplateMessages.tplDependencyWatchName,
  "upstream-fork-sync": agentTemplateMessages.tplUpstreamForkSyncName,
  "ci-triage": agentTemplateMessages.tplCiTriageName,
  "release-notes": agentTemplateMessages.tplReleaseNotesName,
  "release-readiness": agentTemplateMessages.tplReleaseReadinessName,
  "support-triage": agentTemplateMessages.tplSupportTriageName,
  "issue-triage": agentTemplateMessages.tplIssueTriageName,
  "customer-feedback": agentTemplateMessages.tplCustomerFeedbackName,
  "research-analyst": agentTemplateMessages.tplResearchAnalystName,
  "linear-planner": agentTemplateMessages.tplLinearPlannerName,
  "doc-gardener": agentTemplateMessages.tplDocGardenerName,
  "weekly-exec-brief": agentTemplateMessages.tplWeeklyExecBriefName,
  "incident-responder": agentTemplateMessages.tplIncidentResponderName,
  "oncall-handoff": agentTemplateMessages.tplOncallHandoffName,
  "daily-standup": agentTemplateMessages.tplDailyStandupName,
  "email-digest": agentTemplateMessages.tplEmailDigestName,
  "meeting-prep": agentTemplateMessages.tplMeetingPrepName,
  "feishu-office-assistant": agentTemplateMessages.tplFeishuOfficeAssistantName,
};

const TEMPLATE_DESCRIPTION_MESSAGES: Record<string, Message<string>> = {
  "code-reviewer": agentTemplateMessages.tplCodeReviewerDescription,
  "pr-review": agentTemplateMessages.tplPrReviewDescription,
  "bug-reproducer": agentTemplateMessages.tplBugReproducerDescription,
  "dependency-watch": agentTemplateMessages.tplDependencyWatchDescription,
  "upstream-fork-sync": agentTemplateMessages.tplUpstreamForkSyncDescription,
  "ci-triage": agentTemplateMessages.tplCiTriageDescription,
  "release-notes": agentTemplateMessages.tplReleaseNotesDescription,
  "release-readiness": agentTemplateMessages.tplReleaseReadinessDescription,
  "support-triage": agentTemplateMessages.tplSupportTriageDescription,
  "issue-triage": agentTemplateMessages.tplIssueTriageDescription,
  "customer-feedback": agentTemplateMessages.tplCustomerFeedbackDescription,
  "research-analyst": agentTemplateMessages.tplResearchAnalystDescription,
  "linear-planner": agentTemplateMessages.tplLinearPlannerDescription,
  "doc-gardener": agentTemplateMessages.tplDocGardenerDescription,
  "weekly-exec-brief": agentTemplateMessages.tplWeeklyExecBriefDescription,
  "incident-responder": agentTemplateMessages.tplIncidentResponderDescription,
  "oncall-handoff": agentTemplateMessages.tplOncallHandoffDescription,
  "daily-standup": agentTemplateMessages.tplDailyStandupDescription,
  "email-digest": agentTemplateMessages.tplEmailDigestDescription,
  "meeting-prep": agentTemplateMessages.tplMeetingPrepDescription,
  "feishu-office-assistant":
    agentTemplateMessages.tplFeishuOfficeAssistantDescription,
};

const TEMPLATE_SCHEDULE_NAME_MESSAGES: Record<string, Message<string>> = {
  "ci-triage-flaky-weekly":
    agentTemplateMessages.tplScheduleCiTriageFlakyWeeklyName,
  "customer-feedback-weekly":
    agentTemplateMessages.tplScheduleCustomerFeedbackWeeklyName,
  "daily-standup-weekday":
    agentTemplateMessages.tplScheduleDailyStandupWeekdayName,
  "dependency-watch-weekly":
    agentTemplateMessages.tplScheduleDependencyWatchWeeklyName,
  "doc-gardener-weekly": agentTemplateMessages.tplScheduleDocGardenerWeeklyName,
  "email-digest-morning":
    agentTemplateMessages.tplScheduleEmailDigestMorningName,
  "email-digest-afternoon":
    agentTemplateMessages.tplScheduleEmailDigestAfternoonName,
  "feishu-office-weekday-digest":
    agentTemplateMessages.tplScheduleFeishuOfficeWeekdayDigestName,
  "issue-triage-weekday":
    agentTemplateMessages.tplScheduleIssueTriageWeekdayName,
  "linear-planner-weekly":
    agentTemplateMessages.tplScheduleLinearPlannerWeeklyName,
  "meeting-prep-weekday-morning":
    agentTemplateMessages.tplScheduleMeetingPrepWeekdayMorningName,
  "oncall-handoff-friday":
    agentTemplateMessages.tplScheduleOncallHandoffFridayName,
  "pr-review-weekday-morning":
    agentTemplateMessages.tplSchedulePrReviewWeekdayMorningName,
  "release-readiness-weekday":
    agentTemplateMessages.tplScheduleReleaseReadinessWeekdayName,
  "support-triage-weekday-digest":
    agentTemplateMessages.tplScheduleSupportTriageWeekdayDigestName,
  "upstream-fork-sync-weekday":
    agentTemplateMessages.tplScheduleUpstreamForkSyncWeekdayName,
  "weekly-exec-brief-friday":
    agentTemplateMessages.tplScheduleWeeklyExecBriefFridayName,
};

function indexBySource(
  messages: readonly Message<string>[],
): Readonly<Record<string, Message<string>>> {
  return Object.fromEntries(
    messages.map((message) => [message.source, message]),
  );
}

const SCHEDULE_CADENCE_MESSAGES = indexBySource([
  agentTemplateMessages.tplCadenceMondays0900,
  agentTemplateMessages.tplCadenceMondays1000,
  agentTemplateMessages.tplCadenceWednesdays1000,
  agentTemplateMessages.tplCadenceFridays1400,
  agentTemplateMessages.tplCadenceFridays1500,
  agentTemplateMessages.tplCadenceFridays1600,
  agentTemplateMessages.tplCadenceWeekdays0830,
  agentTemplateMessages.tplCadenceWeekdays0900,
  agentTemplateMessages.tplCadenceWeekdays0930,
  agentTemplateMessages.tplCadenceWeekdays1000,
  agentTemplateMessages.tplCadenceWeekdays1400,
  agentTemplateMessages.tplCadenceWeekdaysEvery2h,
]);

const REPORT_FIRST_RULE_MESSAGES = indexBySource([
  agentTemplateMessages.tplBugReproducerRule1,
  agentTemplateMessages.tplBugReproducerRule2,
  agentTemplateMessages.tplCiTriageRule1,
  agentTemplateMessages.tplCiTriageRule2,
  agentTemplateMessages.tplCodeReviewerRule1,
  agentTemplateMessages.tplCodeReviewerRule2,
  agentTemplateMessages.tplCustomerFeedbackRule1,
  agentTemplateMessages.tplCustomerFeedbackRule2,
  agentTemplateMessages.tplDailyStandupRule1,
  agentTemplateMessages.tplDailyStandupRule2,
  agentTemplateMessages.tplDependencyWatchRule1,
  agentTemplateMessages.tplDependencyWatchRule2,
  agentTemplateMessages.tplDocGardenerRule1,
  agentTemplateMessages.tplDocGardenerRule2,
  agentTemplateMessages.tplEmailDigestRule1,
  agentTemplateMessages.tplEmailDigestRule2,
  agentTemplateMessages.tplFeishuOfficeAssistantRule1,
  agentTemplateMessages.tplFeishuOfficeAssistantRule2,
  agentTemplateMessages.tplIncidentResponderRule1,
  agentTemplateMessages.tplIncidentResponderRule2,
  agentTemplateMessages.tplIssueTriageRule1,
  agentTemplateMessages.tplIssueTriageRule2,
  agentTemplateMessages.tplLinearPlannerRule1,
  agentTemplateMessages.tplLinearPlannerRule2,
  agentTemplateMessages.tplMeetingPrepRule1,
  agentTemplateMessages.tplMeetingPrepRule2,
  agentTemplateMessages.tplOncallHandoffRule1,
  agentTemplateMessages.tplOncallHandoffRule2,
  agentTemplateMessages.tplPrReviewRule1,
  agentTemplateMessages.tplPrReviewRule2,
  agentTemplateMessages.tplReleaseNotesRule1,
  agentTemplateMessages.tplReleaseNotesRule2,
  agentTemplateMessages.tplReleaseReadinessRule1,
  agentTemplateMessages.tplReleaseReadinessRule2,
  agentTemplateMessages.tplResearchAnalystRule1,
  agentTemplateMessages.tplResearchAnalystRule2,
  agentTemplateMessages.tplSupportTriageRule1,
  agentTemplateMessages.tplSupportTriageRule2,
  agentTemplateMessages.tplUpstreamForkSyncRule1,
  agentTemplateMessages.tplUpstreamForkSyncRule2,
  agentTemplateMessages.tplWeeklyExecBriefRule1,
  agentTemplateMessages.tplWeeklyExecBriefRule2,
]);

const CATEGORY_LABEL_MAP: Record<
  TeamHubAgentTemplateCategory,
  Message<string>
> = {
  coding: agentTemplateMessages.categoryCoding,
  releases: agentTemplateMessages.categoryReleases,
  support: agentTemplateMessages.categorySupport,
  planning: agentTemplateMessages.categoryPlanning,
  ops: agentTemplateMessages.categoryOps,
  personal: agentTemplateMessages.categoryPersonal,
};

export function AgentTemplateGallery({
  templates,
  selectedTemplateId,
  onSelectTemplate,
  onExportPackage,
  onImportPackage,
}: {
  templates: readonly TeamHubAgentTemplatePackage[];
  selectedTemplateId: string | null;
  onSelectTemplate: (template: TeamHubAgentTemplatePackage | null) => void;
  onExportPackage?: () => void;
  onImportPackage?: () => void;
}) {
  const t = useT();
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [query, setQuery] = useState("");

  const displayName = (tpl: TeamHubAgentTemplatePackage) => {
    const localized = TEMPLATE_NAME_MESSAGES[tpl.id];
    return localized ? t(localized) : tpl.name;
  };

  const displayDescription = (tpl: TeamHubAgentTemplatePackage) => {
    const localized = TEMPLATE_DESCRIPTION_MESSAGES[tpl.id];
    return localized ? t(localized) : tpl.description;
  };

  const displayScheduleName = (scheduleId: string, fallback: string) => {
    const localized = TEMPLATE_SCHEDULE_NAME_MESSAGES[scheduleId];
    return localized ? t(localized) : fallback;
  };

  const displayScheduleCadence = (cadence: string) => {
    const localized = SCHEDULE_CADENCE_MESSAGES[cadence];
    return localized ? t(localized) : cadence;
  };

  const displayReportFirstRule = (rule: string) => {
    const localized = REPORT_FIRST_RULE_MESSAGES[rule];
    return localized ? t(localized) : rule;
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((tpl) => {
      if (category !== "all" && tpl.category !== category) return false;
      if (!q) return true;
      const localized = TEMPLATE_NAME_MESSAGES[tpl.id]
        ? t(TEMPLATE_NAME_MESSAGES[tpl.id]!)
        : tpl.name;
      const localizedDescription = TEMPLATE_DESCRIPTION_MESSAGES[tpl.id]
        ? t(TEMPLATE_DESCRIPTION_MESSAGES[tpl.id]!)
        : tpl.description;
      return (
        tpl.id.toLowerCase().includes(q) ||
        tpl.name.toLowerCase().includes(q) ||
        localized.toLowerCase().includes(q) ||
        tpl.description.toLowerCase().includes(q) ||
        localizedDescription.toLowerCase().includes(q) ||
        tpl.required_connectors.some((c) => c.toLowerCase().includes(q)) ||
        tpl.recommended_skills.some((s) => s.toLowerCase().includes(q))
      );
    });
  }, [templates, category, query, t]);

  const selectedTemplate = useMemo(
    () =>
      selectedTemplateId
        ? (templates.find((tpl) => tpl.id === selectedTemplateId) ?? null)
        : null,
    [templates, selectedTemplateId],
  );

  return (
    <section
      aria-label={t(agentTemplateMessages.galleryTitle)}
      className="space-y-3 border-b border-border pb-3"
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-56">
            <h3 className="text-xs font-semibold text-foreground">
              {t(agentTemplateMessages.galleryTitle)}
            </h3>
            <p className="text-xs text-muted-foreground">
              {t(agentTemplateMessages.gallerySubtitle)}
            </p>
          </div>
          {onImportPackage || onExportPackage ? (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              {onImportPackage ? (
                <Button
                  onClick={onImportPackage}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={Upload01Icon} size={13} />
                  {t(agentPackageMessages.importButton)}
                </Button>
              ) : null}
              {onExportPackage ? (
                <Button onClick={onExportPackage} size="compact" tone="ghost">
                  <Icon icon={Download01Icon} size={13} />
                  {t(agentPackageMessages.exportButton)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="relative w-full sm:w-80">
          <Icon
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            icon={Search01Icon}
            size={13}
          />
          <input
            aria-label={t(agentTemplateMessages.searchLabel)}
            className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t(agentTemplateMessages.searchPlaceholder)}
            type="search"
            value={query}
          />
        </div>
      </div>

      <div
        aria-label={t(agentTemplateMessages.galleryTitle)}
        className="flex flex-wrap gap-1.5"
        role="group"
      >
        {CATEGORY_TABS.map(([id, label]) => {
          const active = category === id;
          return (
            <button
              aria-pressed={active}
              className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                active
                  ? "bg-foreground text-background"
                  : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
              key={id}
              onClick={() => setCategory(id)}
              type="button"
            >
              {t(label)}
            </button>
          );
        })}
      </div>

      <div className="workspace-scrollbar grid max-h-48 grid-cols-1 gap-2 overflow-y-auto pr-0.5 sm:grid-cols-2">
        {category === "all" && !query.trim() ? (
          <button
            aria-pressed={selectedTemplateId === null}
            className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              selectedTemplateId === null
                ? "border-foreground bg-muted/60"
                : "border-border bg-background hover:bg-muted/40"
            }`}
            onClick={() => onSelectTemplate(null)}
            type="button"
          >
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-foreground">
                {t(agentTemplateMessages.blankAgentName)}
              </p>
              <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                {t(agentTemplateMessages.blankAgentDescription)}
              </p>
            </div>
          </button>
        ) : null}

        {filtered.map((tpl) => {
          const active = selectedTemplateId === tpl.id;
          return (
            <button
              aria-pressed={active}
              className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                active
                  ? "border-foreground bg-muted/60"
                  : "border-border bg-background hover:bg-muted/40"
              }`}
              key={tpl.id}
              onClick={() => onSelectTemplate(tpl)}
              type="button"
            >
              <ActorAvatar
                actorId={`tpl:${tpl.id}`}
                avatarKey={tpl.avatar_key}
                kind="agent"
                name={displayName(tpl)}
                size="sm"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-semibold text-foreground">
                    {displayName(tpl)}
                  </span>
                  <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    {t(CATEGORY_LABEL_MAP[tpl.category])}
                  </span>
                </div>
                <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                  {displayDescription(tpl)}
                </p>
              </div>
            </button>
          );
        })}

        {filtered.length === 0 ? (
          <p className="col-span-full py-4 text-center text-xs text-muted-foreground">
            {t(agentTemplateMessages.noMatches)}
          </p>
        ) : null}
      </div>

      {selectedTemplate ? (
        <div
          aria-label={t(agentTemplateMessages.templateSelectedBadge, {
            name: displayName(selectedTemplate),
          })}
          className="space-y-2 rounded-xl border border-border bg-muted/40 p-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              {displayName(selectedTemplate)}
            </span>
            <span className="rounded-full bg-background px-2 py-0.5 text-[11px] text-muted-foreground">
              {t(CATEGORY_LABEL_MAP[selectedTemplate.category])}
            </span>
          </div>
          <p className="text-muted-foreground">
            {displayDescription(selectedTemplate)}
          </p>

          <div>
            <p className="font-medium text-foreground">
              {t(agentTemplateMessages.previewConnectors)}
            </p>
            <div className="mt-1 flex flex-wrap gap-1">
              {selectedTemplate.required_connectors.length > 0 ? (
                selectedTemplate.required_connectors.map((connector) => (
                  <span
                    className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                    key={connector}
                  >
                    {connector}
                  </span>
                ))
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  {t(agentTemplateMessages.previewNoConnectors)}
                </span>
              )}
            </div>
          </div>

          {selectedTemplate.recommended_skills.length > 0 ? (
            <div>
              <p className="font-medium text-foreground">
                {t(agentTemplateMessages.previewSkills)}
              </p>
              <div className="mt-1 flex flex-wrap gap-1">
                {selectedTemplate.recommended_skills.map((skill) => (
                  <span
                    className="rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                    key={skill}
                  >
                    {skill}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {selectedTemplate.preset_schedules.length > 0 ? (
            <div>
              <p className="font-medium text-foreground">
                {t(agentTemplateMessages.previewSchedules)}
              </p>
              <ul className="mt-1 space-y-1">
                {selectedTemplate.preset_schedules.map((schedule) => (
                  <li
                    className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"
                    key={schedule.id}
                  >
                    <span className="font-medium text-foreground">
                      {displayScheduleName(schedule.id, schedule.name)}
                    </span>
                    <span>({displayScheduleCadence(schedule.schedule)})</span>
                    <span className="rounded-full bg-background px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {t(agentTemplateMessages.scheduleDisabledBadge)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {selectedTemplate.report_first_rules.length > 0 ? (
            <div>
              <p className="font-medium text-foreground">
                {t(agentTemplateMessages.previewReportFirst)}
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
                {selectedTemplate.report_first_rules.map((rule) => (
                  <li key={rule}>{displayReportFirstRule(rule)}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
