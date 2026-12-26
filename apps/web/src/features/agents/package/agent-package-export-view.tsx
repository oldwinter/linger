import "@/app/library-surface.css";
import {
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Download01Icon,
  Folder01Icon,
  LockPasswordIcon,
  Search01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { desktopPlatform } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { tenantRoutinesQueryOptions } from "@/features/routines/routines-queries";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  exportAgentBundle,
  exportAgentPackage,
  formatPackageBytes,
  MAX_AGENT_PACKAGE_DEMO_PROMPT_CHARS,
  MAX_AGENT_PACKAGE_DEMO_PROMPTS,
  MAX_AGENT_PACKAGE_PASSPHRASE_CHARS,
  MAX_AGENT_PACKAGE_TAGLINE_CHARS,
  MIN_AGENT_PACKAGE_PASSPHRASE_CHARS,
  revealExportedPackage,
  saveExportedPackage,
  triggerPackageDownload,
  type AgentPackageBlockedResponse,
  type AgentPackageBundleExportOptions,
  type AgentPackageExportOptions,
} from "./agent-package-api";
import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import { agentPackageMessages as m } from "./agent-package.messages";
import {
  PACKAGE_COMPACT_INPUT_CLASS,
  PACKAGE_DANGER_CALLOUT_CLASS,
  PACKAGE_FIELD_INPUT_CLASS,
} from "./agent-package-ui-styles";
import { collectClientPreferences } from "./client-preferences";

const RUNTIME_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
  dsh: "DeepSeek Harness",
};

function runtimeLabel(runtimeType?: string): string {
  if (!runtimeType) return "";
  return RUNTIME_LABELS[runtimeType] ?? runtimeType;
}

interface ExportSuccessState {
  blob: Blob;
  filename: string;
  sizeBytes: number;
  sha256?: string;
  encrypted: boolean;
  redactionsCount: number;
  savedPath?: string;
}

export function AgentPackageExportView({
  initialAgentId,
  lockedAgentId,
  onNavigateAway,
  tenantId,
  variant = "workspace",
}: {
  /** Pre-selects one Agent when opened via `?agentId=` in workspace view. */
  initialAgentId?: string;
  /** Locks export to a single Agent (used inside the contextual modal). */
  lockedAgentId?: string;
  onNavigateAway?: () => void;
  tenantId: string;
  variant?: "workspace" | "single-modal";
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const anotherMeQuery = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    retry: false,
  });
  const roomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId),
    enabled: variant === "workspace",
    retry: false,
  });
  const routinesQuery = useQuery({
    ...tenantRoutinesQueryOptions(client, tenantId),
    enabled: variant === "workspace",
    retry: false,
  });

  const actors = Array.isArray(identityQuery.data?.actors)
    ? identityQuery.data.actors.filter(
        (actor): actor is NonNullable<typeof actor> =>
          Boolean(actor && typeof actor === "object"),
      )
    : [];
  const currentActorId = actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const accountId = identityQuery.data?.account?.id;
  const anotherMeActorId = anotherMeQuery.data?.agent_actor_id;

  const exportableAgents = useMemo(() => {
    const items = Array.isArray(agentsQuery.data?.items)
      ? agentsQuery.data.items.filter(
          (agent): agent is NonNullable<typeof agent> =>
            Boolean(agent && typeof agent === "object" && agent.actor),
        )
      : [];
    const owned = items.filter((agent) => {
      if (!currentActorId) return true;
      if (agent.created_by?.id === currentActorId) return true;
      return (
        agent.agent_type === "anotherme" &&
        Boolean(anotherMeActorId) &&
        agent.actor.id === anotherMeActorId
      );
    });
    return [...owned].sort((left, right) => {
      if (left.agent_type === "anotherme" && right.agent_type !== "anotherme") {
        return -1;
      }
      if (right.agent_type === "anotherme" && left.agent_type !== "anotherme") {
        return 1;
      }
      return left.actor.display_name.localeCompare(right.actor.display_name);
    });
  }, [agentsQuery.data?.items, anotherMeActorId, currentActorId]);

  const routineCountByAgent = useMemo(() => {
    const counts = new Map<string, number>();
    const safeRooms = Array.isArray(roomsQuery.data?.items)
      ? roomsQuery.data.items.filter((room): room is NonNullable<typeof room> =>
          Boolean(room && typeof room === "object" && room.id),
        )
      : [];
    const roomsById = new Map(
      safeRooms.map((room) => [room.id, room] as const),
    );
    const routines = Array.isArray(routinesQuery.data?.items)
      ? routinesQuery.data.items.filter(
          (routine): routine is NonNullable<typeof routine> =>
            Boolean(routine && typeof routine === "object"),
        )
      : [];
    for (const routine of routines) {
      const targetActorId =
        routine.mention_actor_id ||
        roomsById.get(routine.room_id)?.direct_peer?.id;
      if (targetActorId) {
        counts.set(targetActorId, (counts.get(targetActorId) ?? 0) + 1);
      }
    }
    return counts;
  }, [roomsQuery.data?.items, routinesQuery.data?.items]);

  const [manualSelection, setManualSelection] = useState<string[] | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [agentFilterQuery, setAgentFilterQuery] = useState("");
  const [includeMemory, setIncludeMemory] = useState(true);
  const [includeSkills, setIncludeSkills] = useState(true);
  const [includeSchedules, setIncludeSchedules] = useState(true);
  const [includeLookAround, setIncludeLookAround] = useState(true);
  const [includeMcp, setIncludeMcp] = useState(true);

  const [includePersonalProfile, setIncludePersonalProfile] = useState(false);
  const [includeMyRules, setIncludeMyRules] = useState(false);
  const [includeAccountSettings, setIncludeAccountSettings] = useState(false);

  const [encryptedMode, setEncryptedMode] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [tagline, setTagline] = useState("");
  const [demoPrompts, setDemoPrompts] = useState<string[]>(["", "", ""]);

  const exportInFlightRef = useRef(false);
  const [busyMode, setBusyMode] = useState<"export" | "redact" | null>(null);
  const [blocked, setBlocked] = useState<AgentPackageBlockedResponse | null>(
    null,
  );
  const [success, setSuccess] = useState<ExportSuccessState | null>(null);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [revealError, setRevealError] = useState<string | null>(null);

  const exportableIds = useMemo(
    () => new Set(exportableAgents.map((agent) => agent.actor.id)),
    [exportableAgents],
  );

  const selectedAgentIds = useMemo(() => {
    if (lockedAgentId) {
      return exportableIds.has(lockedAgentId) ? [lockedAgentId] : [];
    }
    if (manualSelection !== null) {
      return manualSelection.filter((id) => exportableIds.has(id));
    }
    if (initialAgentId && exportableIds.has(initialAgentId)) {
      return [initialAgentId];
    }
    return exportableAgents.map((agent) => agent.actor.id);
  }, [
    exportableAgents,
    exportableIds,
    initialAgentId,
    lockedAgentId,
    manualSelection,
  ]);

  const selectedSet = useMemo(
    () => new Set(selectedAgentIds),
    [selectedAgentIds],
  );

  const lockedAgent: TeamHubTenantAgent | undefined = lockedAgentId
    ? exportableAgents.find((agent) => agent.actor.id === lockedAgentId)
    : undefined;

  const hasWorkspaceSelections =
    variant === "workspace" &&
    (includePersonalProfile || includeMyRules || includeAccountSettings);
  const willUseBundleEndpoint =
    variant === "workspace" &&
    (selectedAgentIds.length !== 1 || hasWorkspaceSelections);
  const canShowSharePreviewMeta =
    !encryptedMode && !willUseBundleEndpoint && selectedAgentIds.length === 1;

  const passphraseTooShort =
    encryptedMode &&
    passphrase.length > 0 &&
    passphrase.length < MIN_AGENT_PACKAGE_PASSPHRASE_CHARS;
  const passphraseMismatch =
    encryptedMode &&
    confirmPassphrase.length > 0 &&
    passphrase !== confirmPassphrase;
  const passphraseValid =
    !encryptedMode ||
    (passphrase.length >= MIN_AGENT_PACKAGE_PASSPHRASE_CHARS &&
      passphrase.length <= MAX_AGENT_PACKAGE_PASSPHRASE_CHARS &&
      passphrase === confirmPassphrase);

  const filteredExportableAgents = useMemo(() => {
    const query = agentFilterQuery.trim().toLowerCase();
    if (!query) return exportableAgents;
    return exportableAgents.filter((agent) => {
      const displayName = actorDisplayName(agent.actor, t).toLowerCase();
      const model = (agent.runtime?.model ?? "").toLowerCase();
      const harness = runtimeLabel(
        agent.runtime?.placement?.runtime_type,
      ).toLowerCase();
      return (
        displayName.includes(query) ||
        model.includes(query) ||
        harness.includes(query)
      );
    });
  }, [agentFilterQuery, exportableAgents, t]);

  const hasExportTarget = selectedAgentIds.length > 0 || hasWorkspaceSelections;

  function resetFeedback() {
    setBlocked(null);
    setSuccess(null);
    setCancelledNotice(false);
    setErrorMessage(null);
    setRevealError(null);
  }

  function toggleAgentSelection(actorId: string) {
    resetFeedback();
    const next = new Set(selectedAgentIds);
    if (next.has(actorId)) {
      next.delete(actorId);
    } else {
      next.add(actorId);
    }
    setManualSelection([...next]);
  }

  async function runExport(redactSecrets: boolean) {
    if (
      exportInFlightRef.current ||
      !hasExportTarget ||
      !passphraseValid ||
      busyMode !== null
    ) {
      return;
    }
    exportInFlightRef.current = true;
    setBusyMode(redactSecrets ? "redact" : "export");
    setErrorMessage(null);
    setRevealError(null);
    setCancelledNotice(false);
    setSuccess(null);
    if (!redactSecrets) {
      setBlocked(null);
    }

    try {
      let outcome;
      const effectivePassphrase = encryptedMode ? passphrase : undefined;

      if (!willUseBundleEndpoint && selectedAgentIds.length === 1) {
        const cleanedTagline = canShowSharePreviewMeta ? tagline.trim() : "";
        const cleanedPrompts = canShowSharePreviewMeta
          ? demoPrompts
              .map((item) => item.trim())
              .filter(Boolean)
              .slice(0, MAX_AGENT_PACKAGE_DEMO_PROMPTS)
          : [];
        const options: AgentPackageExportOptions = {
          include_memory: includeMemory,
          include_skills: includeSkills,
          include_schedules: includeSchedules,
          include_look_around: includeLookAround,
          include_mcp_servers: includeMcp,
          ...(cleanedTagline ? { tagline: cleanedTagline } : {}),
          ...(cleanedPrompts.length > 0
            ? { demo_prompts: cleanedPrompts }
            : {}),
          ...(redactSecrets ? { redact_secrets: true } : {}),
          ...(effectivePassphrase ? { passphrase: effectivePassphrase } : {}),
        };
        outcome = await exportAgentPackage(
          client,
          tenantId,
          selectedAgentIds[0]!,
          options,
        );
      } else {
        const includeAllAgents =
          selectedAgentIds.length === exportableAgents.length &&
          exportableAgents.length > 0;
        const clientPreferences = includeAccountSettings
          ? await collectClientPreferences({ accountId })
          : undefined;
        const bundleOptions: AgentPackageBundleExportOptions = {
          include_all_agents: includeAllAgents,
          ...(!includeAllAgents ? { agent_ids: selectedAgentIds } : {}),
          include_memory: includeMemory,
          include_skills: includeSkills,
          include_schedules: includeSchedules,
          include_look_around: includeLookAround,
          include_mcp_servers: includeMcp,
          include_personal_profile: includePersonalProfile,
          include_my_rules: includeMyRules,
          include_account_settings: includeAccountSettings,
          ...(clientPreferences
            ? { client_preferences: clientPreferences }
            : {}),
          ...(redactSecrets ? { redact_secrets: true } : {}),
          ...(effectivePassphrase ? { passphrase: effectivePassphrase } : {}),
        };
        outcome = await exportAgentBundle(client, tenantId, bundleOptions);
      }

      if (outcome.blocked) {
        setBlocked(outcome.response);
        return;
      }

      setBlocked(null);
      const saved = await saveExportedPackage(outcome.blob, outcome.filename);
      if (!saved.saved) {
        if (saved.cancelled) {
          setCancelledNotice(true);
        } else {
          setErrorMessage(saved.message || t(m.genericError));
        }
        return;
      }

      setSuccess({
        blob: outcome.blob,
        filename: saved.filename,
        sizeBytes: saved.sizeBytes,
        sha256: outcome.sha256,
        encrypted: outcome.encrypted,
        redactionsCount: outcome.redactionsCount,
        savedPath: saved.method === "desktop" ? saved.path : undefined,
      });
    } catch (error) {
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t(m.genericError),
      );
    } finally {
      exportInFlightRef.current = false;
      setBusyMode(null);
    }
  }

  async function handleRevealSavedFile() {
    if (!success?.savedPath) return;
    setRevealError(null);
    const result = await revealExportedPackage(success.savedPath);
    if (!result.ok) {
      setRevealError(result.message || t(m.revealFailed));
    }
  }

  const platform = desktopPlatform();
  const revealLabel =
    platform === "darwin"
      ? t(m.showInFinder)
      : platform === "win32"
        ? t(m.showInExplorer)
        : t(m.showInFolder);

  const primaryActionLabel =
    busyMode === "export"
      ? t(m.exportingAction)
      : encryptedMode
        ? t(m.exportEncryptedAction)
        : willUseBundleEndpoint
          ? t(m.exportBundleAction)
          : t(m.exportSingleAction);

  if (agentsQuery.isPending) {
    return (
      <div
        className="rounded-2xl bg-card p-6 text-center text-xs text-muted-foreground shadow-outline"
        role="status"
      >
        {t(m.loadingAgents)}
      </div>
    );
  }

  if (agentsQuery.isError) {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-4 text-xs text-(--app-status-danger-text)"
        role="alert"
      >
        <span>{t(m.loadAgentsError)}</span>
        <Button
          onClick={() => void agentsQuery.refetch()}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.retry)}
        </Button>
      </div>
    );
  }

  if (variant === "single-modal" && !lockedAgent) {
    return (
      <p className="rounded-xl border border-border bg-muted/30 p-4 text-center text-xs text-muted-foreground">
        {t(m.noExportableAgents)}
      </p>
    );
  }

  const agentDataItems = [
    {
      checked: includeMemory,
      id: "include-memory",
      label: t(m.includeMemory),
      onChange: setIncludeMemory,
    },
    {
      checked: includeSkills,
      id: "include-skills",
      label: t(m.includeSkills),
      onChange: setIncludeSkills,
    },
    {
      checked: includeSchedules,
      id: "include-schedules",
      label: t(m.includeSchedules),
      onChange: setIncludeSchedules,
    },
    {
      checked: includeLookAround,
      id: "include-look-around",
      label: t(m.includeLookAround),
      onChange: setIncludeLookAround,
    },
    {
      checked: includeMcp,
      id: "include-mcp",
      label: t(m.includeMcp),
      onChange: setIncludeMcp,
    },
  ] as const;

  return (
    <div
      className={cn(
        "min-w-0",
        variant === "workspace" ? "flex flex-col gap-6" : "space-y-4",
      )}
      data-testid="agent-package-export-view"
    >
      {/* 1. Agent Selector (workspace) or Locked Agent Summary (modal) */}
      {variant === "workspace" ? (
        <SettingsSection
          actions={
            exportableAgents.length > 0 ? (
              <div className="flex items-center gap-2">
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t(m.selectedCountSummary, {
                    selected: selectedAgentIds.length,
                    total: exportableAgents.length,
                  })}
                </span>
                <Button
                  disabled={selectedAgentIds.length === exportableAgents.length}
                  onClick={() => {
                    resetFeedback();
                    setManualSelection(
                      exportableAgents.map((agent) => agent.actor.id),
                    );
                  }}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(m.selectAllAction)}
                </Button>
                <Button
                  disabled={selectedAgentIds.length === 0}
                  onClick={() => {
                    resetFeedback();
                    setManualSelection([]);
                  }}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(m.clearSelectionAction)}
                </Button>
              </div>
            ) : undefined
          }
          description={t(m.selectAgentsDescription)}
          title={t(m.selectAgentsHeading)}
        >
          {exportableAgents.length === 0 ? (
            <SettingsCard divided={false}>
              <p className="px-4 py-6 text-center text-xs text-muted-foreground">
                {t(m.noExportableAgents)}
              </p>
            </SettingsCard>
          ) : (
            <SettingsCard divided={false}>
              {exportableAgents.length > 6 ? (
                <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
                  <div className="relative flex min-w-0 flex-1 items-center">
                    <Icon
                      className="pointer-events-none absolute left-2.5 text-muted-foreground"
                      icon={Search01Icon}
                      size={14}
                    />
                    <input
                      aria-label={t(m.filterAgentsPlaceholder)}
                      className="h-8 w-full rounded-lg border border-border bg-background px-8 text-xs text-foreground placeholder:text-app-placeholder focus:border-ring focus:outline-none [&::-webkit-search-cancel-button]:appearance-none"
                      data-testid="export-agent-search"
                      onChange={(event) =>
                        setAgentFilterQuery(event.target.value)
                      }
                      placeholder={t(m.filterAgentsPlaceholder)}
                      ref={searchRef}
                      type="search"
                      value={agentFilterQuery}
                    />
                    {agentFilterQuery ? (
                      <button
                        aria-label={t(m.clearAgentFilterAction)}
                        className="absolute right-0.5 inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => {
                          setAgentFilterQuery("");
                          searchRef.current?.focus();
                        }}
                        type="button"
                      >
                        <Icon icon={Cancel01Icon} size={14} />
                      </button>
                    ) : null}
                  </div>
                  {agentFilterQuery.trim().length > 0 ? (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {t(m.filteredAgentsSummary, {
                        total: exportableAgents.length,
                        visible: filteredExportableAgents.length,
                      })}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div
                className="max-h-[320px] divide-y divide-border overflow-y-auto sm:max-h-[360px]"
                data-testid="export-agent-list-scroll"
              >
                {filteredExportableAgents.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
                    <p className="text-xs text-muted-foreground">
                      {t(m.noMatchingExportAgents)}
                    </p>
                    <Button
                      onClick={() => setAgentFilterQuery("")}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      {t(m.clearAgentFilterAction)}
                    </Button>
                  </div>
                ) : (
                  filteredExportableAgents.map((agent) => {
                    const checked = selectedSet.has(agent.actor.id);
                    const displayName = actorDisplayName(agent.actor, t);
                    const harness = runtimeLabel(
                      agent.runtime?.placement?.runtime_type,
                    );
                    const model = agent.runtime?.model ?? "";
                    const skillsCount = Array.isArray(agent.skill_bindings)
                      ? agent.skill_bindings.length
                      : 0;
                    const routinesCount =
                      routineCountByAgent.get(agent.actor.id) ?? 0;

                    return (
                      <label
                        className={cn(
                          "flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors duration-150",
                          checked ? "bg-primary/[0.035]" : "hover:bg-muted/35",
                        )}
                        data-testid={`export-agent-row-${agent.actor.id}`}
                        key={agent.actor.id}
                      >
                        <input
                          checked={checked}
                          className="size-4 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onChange={() => toggleAgentSelection(agent.actor.id)}
                          type="checkbox"
                        />
                        <span aria-hidden="true" className="shrink-0">
                          <ActorAvatar
                            actorId={agent.actor.id}
                            avatarKey={agent.avatar_key}
                            kind="agent"
                            name={displayName}
                            showTitle={false}
                            size="sm"
                          />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-foreground">
                              {displayName}
                            </span>
                            {agent.agent_type === "anotherme" ? (
                              <span className="inline-flex shrink-0 items-center rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                {t(m.anotherMeBadge)}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            {harness || model ? (
                              <span className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85">
                                {[harness, model].filter(Boolean).join(" · ")}
                              </span>
                            ) : null}
                            {skillsCount > 0 ? (
                              <span className="rounded-md bg-muted/60 px-1.5 py-0.5 tabular-nums">
                                {t(m.skillsCountBadge, { count: skillsCount })}
                              </span>
                            ) : null}
                            {routinesCount > 0 ? (
                              <span className="rounded-md bg-muted/60 px-1.5 py-0.5 tabular-nums">
                                {t(m.routinesCountBadge, {
                                  count: routinesCount,
                                })}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </label>
                    );
                  })
                )}
              </div>
            </SettingsCard>
          )}
        </SettingsSection>
      ) : lockedAgent ? (
        <div className="flex items-center gap-3 rounded-xl border border-border bg-muted/25 px-3.5 py-2.5">
          <ActorAvatar
            actorId={lockedAgent.actor.id}
            avatarKey={lockedAgent.avatar_key}
            kind="agent"
            name={actorDisplayName(lockedAgent.actor, t)}
            showTitle={false}
            size="sm"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-semibold text-foreground">
                {actorDisplayName(lockedAgent.actor, t)}
              </span>
              {lockedAgent.agent_type === "anotherme" ? (
                <span className="inline-flex shrink-0 items-center rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  {t(m.anotherMeBadge)}
                </span>
              ) : null}
            </div>
            {lockedAgent.runtime?.placement?.runtime_type ||
            lockedAgent.runtime?.model ? (
              <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                {[
                  runtimeLabel(lockedAgent.runtime.placement?.runtime_type),
                  lockedAgent.runtime.model,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 2. Agent Data Checkboxes */}
      {variant === "workspace" ? (
        <SettingsSection
          description={t(m.agentDataAlwaysNote)}
          title={t(m.agentDataHeading)}
        >
          <SettingsCard divided={false}>
            <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-2">
              {agentDataItems.map((item) => (
                <label
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5 text-xs text-foreground transition-colors hover:border-border-hover hover:bg-muted/30"
                  key={item.id}
                >
                  <input
                    checked={item.checked}
                    className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={item.id}
                    onChange={(event) => {
                      resetFeedback();
                      item.onChange(event.target.checked);
                    }}
                    type="checkbox"
                  />
                  <span className="leading-snug">{item.label}</span>
                </label>
              ))}
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-1">
            <p className="text-xs font-medium text-foreground">
              {t(m.agentDataHeading)}
            </p>
            <p className="text-[11px] text-muted-foreground">
              {t(m.agentDataAlwaysNote)}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-2 rounded-xl border border-border bg-muted/20 p-3 text-xs sm:grid-cols-2">
            {agentDataItems.map((item) => (
              <label
                className="flex cursor-pointer items-start gap-2 text-foreground"
                key={item.id}
              >
                <input
                  checked={item.checked}
                  className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={item.id}
                  onChange={(event) => {
                    resetFeedback();
                    item.onChange(event.target.checked);
                  }}
                  type="checkbox"
                />
                <span>{item.label}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      {/* 3. Full-Machine Personal & Workspace Configuration (workspace only) */}
      {variant === "workspace" ? (
        <SettingsSection
          description={t(m.workspaceConfigDescription)}
          title={t(m.workspaceConfigHeading)}
        >
          <SettingsCard>
            <SettingRow
              description={t(m.includePersonalProfileHint)}
              label={t(m.includePersonalProfile)}
            >
              <input
                aria-label={t(m.includePersonalProfile)}
                checked={includePersonalProfile}
                className="agent-connector-switch"
                data-testid="export-include-personal-profile"
                onChange={(event) => {
                  resetFeedback();
                  setIncludePersonalProfile(event.target.checked);
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>
            <SettingRow
              description={t(m.includeMyRulesHint)}
              label={t(m.includeMyRules)}
            >
              <input
                aria-label={t(m.includeMyRules)}
                checked={includeMyRules}
                className="agent-connector-switch"
                data-testid="export-include-my-rules"
                onChange={(event) => {
                  resetFeedback();
                  setIncludeMyRules(event.target.checked);
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>
            <SettingRow
              description={t(m.includeAccountSettingsHint)}
              label={t(m.includeAccountSettings)}
            >
              <input
                aria-label={t(m.includeAccountSettings)}
                checked={includeAccountSettings}
                className="agent-connector-switch"
                data-testid="export-include-account-settings"
                onChange={(event) => {
                  resetFeedback();
                  setIncludeAccountSettings(event.target.checked);
                }}
                role="switch"
                type="checkbox"
              />
            </SettingRow>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {/* 4. Security & Packaging */}
      <div className="space-y-3">
        {variant === "workspace" ? (
          <div className="px-1">
            <h2 className="text-xs font-medium text-muted-foreground">
              {t(m.securityHeading)}
            </h2>
          </div>
        ) : (
          <p className="text-xs font-medium text-foreground">
            {t(m.securityHeading)}
          </p>
        )}

        <div
          className={cn(
            "space-y-3",
            variant === "workspace"
              ? "rounded-2xl bg-card p-4 shadow-outline"
              : "rounded-xl border border-border bg-muted/20 p-3",
          )}
        >
          <div
            aria-label={t(m.packagingModeLabel)}
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
            role="radiogroup"
          >
            <button
              aria-checked={!encryptedMode}
              className={cn(
                "flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                !encryptedMode
                  ? "border-primary/45 bg-primary/[0.045]"
                  : "border-border bg-background/60 hover:border-border-hover hover:bg-muted/35",
              )}
              data-testid="export-mode-shareable"
              data-voice-risk="never"
              onClick={() => {
                resetFeedback();
                setEncryptedMode(false);
              }}
              role="radio"
              type="button"
            >
              <Icon
                className={cn(
                  "mt-0.5 shrink-0",
                  !encryptedMode ? "text-primary" : "text-muted-foreground",
                )}
                icon={Shield01Icon}
                size={15}
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-foreground">
                  {t(m.modeShareableTitle)}
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  {t(m.modeShareableDescription)}
                </p>
              </div>
            </button>

            <button
              aria-checked={encryptedMode}
              className={cn(
                "flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                encryptedMode
                  ? "border-primary/45 bg-primary/[0.045]"
                  : "border-border bg-background/60 hover:border-border-hover hover:bg-muted/35",
              )}
              data-testid="export-mode-encrypted"
              data-voice-risk="never"
              onClick={() => {
                resetFeedback();
                setEncryptedMode(true);
              }}
              role="radio"
              type="button"
            >
              <Icon
                className={cn(
                  "mt-0.5 shrink-0",
                  encryptedMode ? "text-primary" : "text-muted-foreground",
                )}
                icon={LockPasswordIcon}
                size={15}
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-foreground">
                  {t(m.modeEncryptedTitle)}
                </p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  {t(m.modeEncryptedDescription)}
                </p>
              </div>
            </button>
          </div>

          {encryptedMode ? (
            <div className="grid grid-cols-1 gap-2.5 border-t border-border/60 pt-3 sm:grid-cols-2">
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.passphraseLabel)}
                </span>
                <input
                  autoComplete="new-password"
                  className={PACKAGE_FIELD_INPUT_CLASS}
                  data-testid="export-passphrase-input"
                  maxLength={MAX_AGENT_PACKAGE_PASSPHRASE_CHARS}
                  onChange={(event) => {
                    resetFeedback();
                    setPassphrase(event.target.value);
                  }}
                  placeholder={t(m.passphrasePlaceholder)}
                  type="password"
                  value={passphrase}
                />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-foreground">
                  {t(m.passphraseConfirmLabel)}
                </span>
                <input
                  autoComplete="new-password"
                  className={PACKAGE_FIELD_INPUT_CLASS}
                  data-testid="export-passphrase-confirm-input"
                  maxLength={MAX_AGENT_PACKAGE_PASSPHRASE_CHARS}
                  onChange={(event) => {
                    resetFeedback();
                    setConfirmPassphrase(event.target.value);
                  }}
                  placeholder={t(m.passphraseConfirmPlaceholder)}
                  type="password"
                  value={confirmPassphrase}
                />
              </label>
              {passphraseTooShort ? (
                <p
                  className="col-span-full text-[11px] text-(--app-status-warning-text)"
                  role="alert"
                >
                  {t(m.passphraseTooShort)}
                </p>
              ) : passphraseMismatch ? (
                <p
                  className="col-span-full text-[11px] text-(--app-status-danger-text)"
                  role="alert"
                >
                  {t(m.passphraseMismatch)}
                </p>
              ) : null}
            </div>
          ) : null}

          {canShowSharePreviewMeta ? (
            <details className="rounded-xl border border-border/70 bg-background/60 p-3 text-xs">
              <summary className="cursor-pointer select-none font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {t(m.sharePreviewToggle)}
              </summary>
              <div className="mt-2.5 space-y-2.5">
                <label className="block space-y-1">
                  <span className="font-medium text-foreground">
                    {t(m.taglineLabel)}
                  </span>
                  <input
                    className={PACKAGE_COMPACT_INPUT_CLASS}
                    maxLength={MAX_AGENT_PACKAGE_TAGLINE_CHARS}
                    onChange={(event) => setTagline(event.target.value)}
                    placeholder={t(m.taglinePlaceholder)}
                    type="text"
                    value={tagline}
                  />
                </label>
                <div className="space-y-1.5">
                  <span className="block font-medium text-foreground">
                    {t(m.demoPromptsLabel)}
                  </span>
                  {demoPrompts.map((value, idx) => (
                    <input
                      aria-label={t(m.demoPromptPlaceholder, {
                        index: idx + 1,
                      })}
                      className={PACKAGE_COMPACT_INPUT_CLASS}
                      key={idx}
                      maxLength={MAX_AGENT_PACKAGE_DEMO_PROMPT_CHARS}
                      onChange={(event) => {
                        const next = [...demoPrompts];
                        next[idx] = event.target.value;
                        setDemoPrompts(next);
                      }}
                      placeholder={t(m.demoPromptPlaceholder, {
                        index: idx + 1,
                      })}
                      type="text"
                      value={value}
                    />
                  ))}
                </div>
              </div>
            </details>
          ) : null}
        </div>
      </div>

      {/* 5. 422 Secret Scanner Blocked Alert with Auto-redact CTA */}
      {blocked ? (
        <AgentPackageBlockedAlert
          mode="export"
          onRedactAndExport={() => void runExport(true)}
          redacting={busyMode === "redact"}
          response={blocked}
        />
      ) : null}

      {/* 6. Export Success Card */}
      {success ? (
        <div
          className="space-y-2.5 rounded-2xl border border-(--app-status-success-border) bg-(--app-status-success-surface) p-4 text-xs"
          data-testid="agent-package-export-success"
          role="status"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Icon
                className="mt-0.5 shrink-0 text-(--app-status-success-text)"
                icon={CheckmarkCircle02Icon}
                size={15}
              />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-(--app-status-success-text)">
                  {t(m.exportSuccessTitle)}
                </p>
                <p className="mt-0.5 break-all font-mono text-[11px] text-foreground">
                  {success.filename} ·{" "}
                  <span className="tabular-nums">
                    {formatPackageBytes(success.sizeBytes)}
                  </span>
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="rounded-md border border-(--app-status-success-border) bg-background/80 px-2 py-0.5 text-[10px] font-medium text-(--app-status-success-text)">
                {t(
                  success.encrypted
                    ? m.exportSuccessEncryptedBadge
                    : m.exportSuccessShareableBadge,
                )}
              </span>
              {success.redactionsCount > 0 ? (
                <span
                  className="rounded-md border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2 py-0.5 text-[10px] font-medium tabular-nums text-(--app-status-warning-text)"
                  data-testid="agent-package-redactions-badge"
                >
                  {t(m.exportSuccessRedactedBadge, {
                    count: success.redactionsCount,
                  })}
                </span>
              ) : null}
              {success.sha256 ? (
                <span className="rounded-md border border-border bg-background/80 px-2 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                  {t(m.exportSuccessChecksum, {
                    prefix: success.sha256.slice(0, 12),
                  })}
                </span>
              ) : null}
            </div>
          </div>

          {success.savedPath ? (
            <p className="break-all font-mono text-[11px] text-muted-foreground">
              {t(m.exportSuccessSavedPath, { path: success.savedPath })}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {success.savedPath ? (
              <Button
                data-testid="agent-package-reveal-button"
                onClick={() => void handleRevealSavedFile()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={Folder01Icon} size={13} />
                {revealLabel}
              </Button>
            ) : (
              <Button
                onClick={() =>
                  triggerPackageDownload(success.blob, success.filename)
                }
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon icon={Download01Icon} size={13} />
                {t(m.downloadAgain)}
              </Button>
            )}
            {revealError ? (
              <span
                className="text-[11px] text-(--app-status-danger-text)"
                role="alert"
              >
                {revealError}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {cancelledNotice ? (
        <p className="text-xs text-muted-foreground" role="status">
          {t(m.exportCancelled)}
        </p>
      ) : null}

      {errorMessage ? (
        <p className={PACKAGE_DANGER_CALLOUT_CLASS} role="alert">
          {errorMessage}
        </p>
      ) : null}

      {/* 7. Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        {variant === "single-modal" ? (
          <Link
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNavigateAway}
            to={`/t/${encodeURIComponent(tenantId)}/settings/data?tab=export`}
          >
            <span>{t(m.batchMigrationLink)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        ) : (
          <span />
        )}

        <Button
          data-testid="agent-package-export-submit"
          data-voice-risk="never"
          disabled={!hasExportTarget || !passphraseValid || busyMode !== null}
          loading={busyMode === "export"}
          onClick={() => void runExport(false)}
          size="compact"
          tone="primary"
          type="button"
        >
          <Icon icon={Download01Icon} size={13} />
          {primaryActionLabel}
        </Button>
      </div>
    </div>
  );
}
