import {
  ArrowRight01Icon,
  BubbleChatIcon,
  CheckListIcon,
  CheckmarkCircle02Icon,
} from "@hugeicons/core-free-icons";
import { Link, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import {
  SettingsCard as ChecklistCard,
  SettingsSection as ChecklistSection,
} from "@/features/settings/settings-ui";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  AgentPackageChecklistItem,
  AgentPackageChecklistSeverity,
  AgentPackageImportedAgent,
  AgentPackageImportResponse,
} from "./agent-package-api";
import {
  isPlainRecord,
  safeString,
  trimmedString,
} from "./agent-package-guards";
import { agentPackageMessages as m } from "./agent-package.messages";
import {
  PACKAGE_ANOTHER_ME_BADGE_CLASS,
  PACKAGE_TAG_PILL_CLASS,
} from "./agent-package-ui-styles";
import type { RestoredClientPreferenceKey } from "./client-preferences";

function checklistActionLink(
  tenantId: string,
  item: AgentPackageChecklistItem,
  directRoomByActorId: ReadonlyMap<string, string>,
): {
  to: string;
  labelKey:
    | "connectors"
    | "routines"
    | "channels"
    | "agent"
    | "settings"
    | "models";
} {
  const base = `/t/${encodeURIComponent(tenantId)}`;
  const agentActorId = safeString(item.agent_actor_id);
  const agentRoomId = agentActorId
    ? directRoomByActorId.get(agentActorId)
    : undefined;

  switch (item.category) {
    case "oauth_connector":
    case "webhook_recreate":
      return { to: `${base}/apps`, labelKey: "connectors" };
    case "routine_enable":
    case "group_routine":
      return { to: `${base}/automations`, labelKey: "routines" };
    case "external_channel_reconnect":
      return { to: `${base}/settings/channels`, labelKey: "channels" };
    case "workspace_settings_review":
      return { to: `${base}/settings/general`, labelKey: "settings" };
    case "runtime_mapping":
      return agentRoomId
        ? {
            to: `${base}/rooms/${encodeURIComponent(agentRoomId)}/chat`,
            labelKey: "agent",
          }
        : { to: `${base}/settings/models`, labelKey: "models" };
    case "mcp_credentials":
    case "mcp_stdio_review":
    case "mcp_local_http":
    case "look_around_enable":
      return agentRoomId
        ? {
            to: `${base}/rooms/${encodeURIComponent(agentRoomId)}/chat`,
            labelKey: "agent",
          }
        : { to: `${base}/apps`, labelKey: "connectors" };
    default:
      return agentRoomId
        ? {
            to: `${base}/rooms/${encodeURIComponent(agentRoomId)}/chat`,
            labelKey: "agent",
          }
        : { to: `${base}/settings/general`, labelKey: "settings" };
  }
}

export function AgentPackageImportCompleteView({
  appliedPrefs,
  completed,
  onReset,
  tenantId,
}: {
  appliedPrefs: readonly RestoredClientPreferenceKey[];
  completed: AgentPackageImportResponse;
  onReset: () => void;
  tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();

  const importedItems: AgentPackageImportedAgent[] = [];
  if (Array.isArray(completed.agents) && completed.agents.length > 0) {
    for (const item of completed.agents) {
      if (isPlainRecord(item) && isPlainRecord(item.imported_agent)) {
        importedItems.push(item.imported_agent);
      }
    }
  } else if (isPlainRecord(completed.imported_agent)) {
    importedItems.push(completed.imported_agent);
  }

  const directRoomByActorId = new Map<string, string>();
  for (const imported of importedItems) {
    const actorId = safeString(imported.actor_id);
    const directRoomId = safeString(imported.direct_room_id);
    if (actorId && directRoomId) {
      directRoomByActorId.set(actorId, directRoomId);
    }
  }

  const firstStartable = importedItems.find(
    (item) => safeString(item.direct_room_id) && item.action !== "skipped",
  );
  const firstDirectRoomId = safeString(firstStartable?.direct_room_id);

  const checklist = Array.isArray(completed.post_import_checklist)
    ? completed.post_import_checklist.filter(
        (item): item is AgentPackageChecklistItem => isPlainRecord(item),
      )
    : [];
  const groupedChecklist: readonly (readonly [
    AgentPackageChecklistSeverity,
    Message<string>,
    AgentPackageChecklistItem[],
  ])[] = [
    [
      "action_required",
      m.checklistGroupActionRequired,
      checklist.filter((item) => item.severity === "action_required"),
    ],
    [
      "review",
      m.checklistGroupReview,
      checklist.filter((item) => item.severity === "review"),
    ],
    [
      "info",
      m.checklistGroupInfo,
      checklist.filter(
        (item) =>
          item.severity !== "action_required" && item.severity !== "review",
      ),
    ],
  ];

  return (
    <div
      className="flex flex-col gap-6"
      data-testid="agent-package-import-complete"
    >
      <div
        className="space-y-4 rounded-2xl border border-(--app-status-success-border) bg-(--app-status-success-surface) p-5"
        role="status"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Icon
              className="mt-0.5 shrink-0 text-(--app-status-success-text)"
              icon={CheckmarkCircle02Icon}
              size={18}
            />
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-(--app-status-success-text)">
                {t(m.importCompleteTitle)}
              </h2>
              <p className="mt-0.5 text-xs leading-relaxed text-app-body">
                {t(m.importCompleteSubtitle)}
              </p>
              {appliedPrefs.length > 0 ? (
                <p className="mt-1 text-xs font-medium text-(--app-status-success-text)">
                  {t(m.importClientPrefsApplied)}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {firstDirectRoomId ? (
              <Button
                data-testid="agent-package-start-chatting-primary"
                onClick={() =>
                  void navigate(
                    `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(firstDirectRoomId)}/chat`,
                  )
                }
                size="compact"
                tone="primary"
                type="button"
              >
                <Icon icon={BubbleChatIcon} size={13} />
                {t(m.startChattingAction)}
              </Button>
            ) : null}
            <Button
              onClick={onReset}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.importAnotherAction)}
            </Button>
          </div>
        </div>

        {importedItems.length > 0 ? (
          <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-card">
            {importedItems.map((agent, idx) => {
              const actorId = safeString(agent.actor_id);
              const agentName = safeString(agent.name);
              const avatarKey = safeString(agent.avatar_key) || undefined;
              const directRoomId = safeString(agent.direct_room_id);
              const actionLabel =
                agent.action === "merged"
                  ? t(m.actionMerged)
                  : agent.action === "overwritten"
                    ? t(m.actionOverwritten)
                    : agent.action === "skipped"
                      ? t(m.actionSkipped)
                      : t(m.actionCreated);
              return (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  data-testid={`imported-agent-row-${actorId}`}
                  key={`${actorId}-${agentName}-${idx}`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <ActorAvatar
                      actorId={actorId}
                      avatarKey={avatarKey}
                      kind="agent"
                      name={agentName}
                      showTitle={false}
                      size="sm"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {agentName}
                        </span>
                        <span className="rounded-md border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                          {actionLabel}
                        </span>
                        {agent.agent_type === "anotherme" ? (
                          <span className={PACKAGE_ANOTHER_ME_BADGE_CLASS}>
                            {t(m.anotherMeBadge)}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
                        {t(m.importedAgentStats, {
                          skills:
                            typeof agent.skills_imported === "number"
                              ? agent.skills_imported
                              : 0,
                          reused:
                            typeof agent.skills_reused === "number"
                              ? agent.skills_reused
                              : 0,
                          schedules:
                            typeof agent.schedules_imported === "number"
                              ? agent.schedules_imported
                              : 0,
                          mcps:
                            typeof agent.mcp_servers_imported === "number"
                              ? agent.mcp_servers_imported
                              : 0,
                        })}
                      </p>
                    </div>
                  </div>
                  {directRoomId && agent.action !== "skipped" ? (
                    <Link
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(directRoomId)}/chat`}
                    >
                      <Icon icon={BubbleChatIcon} size={13} />
                      <span>{t(m.startChattingAction)}</span>
                    </Link>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      {checklist.length > 0 ? (
        <ChecklistSection
          description={t(m.checklistDescription)}
          title={t(m.checklistHeading)}
        >
          <div
            className="space-y-4"
            data-testid="agent-package-post-import-checklist"
          >
            {groupedChecklist.map(([severity, headingMsg, items]) => {
              if (items.length === 0) return null;
              return (
                <ChecklistCard key={severity}>
                  <div className="flex items-center gap-2 px-4 py-2.5">
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        severity === "action_required"
                          ? "bg-primary"
                          : severity === "review"
                            ? "bg-(--app-status-warning-text)"
                            : "bg-muted-foreground/60",
                      )}
                    />
                    <span className="text-xs font-semibold text-foreground">
                      {t(headingMsg)}
                    </span>
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      ({items.length})
                    </span>
                  </div>
                  {items.map((item, idx) => {
                    const action = checklistActionLink(
                      tenantId,
                      item,
                      directRoomByActorId,
                    );
                    const actionLabel =
                      action.labelKey === "connectors"
                        ? t(m.checklistOpenConnectors)
                        : action.labelKey === "routines"
                          ? t(m.checklistOpenRoutines)
                          : action.labelKey === "channels"
                            ? t(m.checklistOpenChannels)
                            : action.labelKey === "settings"
                              ? t(m.checklistOpenSettings)
                              : action.labelKey === "models"
                                ? t(m.checklistOpenModels)
                                : t(m.checklistOpenAgent);
                    const itemCategory = safeString(item.category);
                    const itemSlug = safeString(item.agent_slug) || "ws";
                    const itemTargetName = safeString(item.target_name);
                    const itemTitle = safeString(item.title);
                    const itemDetail = safeString(item.detail);
                    const itemAgentName = trimmedString(item.agent_name);
                    return (
                      <div
                        className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                        key={`${itemCategory}-${itemSlug}-${itemTargetName || idx}-${idx}`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Icon
                              className="shrink-0 text-muted-foreground"
                              icon={CheckListIcon}
                              size={13}
                            />
                            <span className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                              {itemTitle}
                            </span>
                            {itemAgentName ? (
                              <span className={PACKAGE_TAG_PILL_CLASS}>
                                {itemAgentName}
                              </span>
                            ) : null}
                          </div>
                          {itemDetail ? (
                            <p className="mt-1 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                              {itemDetail}
                            </p>
                          ) : null}
                        </div>
                        <Link
                          className="inline-flex h-8 shrink-0 items-center gap-1 self-start rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:self-center"
                          to={action.to}
                        >
                          <span>{actionLabel}</span>
                          <Icon icon={ArrowRight01Icon} size={12} />
                        </Link>
                      </div>
                    );
                  })}
                </ChecklistCard>
              );
            })}
          </div>
        </ChecklistSection>
      ) : null}
    </div>
  );
}
