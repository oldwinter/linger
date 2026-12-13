import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ComputerIcon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";
import { chooseLocalAgentPlacement } from "@linger/service-kit/agent-defaults";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import {
  appNames,
  runtimeStatusLabels,
} from "@/features/local-computer/computer-readiness";
import { ComputerSetupInstructions } from "@/features/local-computer/computer-setup-instructions";
import { computerSetupMessages } from "@/features/local-computer/computer-setup.messages";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { DesktopComputerSetup } from "@/features/local-computer/desktop-computer-setup";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { LocalRuntimeAuthenticationGuidance } from "@/features/local-computer/local-runtime-authentication-guidance";
import { LocalRuntimeInstallGuidance } from "@/features/local-computer/local-runtime-install-guidance";
import { LocalRuntimeUpdateGuidance } from "@/features/local-computer/local-runtime-update-guidance";
import {
  classifyPiLocalModelsState,
  piAuthRequiredStatusMessage,
  PiRuntimeSetupGuidance,
} from "@/features/local-computer/pi-runtime-setup-guidance";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { ServerConnection } from "@/features/local-computer/server-connection";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import { createAgentMessages } from "@/features/rooms/create-agent.messages";
import { formatRuntimeModel } from "@/features/rooms/members/runtime-model-label";
import {
  ChoiceLabel,
  ComputerStatus,
  hasMultipleLocalPiEngines,
  localPiModelMap,
  RuntimeModelOption,
  RuntimeModelTriggerLabel,
  SettingSelect,
  StatusDot,
} from "@/features/rooms/members/runtime-setting-rows";
import {
  normalizeLocalPiModel,
  reasoningEffortLabel,
} from "@/features/rooms/members/use-agent-model-selection";
import { writeRoomComposerDraft } from "@/features/rooms/room-drafts";
import { roomChatPath } from "@/features/rooms/room-routes";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  commitReuseExperienceHandoff,
  createHelperWithPlacement,
  previewHelperHandoff,
  updateHelperProfile,
} from "./helper-contract";
import {
  buildReuseExperienceDraft,
  computePurposeChangeImpact,
  findSimilarHelpers,
  HELPER_PURPOSES,
  recommendHelperPurpose,
  type HelperProfileSummary,
  type HelperPurpose,
} from "./helper-model";
import {
  HELPER_PURPOSE_META,
  HelperPurposeIconTile,
} from "./helper-purpose-badge";
import { helperSurfaceMessages as sm } from "./helper-surface.messages";
import { helpersMessages as m } from "./helpers.messages";

const PURPOSE_DIALOG_COPY = {
  goal: {
    description: m.purposeGoalDesc,
    followUpLabel: m.followUpGoalLabel,
    followUpPlaceholder: m.followUpGoalPlaceholder,
  },
  ongoing: {
    description: m.purposeOngoingDesc,
    followUpLabel: m.followUpOngoingLabel,
    followUpPlaceholder: m.followUpOngoingPlaceholder,
  },
  reference: {
    description: m.purposeReferenceDesc,
    followUpLabel: m.followUpReferenceLabel,
    followUpPlaceholder: m.followUpReferencePlaceholder,
  },
} as const;

const LOCAL_RUNTIME_LABELS: Record<TeamHubLocalRuntimeType, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
};

export interface HelperEditTarget {
  readonly actorId: string;
  readonly name: string;
  readonly description: string;
  readonly purpose?: HelperPurpose;
  readonly expectation?: string;
  readonly instructions: string;
  readonly configurationRevision: number;
  readonly isWorking?: boolean;
  readonly enabledRoutines?: readonly TeamHubRoutine[];
}

export interface HelperReuseSource {
  readonly actorId: string;
  readonly name: string;
  readonly experienceCandidates: readonly string[];
}

export function HelperCreateEditDialog({
  accountId,
  editTarget,
  existingHelpers = [],
  mode,
  onClose,
  onOpenAdvancedTemplates,
  onSaved,
  reuseSource,
  tenantId,
}: {
  readonly accountId?: string;
  readonly editTarget?: HelperEditTarget;
  readonly existingHelpers?: readonly HelperProfileSummary[];
  readonly mode: "create" | "edit" | "reuse";
  readonly onClose: () => void;
  readonly onOpenAdvancedTemplates?: () => void;
  readonly onSaved?: (result: { actorId: string; roomId?: string }) => void;
  readonly reuseSource?: HelperReuseSource;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const t = useT();
  const formId = useId();
  const intentInputRef = useRef<HTMLTextAreaElement>(null);

  const isEdit = mode === "edit" && Boolean(editTarget);
  const isReuse = mode === "reuse" && Boolean(reuseSource);
  const needsPlacement = !isEdit;

  const [intent, setIntent] = useState(() =>
    isEdit ? (editTarget?.description ?? "") : "",
  );
  const [purpose, setPurpose] = useState<HelperPurpose>(() =>
    isEdit ? (editTarget?.purpose ?? "goal") : "goal",
  );
  const [manualPurpose, setManualPurpose] = useState<boolean>(
    isEdit || isReuse,
  );
  const [name, setName] = useState(() =>
    isEdit ? (editTarget?.name ?? "") : "",
  );
  const [nameManuallyEdited, setNameManuallyEdited] = useState<boolean>(isEdit);
  const [expectationsByPurpose, setExpectationsByPurpose] = useState<
    Record<HelperPurpose, string>
  >(() => ({
    goal:
      isEdit && (editTarget?.purpose ?? "goal") === "goal"
        ? (editTarget?.expectation ?? "")
        : "",
    ongoing:
      isEdit && editTarget?.purpose === "ongoing"
        ? (editTarget?.expectation ?? "")
        : "",
    reference:
      isEdit && editTarget?.purpose === "reference"
        ? (editTarget?.expectation ?? "")
        : "",
  }));

  const reusePreviewQuery = useQuery({
    queryKey: [
      "teamhub",
      tenantId,
      "agent",
      reuseSource?.actorId ?? "",
      "handoff-preview-new",
    ],
    queryFn: () =>
      previewHelperHandoff(client, {
        mode: "to_new_helper",
        sourceAgentActorId: reuseSource!.actorId,
        tenantId,
      }),
    enabled:
      isReuse &&
      Boolean(reuseSource?.actorId) &&
      typeof client.api?.POST === "function",
    retry: false,
    staleTime: 30_000,
  });

  // Reuse mode: explicit user-selected experience entries (none carried silently)
  const reuseCandidates = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const raw of reuseSource?.experienceCandidates ?? []) {
      const trimmed = raw.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        list.push(trimmed);
      }
    }
    for (const candidate of reusePreviewQuery.data?.candidate_items ?? []) {
      const label = candidate.content.trim()
        ? `${candidate.title.trim()}: ${candidate.content.trim()}`
        : candidate.title.trim();
      if (label && !seen.has(label)) {
        seen.add(label);
        list.push(label);
      }
    }
    return list;
  }, [reusePreviewQuery.data?.candidate_items, reuseSource]);
  const [selectedExperiences, setSelectedExperiences] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [customExperience, setCustomExperience] = useState("");

  // Purpose change confirmation step for Edit mode
  const [confirmConversion, setConfirmConversion] = useState(false);

  // Device / Runtime / Model placement (for Create & Reuse)
  const [deviceSettingsOpen, setDeviceSettingsOpen] = useState(false);
  const [computerId, setComputerId] = useState("");
  const [runtimeType, setRuntimeType] = useState<TeamHubLocalRuntimeType>();
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState<TeamHubAgentReasoningEffort>();

  const desktop = useDesktopComputer();
  const desktopComputerId = desktop?.status?.computerId;

  const computers = useQuery({
    queryKey: localComputersQueryKey(tenantId),
    queryFn: () => client.listTenantLocalComputers(tenantId),
    enabled: needsPlacement,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });

  const computerItems = useMemo(
    () =>
      (Array.isArray(computers.data?.items) ? computers.data.items : []).map(
        (computer) => ({
          ...computer,
          workspace_grants: Array.isArray(computer.workspace_grants)
            ? computer.workspace_grants
            : [],
          runtimes: (Array.isArray(computer.runtimes)
            ? computer.runtimes
            : []
          ).map((runtime) => ({
            ...runtime,
            models: Array.isArray(runtime.models) ? runtime.models : [],
          })),
        }),
      ),
    [computers.data?.items],
  );

  const placement = useMemo(
    () =>
      chooseLocalAgentPlacement(
        computers.isFetchedAfterMount && !computers.error ? computerItems : [],
        {
          computerId,
          preferredComputerId: desktopComputerId,
          runtimeType,
          modelId,
          effort,
        },
      ),
    [
      computerId,
      computerItems,
      computers.error,
      computers.isFetchedAfterMount,
      desktopComputerId,
      effort,
      modelId,
      runtimeType,
    ],
  );

  const selectableComputers = placement.computers;
  const selectedComputer = placement.computer;
  const selectedRuntime = placement.runtime;
  const modelOptions = placement.models;
  const selectedModel = placement.model;
  const selectedEffort = placement.effort;
  const selectedGrants = Array.isArray(selectedComputer?.workspace_grants)
    ? selectedComputer.workspace_grants
    : [];
  const selectedRuntimes = Array.isArray(selectedComputer?.runtimes)
    ? selectedComputer.runtimes
    : [];
  const allowedEfforts = selectedModel?.allowed_reasoning_effort ?? [];
  const placementPending =
    needsPlacement &&
    (computers.isPending ||
      (!computers.isFetchedAfterMount && computers.isFetching));
  const placementReady =
    !needsPlacement ||
    Boolean(
      selectedComputer && selectedRuntime && selectedModel && selectedGrants[0],
    );
  const setupNeeded =
    needsPlacement &&
    !placementPending &&
    !computers.error &&
    !selectableComputers.length;
  const loginRuntime =
    selectedRuntime?.status === "authentication_required"
      ? selectedRuntime
      : undefined;
  const piModelsComputerId = selectedComputer?.computer_id ?? "";
  const localModels = useQuery({
    ...localModelsQueryOptions(client, tenantId, piModelsComputerId),
    enabled: Boolean(
      needsPlacement &&
      piModelsComputerId &&
      (selectedRuntime?.type === "pi" ||
        selectedRuntimes.some(
          (runtime) =>
            runtime.type === "pi" &&
            runtime.status === "authentication_required",
        )),
    ),
  });
  const piModelsState = classifyPiLocalModelsState(localModels.data);
  const localPiModels =
    selectedRuntime?.type === "pi"
      ? localPiModelMap(localModels.data)
      : undefined;
  const showStandardEngine = hasMultipleLocalPiEngines(localPiModels);

  useEffect(() => {
    if (!isEdit) {
      intentInputRef.current?.focus();
    }
  }, [isEdit]);

  const similarHelpers = useMemo(
    () =>
      mode === "create" ? findSimilarHelpers(intent, existingHelpers, 2) : [],
    [existingHelpers, intent, mode],
  );

  const conversionImpact = useMemo(() => {
    if (!isEdit || !editTarget) return null;
    if (editTarget.purpose === purpose) return null;
    return computePurposeChangeImpact({
      currentPurpose: editTarget.purpose,
      enabledRoutinesCount: (editTarget.enabledRoutines ?? []).filter(
        (item) => item.enabled,
      ).length,
      isWorking: Boolean(editTarget.isWorking),
      nextPurpose: purpose,
    });
  }, [editTarget, isEdit, purpose]);

  const currentExpectation = expectationsByPurpose[purpose] ?? "";

  const confirmedReuseExperiences = useMemo(() => {
    const entries = [...selectedExperiences];
    if (customExperience.trim()) {
      entries.push(customExperience.trim());
    }
    return entries;
  }, [customExperience, selectedExperiences]);

  const mutation = useMutation({
    mutationFn: async () => {
      if (isEdit && editTarget) {
        const pausedOnPurposeChange = Boolean(
          conversionImpact?.willPauseRoutines,
        );
        const shouldPauseScheduleChange =
          !pausedOnPurposeChange &&
          editTarget.purpose === "ongoing" &&
          purpose === "ongoing" &&
          (editTarget.expectation ?? "").trim() !== currentExpectation.trim();
        await updateHelperProfile(client, queryClient, {
          agentId: editTarget.actorId,
          description: intent.trim(),
          existingInstructions: editTarget.instructions,
          expectation: currentExpectation.trim(),
          expectedConfigurationRevision: editTarget.configurationRevision,
          name: name.trim(),
          pauseEnabledRoutines: shouldPauseScheduleChange
            ? editTarget.enabledRoutines
            : undefined,
          pauseRoutinesOnPurposeChange: pausedOnPurposeChange,
          purpose,
          tenantId,
        });
        return { actorId: editTarget.actorId, roomId: undefined };
      }

      const firstGrant = selectedGrants[0];
      if (
        !selectedComputer ||
        !selectedRuntime ||
        !selectedModel ||
        !firstGrant
      ) {
        throw new Error(t(m.deviceSetupNeeded));
      }

      const placementInput = {
        computerId: selectedComputer.computer_id,
        model: selectedModel.id,
        reasoningEffort: selectedEffort,
        runtimeType: selectedRuntime.type,
        workspaceGrantId: firstGrant.grant_id,
      };

      if (isReuse && reuseSource) {
        const reuseDraft = buildReuseExperienceDraft({
          completionCriteria: currentExpectation,
          goalPrompt: intent,
          selectedExperiences: confirmedReuseExperiences,
          sourceHelperActorId: reuseSource.actorId,
          sourceHelperName: reuseSource.name,
        });
        const committed = await commitReuseExperienceHandoff(
          client,
          queryClient,
          {
            description: intent.trim(),
            expectation: currentExpectation.trim(),
            name: name.trim(),
            placement: placementInput,
            purpose,
            selectedItems: reuseDraft.confirmedExperiences.map((line) => ({
              content: line,
              source_kind: "custom" as const,
              title: line.slice(0, 80),
            })),
            sourceAgentActorId: reuseSource.actorId,
            tenantId,
          },
        );
        return { actorId: committed.actorId, roomId: committed.roomId };
      }

      return await createHelperWithPlacement(client, queryClient, {
        description: intent.trim(),
        expectation: currentExpectation.trim(),
        name: name.trim(),
        placement: placementInput,
        purpose,
        tenantId,
      });
    },
    onSuccess: async (result) => {
      onSaved?.(result);
      onClose();
      if (result.roomId) {
        await navigate(roomChatPath(tenantId, result.roomId), {
          state: { focusComposer: true },
        });
      }
    },
  });

  function handleIntentChange(nextValue: string) {
    setIntent(nextValue);
    if (mode === "create") {
      const rec = recommendHelperPurpose(nextValue);
      if (!manualPurpose) {
        setPurpose(rec.purpose);
      }
      if (!nameManuallyEdited) {
        setName(rec.suggestedName);
      }
    }
  }

  function handleUseExistingHelper(helper: HelperProfileSummary) {
    if (!helper.roomId) return;
    const trimmed = intent.trim();
    if (trimmed && accountId) {
      writeRoomComposerDraft(
        { accountId, roomId: helper.roomId, tenantId },
        {
          body: trimmed,
          documentContexts: [],
          documentReferences: [],
          mentions: [],
          skillReferences: [],
        },
      );
    }
    onClose();
    showToast({
      message: t(m.reusedHelperToast, { name: helper.name }),
      tone: "neutral",
    });
    void navigate(roomChatPath(tenantId, helper.roomId), {
      state: { focusComposer: true },
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || mutation.isPending) return;
    if (isEdit && editTarget?.isWorking) return;
    if (isEdit && conversionImpact && !confirmConversion) {
      setConfirmConversion(true);
      return;
    }
    mutation.mutate();
  }

  const canSubmit =
    name.trim().length > 0 &&
    intent.trim().length > 0 &&
    placementReady &&
    !(isEdit && editTarget?.isWorking) &&
    (!isReuse || confirmedReuseExperiences.length > 0);

  const errorMessage = mutation.error
    ? mutation.error instanceof TeamHubError && mutation.error.message
      ? mutation.error.message
      : t(isEdit ? m.saveFailed : m.createFailed)
    : null;

  const title = isEdit
    ? t(m.editHelperTitle)
    : isReuse
      ? t(m.reuseHelperTitle)
      : t(sm.createHelperTitle);

  const modelsLink = (text: string) => (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onClose}
      to={`/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(piModelsComputerId)}`}
    >
      {text}
    </Link>
  );

  // Purpose conversion confirmation step inside Edit mode
  if (confirmConversion && isEdit && editTarget && conversionImpact) {
    const fromLabel = editTarget.purpose
      ? t(HELPER_PURPOSE_META[editTarget.purpose].label)
      : t(sm.purposeUnclassified);
    const toLabel = t(HELPER_PURPOSE_META[purpose].label);
    return (
      <ModalDialog
        onClose={() => {
          if (!mutation.isPending) setConfirmConversion(false);
        }}
        size="sm"
        title={t(m.convertPurposeTitle)}
        footer={
          <>
            <Button
              disabled={mutation.isPending}
              onClick={() => setConfirmConversion(false)}
              tone="ghost"
              type="button"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              loading={mutation.isPending}
              onClick={() => mutation.mutate()}
              tone="primary"
              type="button"
            >
              {t(m.convertPurposeConfirm)}
            </Button>
          </>
        }
      >
        <div className="space-y-3 px-5 py-4 text-sm text-app-body">
          <p>
            {t(m.convertPurposeBody, {
              from: fromLabel,
              name: editTarget.name,
              to: toLabel,
            })}
          </p>
          <div className="space-y-1.5 rounded-xl border border-border bg-muted/45 px-3.5 py-3 text-xs leading-5 text-app-muted">
            <p>{t(m.convertPurposeNoteKeep)}</p>
            {conversionImpact.willPauseRoutines ? (
              <p className="font-medium text-(--app-status-warning-text)">
                {t(m.convertPurposeNotePauseReminders)}
              </p>
            ) : null}
          </div>
          {errorMessage ? (
            <p className="text-xs text-app-danger" role="alert">
              {errorMessage}
            </p>
          ) : null}
        </div>
      </ModalDialog>
    );
  }

  const purposeMeta = PURPOSE_DIALOG_COPY[purpose];
  const formattedModelLabel = selectedModel
    ? formatRuntimeModel(selectedModel, t).name
    : "";

  return (
    <ModalDialog
      onClose={() => {
        if (!mutation.isPending) onClose();
      }}
      size="md"
      title={title}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          {mode === "create" && onOpenAdvancedTemplates ? (
            <button
              className="text-xs text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => {
                onClose();
                onOpenAdvancedTemplates();
              }}
              type="button"
            >
              {t(m.advancedTemplatesLink)}
            </button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button
              disabled={mutation.isPending}
              onClick={onClose}
              tone="ghost"
              type="button"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              disabled={!canSubmit}
              form={formId}
              loading={mutation.isPending}
              tone="primary"
              type="submit"
            >
              {mutation.isPending
                ? t(isEdit ? m.savingHelper : m.creatingHelper)
                : t(
                    isEdit
                      ? m.saveChangesSubmit
                      : isReuse
                        ? m.reuseCreateSubmit
                        : m.createHelperSubmit,
                  )}
            </Button>
          </div>
        </div>
      }
    >
      <form
        className="space-y-4 px-5 py-4"
        data-testid="helper-create-edit-form"
        id={formId}
        onSubmit={handleSubmit}
      >
        {isEdit && editTarget?.isWorking ? (
          <div
            className="flex items-start gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3.5 py-2.5 text-xs text-(--app-status-warning-text)"
            role="status"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={AlertCircleIcon}
              size={14}
            />
            <span>{t(m.editBlockedRunning)}</span>
          </div>
        ) : null}

        {isReuse && reuseSource ? (
          <section
            aria-label={t(m.reuseCarryBannerTitle)}
            className="space-y-2.5 rounded-xl border border-border bg-muted/40 px-3.5 py-3"
          >
            <div className="flex items-start gap-2">
              <Icon
                className="mt-0.5 shrink-0 text-app-muted"
                icon={SparklesIcon}
                size={15}
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-app-ink">
                  {t(m.reuseCarryBannerTitle)}
                </p>
                <p className="mt-0.5 text-xs text-app-muted">
                  {t(m.reuseCarryBannerHint)}
                </p>
              </div>
            </div>
            {reuseCandidates.length > 0 ? (
              <div className="space-y-1.5 pt-1">
                <p className="text-2xs font-medium text-app-muted">
                  {t(m.reuseSelectHeading)}
                </p>
                {reuseCandidates.map((entry) => {
                  const checked = selectedExperiences.has(entry);
                  return (
                    <label
                      className="flex cursor-pointer items-start gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-2 text-xs text-app-body transition-colors hover:bg-app-hover"
                      key={entry}
                    >
                      <input
                        checked={checked}
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                        onChange={(event) => {
                          setSelectedExperiences((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(entry);
                            else next.delete(entry);
                            return next;
                          });
                        }}
                        type="checkbox"
                      />
                      <span className="min-w-0 flex-1 leading-5">{entry}</span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <label className="block space-y-1 pt-1">
                <span className="block text-xs font-medium text-app-ink">
                  {t(m.reuseCustomEntryLabel)}
                </span>
                <input
                  className="w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  maxLength={200}
                  onChange={(event) => setCustomExperience(event.target.value)}
                  placeholder={t(m.reuseCustomEntryPlaceholder)}
                  type="text"
                  value={customExperience}
                />
              </label>
            )}
          </section>
        ) : null}

        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.intentLabel)}
          </span>
          <textarea
            className="w-full resize-none rounded-xl border border-input bg-card px-3 py-2.5 text-sm leading-6 text-foreground placeholder:text-app-placeholder transition-colors hover:border-border-hover focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={240}
            onChange={(event) => handleIntentChange(event.target.value)}
            placeholder={t(m.intentPlaceholder)}
            ref={intentInputRef}
            rows={2}
            value={intent}
          />
        </label>

        <section className="space-y-2" aria-label={t(m.howToHelpHeading)}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-app-ink">
              {t(m.howToHelpHeading)}
            </span>
            <span className="text-2xs text-app-muted">
              {manualPurpose
                ? t(m.manuallyChosenBadge)
                : intent.trim() && mode === "create"
                  ? t(m.recommendedBadge)
                  : t(m.changeableHint)}
            </span>
          </div>
          <div
            className="grid grid-cols-3 gap-2 max-sm:grid-cols-1"
            role="group"
            aria-label={t(m.howToHelpHeading)}
          >
            {HELPER_PURPOSES.map((candidate) => {
              const meta = HELPER_PURPOSE_META[candidate];
              const selected = candidate === purpose;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    "relative flex flex-col items-start gap-2 rounded-xl border px-3 py-2.5 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:flex-row max-sm:items-center",
                    selected
                      ? "border-foreground/30 bg-accent shadow-xs"
                      : "border-border bg-card hover:border-border-hover hover:bg-app-hover",
                  )}
                  data-helper-purpose={candidate}
                  key={candidate}
                  onClick={() => {
                    setPurpose(candidate);
                    setManualPurpose(true);
                  }}
                  type="button"
                >
                  <HelperPurposeIconTile purpose={candidate} size="sm" />
                  <span className="min-w-0 flex-1 text-xs font-medium text-foreground">
                    {t(meta.label)}
                  </span>
                  {selected ? (
                    <span
                      aria-hidden="true"
                      className="text-foreground sm:absolute sm:top-2.5 sm:right-2.5"
                    >
                      <Icon icon={Tick02Icon} size={13} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <p className="text-xs leading-5 text-app-muted">
            {t(purposeMeta.description)}
          </p>
        </section>

        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(purposeMeta.followUpLabel)}
          </span>
          <input
            className="w-full rounded-xl border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder transition-colors hover:border-border-hover focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={140}
            onChange={(event) =>
              setExpectationsByPurpose((current) => ({
                ...current,
                [purpose]: event.target.value,
              }))
            }
            placeholder={t(purposeMeta.followUpPlaceholder)}
            type="text"
            value={currentExpectation}
          />
        </label>

        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.nicknameLabel)}
          </span>
          <input
            className="w-full rounded-xl border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder transition-colors hover:border-border-hover focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={40}
            onChange={(event) => {
              setName(event.target.value);
              setNameManuallyEdited(true);
            }}
            placeholder={t(m.nicknamePlaceholder)}
            type="text"
            value={name}
          />
        </label>

        {similarHelpers.length > 0 ? (
          <div
            className="space-y-1.5"
            data-testid="similar-helpers-suggestions"
          >
            {similarHelpers.map(({ helper }) => (
              <button
                className="flex w-full items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                key={helper.actorId}
                onClick={() => handleUseExistingHelper(helper)}
                type="button"
              >
                <HelperPurposeIconTile purpose={helper.purpose} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-foreground">
                    {t(m.similarHelperHeading, { name: helper.name })}
                  </span>
                  <span className="block truncate text-2xs text-app-muted">
                    {t(m.similarHelperHint)}
                  </span>
                </span>
                <Icon
                  className="shrink-0 text-app-muted"
                  icon={ArrowRight01Icon}
                  size={14}
                />
              </button>
            ))}
          </div>
        ) : null}

        {needsPlacement ? (
          <section className="rounded-xl border border-border bg-muted/30">
            {placementPending ? (
              <div className="flex items-center gap-2 px-3.5 py-2.5 text-xs text-app-muted">
                <Spinner size={13} />
                <span>{t(commonMessages.loading)}</span>
              </div>
            ) : computers.error ? (
              <div
                className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs text-app-danger"
                role="alert"
              >
                <span>{t(createAgentMessages.computersUnavailable)}</span>
                <Button
                  onClick={() => void computers.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(createAgentMessages.retry)}
                </Button>
              </div>
            ) : setupNeeded ? (
              <div className="space-y-3 px-3.5 py-3">
                {desktop ? (
                  <DesktopComputerSetup desktop={desktop} />
                ) : (
                  <>
                    <ComputerSetupInstructions
                      connected={false}
                      waitingForNewComputer={false}
                    />
                    <ServerConnection tenantId={tenantId} />
                  </>
                )}
              </div>
            ) : (
              <div>
                <button
                  aria-expanded={deviceSettingsOpen || !placementReady}
                  className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-xs text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setDeviceSettingsOpen((current) => !current)}
                  type="button"
                >
                  <Icon className="shrink-0" icon={ComputerIcon} size={14} />
                  <span className="min-w-0 flex-1 truncate">
                    {selectedComputer && selectedModel
                      ? t(m.deviceSummaryLabel, {
                          computer: selectedComputer.display_name,
                          model: formattedModelLabel,
                        })
                      : t(m.deviceSetupNeeded)}
                  </span>
                  <span className="shrink-0 text-2xs font-medium text-foreground">
                    {t(
                      deviceSettingsOpen || !placementReady
                        ? m.deviceSummaryHide
                        : m.deviceSummaryConfigure,
                    )}
                  </span>
                  <Icon
                    className={cn(
                      "shrink-0 transition-transform",
                      deviceSettingsOpen || !placementReady ? "rotate-180" : "",
                    )}
                    icon={ArrowDown01Icon}
                    size={13}
                  />
                </button>
                {deviceSettingsOpen || !placementReady ? (
                  <div className="space-y-1 border-t border-border px-2 pb-2.5 pt-1.5">
                    <SettingSelect
                      aria-label={t(createAgentMessages.computer)}
                      label={t(createAgentMessages.computer)}
                      onValueChange={(value) => {
                        setComputerId(value);
                        setRuntimeType(undefined);
                        setModelId("");
                        setEffort(undefined);
                      }}
                      placeholder={t(createAgentMessages.selectComputer)}
                      value={selectedComputer?.computer_id ?? ""}
                    >
                      {selectableComputers.map((computer) => (
                        <SelectItem
                          key={computer.computer_id}
                          triggerLabel={
                            <ChoiceLabel
                              name={computer.display_name}
                              status={<ComputerStatus computer={computer} />}
                            />
                          }
                          value={computer.computer_id}
                        >
                          <ChoiceLabel
                            name={computer.display_name}
                            status={
                              <ComputerStatus computer={computer} labelled />
                            }
                          />
                        </SelectItem>
                      ))}
                    </SettingSelect>
                    {selectedComputer ? (
                      <>
                        <SettingSelect
                          aria-label={t(createAgentMessages.runtime)}
                          disabled={!selectedRuntimes.length}
                          label={t(createAgentMessages.runtime)}
                          onValueChange={(value) => {
                            setRuntimeType(value as TeamHubLocalRuntimeType);
                            setModelId("");
                            setEffort(undefined);
                          }}
                          placeholder={t(createAgentMessages.noRuntimes)}
                          value={selectedRuntime?.type ?? ""}
                        >
                          {selectedRuntimes.map((runtime) => (
                            <SelectItem
                              key={runtime.type}
                              triggerLabel={
                                <ChoiceLabel
                                  leading={<RuntimeLogo type={runtime.type} />}
                                  name={LOCAL_RUNTIME_LABELS[runtime.type]}
                                />
                              }
                              value={runtime.type}
                            >
                              <ChoiceLabel
                                leading={<RuntimeLogo type={runtime.type} />}
                                name={LOCAL_RUNTIME_LABELS[runtime.type]}
                                status={
                                  <>
                                    <StatusDot
                                      tone={
                                        runtime.status === "ready"
                                          ? "ok"
                                          : "warn"
                                      }
                                    />
                                    {t(
                                      runtime.type === "pi" &&
                                        runtime.status ===
                                          "authentication_required"
                                        ? piAuthRequiredStatusMessage(
                                            piModelsState,
                                          )
                                        : runtimeStatusLabels[runtime.status],
                                    )}
                                  </>
                                }
                              />
                            </SelectItem>
                          ))}
                        </SettingSelect>
                        <SettingSelect
                          aria-label={t(createAgentMessages.model)}
                          disabled={!modelOptions.length}
                          label={t(createAgentMessages.model)}
                          onValueChange={(value) => {
                            setModelId(value);
                            setEffort(undefined);
                          }}
                          placeholder={t(createAgentMessages.noModels)}
                          popupClassName="runtime-model-select-popup"
                          value={selectedModel?.id ?? ""}
                        >
                          {modelOptions.map((model) => {
                            const formatted = formatRuntimeModel(model, t);
                            const localModel = localPiModels?.get(
                              normalizeLocalPiModel(model.id),
                            );
                            return (
                              <SelectItem
                                key={model.id}
                                triggerLabel={
                                  <RuntimeModelTriggerLabel
                                    formatted={formatted}
                                    localModel={localModel}
                                    showStandardEngine={showStandardEngine}
                                  />
                                }
                                value={model.id}
                              >
                                <RuntimeModelOption
                                  formatted={formatted}
                                  localModel={localModel}
                                  selected={model.id === selectedModel?.id}
                                  showStandardEngine={showStandardEngine}
                                />
                              </SelectItem>
                            );
                          })}
                        </SettingSelect>
                        {allowedEfforts.length > 0 ? (
                          <SettingSelect
                            aria-label={t(createAgentMessages.thinkingEffort)}
                            label={t(createAgentMessages.thinkingEffort)}
                            onValueChange={(value) => setEffort(value)}
                            placeholder={t(
                              createAgentMessages.effortNotSupported,
                            )}
                            value={selectedEffort ?? ""}
                          >
                            {allowedEfforts.map((value) => (
                              <SelectItem key={value} value={value}>
                                {reasoningEffortLabel(value, t)}
                              </SelectItem>
                            ))}
                          </SettingSelect>
                        ) : null}
                        {!selectedModel && !loginRuntime ? (
                          <div className="px-2 pt-1">
                            {selectedRuntime?.status === "incompatible" ? (
                              <LocalRuntimeUpdateGuidance
                                computerName={selectedComputer.display_name}
                                diagnosticMessage={selectedRuntime.message}
                                platform={selectedComputer.platform}
                                runtimeType={selectedRuntime.type}
                              />
                            ) : selectedRuntime?.status === "not_installed" ? (
                              <LocalRuntimeInstallGuidance
                                computerName={selectedComputer.display_name}
                                platform={selectedComputer.platform}
                                runtimeTypes={[selectedRuntime.type]}
                              />
                            ) : selectedRuntime?.type === "pi" ? (
                              <p
                                className="text-xs text-muted-foreground"
                                role="status"
                              >
                                <RichMessage
                                  message={createAgentMessages.downloadModel}
                                  tags={{ link: modelsLink }}
                                />
                              </p>
                            ) : selectedRuntime?.status === "error" ? (
                              <p
                                className="text-xs text-(--app-status-warning-text)"
                                role="alert"
                              >
                                {t(
                                  computerSetupMessages.runtimeCheckFailedTitle,
                                  {
                                    app: appNames[selectedRuntime.type],
                                  },
                                )}
                              </p>
                            ) : (
                              <p
                                className="text-xs text-app-muted"
                                role="status"
                              >
                                {t(createAgentMessages.noRuntimeModels)}
                              </p>
                            )}
                          </div>
                        ) : null}
                        {loginRuntime ? (
                          <div className="px-2 pt-1">
                            {loginRuntime.type === "pi" ? (
                              <PiRuntimeSetupGuidance
                                computerName={selectedComputer.display_name}
                                isLoadingModels={localModels.isLoading}
                                modelsLink={modelsLink}
                                state={piModelsState}
                              />
                            ) : (
                              <div
                                className="text-xs text-app-muted"
                                role="status"
                              >
                                <LocalRuntimeAuthenticationGuidance
                                  computer={selectedComputer}
                                  computerName={selectedComputer.display_name}
                                  runtimeType={loginRuntime.type}
                                />
                              </div>
                            )}
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </section>
        ) : null}

        {errorMessage ? (
          <p className="text-xs text-app-danger" role="alert">
            {errorMessage}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
