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
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useInterfaceMode as useWorkspaceInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatPackageBytes,
  importAgentPackage,
  MAX_AGENT_PACKAGE_DEMO_PROMPTS,
  MAX_AGENT_PACKAGE_PASSPHRASE_CHARS,
  type AgentPackageAgentOverride,
  type AgentPackageBlockedResponse,
  type AgentPackageImportAgentItem,
  type AgentPackageImportResponse,
  type AgentPackageTargetComputer,
  type AgentPackageWorkspaceMergePolicy,
  type AgentPackageWorkspacePreview,
} from "./agent-package-api";
import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import {
  isPlainRecord,
  safeString,
  trimmedString,
} from "./agent-package-guards";
import {
  AgentPackageImportAgentCard,
  type PerAgentImportDraft,
} from "./agent-package-import-agent-card";
import { AgentPackageImportCompleteView } from "./agent-package-import-complete";
import {
  hasReadyComputerRuntime,
  InlineRuntimeSelector,
  isCompleteRuntimeDraft,
  resolveDraftForComputer,
  type TargetRuntimeDraft,
} from "./agent-package-runtime-selector";
import { AgentPackageTrialModal } from "./agent-package-trial-modal";
import {
  invalidatePostImportCaches,
  PACKAGE_FIELD_INPUT_CLASS,
  PACKAGE_SELECT_FIELD_CLASS,
} from "./agent-package-ui-styles";
import { agentPackageMessages as m } from "./agent-package.messages";
import {
  applyImportedClientPreferences,
  type RestoredClientPreferenceKey,
} from "./client-preferences";

interface NormalizedPreviewAgent {
  readonly uiKey: string;
  readonly submissionSlug: string | undefined;
  readonly hasValidIdentity: boolean;
  readonly item: AgentPackageImportAgentItem;
}

interface NormalizedPreviewAgentsResult {
  readonly agents: NormalizedPreviewAgent[];
  readonly hasInvalidAgentEntry: boolean;
}

interface AgentDraftEntry {
  readonly draft: PerAgentImportDraft;
  readonly uniqueSubmissionSlug?: string;
}

export interface NormalizedWorkspacePreview {
  readonly hasPersonalProfile: boolean;
  readonly hasUserMemory: boolean;
  readonly hasMyRules: boolean;
  readonly myRulesCount: number;
  readonly hasAccountProfile: boolean;
  readonly hasVoiceSettings: boolean;
  readonly systemModelRoutesCount: number;
  readonly hasPrivacyRouter: boolean;
  readonly hasClientPreferences: boolean;
  readonly sharedMcpsCount: number;
  readonly hasPersonalSection: boolean;
  readonly hasMyRulesSection: boolean;
  readonly hasAccountSettingsSection: boolean;
  readonly hasAnyContent: boolean;
}

const activeTenantImportLocks = new Set<string>();
const tenantImportLockListeners = new Map<string, Set<() => void>>();

function notifyTenantImportLockListeners(tenantId: string): void {
  const listeners = tenantImportLockListeners.get(tenantId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function isTenantImportLocked(tenantId: string): boolean {
  return activeTenantImportLocks.has(tenantId);
}

function acquireTenantImportLock(tenantId: string): boolean {
  if (activeTenantImportLocks.has(tenantId)) {
    return false;
  }
  activeTenantImportLocks.add(tenantId);
  notifyTenantImportLockListeners(tenantId);
  return true;
}

function releaseTenantImportLock(tenantId: string): void {
  if (!activeTenantImportLocks.delete(tenantId)) {
    return;
  }
  notifyTenantImportLockListeners(tenantId);
}

function subscribeTenantImportLock(
  tenantId: string,
  listener: () => void,
): () => void {
  let listeners = tenantImportLockListeners.get(tenantId);
  if (!listeners) {
    listeners = new Set();
    tenantImportLockListeners.set(tenantId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = tenantImportLockListeners.get(tenantId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      tenantImportLockListeners.delete(tenantId);
    }
  };
}

export function resetAgentPackageImportLocksForTest(): void {
  const lockedTenants = Array.from(activeTenantImportLocks);
  activeTenantImportLocks.clear();
  for (const tenantId of lockedTenants) {
    notifyTenantImportLockListeners(tenantId);
  }
}

function strictBool(value: unknown): boolean {
  return value === true;
}

function strictNonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : 0;
}

function allocateUniqueUiKey(
  realSlug: string | undefined,
  index: number,
  usedKeys: Set<string>,
  reservedRealSlugs: ReadonlySet<string>,
): string {
  if (realSlug && !usedKeys.has(realSlug)) {
    usedKeys.add(realSlug);
    return realSlug;
  }
  const base = realSlug ? `${realSlug}-${index + 1}` : `agent-${index + 1}`;
  let candidate = base;
  let suffix = 2;
  while (usedKeys.has(candidate) || reservedRealSlugs.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedKeys.add(candidate);
  return candidate;
}

function normalizeRawAgentArray(
  entries: readonly unknown[],
): NormalizedPreviewAgentsResult {
  let hasInvalidAgentEntry = false;
  const rawAgents: AgentPackageImportAgentItem[] = [];
  for (const entry of entries) {
    if (isPlainRecord(entry)) {
      rawAgents.push(entry as AgentPackageImportAgentItem);
    } else {
      hasInvalidAgentEntry = true;
    }
  }
  const reservedRealSlugs = new Set<string>();
  for (const item of rawAgents) {
    const slug = trimmedString(item.slug);
    if (slug) {
      reservedRealSlugs.add(slug);
    }
  }
  const usedKeys = new Set<string>();
  const validAgents: NormalizedPreviewAgent[] = rawAgents.map((item, idx) => {
    const itemManifest = isPlainRecord(item.manifest)
      ? item.manifest
      : undefined;
    const submissionSlug = trimmedString(item.slug) || undefined;
    const uiKey = allocateUniqueUiKey(
      submissionSlug,
      idx,
      usedKeys,
      reservedRealSlugs,
    );
    const agentType = item.agent_type ?? itemManifest?.agent_type ?? "general";
    return {
      uiKey,
      submissionSlug,
      hasValidIdentity: Boolean(submissionSlug),
      item: {
        ...item,
        slug: submissionSlug ?? "",
        agent_type: agentType,
        effective_conflict_policy:
          item.effective_conflict_policy ??
          (agentType === "anotherme" ? "merge_into_another_me" : "rename"),
      },
    };
  });
  return {
    agents: validAgents,
    hasInvalidAgentEntry,
  };
}

function normalizePreviewAgents(
  response: AgentPackageImportResponse | null | undefined,
): NormalizedPreviewAgentsResult {
  if (!isPlainRecord(response)) {
    return { agents: [], hasInvalidAgentEntry: false };
  }
  if (response.package_kind === "linger-agent-bundle") {
    if (response.agents === undefined || response.agents === null) {
      return { agents: [], hasInvalidAgentEntry: false };
    }
    if (!Array.isArray(response.agents)) {
      return { agents: [], hasInvalidAgentEntry: true };
    }
    return normalizeRawAgentArray(response.agents);
  }
  if (Array.isArray(response.agents)) {
    const normalized = normalizeRawAgentArray(response.agents);
    if (normalized.agents.length > 0 || normalized.hasInvalidAgentEntry) {
      return normalized;
    }
  } else if (response.agents !== undefined && response.agents !== null) {
    return { agents: [], hasInvalidAgentEntry: true };
  }
  if (!isPlainRecord(response.manifest)) {
    return { agents: [], hasInvalidAgentEntry: false };
  }
  const manifestName = trimmedString(response.manifest.name);
  if (!manifestName) {
    return { agents: [], hasInvalidAgentEntry: false };
  }
  return {
    agents: [
      {
        uiKey: "agent-1",
        submissionSlug: undefined,
        hasValidIdentity: true,
        item: {
          slug: "",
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
      },
    ],
    hasInvalidAgentEntry: false,
  };
}

function uniqueSubmissionSlugsOf(
  agents: readonly NormalizedPreviewAgent[],
): Set<string> {
  const counts = new Map<string, number>();
  for (const entry of agents) {
    if (entry.submissionSlug) {
      counts.set(
        entry.submissionSlug,
        (counts.get(entry.submissionSlug) ?? 0) + 1,
      );
    }
  }
  const unique = new Set<string>();
  for (const [slug, count] of counts) {
    if (count === 1) {
      unique.add(slug);
    }
  }
  return unique;
}

export function normalizeWorkspacePreview(
  preview: AgentPackageWorkspacePreview | null | undefined,
): NormalizedWorkspacePreview | null {
  if (!isPlainRecord(preview)) {
    return null;
  }
  const hasPersonalProfile = strictBool(preview.has_personal_profile);
  const hasUserMemory = strictBool(preview.has_user_memory);
  const hasMyRules = strictBool(preview.has_my_rules);
  const myRulesCount = strictNonNegativeInt(preview.my_rules_count);
  const hasAccountProfile = strictBool(preview.has_account_profile);
  const hasVoiceSettings = strictBool(preview.has_voice_settings);
  const systemModelRoutesCount = strictNonNegativeInt(
    preview.system_model_routes_count,
  );
  const hasPrivacyRouter = strictBool(preview.has_privacy_router);
  const hasClientPreferences = strictBool(preview.has_client_preferences);
  const sharedMcpsCount = strictNonNegativeInt(preview.shared_mcps_count);

  const hasPersonalSection = hasPersonalProfile || hasUserMemory;
  const hasMyRulesSection = hasMyRules || myRulesCount > 0;
  const hasAccountSettingsSection =
    hasAccountProfile ||
    hasVoiceSettings ||
    systemModelRoutesCount > 0 ||
    hasPrivacyRouter ||
    hasClientPreferences ||
    sharedMcpsCount > 0;
  const hasAnyContent =
    hasPersonalSection || hasMyRulesSection || hasAccountSettingsSection;

  return {
    hasPersonalProfile,
    hasUserMemory,
    hasMyRules,
    myRulesCount,
    hasAccountProfile,
    hasVoiceSettings,
    systemModelRoutesCount,
    hasPrivacyRouter,
    hasClientPreferences,
    sharedMcpsCount,
    hasPersonalSection,
    hasMyRulesSection,
    hasAccountSettingsSection,
    hasAnyContent,
  };
}

function resolveDefaultGlobalRuntime(
  response: AgentPackageImportResponse | null,
  computers: readonly AgentPackageTargetComputer[],
  current?: TargetRuntimeDraft,
): TargetRuntimeDraft {
  if (current && isCompleteRuntimeDraft(current)) {
    const resolvedCurrent = resolveDraftForComputer(computers, current);
    if (isCompleteRuntimeDraft(resolvedCurrent)) {
      return resolvedCurrent;
    }
  }
  const agents = response ? normalizePreviewAgents(response).agents : [];
  const firstResolved = agents.find(
    (entry) => entry.item.runtime_resolution?.status === "resolved",
  )?.item.runtime_resolution;
  return resolveDraftForComputer(computers, {
    computerId: current?.computerId || firstResolved?.computer_id,
    workspaceGrantId:
      current?.workspaceGrantId || firstResolved?.workspace_grant_id,
    runtimeType: current?.runtimeType || firstResolved?.runtime_type,
    model: current?.model || firstResolved?.model,
    reasoningEffort:
      current?.reasoningEffort || firstResolved?.reasoning_effort,
  });
}

export function AgentPackageImportView({ tenantId }: { tenantId: string }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useWorkspaceInterfaceMode();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identityQuery.data?.account?.id;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);

  // Import write locks stay held at the tenant scope until the originating request
  // finishes, so switching tabs and remounting cannot start a concurrent write.
  const subscribeImportLock = useCallback(
    (onStoreChange: () => void) =>
      subscribeTenantImportLock(tenantId, onStoreChange),
    [tenantId],
  );
  const importInFlight = useSyncExternalStore(
    subscribeImportLock,
    () => isTenantImportLocked(tenantId),
    () => false,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
    };
  }, []);

  const [file, setFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [passphrasePrompt, setPassphrasePrompt] = useState<
    null | "required" | "invalid"
  >(null);

  const [previewBusy, setPreviewBusy] = useState(false);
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
  const [agentDrafts, setAgentDrafts] = useState<
    Record<string, AgentDraftEntry>
  >({});

  // Sandbox 3-turn trial modal state (single plaintext packages only)
  const [trialOpen, setTrialOpen] = useState(false);
  const [trialInitialPrompt, setTrialInitialPrompt] = useState<string | null>(
    null,
  );

  const availableComputers = useMemo(
    () =>
      Array.isArray(preview?.available_computers)
        ? preview.available_computers.filter(
            (computer): computer is AgentPackageTargetComputer =>
              isPlainRecord(computer) &&
              trimmedString(computer.computer_id).length > 0,
          )
        : [],
    [preview?.available_computers],
  );

  const previewAgentsResult = useMemo(
    () => normalizePreviewAgents(preview),
    [preview],
  );
  const previewAgents = previewAgentsResult.agents;

  const previewManifest = isPlainRecord(preview?.manifest)
    ? preview.manifest
    : undefined;
  const previewPlan = isPlainRecord(preview?.plan) ? preview.plan : undefined;
  const normalizedWorkspace = useMemo(
    () => normalizeWorkspacePreview(preview?.workspace_preview),
    [preview?.workspace_preview],
  );
  const isMultiAgentBundle =
    preview?.package_kind === "linger-agent-bundle" || previewAgents.length > 1;
  const hasWorkspaceModule = Boolean(normalizedWorkspace?.hasAnyContent);
  const hasInvalidAgentSlugs = useMemo(() => {
    if (previewAgentsResult.hasInvalidAgentEntry) {
      return true;
    }
    const seenSlugs = new Set<string>();
    for (const entry of previewAgents) {
      if (!entry.hasValidIdentity) {
        return true;
      }
      if (entry.submissionSlug) {
        if (seenSlugs.has(entry.submissionSlug)) {
          return true;
        }
        seenSlugs.add(entry.submissionSlug);
      }
    }
    return false;
  }, [previewAgents, previewAgentsResult.hasInvalidAgentEntry]);
  const previewSchemaVersion =
    trimmedString(preview?.schema_version) ||
    trimmedString(previewManifest?.schema_version);
  const previewDemoPrompts = Array.isArray(previewManifest?.demo_prompts)
    ? previewManifest.demo_prompts.filter(
        (prompt): prompt is string =>
          typeof prompt === "string" && prompt.trim().length > 0,
      )
    : [];
  const planStripped = Array.isArray(previewPlan?.stripped)
    ? previewPlan.stripped.filter((item) => isPlainRecord(item))
    : [];
  const planWarnings = Array.isArray(previewPlan?.warnings)
    ? previewPlan.warnings.filter(
        (warning): warning is string =>
          typeof warning === "string" && warning.trim().length > 0,
      )
    : [];

  function seedDraftsFromPreview(response: AgentPackageImportResponse) {
    const { agents } = normalizePreviewAgents(response);
    const uniqueSlugs = uniqueSubmissionSlugsOf(agents);
    const computers = Array.isArray(response.available_computers)
      ? response.available_computers
      : [];
    const nextDrafts: Record<string, AgentDraftEntry> = {};
    for (const entry of agents) {
      const resolution = entry.item.runtime_resolution;
      nextDrafts[entry.uiKey] = {
        uniqueSubmissionSlug:
          entry.submissionSlug && uniqueSlugs.has(entry.submissionSlug)
            ? entry.submissionSlug
            : undefined,
        draft: {
          include: true,
          name: "",
          conflictPolicy: entry.item.effective_conflict_policy,
          useCustomRuntime: false,
          runtime: resolveDraftForComputer(computers, {
            computerId: resolution?.computer_id,
            workspaceGrantId: resolution?.workspace_grant_id,
            runtimeType: resolution?.runtime_type,
            model: resolution?.model,
            reasoningEffort: resolution?.reasoning_effort,
          }),
        },
      };
    }
    setAgentDrafts(nextDrafts);
    setGlobalRuntimeOverride(resolveDefaultGlobalRuntime(response, computers));
    setUseGlobalRuntimeOverride(false);
  }

  function hydrateDraftsFromPreview(response: AgentPackageImportResponse) {
    const { agents } = normalizePreviewAgents(response);
    const nextUniqueSlugs = uniqueSubmissionSlugsOf(agents);
    const computers = Array.isArray(response.available_computers)
      ? response.available_computers
      : [];
    setAgentDrafts((prev) => {
      // Only carry drafts across refreshes when both previews identify the agent
      // by the same unique real slug, preventing synthetic uiKeys from colliding.
      const prevByUniqueSlug = new Map<string, PerAgentImportDraft>();
      for (const prevEntry of Object.values(prev)) {
        if (prevEntry.uniqueSubmissionSlug) {
          prevByUniqueSlug.set(prevEntry.uniqueSubmissionSlug, prevEntry.draft);
        }
      }
      const nextDrafts: Record<string, AgentDraftEntry> = {};
      for (const entry of agents) {
        const nextUniqueSlug =
          entry.submissionSlug && nextUniqueSlugs.has(entry.submissionSlug)
            ? entry.submissionSlug
            : undefined;
        const existing = nextUniqueSlug
          ? prevByUniqueSlug.get(nextUniqueSlug)
          : undefined;
        const resolution = entry.item.runtime_resolution;
        const resolutionSeed: TargetRuntimeDraft = {
          computerId: resolution?.computer_id,
          workspaceGrantId: resolution?.workspace_grant_id,
          runtimeType: resolution?.runtime_type,
          model: resolution?.model,
          reasoningEffort: resolution?.reasoning_effort,
        };
        if (!existing) {
          nextDrafts[entry.uiKey] = {
            uniqueSubmissionSlug: nextUniqueSlug,
            draft: {
              include: true,
              name: "",
              conflictPolicy: entry.item.effective_conflict_policy,
              useCustomRuntime: false,
              runtime: resolveDraftForComputer(computers, resolutionSeed),
            },
          };
          continue;
        }
        const nextRuntime = isCompleteRuntimeDraft(existing.runtime)
          ? resolveDraftForComputer(computers, existing.runtime)
          : resolveDraftForComputer(computers, {
              computerId:
                existing.runtime.computerId || resolutionSeed.computerId,
              workspaceGrantId:
                existing.runtime.workspaceGrantId ||
                resolutionSeed.workspaceGrantId,
              runtimeType:
                existing.runtime.runtimeType || resolutionSeed.runtimeType,
              model: existing.runtime.model || resolutionSeed.model,
              reasoningEffort:
                existing.runtime.reasoningEffort ||
                resolutionSeed.reasoningEffort,
            });
        nextDrafts[entry.uiKey] = {
          uniqueSubmissionSlug: nextUniqueSlug,
          draft: {
            ...existing,
            runtime: nextRuntime,
          },
        };
      }
      return nextDrafts;
    });
    setGlobalRuntimeOverride((prev) =>
      resolveDefaultGlobalRuntime(response, computers, prev),
    );
  }

  async function runDryRun(
    targetFile: File,
    effectivePassphrase?: string,
    preserveDrafts = false,
  ) {
    const epoch = requestEpochRef.current + 1;
    requestEpochRef.current = epoch;
    setPreviewBusy(true);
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

      if (!isPlainRecord(outcome.response)) {
        setPreview(null);
        setPassphrasePrompt(null);
        setErrorMessage(t(m.genericError));
        return;
      }

      setPassphrasePrompt(null);
      setPreview(outcome.response);
      if (!preserveDrafts) {
        seedDraftsFromPreview(outcome.response);
      } else {
        hydrateDraftsFromPreview(outcome.response);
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
      if (requestEpochRef.current === epoch && mountedRef.current) {
        setPreviewBusy(false);
      }
    }
  }

  function handleSelectFile(picked: File | null) {
    requestEpochRef.current += 1;
    setPreviewBusy(false);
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
    setGlobalRuntimeOverride({});
    setUseGlobalRuntimeOverride(false);
    if (picked) {
      void runDryRun(picked);
    }
  }

  function updateAgentDraft(
    draftKey: string,
    updater: (current: PerAgentImportDraft) => PerAgentImportDraft,
  ) {
    setAgentDrafts((prev) => {
      const existing = prev[draftKey];
      if (!existing) return prev;
      return {
        ...prev,
        [draftKey]: {
          ...existing,
          draft: updater(existing.draft),
        },
      };
    });
  }

  const includedAgents = previewAgents.filter(
    (entry) => agentDrafts[entry.uiKey]?.draft.include ?? true,
  );

  const hasAnyNeedsSetupAgent = includedAgents.some((entry) => {
    const { item } = entry;
    const draft = agentDrafts[entry.uiKey]?.draft;
    const effectivePolicy =
      draft?.conflictPolicy ?? item.effective_conflict_policy;
    if (effectivePolicy === "skip") return false;
    if (draft?.useCustomRuntime) {
      return !isCompleteRuntimeDraft(draft.runtime);
    }
    if (useGlobalRuntimeOverride) {
      return !isCompleteRuntimeDraft(globalRuntimeOverride);
    }
    const draftName = trimmedString(draft?.name);
    const existingName =
      trimmedString(item.existing_agent_name) ||
      trimmedString(
        isPlainRecord(item.manifest) ? item.manifest.name : undefined,
      );
    const renamedAwayFromExisting =
      Boolean(draftName) &&
      draftName.toLowerCase() !== existingName.toLowerCase();
    if (
      item.conflict_detected &&
      !renamedAwayFromExisting &&
      (effectivePolicy === "merge_into_another_me" ||
        effectivePolicy === "overwrite")
    ) {
      return false;
    }
    const resolution = isPlainRecord(item.runtime_resolution)
      ? item.runtime_resolution
      : undefined;
    return resolution?.status !== "resolved";
  });

  const effectiveImportPersonalProfile = Boolean(
    normalizedWorkspace?.hasPersonalSection && importPersonalProfile,
  );
  const effectiveImportMyRules = Boolean(
    normalizedWorkspace?.hasMyRulesSection && importMyRules,
  );
  const effectiveImportAccountSettings = Boolean(
    normalizedWorkspace?.hasAccountSettingsSection && importAccountSettings,
  );

  const anyWorkspaceSelected =
    effectiveImportPersonalProfile ||
    effectiveImportMyRules ||
    effectiveImportAccountSettings;

  const hasAnythingToImport =
    includedAgents.some(
      (entry) =>
        (agentDrafts[entry.uiKey]?.draft.conflictPolicy ??
          entry.item.effective_conflict_policy) !== "skip",
    ) || anyWorkspaceSelected;

  const canConfirmImport =
    Boolean(file) &&
    Boolean(preview) &&
    !blocked &&
    !passphrasePrompt &&
    !previewBusy &&
    !importInFlight &&
    !hasInvalidAgentSlugs &&
    hasAnythingToImport &&
    !hasAnyNeedsSetupAgent;

  const canTrySandbox =
    Boolean(file) &&
    Boolean(preview) &&
    Boolean(previewManifest) &&
    !preview?.encrypted &&
    !hasInvalidAgentSlugs &&
    preview?.package_kind !== "linger-agent-bundle" &&
    previewAgents.length === 1;

  async function handleConfirmImport() {
    if (
      !file ||
      !preview ||
      !canConfirmImport ||
      hasInvalidAgentSlugs ||
      !acquireTenantImportLock(tenantId)
    ) {
      return;
    }
    const lockedTenantId = tenantId;
    const epoch = requestEpochRef.current + 1;
    requestEpochRef.current = epoch;
    setBlocked(null);
    setErrorMessage(null);

    try {
      const overrides: AgentPackageAgentOverride[] = previewAgents.flatMap(
        (entry) => {
          if (!entry.submissionSlug) {
            return [];
          }
          const draft = agentDrafts[entry.uiKey]?.draft;
          const override: AgentPackageAgentOverride = {
            slug: entry.submissionSlug,
            include: draft?.include ?? true,
            conflict_policy:
              draft?.conflictPolicy ?? entry.item.effective_conflict_policy,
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
          return [override];
        },
      );

      const singleAgent = !isMultiAgentBundle ? previewAgents[0] : undefined;
      const singleDraft = singleAgent
        ? agentDrafts[singleAgent.uiKey]?.draft
        : undefined;
      const effectiveGlobalRuntime = singleDraft?.useCustomRuntime
        ? singleDraft.runtime
        : useGlobalRuntimeOverride
          ? globalRuntimeOverride
          : undefined;

      const outcome = await importAgentPackage(client, lockedTenantId, {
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
        importPersonalProfile: effectiveImportPersonalProfile,
        importMyRules: effectiveImportMyRules,
        importAccountSettings: effectiveImportAccountSettings,
        agentOverrides: isMultiAgentBundle ? overrides : undefined,
      });

      if (requestEpochRef.current !== epoch) return;

      if (outcome.blocked) {
        setBlocked(outcome.response);
        return;
      }
      if (outcome.passphraseError) {
        setPassphrasePrompt(outcome.passphraseError);
        return;
      }

      if (!isPlainRecord(outcome.response)) {
        setErrorMessage(t(m.genericError));
        return;
      }

      const restoredPrefs = await applyImportedClientPreferences(
        outcome.response.workspace_import?.client_preferences,
        {
          accountId,
          chooseInterfaceMode: interfaceMode?.choose,
        },
      );
      if (requestEpochRef.current !== epoch) return;

      await invalidatePostImportCaches(queryClient, lockedTenantId);
      if (requestEpochRef.current !== epoch) return;

      setAppliedPrefs(restoredPrefs);
      setCompleted(outcome.response);
    } catch (error) {
      if (requestEpochRef.current !== epoch) return;
      setErrorMessage(
        error instanceof Error && error.message
          ? error.message
          : t(m.genericError),
      );
    } finally {
      releaseTenantImportLock(lockedTenantId);
    }
  }

  function resetAll() {
    requestEpochRef.current += 1;
    setPreviewBusy(false);
    setFile(null);
    setPassphrase("");
    setPassphrasePrompt(null);
    setPreview(null);
    setCompleted(null);
    setAppliedPrefs([]);
    setBlocked(null);
    setErrorMessage(null);
    setAgentDrafts({});
    setGlobalRuntimeOverride({});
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
              disabled={previewBusy || importInFlight}
              onClick={() => fileInputRef.current?.click()}
              size="compact"
              tone={file ? "secondary" : "primary"}
              type="button"
            >
              {t(file ? m.changeFileAction : m.chooseFileAction)}
            </Button>
            {file && !passphrasePrompt ? (
              <Button
                disabled={previewBusy || importInFlight}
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
      {previewBusy ? (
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
              disabled={!passphrase || previewBusy}
              loading={previewBusy}
              size="compact"
              tone="primary"
              type="submit"
            >
              {t(
                previewBusy ? m.unlockingPreviewAction : m.unlockPreviewAction,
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
              {previewSchemaVersion ? (
                <span className="rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {t(m.schemaVersionBadge, {
                    version: previewSchemaVersion,
                  })}
                </span>
              ) : null}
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

          {/* Empty / Malformed Preview Notice */}
          {previewAgents.length === 0 && !hasWorkspaceModule ? (
            <div
              className="flex items-start gap-2.5 rounded-2xl border border-border bg-card p-4 text-xs shadow-outline"
              data-testid="agent-package-empty-preview"
              role="status"
            >
              <Icon
                className="mt-0.5 shrink-0 text-muted-foreground"
                icon={Alert02Icon}
                size={15}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium text-foreground">
                  {t(m.importEmptyPreviewTitle)}
                </p>
                <p className="leading-relaxed text-muted-foreground">
                  {t(m.importEmptyPreviewBody)}
                </p>
              </div>
            </div>
          ) : null}

          {/* Invalid / Colliding Agent Identifiers Notice */}
          {hasInvalidAgentSlugs ? (
            <div
              className="flex items-start gap-2.5 rounded-2xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-4 text-xs"
              data-testid="agent-package-invalid-agents-notice"
              role="alert"
            >
              <Icon
                className="mt-0.5 shrink-0 text-(--app-status-danger-text)"
                icon={Alert02Icon}
                size={15}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium text-(--app-status-danger-text)">
                  {t(m.importInvalidAgentsTitle)}
                </p>
                <p className="leading-relaxed text-app-body">
                  {t(m.importInvalidAgentsBody)}
                </p>
              </div>
            </div>
          ) : null}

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
                    disabled={previewBusy || importInFlight}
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
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setUseGlobalRuntimeOverride(checked);
                      if (checked) {
                        setGlobalRuntimeOverride((current) =>
                          resolveDefaultGlobalRuntime(
                            preview,
                            availableComputers,
                            current,
                          ),
                        );
                      }
                    }}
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
                {previewAgents.map((entry) => {
                  const draft: PerAgentImportDraft = agentDrafts[entry.uiKey]
                    ?.draft ?? {
                    include: true,
                    name: "",
                    conflictPolicy: entry.item.effective_conflict_policy,
                    useCustomRuntime: false,
                    runtime: {},
                  };
                  return (
                    <AgentPackageImportAgentCard
                      availableComputers={availableComputers}
                      draft={draft}
                      draftKey={entry.uiKey}
                      globalRuntimeOverride={globalRuntimeOverride}
                      isMultiAgentBundle={isMultiAgentBundle}
                      item={entry.item}
                      key={entry.uiKey}
                      onUpdateDraft={updateAgentDraft}
                      useGlobalRuntimeOverride={useGlobalRuntimeOverride}
                    />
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
                  disabled={!file || previewBusy || importInFlight}
                  onClick={() => {
                    if (
                      !file ||
                      previewBusy ||
                      importInFlight ||
                      isTenantImportLocked(tenantId)
                    ) {
                      return;
                    }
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
                  {(previewDemoPrompts.length > 0
                    ? previewDemoPrompts.slice(
                        0,
                        MAX_AGENT_PACKAGE_DEMO_PROMPTS,
                      )
                    : [t(m.trialDefaultPrompt1), t(m.trialDefaultPrompt2)]
                  ).map((prompt, idx) => (
                    <button
                      className="max-w-full rounded-full border border-border bg-muted/35 px-2.5 py-1 text-left text-[11px] text-foreground transition-colors hover:border-border-hover hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [overflow-wrap:anywhere]"
                      data-testid={`agent-package-blind-box-starter-${idx}`}
                      disabled={!file || previewBusy || importInFlight}
                      key={`${prompt}-${idx}`}
                      onClick={() => {
                        if (
                          !file ||
                          previewBusy ||
                          importInFlight ||
                          isTenantImportLocked(tenantId)
                        ) {
                          return;
                        }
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
          {hasWorkspaceModule && normalizedWorkspace ? (
            <SettingsSection title={t(m.workspacePreviewHeading)}>
              <SettingsCard divided={false}>
                <div
                  className="space-y-4 p-4 text-xs"
                  data-testid="agent-package-workspace-preview"
                >
                  <div className="space-y-2">
                    {normalizedWorkspace.hasPersonalSection ? (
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

                    {normalizedWorkspace.hasMyRulesSection ? (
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
                            count: normalizedWorkspace.myRulesCount,
                          })}
                        </span>
                      </label>
                    ) : null}

                    {normalizedWorkspace.hasAccountSettingsSection ? (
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
                          {normalizedWorkspace.hasAccountProfile ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgeAccountProfile)}
                            </span>
                          ) : null}
                          {normalizedWorkspace.hasVoiceSettings ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgeVoice)}
                            </span>
                          ) : null}
                          {normalizedWorkspace.systemModelRoutesCount > 0 ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5 tabular-nums">
                              {t(m.workspaceBadgeSystemModels, {
                                count:
                                  normalizedWorkspace.systemModelRoutesCount,
                              })}
                            </span>
                          ) : null}
                          {normalizedWorkspace.hasPrivacyRouter ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgePrivacyRouter)}
                            </span>
                          ) : null}
                          {normalizedWorkspace.hasClientPreferences ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5">
                              {t(m.workspaceBadgeClientPrefs)}
                            </span>
                          ) : null}
                          {normalizedWorkspace.sharedMcpsCount > 0 ? (
                            <span className="rounded-md bg-muted/65 px-2 py-0.5 tabular-nums">
                              {t(m.workspaceBadgeSharedMcps, {
                                count: normalizedWorkspace.sharedMcpsCount,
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
          {planStripped.length > 0 || planWarnings.length > 0 ? (
            <div className="space-y-3 rounded-2xl border border-border bg-card p-4 text-xs shadow-outline">
              {planStripped.length > 0 ? (
                <div>
                  <p className="font-medium text-foreground">
                    {t(m.planStrippedHeading)}
                  </p>
                  <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                    {planStripped.map((item, idx) => {
                      const kind = safeString(item.kind);
                      const name = safeString(item.name);
                      const reason = safeString(item.reason);
                      return (
                        <li
                          className="[overflow-wrap:anywhere]"
                          key={`${kind}-${name}-${idx}`}
                        >
                          <span className="font-medium text-foreground">
                            {name}
                          </span>
                          {reason ? ` — ${reason}` : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}

              {planWarnings.length > 0 ? (
                <div>
                  <p className="flex items-center gap-1.5 font-medium text-(--app-status-warning-text)">
                    <Icon icon={Alert02Icon} size={13} />
                    {t(m.planWarningsHeading)}
                  </p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-(--app-status-warning-text)">
                    {planWarnings.map((warning, idx) => (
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
            {hasInvalidAgentSlugs ? (
              <p className="text-xs text-(--app-status-danger-text)">
                {t(m.importInvalidAgentsTitle)}
              </p>
            ) : !hasAnythingToImport ? (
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
              loading={importInFlight}
              onClick={() => void handleConfirmImport()}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={Upload01Icon} size={13} />
              {t(importInFlight ? m.importingAction : m.confirmImportAction)}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Stateless 3-turn sandbox trial modal */}
      {trialOpen && file && canTrySandbox ? (
        <AgentPackageTrialModal
          canImport={canConfirmImport}
          file={file}
          initialManifest={previewManifest ?? null}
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
