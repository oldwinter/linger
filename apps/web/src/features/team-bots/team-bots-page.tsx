import {
  AiBrain01Icon,
  BookOpen01Icon,
  BubbleChatIcon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  LockIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { uxStateIsolationMessages as uxm } from "@/i18n/ux-state-isolation.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import {
  teamBotKnowledgeQueryOptions,
  teamBotLeakAuditQueryOptions,
  teamBotPrivateSessionQueryOptions,
  teamBotsListQueryOptions,
  useTeamBotMutations,
  type CheckTeamBotPublicChannelResponse,
} from "./team-bots-queries";
import { teamBotsLabelsMessages as lm } from "./team-bots-labels.messages";
import { teamBotsMessages as m } from "./team-bots.messages";

type BotWorkspaceTab = "private" | "knowledge" | "anti-leak";

const CONTAINED_STATUS_PILL_CLASSES =
  "[&>.town-badge]:min-w-0! [&>.town-badge]:max-w-full! [&>.town-badge]:shrink!";

function splitCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function leakAuditActionMeta(action: string) {
  switch (action) {
    case "allowed":
      return { message: m.leakAuditActionAllowed, tone: "success" as const };
    case "redacted":
      return { message: m.leakAuditActionRedacted, tone: "warning" as const };
    case "blocked":
      return { message: m.leakAuditActionBlocked, tone: "danger" as const };
    default:
      return { message: m.statusUnknown, tone: "neutral" as const };
  }
}

function contributionStatusMeta(status: string) {
  switch (status) {
    case "approved":
      return { message: m.statusApproved, tone: "success" as const };
    case "rejected":
      return { message: m.statusRejected, tone: "danger" as const };
    case "pending_approval":
      return { message: m.statusPending, tone: "warning" as const };
    default:
      return { message: m.statusUnknown, tone: "neutral" as const };
  }
}

export interface TeamBotsPanelProps {
  readonly canWrite?: boolean;
  readonly client: TeamHubClient;
  readonly isAuditor?: boolean;
  readonly tenantId: string;
}

/**
 * Reusable Enterprise Shared Team Bots panel mounted inside both the Enterprise
 * Console (`tab=team-bots`) and the standalone Settings route
 * `/t/:tenantId/settings/team-bots`.
 */
export function TeamBotsPanel(props: TeamBotsPanelProps) {
  return <TeamBotsPanelBody key={props.tenantId} {...props} />;
}

function TeamBotsPanelBody({
  canWrite,
  client,
  isAuditor: isAuditorProp,
  tenantId,
}: TeamBotsPanelProps) {
  const t = useT();
  const listQuery = useQuery({
    ...teamBotsListQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const mutations = useTeamBotMutations(client, tenantId);

  const [selectedBotId, setSelectedBotId] = useState("");
  const [activeTab, setActiveTab] = useState<BotWorkspaceTab>("private");
  const [showPublishForm, setShowPublishForm] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "danger" | "info" | "success";
    text: string;
  } | null>(null);
  const pendingActionsRef = useRef<Set<string>>(new Set());

  // Publish form state
  const [slug, setSlug] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [visibilityScope, setVisibilityScope] = useState<
    "organization" | "groups"
  >("organization");
  const [allowedGroups, setAllowedGroups] = useState("");
  const [sharedInstructions, setSharedInstructions] = useState("");
  const [sharedSkills, setSharedSkills] = useState("");
  const [sharedDocs, setSharedDocs] = useState("");
  const [enterpriseConnectors, setEnterpriseConnectors] = useState("");
  const [leakGuardMode, setLeakGuardMode] = useState<
    "strict_block" | "redact_and_audit"
  >("strict_block");

  // Private 1:1 layer state
  const [privateInput, setPrivateInput] = useState("");
  const [memoryKey, setMemoryKey] = useState("");
  const [memoryContent, setMemoryContent] = useState("");
  const [connectorId, setConnectorId] = useState("");
  const [connectorLabel, setConnectorLabel] = useState("");
  const [connectorScopes, setConnectorScopes] = useState("");

  // Shared knowledge contribution state
  const [contribTitle, setContribTitle] = useState("");
  const [contribSummary, setContribSummary] = useState("");
  const [contribContent, setContribContent] = useState("");
  const [contribTags, setContribTags] = useState("");

  // Anti-leak verifier state
  const [roomId, setRoomId] = useState("room_team_general");
  const [candidateBody, setCandidateBody] = useState("");
  const [leakCheckResult, setLeakCheckResult] =
    useState<CheckTeamBotPublicChannelResponse | null>(null);

  const bots = Array.isArray(listQuery.data?.items)
    ? listQuery.data.items.filter(Boolean)
    : [];
  const callerRole = listQuery.data?.caller_role ?? "member";
  const isAuditor = isAuditorProp ?? callerRole === "auditor";
  const canManage =
    (listQuery.data?.can_manage ?? false) && (canWrite ?? true) && !isAuditor;
  const effectiveBot =
    bots.find((b) => b.id === selectedBotId) ?? bots[0] ?? null;
  const effectiveBotId = effectiveBot?.id ?? "";
  const botVisitRef = useRef(0);

  useLayoutEffect(() => {
    botVisitRef.current += 1;
    setPrivateInput("");
    setMemoryKey("");
    setMemoryContent("");
    setConnectorId("");
    setConnectorLabel("");
    setConnectorScopes("");
    setContribTitle("");
    setContribSummary("");
    setContribContent("");
    setContribTags("");
    setRoomId("room_team_general");
    setCandidateBody("");
    setLeakCheckResult(null);
    setFeedback(null);
  }, [effectiveBotId]);

  const privateSessionQuery = useQuery({
    ...teamBotPrivateSessionQueryOptions(client, tenantId, effectiveBotId),
    enabled: Boolean(
      tenantId && effectiveBotId && activeTab === "private" && !isAuditor,
    ),
  });
  const knowledgeQuery = useQuery({
    ...teamBotKnowledgeQueryOptions(client, tenantId, effectiveBotId),
    enabled: Boolean(tenantId && effectiveBotId && activeTab === "knowledge"),
  });
  const leakAuditQuery = useQuery({
    ...teamBotLeakAuditQueryOptions(client, tenantId, effectiveBotId),
    enabled: Boolean(
      tenantId &&
      effectiveBotId &&
      activeTab === "anti-leak" &&
      (canManage || isAuditor),
    ),
  });

  const tabs: readonly SegmentedTab<BotWorkspaceTab>[] = [
    { id: "private", label: t(m.tabPrivate) },
    { id: "knowledge", label: t(m.tabKnowledge) },
    { id: "anti-leak", label: t(m.tabAntiLeak) },
  ];

  if (listQuery.isLoading) {
    return (
      <div
        aria-busy="true"
        aria-label={t(m.loading)}
        className="space-y-4"
        role="status"
      >
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-56 w-full rounded-2xl" />
      </div>
    );
  }

  if (listQuery.isError) {
    return (
      <div className="space-y-3">
        <FormFeedback tone="danger">
          {errorMessage(listQuery.error) || t(m.loadError)}
        </FormFeedback>
        <Button
          onClick={() => void listQuery.refetch()}
          size="compact"
          tone="secondary"
        >
          {t(m.retryAction)}
        </Button>
      </div>
    );
  }

  async function runLockedAction<T>(
    lockKey: string,
    fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (pendingActionsRef.current.has(lockKey)) return { ok: false };
    pendingActionsRef.current.add(lockKey);
    // Publishing belongs to the directory. All other actions belong to one visit.
    const visit = botVisitRef.current;
    const isCurrent = () =>
      lockKey === "publishBot" || visit === botVisitRef.current;
    setFeedback(null);
    try {
      const value = await fn();
      return isCurrent() ? { ok: true, value } : { ok: false };
    } catch (err) {
      if (isCurrent()) setFeedback({ tone: "danger", text: errorMessage(err) });
      return { ok: false };
    } finally {
      pendingActionsRef.current.delete(lockKey);
    }
  }

  async function handlePublishBot(e: FormEvent) {
    e.preventDefault();
    const res = await runLockedAction("publishBot", () =>
      mutations.publishBot.mutateAsync({
        slug: slug.trim(),
        display_name: displayName.trim(),
        description: description.trim() || undefined,
        visibility_scope: visibilityScope,
        allowed_groups:
          visibilityScope === "groups" ? splitCommaList(allowedGroups) : [],
        shared_instructions: sharedInstructions.trim(),
        shared_skill_ids: splitCommaList(sharedSkills),
        shared_document_ids: splitCommaList(sharedDocs),
        enterprise_connector_ids: splitCommaList(enterpriseConnectors),
        leak_guard_mode: leakGuardMode,
      }),
    );
    if (!res.ok) return;
    setSelectedBotId(res.value.id);
    setShowPublishForm(false);
    setSlug("");
    setDisplayName("");
    setDescription("");
    setSharedInstructions("");
    setFeedback({
      tone: "success",
      text: t(m.publishedNotice, { name: res.value.display_name }),
    });
  }

  async function handleSendPrivate(e: FormEvent) {
    e.preventDefault();
    if (!effectiveBotId || !privateInput.trim()) return;
    const res = await runLockedAction("sendPrivate", () =>
      mutations.sendPrivateMessage.mutateAsync({
        botId: effectiveBotId,
        body: { body: privateInput.trim() },
      }),
    );
    if (!res.ok) return;
    setPrivateInput("");
  }

  async function handleSaveMemory(e: FormEvent) {
    e.preventDefault();
    if (!effectiveBotId || !memoryKey.trim() || !memoryContent.trim()) return;
    const res = await runLockedAction("saveMemory", () =>
      mutations.upsertPrivateMemory.mutateAsync({
        botId: effectiveBotId,
        body: {
          memory_key: memoryKey.trim(),
          content: memoryContent.trim(),
        },
      }),
    );
    if (!res.ok) return;
    setMemoryKey("");
    setMemoryContent("");
  }

  async function handleDeleteMemory(memoryId: string) {
    if (!effectiveBotId) return;
    await runLockedAction(`deleteMemory:${memoryId}`, () =>
      mutations.deletePrivateMemory.mutateAsync({
        botId: effectiveBotId,
        memoryId,
      }),
    );
  }

  async function handleSaveConnector(e: FormEvent) {
    e.preventDefault();
    if (!effectiveBotId || !connectorId.trim() || !connectorLabel.trim())
      return;
    const res = await runLockedAction("saveConnector", () =>
      mutations.upsertPrivateConnector.mutateAsync({
        botId: effectiveBotId,
        body: {
          connector_id: connectorId.trim(),
          connector_label: connectorLabel.trim(),
          scopes: splitCommaList(connectorScopes),
        },
      }),
    );
    if (!res.ok) return;
    setConnectorId("");
    setConnectorLabel("");
    setConnectorScopes("");
  }

  async function handleDeleteConnector(connectorRecordId: string) {
    if (!effectiveBotId) return;
    await runLockedAction(`deleteConnector:${connectorRecordId}`, () =>
      mutations.deletePrivateConnector.mutateAsync({
        botId: effectiveBotId,
        connectorId: connectorRecordId,
      }),
    );
  }

  async function handleSubmitContribution(e: FormEvent) {
    e.preventDefault();
    if (!effectiveBotId || !contribTitle.trim() || !contribContent.trim()) {
      return;
    }
    const res = await runLockedAction("submitContribution", () =>
      mutations.submitContribution.mutateAsync({
        botId: effectiveBotId,
        body: {
          title: contribTitle.trim(),
          summary: contribSummary.trim() || undefined,
          content_markdown: contribContent.trim(),
          tags: splitCommaList(contribTags),
        },
      }),
    );
    if (!res.ok) return;
    setContribTitle("");
    setContribSummary("");
    setContribContent("");
    setContribTags("");
    setFeedback({ tone: "success", text: t(m.submittedContribNotice) });
  }

  async function handleReviewContribution(
    contributionId: string,
    decision: "approve" | "reject",
  ) {
    if (!effectiveBotId) return;
    await runLockedAction(`reviewContribution:${contributionId}`, () =>
      mutations.reviewContribution.mutateAsync({
        botId: effectiveBotId,
        contributionId,
        body: { decision },
      }),
    );
  }

  async function handleRunLeakCheck(e: FormEvent) {
    e.preventDefault();
    if (!effectiveBotId || !candidateBody.trim()) return;
    const res = await runLockedAction("runLeakCheck", () =>
      mutations.checkPublicChannel.mutateAsync({
        botId: effectiveBotId,
        body: {
          room_id: roomId.trim() || "room_team_general",
          candidate_body: candidateBody.trim(),
        },
      }),
    );
    if (!res.ok) return;
    setLeakCheckResult(res.value);
  }

  return (
    <div className="min-w-0 space-y-5" data-team-bots-panel="true">
      {feedback ? (
        <FormFeedback tone={feedback.tone}>{feedback.text}</FormFeedback>
      ) : null}

      <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
            <Icon className="shrink-0" icon={SparklesIcon} size={15} />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              {t(m.directoryHeading)}
            </span>
          </h2>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              onClick={() => void listQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={13} />
              {t(m.refreshAction)}
            </Button>
            {canManage ? (
              <Button
                onClick={() => setShowPublishForm((v) => !v)}
                size="compact"
                tone="primary"
              >
                {showPublishForm
                  ? t(m.publishToggleClose)
                  : t(m.publishToggleOpen)}
              </Button>
            ) : null}
          </div>
        </div>

        {showPublishForm && canManage ? (
          <form
            className="min-w-0 space-y-3 rounded-xl border border-border bg-muted/20 p-4"
            data-team-bot-publish-form="true"
            onSubmit={(e) => void handlePublishBot(e)}
          >
            <h3 className="text-xs font-semibold text-foreground">
              {t(m.publishHeading)}
            </h3>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.slugLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder={t(m.slugPlaceholder)}
                  required
                  value={slug}
                />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.displayNameLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={t(m.displayNamePlaceholder)}
                  required
                  value={displayName}
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-xs font-medium text-foreground">
                  {t(m.descriptionLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t(m.descriptionPlaceholder)}
                  value={description}
                />
              </label>
              <div className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.visibilityLabel)}
                </span>
                <Select
                  aria-label={t(m.visibilityLabel)}
                  onValueChange={(val) =>
                    setVisibilityScope(val as "organization" | "groups")
                  }
                  value={visibilityScope}
                >
                  <SelectItem value="organization">
                    {t(m.visibilityOrgOption)}
                  </SelectItem>
                  <SelectItem value="groups">
                    {t(m.visibilityGroupsOption)}
                  </SelectItem>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.leakGuardModeLabel)}
                </span>
                <Select
                  aria-label={t(m.leakGuardModeLabel)}
                  onValueChange={(val) =>
                    setLeakGuardMode(val as "strict_block" | "redact_and_audit")
                  }
                  value={leakGuardMode}
                >
                  <SelectItem value="strict_block">
                    {t(m.leakGuardStrictOption)}
                  </SelectItem>
                  <SelectItem value="redact_and_audit">
                    {t(m.leakGuardRedactOption)}
                  </SelectItem>
                </Select>
              </div>
              {visibilityScope === "groups" ? (
                <label className="space-y-1 sm:col-span-2">
                  <span className="text-xs font-medium text-foreground">
                    {t(m.allowedGroupsLabel)}
                  </span>
                  <input
                    className={fieldControlClassName}
                    onChange={(e) => setAllowedGroups(e.target.value)}
                    placeholder={t(m.allowedGroupsPlaceholder)}
                    required
                    value={allowedGroups}
                  />
                </label>
              ) : null}
              <label className="space-y-1 sm:col-span-2">
                <span className="text-xs font-medium text-foreground">
                  {t(m.instructionsLabel)}
                </span>
                <textarea
                  className={fieldControlClassName}
                  onChange={(e) => setSharedInstructions(e.target.value)}
                  placeholder={t(m.instructionsPlaceholder)}
                  required
                  rows={3}
                  value={sharedInstructions}
                />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.sharedSkillsLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setSharedSkills(e.target.value)}
                  value={sharedSkills}
                />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.sharedDocsLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setSharedDocs(e.target.value)}
                  value={sharedDocs}
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-xs font-medium text-foreground">
                  {t(m.enterpriseConnectorsLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setEnterpriseConnectors(e.target.value)}
                  value={enterpriseConnectors}
                />
              </label>
            </div>
            <Button
              disabled={mutations.publishBot.isPending}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(m.publishAction)}
            </Button>
          </form>
        ) : null}

        {bots.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t(m.emptyBots)}</p>
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {bots.map((bot) => {
              const selected = bot.id === effectiveBotId;
              return (
                <button
                  className={`flex w-full min-w-0 flex-col gap-2 overflow-hidden rounded-xl border p-3 text-left transition-colors ${
                    selected
                      ? "border-primary bg-primary/5"
                      : "border-border bg-muted/15 hover:bg-accent/50"
                  }`}
                  data-team-bot-card={bot.slug}
                  key={bot.id}
                  onClick={() => {
                    setSelectedBotId(bot.id);
                    setLeakCheckResult(null);
                  }}
                  type="button"
                >
                  <div className="flex w-full min-w-0 items-start justify-between gap-2 [&>.town-badge]:max-w-full!">
                    <div className="min-w-0 flex-1">
                      <p className="truncate break-words [overflow-wrap:anywhere] text-sm font-semibold text-foreground">
                        {bot.display_name}
                      </p>
                      <p className="truncate break-words [overflow-wrap:anywhere] font-mono text-[11px] text-muted-foreground">
                        @{bot.slug}
                      </p>
                    </div>
                    <StatusPill tone="info">
                      <span className="min-w-0 max-w-full truncate">
                        {t(m.revisionBadge, { rev: bot.knowledge_revision })}
                      </span>
                    </StatusPill>
                  </div>
                  {bot.description ? (
                    <p className="line-clamp-2 min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-xs text-muted-foreground">
                      {bot.description}
                    </p>
                  ) : null}
                  <div
                    className={`flex w-full min-w-0 max-w-full flex-wrap gap-1.5 ${CONTAINED_STATUS_PILL_CLASSES}`}
                  >
                    <StatusPill tone="neutral">
                      <span className="min-w-0 max-w-full truncate">
                        {bot.visibility_scope === "organization"
                          ? t(m.visibilityOrgBadge)
                          : t(m.visibilityGroupsBadge, {
                              groups: (Array.isArray(bot.allowed_groups)
                                ? bot.allowed_groups
                                : []
                              ).join(", "),
                            })}
                      </span>
                    </StatusPill>
                    <StatusPill
                      tone={
                        bot.leak_guard_mode === "strict_block"
                          ? "success"
                          : "warning"
                      }
                    >
                      <span className="min-w-0 max-w-full truncate">
                        {bot.leak_guard_mode === "strict_block"
                          ? t(m.leakGuardStrictBadge)
                          : t(m.leakGuardRedactBadge)}
                      </span>
                    </StatusPill>
                    {bot.pending_contribution_count > 0 ? (
                      <StatusPill tone="warning">
                        <span className="min-w-0 max-w-full truncate">
                          {t(m.pendingCountBadge, {
                            count: bot.pending_contribution_count,
                          })}
                        </span>
                      </StatusPill>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {effectiveBot ? (
        <div className="min-w-0 space-y-4">
          <SegmentedTabs
            items={tabs}
            label={t(m.tabsAria)}
            onChange={setActiveTab}
            value={activeTab}
          />

          {activeTab === "private" ? (
            isAuditor ? (
              <FormFeedback tone="info">
                {t(m.auditorPrivateBlocked)}
              </FormFeedback>
            ) : (
              <div
                className="min-w-0 space-y-4"
                data-team-bot-private-layer="true"
              >
                <div
                  className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-muted/40 px-4 py-3 text-xs text-foreground"
                  role="status"
                >
                  <Icon className="shrink-0" icon={LockIcon} size={15} />
                  <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                    {t(m.privateIsolationBanner)}
                  </span>
                </div>

                {privateSessionQuery.isError ? (
                  <div
                    className="space-y-3 rounded-2xl border border-border bg-card p-4"
                    data-team-bot-private-error="true"
                  >
                    <FormFeedback tone="danger">
                      {errorMessage(privateSessionQuery.error) ||
                        t(uxm.teamBotPrivateLoadError)}
                    </FormFeedback>
                    <div>
                      <Button
                        loading={privateSessionQuery.isFetching}
                        onClick={() => void privateSessionQuery.refetch()}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        {t(m.retryAction)}
                      </Button>
                    </div>
                  </div>
                ) : privateSessionQuery.isPending ? (
                  <div
                    aria-busy="true"
                    className="grid gap-4 lg:grid-cols-2"
                    role="status"
                  >
                    <Skeleton className="h-56 w-full rounded-2xl" />
                    <Skeleton className="h-56 w-full rounded-2xl" />
                  </div>
                ) : (
                  <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
                    <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
                      <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
                        <Icon
                          className="shrink-0"
                          icon={BubbleChatIcon}
                          size={15}
                        />
                        <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                          {t(m.privateChatHeading)}
                        </span>
                      </h3>
                      <div className="max-h-72 min-w-0 space-y-2 overflow-y-auto">
                        {(privateSessionQuery.data?.messages ?? []).length ===
                        0 ? (
                          <p className="text-xs text-muted-foreground">
                            {t(m.privateChatEmpty)}
                          </p>
                        ) : (
                          (privateSessionQuery.data?.messages ?? []).map(
                            (msg) => (
                              <div
                                className={`min-w-0 overflow-hidden rounded-xl border p-2.5 text-xs ${
                                  msg.sender_role === "member"
                                    ? "border-primary/30 bg-primary/5"
                                    : "border-border bg-muted/30"
                                }`}
                                key={msg.id}
                              >
                                <p className="mb-0.5 truncate font-semibold text-foreground">
                                  {msg.sender_role === "member"
                                    ? t(m.senderMemberLabel)
                                    : t(m.senderBotLabel)}
                                </p>
                                <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground">
                                  {msg.body}
                                </p>
                              </div>
                            ),
                          )
                        )}
                      </div>
                      <form
                        className="flex min-w-0 gap-2"
                        onSubmit={(e) => void handleSendPrivate(e)}
                      >
                        <input
                          className={`${fieldControlClassName} min-w-0 flex-1`}
                          onChange={(e) => setPrivateInput(e.target.value)}
                          placeholder={t(m.privateMessagePlaceholder)}
                          value={privateInput}
                        />
                        <Button
                          data-voice-risk="never"
                          disabled={mutations.sendPrivateMessage.isPending}
                          size="compact"
                          tone="primary"
                          type="submit"
                        >
                          {t(m.sendPrivateAction)}
                        </Button>
                      </form>
                    </section>

                    <div className="min-w-0 space-y-4">
                      <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
                        <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
                          <Icon
                            className="shrink-0"
                            icon={AiBrain01Icon}
                            size={15}
                          />
                          <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                            {t(m.privateMemoriesHeading)}
                          </span>
                        </h3>
                        {(privateSessionQuery.data?.memories ?? []).length ===
                        0 ? (
                          <p className="text-xs text-muted-foreground">
                            {t(m.privateMemoriesEmpty)}
                          </p>
                        ) : (
                          <ul className="min-w-0 space-y-2">
                            {(privateSessionQuery.data?.memories ?? []).map(
                              (mem) => (
                                <li
                                  className="flex min-w-0 items-start justify-between gap-2 overflow-hidden rounded-lg border border-border/70 px-3 py-2 text-xs"
                                  key={mem.id}
                                >
                                  <div className="min-w-0 flex-1">
                                    <p className="break-words [overflow-wrap:anywhere] font-mono font-semibold text-foreground">
                                      {mem.memory_key}
                                    </p>
                                    <p className="break-words [overflow-wrap:anywhere] text-muted-foreground">
                                      {mem.content}
                                    </p>
                                  </div>
                                  <Button
                                    aria-label={
                                      compactAriaTarget(mem.memory_key)
                                        ? t(uxa.deletePrivateMemoryTarget, {
                                            key: compactAriaTarget(
                                              mem.memory_key,
                                            ),
                                          })
                                        : undefined
                                    }
                                    data-voice-risk="never"
                                    disabled={
                                      mutations.deletePrivateMemory.isPending
                                    }
                                    onClick={() =>
                                      void handleDeleteMemory(mem.id)
                                    }
                                    size="compact"
                                    tone="danger"
                                  >
                                    <Icon icon={Delete02Icon} size={12} />
                                    {t(m.deleteAction)}
                                  </Button>
                                </li>
                              ),
                            )}
                          </ul>
                        )}
                        <form
                          className="space-y-2"
                          onSubmit={(e) => void handleSaveMemory(e)}
                        >
                          <input
                            className={fieldControlClassName}
                            onChange={(e) => setMemoryKey(e.target.value)}
                            placeholder={t(m.memoryKeyPlaceholder)}
                            required
                            value={memoryKey}
                          />
                          <input
                            className={fieldControlClassName}
                            onChange={(e) => setMemoryContent(e.target.value)}
                            placeholder={t(m.memoryContentPlaceholder)}
                            required
                            value={memoryContent}
                          />
                          <Button
                            disabled={mutations.upsertPrivateMemory.isPending}
                            size="compact"
                            tone="secondary"
                            type="submit"
                          >
                            {t(m.saveMemoryAction)}
                          </Button>
                        </form>
                      </section>

                      <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
                        <h3 className="text-sm font-semibold text-foreground">
                          {t(m.privateConnectorsHeading)}
                        </h3>
                        {(privateSessionQuery.data?.connectors ?? []).length ===
                        0 ? (
                          <p className="text-xs text-muted-foreground">
                            {t(m.privateConnectorsEmpty)}
                          </p>
                        ) : (
                          <ul className="min-w-0 space-y-2">
                            {(privateSessionQuery.data?.connectors ?? []).map(
                              (conn) => (
                                <li
                                  className="flex min-w-0 items-center justify-between gap-2 overflow-hidden rounded-lg border border-border/70 px-3 py-2 text-xs"
                                  key={conn.id}
                                >
                                  <div className="min-w-0 flex-1">
                                    <p className="break-words [overflow-wrap:anywhere] font-medium text-foreground">
                                      {conn.connector_label}
                                    </p>
                                    <p className="break-words [overflow-wrap:anywhere] font-mono text-[11px] text-muted-foreground">
                                      {conn.connector_id}
                                    </p>
                                  </div>
                                  <Button
                                    aria-label={
                                      compactAriaTarget(
                                        conn.connector_label ||
                                          conn.connector_id,
                                      )
                                        ? t(uxa.deletePrivateConnectorTarget, {
                                            name: compactAriaTarget(
                                              conn.connector_label ||
                                                conn.connector_id,
                                            ),
                                          })
                                        : undefined
                                    }
                                    data-voice-risk="never"
                                    disabled={
                                      mutations.deletePrivateConnector.isPending
                                    }
                                    onClick={() =>
                                      void handleDeleteConnector(conn.id)
                                    }
                                    size="compact"
                                    tone="danger"
                                  >
                                    {t(m.deleteAction)}
                                  </Button>
                                </li>
                              ),
                            )}
                          </ul>
                        )}
                        <form
                          className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2"
                          onSubmit={(e) => void handleSaveConnector(e)}
                        >
                          <input
                            className={fieldControlClassName}
                            onChange={(e) => setConnectorId(e.target.value)}
                            placeholder={t(m.connectorIdPlaceholder)}
                            required
                            value={connectorId}
                          />
                          <input
                            className={fieldControlClassName}
                            onChange={(e) => setConnectorLabel(e.target.value)}
                            placeholder={t(m.connectorLabelPlaceholder)}
                            required
                            value={connectorLabel}
                          />
                          <input
                            className={`${fieldControlClassName} sm:col-span-2`}
                            onChange={(e) => setConnectorScopes(e.target.value)}
                            placeholder={t(m.connectorScopesLabel)}
                            value={connectorScopes}
                          />
                          <div>
                            <Button
                              disabled={
                                mutations.upsertPrivateConnector.isPending
                              }
                              size="compact"
                              tone="secondary"
                              type="submit"
                            >
                              {t(m.saveConnectorAction)}
                            </Button>
                          </div>
                        </form>
                      </section>
                    </div>
                  </div>
                )}
              </div>
            )
          ) : null}

          {activeTab === "knowledge" ? (
            knowledgeQuery.isError ? (
              <div
                className="space-y-3 rounded-2xl border border-border bg-card p-4"
                data-team-bot-knowledge-error="true"
              >
                <FormFeedback tone="danger">
                  {errorMessage(knowledgeQuery.error) ||
                    t(uxm.teamBotKnowledgeLoadError)}
                </FormFeedback>
                <div>
                  <Button
                    loading={knowledgeQuery.isFetching}
                    onClick={() => void knowledgeQuery.refetch()}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {t(m.retryAction)}
                  </Button>
                </div>
              </div>
            ) : knowledgeQuery.isPending ? (
              <div
                aria-busy="true"
                className="grid gap-5 lg:grid-cols-2"
                role="status"
              >
                <Skeleton className="h-56 w-full rounded-2xl" />
                <Skeleton className="h-56 w-full rounded-2xl" />
              </div>
            ) : (
              <div className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-2">
                <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
                  <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
                    <Icon
                      className="shrink-0"
                      icon={BookOpen01Icon}
                      size={15}
                    />
                    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                      {t(m.sharedKnowledgeHeading)}
                    </span>
                  </h3>
                  {(knowledgeQuery.data?.shared_knowledge ?? []).length ===
                  0 ? (
                    <p className="text-xs text-muted-foreground">
                      {t(m.sharedKnowledgeEmpty)}
                    </p>
                  ) : (
                    <ul className="min-w-0 space-y-2.5">
                      {(knowledgeQuery.data?.shared_knowledge ?? []).map(
                        (entry) => (
                          <li
                            className="min-w-0 overflow-hidden space-y-1 rounded-xl border border-border/80 bg-muted/20 p-3 text-xs"
                            key={entry.id}
                          >
                            <p className="break-words [overflow-wrap:anywhere] font-semibold text-foreground">
                              {entry.title}
                            </p>
                            {entry.summary ? (
                              <p className="break-words [overflow-wrap:anywhere] text-muted-foreground">
                                {entry.summary}
                              </p>
                            ) : null}
                            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground">
                              {entry.content_markdown}
                            </p>
                          </li>
                        ),
                      )}
                    </ul>
                  )}

                  {!isAuditor ? (
                    <form
                      className="space-y-2.5 border-t border-border pt-3"
                      onSubmit={(e) => void handleSubmitContribution(e)}
                    >
                      <h4 className="text-xs font-semibold text-foreground">
                        {t(m.contributeHeading)}
                      </h4>
                      <p className="text-[11px] text-muted-foreground">
                        {t(m.contributeHint)}
                      </p>
                      <input
                        className={fieldControlClassName}
                        onChange={(e) => setContribTitle(e.target.value)}
                        placeholder={t(m.contribTitlePlaceholder)}
                        required
                        value={contribTitle}
                      />
                      <input
                        className={fieldControlClassName}
                        onChange={(e) => setContribSummary(e.target.value)}
                        placeholder={t(m.contribSummaryPlaceholder)}
                        value={contribSummary}
                      />
                      <textarea
                        className={fieldControlClassName}
                        onChange={(e) => setContribContent(e.target.value)}
                        placeholder={t(m.contribContentPlaceholder)}
                        required
                        rows={3}
                        value={contribContent}
                      />
                      <input
                        className={fieldControlClassName}
                        onChange={(e) => setContribTags(e.target.value)}
                        placeholder={t(m.contribTagsLabel)}
                        value={contribTags}
                      />
                      <Button
                        data-voice-risk="confirm"
                        disabled={mutations.submitContribution.isPending}
                        size="compact"
                        tone="primary"
                        type="submit"
                      >
                        {t(m.submitContribAction)}
                      </Button>
                    </form>
                  ) : null}
                </section>

                <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t(m.reviewQueueHeading)}
                  </h3>
                  {(knowledgeQuery.data?.contributions ?? []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {t(m.reviewQueueEmpty)}
                    </p>
                  ) : (
                    <ul className="min-w-0 space-y-3">
                      {(knowledgeQuery.data?.contributions ?? []).map(
                        (item) => (
                          <li
                            className="min-w-0 overflow-hidden space-y-2 rounded-xl border border-border/80 bg-muted/20 p-3 text-xs"
                            key={item.id}
                          >
                            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                              <span className="min-w-0 break-words [overflow-wrap:anywhere] font-semibold text-foreground">
                                {item.title}
                              </span>
                              <div
                                className={`flex min-w-0 max-w-full flex-wrap gap-1 ${CONTAINED_STATUS_PILL_CLASSES}`}
                              >
                                <StatusPill
                                  tone={
                                    item.privacy_precheck_passed
                                      ? "success"
                                      : "warning"
                                  }
                                >
                                  <span className="min-w-0 max-w-full truncate">
                                    {item.privacy_precheck_passed
                                      ? t(m.precheckPassedBadge)
                                      : t(m.precheckWarnBadge)}
                                  </span>
                                </StatusPill>
                                {(() => {
                                  const statusMeta = contributionStatusMeta(
                                    item.status,
                                  );
                                  return (
                                    <StatusPill tone={statusMeta.tone}>
                                      <span className="min-w-0 max-w-full truncate">
                                        {t(statusMeta.message)}
                                      </span>
                                    </StatusPill>
                                  );
                                })()}
                              </div>
                            </div>
                            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-muted-foreground">
                              {item.content_markdown}
                            </p>
                            {Array.isArray(item.privacy_precheck_warnings) &&
                            item.privacy_precheck_warnings.length > 0 ? (
                              <ul className="list-disc pl-4 text-[11px] text-app-warning">
                                {item.privacy_precheck_warnings.map((w) => (
                                  <li
                                    className="break-words [overflow-wrap:anywhere]"
                                    key={w}
                                  >
                                    {w}
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                            {canManage && item.status === "pending_approval" ? (
                              <div className="flex items-center gap-2 pt-1">
                                <Button
                                  aria-label={
                                    compactAriaTarget(item.title)
                                      ? t(uxa.approveContributionTarget, {
                                          title: compactAriaTarget(item.title),
                                        })
                                      : undefined
                                  }
                                  data-voice-risk="confirm"
                                  disabled={
                                    mutations.reviewContribution.isPending
                                  }
                                  onClick={() =>
                                    void handleReviewContribution(
                                      item.id,
                                      "approve",
                                    )
                                  }
                                  size="compact"
                                  tone="primary"
                                >
                                  <Icon
                                    icon={CheckmarkCircle02Icon}
                                    size={13}
                                  />
                                  {t(m.approveContribAction)}
                                </Button>
                                <Button
                                  aria-label={
                                    compactAriaTarget(item.title)
                                      ? t(uxa.rejectContributionTarget, {
                                          title: compactAriaTarget(item.title),
                                        })
                                      : undefined
                                  }
                                  data-voice-risk="confirm"
                                  disabled={
                                    mutations.reviewContribution.isPending
                                  }
                                  onClick={() =>
                                    void handleReviewContribution(
                                      item.id,
                                      "reject",
                                    )
                                  }
                                  size="compact"
                                  tone="danger"
                                >
                                  {t(m.rejectContribAction)}
                                </Button>
                              </div>
                            ) : null}
                          </li>
                        ),
                      )}
                    </ul>
                  )}
                </section>
              </div>
            )
          ) : null}

          {activeTab === "anti-leak" ? (
            <div className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-2">
              <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
                <div className="min-w-0 space-y-1">
                  <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
                    <Icon
                      className="shrink-0"
                      icon={ShieldCheckIcon}
                      size={15}
                    />
                    <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                      {t(m.antiLeakHeading)}
                    </span>
                  </h3>
                  <p className="break-words [overflow-wrap:anywhere] text-xs text-muted-foreground">
                    {t(m.antiLeakHint)}
                  </p>
                </div>
                {!isAuditor ? (
                  <form
                    className="space-y-3"
                    onSubmit={(e) => void handleRunLeakCheck(e)}
                  >
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.roomIdLabel)}
                      </span>
                      <input
                        className={fieldControlClassName}
                        onChange={(e) => setRoomId(e.target.value)}
                        placeholder={t(m.roomIdPlaceholder)}
                        required
                        value={roomId}
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.candidateBodyLabel)}
                      </span>
                      <textarea
                        className={fieldControlClassName}
                        onChange={(e) => setCandidateBody(e.target.value)}
                        placeholder={t(m.candidateBodyPlaceholder)}
                        required
                        rows={3}
                        value={candidateBody}
                      />
                    </label>
                    <Button
                      disabled={mutations.checkPublicChannel.isPending}
                      size="compact"
                      tone="primary"
                      type="submit"
                    >
                      {t(m.runLeakCheckAction)}
                    </Button>
                  </form>
                ) : null}

                {leakCheckResult ? (
                  <div
                    className={`min-w-0 overflow-hidden space-y-2 rounded-xl border border-border bg-muted/30 p-3 text-xs ${CONTAINED_STATUS_PILL_CLASSES}`}
                    data-team-bot-leak-result={leakCheckResult.action}
                  >
                    <StatusPill
                      tone={
                        leakCheckResult.action === "allowed"
                          ? "success"
                          : leakCheckResult.action === "redacted"
                            ? "warning"
                            : leakCheckResult.action === "blocked"
                              ? "danger"
                              : "neutral"
                      }
                    >
                      <span className="min-w-0 max-w-full truncate">
                        {leakCheckResult.action === "allowed"
                          ? t(m.leakResultAllowed)
                          : leakCheckResult.action === "redacted"
                            ? t(m.leakResultRedacted)
                            : leakCheckResult.action === "blocked"
                              ? t(m.leakResultBlocked)
                              : t(m.statusUnknown)}
                      </span>
                    </StatusPill>
                    <p className="text-muted-foreground">
                      {t(m.protectedMembersMeta, {
                        count: leakCheckResult.protected_member_count,
                        matches: leakCheckResult.match_count,
                      })}
                    </p>
                    {leakCheckResult.guidance ? (
                      <p className="break-words [overflow-wrap:anywhere] text-foreground">
                        {leakCheckResult.guidance}
                      </p>
                    ) : null}
                    {leakCheckResult.sanitized_body &&
                    leakCheckResult.action === "redacted" ? (
                      <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-card p-2">
                        <p className="text-[11px] font-semibold text-muted-foreground">
                          {t(m.sanitizedPreviewLabel)}
                        </p>
                        <p className="break-words [overflow-wrap:anywhere] text-foreground">
                          {leakCheckResult.sanitized_body}
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </section>

              <section className="min-w-0 overflow-hidden space-y-3 rounded-2xl border border-border bg-card p-4">
                <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
                  <Icon className="shrink-0" icon={ShieldAlertIcon} size={15} />
                  <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                    {t(m.leakAuditHeading)}
                  </span>
                </h3>
                {!canManage && !isAuditor ? (
                  <p className="text-xs text-muted-foreground">
                    {t(m.leakAuditAdminOnly)}
                  </p>
                ) : leakAuditQuery.isError ? (
                  <div
                    className="space-y-3"
                    data-team-bot-leak-audit-error="true"
                  >
                    <FormFeedback tone="danger">
                      {errorMessage(leakAuditQuery.error) ||
                        t(uxm.teamBotLeakAuditLoadError)}
                    </FormFeedback>
                    <div>
                      <Button
                        loading={leakAuditQuery.isFetching}
                        onClick={() => void leakAuditQuery.refetch()}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        {t(m.retryAction)}
                      </Button>
                    </div>
                  </div>
                ) : leakAuditQuery.isPending ? (
                  <Skeleton className="h-28 w-full rounded-xl" />
                ) : (leakAuditQuery.data?.items ?? []).length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t(m.leakAuditEmpty)}
                  </p>
                ) : (
                  <ul className="min-w-0 space-y-2">
                    {(leakAuditQuery.data?.items ?? []).map((ev) => (
                      <li
                        className={`flex min-w-0 flex-wrap items-center justify-between gap-2 overflow-hidden rounded-lg border border-border/75 bg-muted/15 px-3 py-2 text-xs ${CONTAINED_STATUS_PILL_CLASSES}`}
                        key={ev.id}
                      >
                        <div className="min-w-0 flex-1">
                          <p className="break-words [overflow-wrap:anywhere] font-mono font-medium text-foreground">
                            {(() => {
                              const roomLabel =
                                ev.room_id || t(lm.publicRoomFallback);
                              const detectors = (
                                Array.isArray(ev.detector_kinds)
                                  ? ev.detector_kinds
                                  : []
                              ).filter(Boolean);
                              return detectors.length > 0
                                ? `${roomLabel} · ${detectors.join(", ")}`
                                : roomLabel;
                            })()}
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            {t(m.protectedMembersMeta, {
                              count: ev.protected_member_count,
                              matches: ev.match_count,
                            })}
                          </p>
                        </div>
                        {(() => {
                          const actionMeta = leakAuditActionMeta(ev.action);
                          return (
                            <StatusPill tone={actionMeta.tone}>
                              <span className="min-w-0 max-w-full truncate">
                                {t(actionMeta.message)}
                              </span>
                            </StatusPill>
                          );
                        })()}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Standalone lazy-loaded Settings page mounted at `/t/:tenantId/settings/team-bots`.
 */
export function TeamBotsSettingsPage() {
  const t = useT();
  const { tenantId = "" } = useParams();
  const { client } = useTeamHubRuntime();

  return (
    <main
      className="mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-5 pb-8"
      data-team-bots-page="true"
    >
      <header className="min-w-0 space-y-1">
        <h1 className="break-words [overflow-wrap:anywhere] text-xl font-semibold text-foreground">
          {t(m.pageTitle)}
        </h1>
        <p className="max-w-3xl break-words [overflow-wrap:anywhere] text-sm text-muted-foreground">
          {t(m.pageDescription)}
        </p>
      </header>
      <TeamBotsPanel client={client} tenantId={tenantId} />
    </main>
  );
}
