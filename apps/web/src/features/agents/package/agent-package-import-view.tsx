import {
  Alert02Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  CheckListIcon,
  CheckmarkCircle02Icon,
  LaptopIcon,
  LockPasswordIcon,
  RefreshIcon,
  SparklesIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { privacyRouterTenantQueryKey } from "@/features/privacy-router/queries";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
  tenantRoutinesQueryKey,
} from "@/features/rooms/room-queries";
import { accountProfileQueryKey } from "@/features/settings/account-profile-queries";
import { myRulesQueryKey } from "@/features/settings/my-rules-queries";
import {
  personalProfileGenerationsQueryKey,
  personalProfileQueryKey,
} from "@/features/settings/personal-profile-queries";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { systemModelRoutesQueryKey } from "@/features/settings/system-model-routes-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-query-keys";
import { useT } from "@/i18n/use-translation";
import type { Message } from "@/i18n/messages";
import { cn } from "@/lib/cn";

import {
  formatPackageBytes,
  importAgentPackage,
  MAX_AGENT_PACKAGE_DEMO_PROMPTS,
  MAX_AGENT_PACKAGE_PASSPHRASE_CHARS,
  type AgentPackageAgentOverride,
  type AgentPackageBlockedResponse,
  type AgentPackageChecklistItem,
  type AgentPackageChecklistSeverity,
  type AgentPackageConflictPolicy,
  type AgentPackageImportAgentItem,
  type AgentPackageImportedAgent,
  type AgentPackageImportResponse,
  type AgentPackageRuntimeResolutionMatchKind,
  type AgentPackageTargetComputer,
  type AgentPackageWorkspaceMergePolicy,
  type AgentPackageWorkspacePreview,
} from "./agent-package-api";
import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import { AgentPackageTrialModal } from "./agent-package-trial-modal";
import { agentPackageMessages as m } from "./agent-package.messages";
import {
  applyImportedClientPreferences,
  type RestoredClientPreferenceKey,
} from "./client-preferences";

const RUNTIME_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
};

const EFFORT_OPTIONS = ["low", "medium", "high"] as const;
const GLOBAL_INHERIT_VALUE = "__inherit__";
const DEFAULT_EFFORT_VALUE = "__default__";

interface TargetRuntimeDraft {
  computerId?: string;
  workspaceGrantId?: string;
  runtimeType?: string;
  model?: string;
  reasoningEffort?: string;
}

interface PerAgentDraft {
  include: boolean;
  name: string;
  conflictPolicy: AgentPackageConflictPolicy;
  useCustomRuntime: boolean;
  runtime: TargetRuntimeDraft;
}

function runtimeDisplayLabel(runtimeType?: string): string {
  if (!runtimeType) return "";
  return RUNTIME_LABELS[runtimeType] ?? runtimeType;
}

function formatRuntimeSummary(parts: {
  computerName?: string;
  runtimeType?: string;
  model?: string;
  effort?: string;
}): string {
  return [
    parts.computerName,
    runtimeDisplayLabel(parts.runtimeType),
    parts.model,
    parts.effort,
  ]
    .filter(Boolean)
    .join(" · ");
}

function normalizePreviewAgents(
  response: AgentPackageImportResponse,
): AgentPackageImportAgentItem[] {
  if (Array.isArray(response.agents) && response.agents.length > 0) {
    return response.agents;
  }
  return [
    {
      slug:
        response.manifest.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-") ||
        "agent",
      agent_type: response.manifest.agent_type ?? "general",
      conflict_detected: false,
      effective_conflict_policy:
        response.manifest.agent_type === "anotherme"
          ? "merge_into_another_me"
          : "rename",
      runtime_resolution: {
        status: "needs_setup",
        match_kind: "needs_setup",
        suggested: response.manifest.suggested_runtime,
      },
      manifest: response.manifest,
      plan: response.plan,
      imported_agent: response.imported_agent,
    },
  ];
}

function hasWorkspacePreviewContent(
  preview: AgentPackageWorkspacePreview | undefined,
): boolean {
  if (!preview) return false;
  return Boolean(
    preview.has_personal_profile ||
    preview.has_user_memory ||
    preview.has_my_rules ||
    preview.my_rules_count > 0 ||
    preview.has_account_profile ||
    preview.has_voice_settings ||
    preview.system_model_routes_count > 0 ||
    preview.has_privacy_router ||
    preview.has_client_preferences ||
    preview.shared_mcps_count > 0,
  );
}

function resolveDraftForComputer(
  computers: readonly AgentPackageTargetComputer[],
  draft: TargetRuntimeDraft,
): TargetRuntimeDraft {
  const computer =
    computers.find((c) => c.computer_id === draft.computerId) ?? computers[0];
  if (!computer) return {};
  const grants = Array.isArray(computer.workspace_grants)
    ? computer.workspace_grants
    : [];
  const runtimes = Array.isArray(computer.runtimes) ? computer.runtimes : [];
  const grant =
    grants.find((g) => g.grant_id === draft.workspaceGrantId) ?? grants[0];
  const runtime =
    runtimes.find((r) => r.type === draft.runtimeType) ??
    runtimes.find((r) => r.status === "ready" && r.models.length > 0) ??
    runtimes[0];
  const models = Array.isArray(runtime?.models) ? runtime.models : [];
  const model =
    models.find((item) => item === draft.model) ??
    runtime?.default_model ??
    models[0];
  return {
    computerId: computer.computer_id,
    workspaceGrantId: grant?.grant_id,
    runtimeType: runtime?.type,
    model,
    reasoningEffort: draft.reasoningEffort,
  };
}

function hasReadyComputerRuntime(
  computers: readonly AgentPackageTargetComputer[],
): boolean {
  return computers.some(
    (computer) =>
      Array.isArray(computer.workspace_grants) &&
      computer.workspace_grants.length > 0 &&
      Array.isArray(computer.runtimes) &&
      computer.runtimes.some(
        (runtime) => Array.isArray(runtime.models) && runtime.models.length > 0,
      ),
  );
}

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
  const agentRoomId = item.agent_actor_id
    ? directRoomByActorId.get(item.agent_actor_id)
    : undefined;

  switch (item.category) {
    case "oauth_connector":
    case "webhook_recreate":
      return { to: `${base}/apps`, labelKey: "connectors" };
    case "routine_enable":
    case "group_routine":
      return { to: `${base}/routines`, labelKey: "routines" };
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
  }
}

export function AgentPackageImportView({ tenantId }: { tenantId: string }) {
  const t = useT();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identityQuery.data?.account?.id;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const requestEpochRef = useRef(0);

  const [file, setFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [passphrasePrompt, setPassphrasePrompt] = useState<
    null | "required" | "invalid"
  >(null);

  const [busyMode, setBusyMode] = useState<"preview" | "import" | null>(null);
  const [preview, setPreview] = useState<AgentPackageImportResponse | null>(
    null,
  );
  const [completed, setCompleted] = useState<AgentPackageImportResponse | null>(
    null,
  );
  const [appliedPrefs, setAppliedPrefs] = useState<
    RestoredClientPreferenceKey[]
  >([]);
  const [blocked, setBlocked] = useState<AgentPackageBlockedResponse | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Import configuration state
  const [importMemory, setImportMemory] = useState(true);
  const [importSkills, setImportSkills] = useState(true);
  const [importSchedules, setImportSchedules] = useState(true);
  const [importLookAround, setImportLookAround] = useState(true);
  const [importMcp, setImportMcp] = useState(true);

  const [importPersonalProfile, setImportPersonalProfile] = useState(true);
  const [importMyRules, setImportMyRules] = useState(true);
  const [importAccountSettings, setImportAccountSettings] = useState(true);
  const [workspaceMergePolicy, setWorkspaceMergePolicy] =
    useState<AgentPackageWorkspaceMergePolicy>("merge");

  const [globalRuntimeOverride, setGlobalRuntimeOverride] =
    useState<TargetRuntimeDraft>({});
  const [useGlobalRuntimeOverride, setUseGlobalRuntimeOverride] =
    useState(false);
  const [agentDrafts, setAgentDrafts] = useState<Record<string, PerAgentDraft>>(
    {},
  );

  // Sandbox 3-turn trial modal state (single plaintext packages only)
  const [trialOpen, setTrialOpen] = useState(false);
  const [trialInitialPrompt, setTrialInitialPrompt] = useState<string | null>(
    null,
  );

  const availableComputers = useMemo(
    () =>
      Array.isArray(preview?.available_computers)
        ? preview.available_computers
        : [],
    [preview?.available_computers],
  );

  const previewAgents = useMemo(
    () => (preview ? normalizePreviewAgents(preview) : []),
    [preview],
  );

  const isMultiAgentBundle =
    preview?.package_kind === "linger-agent-bundle" || previewAgents.length > 1;
  const hasWorkspaceModule = hasWorkspacePreviewContent(
    preview?.workspace_preview,
  );

  function seedDraftsFromPreview(response: AgentPackageImportResponse) {
    const agents = normalizePreviewAgents(response);
    const computers = Array.isArray(response.available_computers)
      ? response.available_computers
      : [];
    const nextDrafts: Record<string, PerAgentDraft> = {};
    for (const item of agents) {
      nextDrafts[item.slug] = {
        include: true,
        name: "",
        conflictPolicy: item.effective_conflict_policy,
        useCustomRuntime: false,
        runtime: resolveDraftForComputer(computers, {
          computerId: item.runtime_resolution.computer_id,
          workspaceGrantId: item.runtime_resolution.workspace_grant_id,
          runtimeType: item.runtime_resolution.runtime_type,
          model: item.runtime_resolution.model,
          reasoningEffort: item.runtime_resolution.reasoning_effort,
        }),
      };
    }
    setAgentDrafts(nextDrafts);
    const firstResolved = agents.find(
      (item) => item.runtime_resolution.status === "resolved",
    )?.runtime_resolution;
    setGlobalRuntimeOverride(
      resolveDraftForComputer(computers, {
        computerId: firstResolved?.computer_id,
        workspaceGrantId: firstResolved?.workspace_grant_id,
        runtimeType: firstResolved?.runtime_type,
        model: firstResolved?.model,
        reasoningEffort: firstResolved?.reasoning_effort,
      }),
    );
    setUseGlobalRuntimeOverride(false);
  }

  async function runDryRun(
    targetFile: File,
    effectivePassphrase?: string,
    preserveDrafts = false,
  ) {
    const epoch = requestEpochRef.current + 1;
    requestEpochRef.current = epoch;
    setBusyMode("preview");
    setBlocked(null);
    setErrorMessage(null);
    setCompleted(null);
    setAppliedPrefs([]);

    try {
      const outcome = await importAgentPackage(client, tenantId, {
        file: targetFile,
        dryRun: true,
        passphrase: effectivePassphrase || undefined,
      });
      if (requestEpochRef.current !== epoch) return;

      if (outcome.blocked) {
        setPreview(null);
        setPassphrasePrompt(null);
        setBlocked(outcome.response);
        return;
      }
      if (outcome.passphraseError) {
        setPreview(null);
        setPassphrasePrompt(outcome.passphraseError);
        return;
      }

      setPassphrasePrompt(null);
      setPreview(outcome.response);
      if (!preserveDrafts) {
        seedDraftsFromPreview(outcome.response);
      }
    } catch (error) {
      if (requestEpochRef.current !== epoch) return;
      setPreview(null);
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t(m.genericError),
      );
    } finally {
      if (requestEpochRef.current === epoch) {
        setBusyMode(null);
      }
    }
  }

  function handleSelectFile(picked: File | null) {
    setFile(picked);
    setPassphrase("");
    setPassphrasePrompt(null);
    setPreview(null);
    setCompleted(null);
    setAppliedPrefs([]);
    setBlocked(null);
    setErrorMessage(null);
    setTrialOpen(false);
    setTrialInitialPrompt(null);
    setAgentDrafts({});
    setUseGlobalRuntimeOverride(false);
    if (picked) {
      void runDryRun(picked);
    }
  }

  function updateAgentDraft(
    slug: string,
    updater: (current: PerAgentDraft) => PerAgentDraft,
  ) {
    setAgentDrafts((prev) => {
      const existing = prev[slug];
      if (!existing) return prev;
      return { ...prev, [slug]: updater(existing) };
    });
  }

  const includedAgents = previewAgents.filter(
    (item) => agentDrafts[item.slug]?.include ?? true,
  );

  const hasAnyNeedsSetupAgent = includedAgents.some((item) => {
    const draft = agentDrafts[item.slug];
    if (draft?.conflictPolicy === "skip") return false;
    if (draft?.useCustomRuntime) {
      return !(
        draft.runtime.computerId &&
        draft.runtime.workspaceGrantId &&
        draft.runtime.runtimeType &&
        draft.runtime.model
      );
    }
    if (useGlobalRuntimeOverride) {
      return !(
        globalRuntimeOverride.computerId &&
        globalRuntimeOverride.workspaceGrantId &&
        globalRuntimeOverride.runtimeType &&
        globalRuntimeOverride.model
      );
    }
    return item.runtime_resolution.status !== "resolved";
  });

  const anyWorkspaceSelected =
    hasWorkspaceModule &&
    Boolean(
      ((preview?.workspace_preview?.has_personal_profile ||
        preview?.workspace_preview?.has_user_memory) &&
        importPersonalProfile) ||
      ((preview?.workspace_preview?.has_my_rules ||
        (preview?.workspace_preview?.my_rules_count ?? 0) > 0) &&
        importMyRules) ||
      ((preview?.workspace_preview?.has_account_profile ||
        preview?.workspace_preview?.has_voice_settings ||
        (preview?.workspace_preview?.system_model_routes_count ?? 0) > 0 ||
        preview?.workspace_preview?.has_privacy_router ||
        preview?.workspace_preview?.has_client_preferences ||
        (preview?.workspace_preview?.shared_mcps_count ?? 0) > 0) &&
        importAccountSettings),
    );

  const hasAnythingToImport =
    includedAgents.some(
      (item) =>
        (agentDrafts[item.slug]?.conflictPolicy ??
          item.effective_conflict_policy) !== "skip",
    ) || anyWorkspaceSelected;

  const canConfirmImport =
    Boolean(file) &&
    Boolean(preview) &&
    !blocked &&
    !passphrasePrompt &&
    busyMode === null &&
    hasAnythingToImport &&
    !hasAnyNeedsSetupAgent;

  const canTrySandbox =
    Boolean(file) &&
    Boolean(preview) &&
    !preview?.encrypted &&
    preview?.package_kind !== "linger-agent-bundle" &&
    previewAgents.length <= 1;

  async function invalidatePostImportCaches() {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: tenantRoomsQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: tenantAgentsQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: tenantActorsQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: tenantAgentAvailabilityQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: tenantRoutinesQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({ queryKey: teamHubIdentityQueryKey }),
      queryClient.invalidateQueries({
        queryKey: accountProfileQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: personalProfileQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: personalProfileGenerationsQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({ queryKey: myRulesQueryKey(tenantId) }),
      queryClient.invalidateQueries({
        queryKey: voiceSettingsQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: systemModelRoutesQueryKey(tenantId),
      }),
      queryClient.invalidateQueries({
        queryKey: privacyRouterTenantQueryKey(tenantId),
      }),
    ]);
  }

  async function handleConfirmImport() {
    if (!file || !preview || !canConfirmImport) return;
    setBusyMode("import");
    setBlocked(null);
    setErrorMessage(null);

    try {
      const overrides: AgentPackageAgentOverride[] = previewAgents.map(
        (item) => {
          const draft = agentDrafts[item.slug];
          const override: AgentPackageAgentOverride = {
            slug: item.slug,
            include: draft?.include ?? true,
            conflict_policy:
              draft?.conflictPolicy ?? item.effective_conflict_policy,
          };
          if (draft?.name.trim()) {
            override.name = draft.name.trim();
          }
          if (draft?.useCustomRuntime) {
            if (draft.runtime.computerId)
              override.computer_id = draft.runtime.computerId;
            if (draft.runtime.workspaceGrantId)
              override.workspace_grant_id = draft.runtime.workspaceGrantId;
            if (draft.runtime.runtimeType)
              override.runtime_type = draft.runtime.runtimeType;
            if (draft.runtime.model) override.model = draft.runtime.model;
            if (draft.runtime.reasoningEffort)
              override.reasoning_effort = draft.runtime.reasoningEffort;
          }
          return override;
        },
      );

      const singleAgent = !isMultiAgentBundle ? previewAgents[0] : undefined;
      const singleDraft = singleAgent
        ? agentDrafts[singleAgent.slug]
        : undefined;
      const effectiveGlobalRuntime = useGlobalRuntimeOverride
        ? globalRuntimeOverride
        : singleDraft?.useCustomRuntime
          ? singleDraft.runtime
          : undefined;

      const outcome = await importAgentPackage(client, tenantId, {
        file,
        dryRun: false,
        passphrase: passphrase || undefined,
        name: !isMultiAgentBundle
          ? singleDraft?.name.trim() || undefined
          : undefined,
        computerId: effectiveGlobalRuntime?.computerId,
        workspaceGrantId: effectiveGlobalRuntime?.workspaceGrantId,
        runtimeType: effectiveGlobalRuntime?.runtimeType,
        model: effectiveGlobalRuntime?.model,
        reasoningEffort: effectiveGlobalRuntime?.reasoningEffort,
        conflictPolicy: !isMultiAgentBundle
          ? singleDraft?.conflictPolicy
          : undefined,
        workspaceMergePolicy,
        importMemory,
        importSkills,
        importSchedules,
        importLookAround,
        importMcpServers: importMcp,
        importPersonalProfile,
        importMyRules,
        importAccountSettings,
        agentOverrides: isMultiAgentBundle ? overrides : undefined,
      });

      if (outcome.blocked) {
        setBlocked(outcome.response);
        return;
      }
      if (outcome.passphraseError) {
        setPassphrasePrompt(outcome.passphraseError);
        return;
      }

      const restoredPrefs = await applyImportedClientPreferences(
        outcome.response.workspace_import?.client_preferences,
        {
          accountId,
          chooseInterfaceMode: interfaceMode?.choose,
        },
      );
      setAppliedPrefs(restoredPrefs);
      await invalidatePostImportCaches();
      setCompleted(outcome.response);
    } catch (error) {
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t(m.genericError),
      );
    } finally {
      setBusyMode(null);
    }
  }

  function resetAll() {
    requestEpochRef.current += 1;
    setFile(null);
    setPassphrase("");
    setPassphrasePrompt(null);
    setPreview(null);
    setCompleted(null);
    setAppliedPrefs([]);
    setBlocked(null);
    setErrorMessage(null);
    setAgentDrafts({});
    setUseGlobalRuntimeOverride(false);
    setTrialOpen(false);
    setTrialInitialPrompt(null);
  }

  // Completed Import + Post-Import Checklist surface
  if (completed) {
    const importedItems: AgentPackageImportedAgent[] = [];
    if (Array.isArray(completed.agents) && completed.agents.length > 0) {
      for (const item of completed.agents) {
        if (item.imported_agent) importedItems.push(item.imported_agent);
      }
    } else if (completed.imported_agent) {
      importedItems.push(completed.imported_agent);
    }

    const directRoomByActorId = new Map<string, string>();
    for (const imported of importedItems) {
      if (imported.actor_id && imported.direct_room_id) {
        directRoomByActorId.set(imported.actor_id, imported.direct_room_id);
      }
    }

    const firstStartable = importedItems.find(
      (item) => item.direct_room_id && item.action !== "skipped",
    );

    const checklist = Array.isArray(completed.post_import_checklist)
      ? completed.post_import_checklist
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
        checklist.filter((item) => item.severity === "info"),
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
              {firstStartable?.direct_room_id ? (
                <Button
                  data-testid="agent-package-start-chatting-primary"
                  onClick={() =>
                    void navigate(
                      `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(firstStartable.direct_room_id!)}/chat`,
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
                onClick={resetAll}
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
              {importedItems.map((agent) => {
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
                    data-testid={`imported-agent-row-${agent.actor_id}`}
                    key={`${agent.actor_id}-${agent.name}`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <ActorAvatar
                        actorId={agent.actor_id}
                        avatarKey={agent.avatar_key}
                        kind="agent"
                        name={agent.name}
                        showTitle={false}
                        size="sm"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {agent.name}
                          </span>
                          <span className="rounded-md border border-border bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                            {actionLabel}
                          </span>
                          {agent.agent_type === "anotherme" ? (
                            <span className="rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                              {t(m.anotherMeBadge)}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
                          {t(m.importedAgentStats, {
                            skills: agent.skills_imported,
                            reused: agent.skills_reused ?? 0,
                            schedules: agent.schedules_imported,
                            mcps: agent.mcp_servers_imported,
                          })}
                        </p>
                      </div>
                    </div>
                    {agent.direct_room_id && agent.action !== "skipped" ? (
                      <Link
                        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(agent.direct_room_id)}/chat`}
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
          <SettingsSection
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
                  <SettingsCard key={severity}>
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
                      return (
                        <div
                          className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                          key={`${item.category}-${item.agent_slug ?? "ws"}-${item.target_name ?? idx}-${idx}`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Icon
                                className="shrink-0 text-muted-foreground"
                                icon={CheckListIcon}
                                size={13}
                              />
                              <span className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                                {item.title}
                              </span>
                              {item.agent_name ? (
                                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                  {item.agent_name}
                                </span>
                              ) : null}
                            </div>
                            <p className="mt-1 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                              {item.detail}
                            </p>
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
                  </SettingsCard>
                );
              })}
            </div>
          </SettingsSection>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="flex flex-col gap-6"
      data-testid="agent-package-import-view"
    >
      {/* 1. Large Dropzone & File Picker */}
      <div
        className={cn(
          "relative rounded-2xl border border-dashed p-6 transition-colors",
          dragActive
            ? "border-primary bg-primary/[0.045]"
            : "border-border bg-card shadow-outline",
        )}
        data-testid="agent-package-dropzone"
        onDragEnter={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) {
            setDragActive(false);
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          const dropped = event.dataTransfer.files?.[0] ?? null;
          if (dropped) handleSelectFile(dropped);
        }}
      >
        <input
          accept=".zip,.enc,.linger-agent.zip,.linger-backup.enc,application/zip,application/octet-stream"
          aria-label={t(m.chooseFileAction)}
          className="sr-only"
          data-testid="agent-package-file-input"
          onChange={(event) => {
            handleSelectFile(event.target.files?.[0] ?? null);
          }}
          onClick={(event) => {
            event.currentTarget.value = "";
          }}
          ref={fileInputRef}
          type="file"
        />

        <div className="flex flex-col items-center justify-center gap-3 text-center">
          <span className="inline-flex size-10 items-center justify-center rounded-xl border border-border bg-muted/45 text-foreground/80">
            <Icon icon={Upload01Icon} size={18} />
          </span>
          <div className="max-w-lg space-y-1">
            <p className="text-sm font-medium text-foreground">
              {t(m.dropzoneTitle)}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(m.dropzoneSubtitle)}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <Button
              disabled={busyMode !== null}
              onClick={() => fileInputRef.current?.click()}
              size="compact"
              tone={file ? "secondary" : "primary"}
              type="button"
            >
              {t(file ? m.changeFileAction : m.chooseFileAction)}
            </Button>
            {file && !passphrasePrompt ? (
              <Button
                disabled={busyMode !== null}
                onClick={() => void runDryRun(file, passphrase || undefined)}
                size="compact"
                tone="ghost"
                type="button"
              >
                <Icon icon={RefreshIcon} size={13} />
                {t(m.revalidateAction)}
              </Button>
            ) : null}
          </div>
          {file ? (
            <p
              className="max-w-full break-all font-mono text-[11px] tabular-nums text-muted-foreground"
              data-testid="agent-package-selected-file"
            >
              {t(m.selectedFileLabel, {
                filename: file.name,
                size: formatPackageBytes(file.size),
              })}
            </p>
          ) : null}
        </div>
      </div>

      {/* Auto Dry-run Loading Strip */}
      {busyMode === "preview" ? (
        <div
          className="flex items-center gap-2.5 rounded-2xl bg-card px-4 py-3 text-xs text-muted-foreground shadow-outline"
          role="status"
        >
          <Spinner size={14} />
          <span>{t(m.validatingArchive)}</span>
        </div>
      ) : null}

      {/* Inline Passphrase Unlock Form */}
      {file && passphrasePrompt ? (
        <form
          className="space-y-3 rounded-2xl border border-border bg-card p-5 shadow-outline"
          data-testid="agent-package-passphrase-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!passphrase) return;
            void runDryRun(file, passphrase);
          }}
        >
          <div className="flex items-start gap-2.5">
            <Icon
              className="mt-0.5 shrink-0 text-primary"
              icon={LockPasswordIcon}
              size={16}
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground">
                {t(m.passphrasePromptTitle)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.passphrasePromptDescription)}
              </p>
            </div>
          </div>

          {passphrasePrompt === "invalid" ? (
            <p
              className="rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              data-testid="agent-package-passphrase-error"
              role="alert"
            >
              {t(m.passphraseInvalidError)}
            </p>
          ) : null}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <label className="block min-w-0 flex-1 space-y-1 text-xs">
              <span className="font-medium text-foreground">
                {t(m.unlockPreviewLabel)}
              </span>
              <input
                autoComplete="current-password"
                className="h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="import-passphrase-input"
                maxLength={MAX_AGENT_PACKAGE_PASSPHRASE_CHARS}
                onChange={(event) => setPassphrase(event.target.value)}
                placeholder={t(m.unlockPreviewPlaceholder)}
                type="password"
                value={passphrase}
              />
            </label>
            <Button
              data-testid="import-unlock-submit"
              disabled={!passphrase || busyMode !== null}
              loading={busyMode === "preview"}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(
                busyMode === "preview"
                  ? m.unlockingPreviewAction
                  : m.unlockPreviewAction,
              )}
            </Button>
          </div>
        </form>
      ) : null}

      {/* 422 Secret Scanner Blocked Alert */}
      {blocked ? (
        <AgentPackageBlockedAlert mode="import" response={blocked} />
      ) : null}

      {/* Generic Error */}
      {errorMessage ? (
        <p
          className="rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3.5 py-2.5 text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}

      {/* Structured Dry-Run Preview */}
      {preview ? (
        <div
          className="flex flex-col gap-6"
          data-testid="agent-package-import-plan"
        >
          {/* Package Overview Pill Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-card px-4 py-3 shadow-outline">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded-md bg-muted px-2 py-0.5 font-medium text-foreground">
                {t(
                  isMultiAgentBundle
                    ? m.packageKindBundle
                    : m.packageKindSingle,
                )}
              </span>
              <span className="rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                {t(m.schemaVersionBadge, {
                  version:
                    preview.schema_version || preview.manifest.schema_version,
                })}
              </span>
              {preview.encrypted ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                  <Icon icon={LockPasswordIcon} size={11} />
                  {t(m.encryptedPackageBadge)}
                </span>
              ) : null}
              <span className="tabular-nums text-muted-foreground">
                {t(m.agentsCountSummary, { count: previewAgents.length })}
              </span>
            </div>
          </div>

          {/* Zero-Computer Recovery Banner */}
          {!hasReadyComputerRuntime(availableComputers) &&
          hasAnyNeedsSetupAgent ? (
            <div
              className="flex flex-col gap-3 rounded-2xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) p-4 sm:flex-row sm:items-center sm:justify-between"
              data-testid="agent-package-needs-setup-banner"
              role="alert"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Icon
                  className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
                  icon={LaptopIcon}
                  size={16}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-(--app-status-warning-text)">
                    {t(m.needsSetupTitle)}
                  </p>
                  <p className="mt-0.5 text-xs leading-relaxed text-app-body">
                    {t(m.needsSetupBody)}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Link
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={`/t/${encodeURIComponent(tenantId)}/settings/computers`}
                >
                  <span>{t(m.openComputersSettings)}</span>
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
                {file ? (
                  <Button
                    disabled={busyMode !== null}
                    onClick={() =>
                      void runDryRun(file, passphrase || undefined, true)
                    }
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    <Icon icon={RefreshIcon} size={13} />
                    {t(m.recheckComputersAction)}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Global Inline Target Computer & Runtime Override (when computers exist) */}
          {availableComputers.length > 0 ? (
            <SettingsSection
              actions={
                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <input
                    checked={useGlobalRuntimeOverride}
                    className="size-3.5 cursor-pointer rounded border-border accent-primary"
                    data-testid="import-global-runtime-toggle"
                    onChange={(event) =>
                      setUseGlobalRuntimeOverride(event.target.checked)
                    }
                    type="checkbox"
                  />
                  <span>{t(m.customizeRuntimeToggle)}</span>
                </label>
              }
              description={t(m.globalRuntimeHint)}
              title={t(m.globalRuntimeHeading)}
            >
              {useGlobalRuntimeOverride ? (
                <SettingsCard divided={false}>
                  <div className="p-4">
                    <InlineRuntimeSelector
                      computers={availableComputers}
                      onChange={setGlobalRuntimeOverride}
                      prefix="global"
                      value={globalRuntimeOverride}
                    />
                  </div>
                </SettingsCard>
              ) : null}
            </SettingsSection>
          ) : null}

          {/* Per-Agent Preview Cards */}
          <SettingsSection title={t(m.agentsPreviewHeading)}>
            <div className="space-y-3">
              {previewAgents.map((item) => {
                const draft = agentDrafts[item.slug] ?? {
                  include: true,
                  name: "",
                  conflictPolicy: item.effective_conflict_policy,
                  useCustomRuntime: false,
                  runtime: {},
                };
                const resolution = item.runtime_resolution;
                const activeRuntimeSummary = draft.useCustomRuntime
                  ? formatRuntimeSummary({
                      computerName: availableComputers.find(
                        (c) => c.computer_id === draft.runtime.computerId,
                      )?.display_name,
                      runtimeType: draft.runtime.runtimeType,
                      model: draft.runtime.model,
                      effort: draft.runtime.reasoningEffort,
                    })
                  : useGlobalRuntimeOverride
                    ? formatRuntimeSummary({
                        computerName: availableComputers.find(
                          (c) =>
                            c.computer_id === globalRuntimeOverride.computerId,
                        )?.display_name,
                        runtimeType: globalRuntimeOverride.runtimeType,
                        model: globalRuntimeOverride.model,
                        effort: globalRuntimeOverride.reasoningEffort,
                      })
                    : formatRuntimeSummary({
                        computerName: resolution.computer_display_name,
                        runtimeType: resolution.runtime_type,
                        model: resolution.model,
                        effort: resolution.reasoning_effort,
                      });
                const suggestedSummary = resolution.suggested
                  ? formatRuntimeSummary({
                      runtimeType: resolution.suggested.runtime_type,
                      model: resolution.suggested.model,
                      effort: resolution.suggested.reasoning_effort,
                    })
                  : "";
                const effectiveMatchKind: AgentPackageRuntimeResolutionMatchKind =
                  draft.useCustomRuntime || useGlobalRuntimeOverride
                    ? "explicit"
                    : resolution.match_kind;

                const conflictOptions: readonly (readonly [
                  AgentPackageConflictPolicy,
                  Message<string>,
                ])[] =
                  item.agent_type === "anotherme"
                    ? [
                        [
                          "merge_into_another_me",
                          m.conflictPolicyMergeAnotherMe,
                        ],
                        ["skip", m.conflictPolicySkip],
                      ]
                    : [
                        ["rename", m.conflictPolicyRename],
                        ["overwrite", m.conflictPolicyOverwrite],
                        ["skip", m.conflictPolicySkip],
                      ];

                return (
                  <div
                    className={cn(
                      "space-y-3 rounded-2xl bg-card p-4 shadow-outline transition-opacity",
                      !draft.include && "opacity-60",
                    )}
                    data-testid={`import-agent-card-${item.slug}`}
                    key={item.slug}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        {isMultiAgentBundle ? (
                          <input
                            aria-label={item.manifest.name}
                            checked={draft.include}
                            className="mt-1 size-4 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            onChange={(event) =>
                              updateAgentDraft(item.slug, (current) => ({
                                ...current,
                                include: event.target.checked,
                              }))
                            }
                            type="checkbox"
                          />
                        ) : null}
                        <ActorAvatar
                          actorId={`import:${item.slug}`}
                          avatarKey={item.manifest.avatar_key}
                          kind="agent"
                          name={item.manifest.name}
                          showTitle={false}
                          size="sm"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate text-sm font-semibold text-foreground">
                              {item.manifest.name}
                            </p>
                            {item.agent_type === "anotherme" ? (
                              <span className="rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                {t(m.anotherMeBadge)}
                              </span>
                            ) : null}
                            {item.conflict_detected ? (
                              <span
                                className="rounded-md border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[10px] font-medium text-(--app-status-warning-text)"
                                data-testid={`import-conflict-badge-${item.slug}`}
                              >
                                {t(m.conflictDetectedBadge)}
                              </span>
                            ) : null}
                          </div>
                          {item.manifest.tagline ||
                          item.manifest.description ? (
                            <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                              {item.manifest.tagline ||
                                item.manifest.description}
                            </p>
                          ) : null}
                          <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
                            {item.manifest.has_avatar_image ? (
                              <span className="rounded-md bg-muted/65 px-1.5 py-0.5">
                                {t(m.agentSummaryAvatar)}
                              </span>
                            ) : null}
                            {item.manifest.has_memory ? (
                              <span className="rounded-md bg-muted/65 px-1.5 py-0.5">
                                {(item.manifest.journal_months?.length ?? 0) > 0
                                  ? t(m.agentSummaryMemoryJournal, {
                                      months:
                                        item.manifest.journal_months!.length,
                                    })
                                  : t(m.agentSummaryMemory)}
                              </span>
                            ) : null}
                            {item.manifest.skills.length > 0 ? (
                              <span className="rounded-md bg-muted/65 px-1.5 py-0.5 tabular-nums">
                                {t(m.skillsCountBadge, {
                                  count: item.manifest.skills.length,
                                })}
                              </span>
                            ) : null}
                            {item.manifest.schedules_count > 0 ? (
                              <span className="rounded-md bg-muted/65 px-1.5 py-0.5 tabular-nums">
                                {t(m.routinesCountBadge, {
                                  count: item.manifest.schedules_count,
                                })}
                              </span>
                            ) : null}
                            {item.manifest.has_look_around ? (
                              <span className="rounded-md bg-muted/65 px-1.5 py-0.5">
                                {t(m.agentSummaryLookAround)}
                              </span>
                            ) : null}
                            {item.manifest.mcp_servers_count > 0 ? (
                              <span className="rounded-md bg-muted/65 px-1.5 py-0.5 tabular-nums">
                                {t(m.agentSummaryMcps, {
                                  count: item.manifest.mcp_servers_count,
                                })}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </div>
                      <RuntimeMatchBadge matchKind={effectiveMatchKind} />
                    </div>

                    {/* Runtime mapping summary */}
                    <div className="space-y-1 rounded-xl border border-border/75 bg-muted/25 px-3 py-2 text-[11px]">
                      {suggestedSummary ? (
                        <p className="font-mono text-muted-foreground [overflow-wrap:anywhere]">
                          {t(m.runtimeSuggestedFrom, {
                            summary: suggestedSummary,
                          })}
                        </p>
                      ) : null}
                      {activeRuntimeSummary ? (
                        <p className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">
                          {t(m.runtimeMappedTo, {
                            summary: activeRuntimeSummary,
                          })}
                        </p>
                      ) : null}
                      {!draft.useCustomRuntime &&
                      !useGlobalRuntimeOverride &&
                      resolution.reason ? (
                        <p className="text-muted-foreground [overflow-wrap:anywhere]">
                          {resolution.reason}
                        </p>
                      ) : null}
                    </div>

                    {/* Conflict Policy + Name Override Row */}
                    {draft.include ? (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div className="space-y-1 text-xs">
                          <span className="block font-medium text-foreground">
                            {t(m.conflictPolicyLabel)}
                            {item.existing_agent_name ? (
                              <span className="ml-1.5 font-normal text-muted-foreground">
                                (
                                {t(m.conflictExistingHint, {
                                  name: item.existing_agent_name,
                                })}
                                )
                              </span>
                            ) : null}
                          </span>
                          <Select
                            aria-label={`${item.manifest.name} ${t(m.conflictPolicyLabel)}`}
                            className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs"
                            onValueChange={(value) =>
                              updateAgentDraft(item.slug, (current) => ({
                                ...current,
                                conflictPolicy:
                                  value as AgentPackageConflictPolicy,
                              }))
                            }
                            value={draft.conflictPolicy}
                            variant="field"
                          >
                            {conflictOptions.map(([policyValue, labelMsg]) => (
                              <SelectItem key={policyValue} value={policyValue}>
                                {t(labelMsg)}
                              </SelectItem>
                            ))}
                          </Select>
                        </div>

                        {item.agent_type !== "anotherme" &&
                        draft.conflictPolicy !== "skip" ? (
                          <label className="block space-y-1 text-xs">
                            <span className="font-medium text-foreground">
                              {t(m.nameOverrideLabel)}
                            </span>
                            <input
                              className="h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              maxLength={120}
                              onChange={(event) =>
                                updateAgentDraft(item.slug, (current) => ({
                                  ...current,
                                  name: event.target.value,
                                }))
                              }
                              placeholder={t(m.nameOverridePlaceholder)}
                              type="text"
                              value={draft.name}
                            />
                          </label>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Optional Per-Agent Custom Runtime Override */}
                    {draft.include &&
                    draft.conflictPolicy !== "skip" &&
                    availableComputers.length > 0 ? (
                      <div className="space-y-2 border-t border-border/60 pt-2.5">
                        <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                          <input
                            checked={draft.useCustomRuntime}
                            className="size-3.5 cursor-pointer rounded border-border accent-primary"
                            onChange={(event) =>
                              updateAgentDraft(item.slug, (current) => ({
                                ...current,
                                useCustomRuntime: event.target.checked,
                              }))
                            }
                            type="checkbox"
                          />
                          <span>{t(m.customizeRuntimeToggle)}</span>
                        </label>
                        {draft.useCustomRuntime ? (
                          <InlineRuntimeSelector
                            computers={availableComputers}
                            onChange={(nextRuntime) =>
                              updateAgentDraft(item.slug, (current) => ({
                                ...current,
                                runtime: nextRuntime,
                              }))
                            }
                            prefix={item.slug}
                            value={draft.runtime}
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </SettingsSection>

          {/* 3-Turn Sandbox Trial Card (plaintext single-Agent only) */}
          {canTrySandbox ? (
            <div
              className="space-y-2.5 rounded-2xl border border-primary/25 bg-card p-4 shadow-outline"
              data-testid="agent-package-blind-box-card"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-primary">
                    {t(m.blindBoxCardEyebrow)}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t(m.trySandboxHint)}
                  </p>
                </div>
                <Button
                  data-testid="agent-package-open-trial-button"
                  disabled={!file || busyMode !== null}
                  onClick={() => {
                    setTrialInitialPrompt(null);
                    setTrialOpen(true);
                  }}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={SparklesIcon} size={13} />
                  {t(m.trySandboxAction)}
                </Button>
              </div>
              <div className="space-y-1.5">
                <p className="text-[11px] font-medium text-muted-foreground">
                  {t(m.blindBoxStarterHeading)}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {(preview.manifest.demo_prompts &&
                  preview.manifest.demo_prompts.length > 0
                    ? preview.manifest.demo_prompts.slice(
                        0,
                        MAX_AGENT_PACKAGE_DEMO_PROMPTS,
                      )
                    : [t(m.trialDefaultPrompt1), t(m.trialDefaultPrompt2)]
                  ).map((prompt, idx) => (
                    <button
                      className="max-w-full rounded-full border border-border bg-muted/35 px-2.5 py-1 text-left text-[11px] text-foreground transition-colors hover:border-border-hover hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]"
                      key={`${prompt}-${idx}`}
                      onClick={() => {
                        setTrialInitialPrompt(prompt);
                        setTrialOpen(true);
                      }}
                      type="button"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {/* Workspace Personal Settings Preview (when bundle includes workspace data) */}
          {hasWorkspaceModule && preview.workspace_preview ? (
            <SettingsSection title={t(m.workspacePreviewHeading)}>
              <SettingsCard divided={false}>
                <div
                  className="space-y-4 p-4 text-xs"
                  data-testid="agent-package-workspace-preview"
                >
                  <div className="space-y-2">
                    {preview.workspace_preview.has_personal_profile ||
                    preview.workspace_preview.has_user_memory ? (
                      <label className="flex cursor-pointer items-center gap-2.5 text-foreground">
                        <input
                          checked={importPersonalProfile}
                          className="size-4 shrink-0 cursor-pointer rounded border-border accent-primary"
                          data-testid="import-workspace-profile-checkbox"
                          onChange={(event) =>
                            setImportPersonalProfile(event.target.checked)
                          }
                          type="checkbox"
                        />
                        <span className="font-medium">
                          {t(m.workspaceItemProfile)}
                        </span>
                      </label>
                    ) : null}

                    {preview.workspace_preview.has_my_rules ||
                    preview.workspace_preview.my_rules_count > 0 ? (
                      <label className="flex cursor-pointer items-center gap-2.5 text-foreground">
                        <input
                          checked={importMyRules}
                          className="size-4 shrink-0 cursor-pointer rounded border-border accent-primary"
                          data-testid="import-workspace-rules-checkbox"
                          onChange={(event) =>
                            setImportMyRules(event.target.checked)
                          }
                          type="checkbox"
                        />
                        <span className="font-medium">
                          {t(m.workspaceItemRules, {
                            count: preview.workspace_preview.my_rules_count,
                          })}
                        </span>
                      </label>
                    ) : null}

                    {preview.workspace_preview.has_account_profile ||
                    preview.workspace_preview.has_voice_settings ||
                    preview.workspace_preview.system_model_routes_count > 0 ||
                    preview.workspace_preview.has_privacy_router ||
                    preview.workspace_preview.has_client_preferences ||
                    preview.workspace_preview.shared_mcps_count > 0 ? (
                      <div className="space-y-1.5">
                        <label className="flex cursor-pointer items-center gap-2.5 text-foreground">
                          <input
                            checked={importAccountSettings}
                            className="size-4 shrink-0 cursor-pointer rounded border-border accent-primary"
                            data-testid="import-workspace-settings-checkbox"
                            onChange={(event) =>
                              setImportAccountSettings(event.target.checked)
                            }
                            type="checkbox"
                          />
                          <span className="font-medium">
                            {t(m.workspaceItemAccountSettings)}
                          </span>
                        </label>
                        <div className="flex flex-wrap gap-1.5 pl-6 text-[11px] text-muted-foreground">
                          {preview.workspace_preview.has_account_profile ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgeAccountProfile)}
                            </span>
                          ) : null}
                          {preview.workspace_preview.has_voice_settings ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgeVoice)}
                            </span>
                          ) : null}
                          {preview.workspace_preview.system_model_routes_count >
                          0 ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5 tabular-nums">
                              {t(m.workspaceBadgeSystemModels, {
                                count:
                                  preview.workspace_preview
                                    .system_model_routes_count,
                              })}
                            </span>
                          ) : null}
                          {preview.workspace_preview.has_privacy_router ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgePrivacyRouter)}
                            </span>
                          ) : null}
                          {preview.workspace_preview.has_client_preferences ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgeClientPrefs)}
                            </span>
                          ) : null}
                          {preview.workspace_preview.shared_mcps_count > 0 ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5 tabular-nums">
                              {t(m.workspaceBadgeSharedMcps, {
                                count:
                                  preview.workspace_preview.shared_mcps_count,
                              })}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-col gap-1.5 border-t border-border/60 pt-3 sm:flex-row sm:items-center sm:justify-between">
                    <span className="font-medium text-foreground">
                      {t(m.workspaceMergePolicyLabel)}
                    </span>
                    <div className="w-full sm:w-64">
                      <Select
                        aria-label={t(m.workspaceMergePolicyLabel)}
                        className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs"
                        onValueChange={(value) =>
                          setWorkspaceMergePolicy(
                            value as AgentPackageWorkspaceMergePolicy,
                          )
                        }
                        value={workspaceMergePolicy}
                        variant="field"
                      >
                        <SelectItem value="merge">
                          {t(m.workspaceMergeSafe)}
                        </SelectItem>
                        <SelectItem value="keep_existing">
                          {t(m.workspaceMergeKeepExisting)}
                        </SelectItem>
                        <SelectItem value="replace">
                          {t(m.workspaceMergeReplace)}
                        </SelectItem>
                      </Select>
                    </div>
                  </div>
                </div>
              </SettingsCard>
            </SettingsSection>
          ) : null}

          {/* Data Modules to Restore */}
          <SettingsSection title={t(m.importModulesHeading)}>
            <SettingsCard divided={false}>
              <div className="grid grid-cols-1 gap-2 p-4 text-xs sm:grid-cols-2">
                {(
                  [
                    [importMemory, setImportMemory, m.importMemoryOption],
                    [importSkills, setImportSkills, m.importSkillsOption],
                    [
                      importSchedules,
                      setImportSchedules,
                      m.importSchedulesOption,
                    ],
                    [
                      importLookAround,
                      setImportLookAround,
                      m.importLookAroundOption,
                    ],
                    [importMcp, setImportMcp, m.importMcpOption],
                  ] as const
                ).map(([checked, setter, labelMsg]) => (
                  <label
                    className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5 text-foreground transition-colors hover:border-border-hover hover:bg-muted/30"
                    key={labelMsg.id}
                  >
                    <input
                      checked={checked}
                      className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-border accent-primary"
                      onChange={(event) => setter(event.target.checked)}
                      type="checkbox"
                    />
                    <span className="leading-snug">{t(labelMsg)}</span>
                  </label>
                ))}
              </div>
            </SettingsCard>
          </SettingsSection>

          {/* Stripped Items & Safety Warnings */}
          {preview.plan.stripped.length > 0 ||
          preview.plan.warnings.length > 0 ? (
            <div className="space-y-3 rounded-2xl border border-border bg-card p-4 text-xs shadow-outline">
              {preview.plan.stripped.length > 0 ? (
                <div>
                  <p className="font-medium text-foreground">
                    {t(m.planStrippedHeading)}
                  </p>
                  <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                    {preview.plan.stripped.map((item, idx) => (
                      <li
                        className="[overflow-wrap:anywhere]"
                        key={`${item.kind}-${item.name}-${idx}`}
                      >
                        <span className="font-medium text-foreground">
                          {item.name}
                        </span>
                        {` — ${item.reason}`}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {preview.plan.warnings.length > 0 ? (
                <div>
                  <p className="flex items-center gap-1.5 font-medium text-(--app-status-warning-text)">
                    <Icon icon={Alert02Icon} size={13} />
                    {t(m.planWarningsHeading)}
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-(--app-status-warning-text)">
                    {preview.plan.warnings.map((warning, idx) => (
                      <li
                        className="[overflow-wrap:anywhere]"
                        key={`${warning}-${idx}`}
                      >
                        {warning}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Confirm Import Action Row */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            {!hasAnythingToImport ? (
              <p className="text-xs text-muted-foreground">
                {t(m.importNothingSelected)}
              </p>
            ) : (
              <span />
            )}
            <Button
              data-testid="agent-package-confirm-import-button"
              data-voice-risk="never"
              disabled={!canConfirmImport}
              loading={busyMode === "import"}
              onClick={() => void handleConfirmImport()}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={Upload01Icon} size={13} />
              {t(
                busyMode === "import"
                  ? m.importingAction
                  : m.confirmImportAction,
              )}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Stateless 3-turn sandbox trial modal */}
      {trialOpen && file && canTrySandbox ? (
        <AgentPackageTrialModal
          canImport={canConfirmImport}
          file={file}
          initialManifest={preview?.manifest ?? null}
          initialPrompt={trialInitialPrompt}
          onClose={() => {
            setTrialOpen(false);
            setTrialInitialPrompt(null);
          }}
          onConfirmImport={() => {
            setTrialOpen(false);
            setTrialInitialPrompt(null);
            void handleConfirmImport();
          }}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

function RuntimeMatchBadge({
  matchKind,
}: {
  matchKind: AgentPackageRuntimeResolutionMatchKind;
}) {
  const t = useT();
  switch (matchKind) {
    case "exact":
    case "explicit":
      return (
        <span className="shrink-0 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2.5 py-0.5 text-[11px] font-medium text-(--app-status-success-text)">
          {t(
            matchKind === "explicit"
              ? m.runtimeMatchExplicit
              : m.runtimeMatchExact,
          )}
        </span>
      );
    case "same_harness_fallback":
    case "cross_harness_fallback":
      return (
        <span className="shrink-0 rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-0.5 text-[11px] font-medium text-(--app-status-warning-text)">
          {t(
            matchKind === "same_harness_fallback"
              ? m.runtimeMatchSameHarness
              : m.runtimeMatchCrossHarness,
          )}
        </span>
      );
    case "needs_setup":
      return (
        <span className="shrink-0 rounded-full border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-0.5 text-[11px] font-medium text-(--app-status-danger-text)">
          {t(m.runtimeMatchNeedsSetup)}
        </span>
      );
    default:
      return (
        <span className="shrink-0 rounded-full border border-border bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
          {t(m.runtimeMatchDefault)}
        </span>
      );
  }
}

function InlineRuntimeSelector({
  computers,
  onChange,
  prefix,
  value,
}: {
  computers: readonly AgentPackageTargetComputer[];
  onChange: (next: TargetRuntimeDraft) => void;
  prefix: string;
  value: TargetRuntimeDraft;
}) {
  const t = useT();
  const resolved = resolveDraftForComputer(computers, value);
  const selectedComputer = computers.find(
    (c) => c.computer_id === resolved.computerId,
  );
  const grants = Array.isArray(selectedComputer?.workspace_grants)
    ? selectedComputer.workspace_grants
    : [];
  const runtimes = Array.isArray(selectedComputer?.runtimes)
    ? selectedComputer.runtimes
    : [];
  const selectedRuntime = runtimes.find((r) => r.type === resolved.runtimeType);
  const models = Array.isArray(selectedRuntime?.models)
    ? selectedRuntime.models
    : [];

  return (
    <div
      className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-3"
      data-testid={`inline-runtime-selector-${prefix}`}
    >
      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetComputer)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetComputer)}
          className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs"
          onValueChange={(computerId) =>
            onChange(
              resolveDraftForComputer(computers, {
                computerId,
                reasoningEffort: resolved.reasoningEffort,
              }),
            )
          }
          value={resolved.computerId ?? GLOBAL_INHERIT_VALUE}
          variant="field"
        >
          {computers.map((computer) => (
            <SelectItem key={computer.computer_id} value={computer.computer_id}>
              {computer.display_name}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetWorkspace)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetWorkspace)}
          className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs"
          disabled={grants.length === 0}
          onValueChange={(workspaceGrantId) =>
            onChange({ ...resolved, workspaceGrantId })
          }
          value={resolved.workspaceGrantId ?? ""}
          variant="field"
        >
          {grants.map((grant) => (
            <SelectItem key={grant.grant_id} value={grant.grant_id}>
              {grant.label || grant.grant_id}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetHarness)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetHarness)}
          className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs"
          disabled={runtimes.length === 0}
          onValueChange={(runtimeType) => {
            const nextRuntime = runtimes.find((r) => r.type === runtimeType);
            const nextModel =
              nextRuntime?.default_model ?? nextRuntime?.models?.[0];
            onChange({
              ...resolved,
              runtimeType,
              model: nextModel,
            });
          }}
          value={resolved.runtimeType ?? ""}
          variant="field"
        >
          {runtimes.map((runtime) => (
            <SelectItem key={runtime.type} value={runtime.type}>
              {runtimeDisplayLabel(runtime.type)}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1 sm:col-span-2 lg:col-span-2">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetModel)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetModel)}
          className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs"
          disabled={models.length === 0}
          onValueChange={(model) => onChange({ ...resolved, model })}
          value={resolved.model ?? ""}
          variant="field"
        >
          {models.map((model) => (
            <SelectItem key={model} value={model}>
              {model}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetEffort)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetEffort)}
          className="h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs"
          onValueChange={(effort) =>
            onChange({
              ...resolved,
              reasoningEffort:
                effort === DEFAULT_EFFORT_VALUE ? undefined : effort,
            })
          }
          value={resolved.reasoningEffort || DEFAULT_EFFORT_VALUE}
          variant="field"
        >
          <SelectItem value={DEFAULT_EFFORT_VALUE}>
            {t(m.runtimeEffortDefault)}
          </SelectItem>
          {EFFORT_OPTIONS.map((effort) => (
            <SelectItem key={effort} value={effort}>
              {effort}
            </SelectItem>
          ))}
        </Select>
      </div>
    </div>
  );
}
