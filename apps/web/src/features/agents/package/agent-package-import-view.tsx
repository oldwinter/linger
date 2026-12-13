import {
  Alert02Icon,
  ArrowRight01Icon,
  LaptopIcon,
  LockPasswordIcon,
  RefreshIcon,
  SparklesIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useInterfaceMode as useWorkspaceInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatPackageBytes,
  importAgentPackage,
  MAX_AGENT_PACKAGE_DEMO_PROMPTS,
  MAX_AGENT_PACKAGE_PASSPHRASE_CHARS,
  type AgentPackageAgentOverride,
  type AgentPackageBlockedResponse,
  type AgentPackageConflictPolicy,
  type AgentPackageImportAgentItem,
  type AgentPackageImportResponse,
  type AgentPackageRuntimeResolutionMatchKind,
  type AgentPackageWorkspaceMergePolicy,
  type AgentPackageWorkspacePreview,
} from "./agent-package-api";
import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import { AgentPackageImportCompleteView } from "./agent-package-import-complete";
import {
  formatRuntimeSummary,
  hasReadyComputerRuntime,
  InlineRuntimeSelector,
  resolveDraftForComputer,
  RuntimeMatchBadge,
  type TargetRuntimeDraft,
} from "./agent-package-runtime-selector";
import { AgentPackageTrialModal } from "./agent-package-trial-modal";
import {
  invalidatePostImportCaches,
  PACKAGE_ANOTHER_ME_BADGE_CLASS,
  PACKAGE_FIELD_INPUT_CLASS,
  PACKAGE_SELECT_FIELD_CLASS,
} from "./agent-package-ui-styles";
import { agentPackageMessages as m } from "./agent-package.messages";
import {
  applyImportedClientPreferences,
  type RestoredClientPreferenceKey,
} from "./client-preferences";

interface PerAgentDraft {
  include: boolean;
  name: string;
  conflictPolicy: AgentPackageConflictPolicy;
  useCustomRuntime: boolean;
  runtime: TargetRuntimeDraft;
}

function normalizePreviewAgents(
  response: AgentPackageImportResponse,
): AgentPackageImportAgentItem[] {
  if (Array.isArray(response.agents)) {
    if (
      response.agents.length > 0 ||
      response.package_kind === "linger-agent-bundle"
    ) {
      return response.agents;
    }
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

export function AgentPackageImportView({ tenantId }: { tenantId: string }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useWorkspaceInterfaceMode();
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
    const effectivePolicy =
      draft?.conflictPolicy ?? item.effective_conflict_policy;
    if (effectivePolicy === "skip") return false;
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
    const renamedAwayFromExisting =
      Boolean(draft?.name.trim()) &&
      draft!.name.trim().toLowerCase() !==
        (item.existing_agent_name || item.manifest.name).trim().toLowerCase();
    if (
      item.conflict_detected &&
      !renamedAwayFromExisting &&
      (effectivePolicy === "merge_into_another_me" ||
        effectivePolicy === "overwrite")
    ) {
      return false;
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
    previewAgents.length === 1;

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
      const effectiveGlobalRuntime = singleDraft?.useCustomRuntime
        ? singleDraft.runtime
        : useGlobalRuntimeOverride
          ? globalRuntimeOverride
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
      await invalidatePostImportCaches(queryClient, tenantId);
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

  if (completed) {
    return (
      <AgentPackageImportCompleteView
        appliedPrefs={appliedPrefs}
        completed={completed}
        onReset={resetAll}
        tenantId={tenantId}
      />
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
                className={PACKAGE_FIELD_INPUT_CLASS}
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

          {/* Global Inline Target Computer & Runtime Override (when computers and agents exist) */}
          {availableComputers.length > 0 && previewAgents.length > 0 ? (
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
          {previewAgents.length > 0 ? (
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
                              c.computer_id ===
                              globalRuntimeOverride.computerId,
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
                                <span
                                  className={PACKAGE_ANOTHER_ME_BADGE_CLASS}
                                >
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
                                  {(item.manifest.journal_months?.length ?? 0) >
                                  0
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
                              className={PACKAGE_SELECT_FIELD_CLASS}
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
                              {conflictOptions.map(
                                ([policyValue, labelMsg]) => (
                                  <SelectItem
                                    key={policyValue}
                                    value={policyValue}
                                  >
                                    {t(labelMsg)}
                                  </SelectItem>
                                ),
                              )}
                            </Select>
                          </div>

                          {item.agent_type !== "anotherme" &&
                          draft.conflictPolicy !== "skip" ? (
                            <label className="block space-y-1 text-xs">
                              <span className="font-medium text-foreground">
                                {t(m.nameOverrideLabel)}
                              </span>
                              <input
                                className={PACKAGE_FIELD_INPUT_CLASS}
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
          ) : null}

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
                        className={PACKAGE_SELECT_FIELD_CLASS}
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
          {previewAgents.length > 0 ? (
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
          ) : null}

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
