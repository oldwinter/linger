import {
  Add01Icon,
  AlertCircleIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  Mic01Icon,
  Shield01Icon,
  SparklesIcon,
  StopIcon,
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
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import { useAirgap } from "@/features/airgap/airgap-context";
import {
  LocalComputerPlacementSection,
  useLocalComputerPlacement,
} from "@/features/local-computer/local-computer-placement-section";
import { writeRoomComposerDraft } from "@/features/rooms/room-drafts";
import {
  tenantAgentsQueryKey,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { roomChatPath } from "@/features/rooms/room-routes";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import {
  dedupeRuleLines,
  extractNeverRedlinesFromInstructions,
  MAX_NEVER_REDLINE_LENGTH,
  MAX_NEVER_REDLINES,
  NEVER_REDLINE_PRESET_IDS,
  parseDictatedHelperBrief,
  type NeverRedlinePresetId,
} from "./helper-brief";
import {
  buildHelperDirectory,
  commitReuseExperienceHandoff,
  createHelperWithPlacement,
  formatHelperHandoffCandidateLabel,
  helperOverviewQueryKey,
  helperOverviewQueryOptions,
  resolveHelperProfile,
  previewHelperHandoff,
  updateHelperProfile,
} from "./helper-contract";
import {
  buildReuseExperienceDraft,
  computePurposeChangeImpact,
  describeDistinctHelperOptions,
  findSimilarHelpers,
  HELPER_PURPOSES,
  recommendHelperPurpose,
  type DistinctHelperOption,
  type HelperProfileSummary,
  type HelperPurpose,
} from "./helper-model";
import {
  HELPER_PURPOSE_META,
  HelperPurposeIconTile,
} from "./helper-purpose-badge";
import { latestHelperAgent } from "./helper-overview";
import { HELPER_INPUT_CLASS, HELPER_TEXTAREA_CLASS } from "./helper-ui-styles";
import { helpersMessages as m } from "./helpers.messages";
import { helperUiMsg as sm } from "./ui.messages";

const NEVER_PRESET_MESSAGES: Record<
  NeverRedlinePresetId,
  (typeof m)[keyof typeof m]
> = {
  no_external_send: m.neverPresetNoExternalSend,
  no_fabricate_data: m.neverPresetNoFabricateData,
  no_delete_original: m.neverPresetNoDeleteOriginal,
  no_leak_private: m.neverPresetNoLeakPrivate,
};

interface BrowserSpeechRecognitionEvent {
  readonly results: ArrayLike<{
    readonly isFinal: boolean;
    readonly 0: { readonly transcript: string };
  }>;
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  start(): void;
  stop(): void;
}

function getSpeechRecognitionConstructor():
  | (new () => BrowserSpeechRecognition)
  | null {
  if (typeof window === "undefined") return null;
  const host = window as unknown as {
    SpeechRecognition?: new () => BrowserSpeechRecognition;
    webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
  };
  return host.SpeechRecognition ?? host.webkitSpeechRecognition ?? null;
}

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

function isConfigurationConflict(error: unknown) {
  return (
    error instanceof TeamHubError &&
    (error.code === "AGENT_CONFIGURATION_CONFLICT" ||
      (error.status === 409 &&
        (error.code === "CONFLICT" || error.code === "HTTP_409")))
  );
}

export function HelperCreateEditDialog({
  accountId,
  editTarget: initialTarget,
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
  const airgap = useAirgap();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const t = useT();
  const formId = useId();
  const intentInputRef = useRef<HTMLTextAreaElement>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);

  const isEdit = mode === "edit" && Boolean(initialTarget);
  const isReuse = mode === "reuse" && Boolean(reuseSource);
  const needsPlacement = !isEdit;
  const speechSupported = useMemo(
    () => getSpeechRecognitionConstructor() !== null,
    [],
  );
  const [dictating, setDictating] = useState(false);

  const presetNeverTexts = useMemo(
    () =>
      NEVER_REDLINE_PRESET_IDS.map((id) => ({
        id,
        text: t(
          NEVER_PRESET_MESSAGES[id] as typeof m.neverPresetNoExternalSend,
        ),
      })),
    [t],
  );
  const defaultSafetyRedline = presetNeverTexts[0]?.text ?? "";

  const shouldFetchDirectory =
    mode === "create" &&
    existingHelpers.length === 0 &&
    typeof client.api?.GET === "function";
  const directoryAgentsQuery = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled: shouldFetchDirectory,
    retry: false,
  });
  // Hydrate authoritative routines in edit mode if the caller did not pass them
  // (e.g., opened from the sidebar before entering the helper's room).
  const editOverviewQuery = useQuery({
    ...helperOverviewQueryOptions(
      client,
      tenantId,
      initialTarget?.actorId ?? "",
    ),
    enabled:
      isEdit &&
      Boolean(initialTarget?.actorId) &&
      initialTarget?.enabledRoutines === undefined &&
      typeof client.api?.GET === "function",
    retry: false,
    staleTime: 10_000,
  });

  // Sidebar edit intents are snapshots. Refresh untouched fields and the
  // revision together while retaining any changes already typed in the form.
  const editTarget = useMemo(() => {
    if (!isEdit || !initialTarget) return undefined;
    const agent = latestHelperAgent(
      editOverviewQuery.data?.agent,
      directoryAgentsQuery.data?.items?.find(
        (item) => item?.actor?.id === initialTarget.actorId,
      ),
    );
    if (
      !agent ||
      agent.actor?.id !== initialTarget.actorId ||
      !(agent.configuration_revision > initialTarget.configurationRevision)
    ) {
      return initialTarget;
    }
    return {
      ...initialTarget,
      ...resolveHelperProfile({ agent }),
      instructions: agent.instructions ?? "",
    };
  }, [
    directoryAgentsQuery.data,
    editOverviewQuery.data,
    initialTarget,
    isEdit,
  ]);

  const [draftIntent, setIntent] = useState<string>();
  const intent = draftIntent ?? editTarget?.description ?? "";
  const [draftPurpose, setPurpose] = useState<HelperPurpose>();
  const purpose = draftPurpose ?? editTarget?.purpose ?? "goal";
  const [manualPurpose, setManualPurpose] = useState<boolean>(
    isEdit || isReuse,
  );
  const [draftName, setName] = useState<string>();
  const name = draftName ?? editTarget?.name ?? "";
  const [nameManuallyEdited, setNameManuallyEdited] = useState<boolean>(isEdit);
  const [expectationManuallyEdited, setExpectationManuallyEdited] =
    useState<boolean>(isEdit);
  const [draftNeverRules, setNeverRules] = useState<
    readonly string[] | undefined
  >(() =>
    isEdit ? undefined : defaultSafetyRedline ? [defaultSafetyRedline] : [],
  );
  const neverRules = useMemo(
    () =>
      draftNeverRules ??
      extractNeverRedlinesFromInstructions(editTarget?.instructions),
    [draftNeverRules, editTarget?.instructions],
  );
  const [customNeverDraft, setCustomNeverDraft] = useState("");
  const [expectationsByPurpose, setExpectationsByPurpose] = useState<
    Partial<Record<HelperPurpose, string>>
  >({});

  const resolvedEnabledRoutines = useMemo(() => {
    const source =
      editTarget?.enabledRoutines ?? editOverviewQuery.data?.routines ?? [];
    return (Array.isArray(source) ? source : []).filter(
      (item): item is TeamHubRoutine =>
        Boolean(item) && typeof item === "object" && item.enabled,
    );
  }, [editOverviewQuery.data?.routines, editTarget?.enabledRoutines]);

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
      const label = formatHelperHandoffCandidateLabel(candidate, t);
      if (label && !seen.has(label)) {
        seen.add(label);
        list.push(label);
      }
    }
    return list;
  }, [reusePreviewQuery.data?.candidate_items, reuseSource, t]);

  const [selectedExperiences, setSelectedExperiences] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [customExperience, setCustomExperience] = useState("");

  // Purpose change confirmation step for Edit mode; defaults to pausing reminders
  // whenever leaving Ongoing help so nothing keeps firing unexpectedly.
  const [confirmConversion, setConfirmConversion] = useState(false);
  const [pauseRemindersOnConvert, setPauseRemindersOnConvert] = useState(true);

  const placementState = useLocalComputerPlacement({
    client,
    enabled: needsPlacement,
    tenantId,
  });

  useEffect(() => {
    if (!isEdit) {
      intentInputRef.current?.focus();
    }
  }, [isEdit]);

  useEffect(() => {
    return () => {
      recognitionRef.current?.stop();
      recognitionRef.current = null;
    };
  }, []);

  const directoryRoomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId),
    enabled: shouldFetchDirectory,
    retry: false,
  });
  const resolvedExistingHelpers = useMemo(() => {
    if (existingHelpers.length > 0) return existingHelpers;
    return buildHelperDirectory({
      agents: directoryAgentsQuery.data?.items ?? [],
      rooms: directoryRoomsQuery.data?.items ?? [],
    });
  }, [
    directoryAgentsQuery.data?.items,
    directoryRoomsQuery.data?.items,
    existingHelpers,
  ]);

  const existingHelperOptionById = useMemo(
    () =>
      new Map(
        describeDistinctHelperOptions(resolvedExistingHelpers, (p) =>
          t(HELPER_PURPOSE_META[p].label),
        ).map((item) => [item.helper.actorId, item]),
      ),
    [resolvedExistingHelpers, t],
  );
  const similarHelpers = useMemo(
    () =>
      mode === "create"
        ? findSimilarHelpers(intent, resolvedExistingHelpers, 2)
        : [],
    [intent, mode, resolvedExistingHelpers],
  );
  const hasAmbiguousSimilarHelper = similarHelpers.some(
    ({ helper }) => existingHelperOptionById.get(helper.actorId)?.ambiguous,
  );

  const leavingOngoing = Boolean(
    isEdit &&
    editTarget &&
    editTarget.purpose === "ongoing" &&
    purpose !== "ongoing",
  );

  const conversionImpact = useMemo(() => {
    if (!isEdit || !editTarget) return null;
    if (editTarget.purpose === purpose) return null;
    return computePurposeChangeImpact({
      currentPurpose: editTarget.purpose,
      enabledRoutinesCount: resolvedEnabledRoutines.length,
      isWorking: Boolean(editTarget.isWorking),
      nextPurpose: purpose,
    });
  }, [editTarget, isEdit, purpose, resolvedEnabledRoutines.length]);

  const currentExpectation =
    expectationsByPurpose[purpose] ??
    (purpose === (editTarget?.purpose ?? "goal")
      ? editTarget?.expectation
      : undefined) ??
    "";
  const cadenceChangedWithRoutines = Boolean(
    isEdit &&
    editTarget &&
    editTarget.purpose === "ongoing" &&
    purpose === "ongoing" &&
    (editTarget.expectation ?? "").trim() !== currentExpectation.trim() &&
    resolvedEnabledRoutines.length > 0,
  );

  const confirmedReuseExperiences = useMemo(() => {
    const entries = [...selectedExperiences];
    if (customExperience.trim()) {
      entries.push(customExperience.trim());
    }
    return entries;
  }, [customExperience, selectedExperiences]);

  const submitPendingRef = useRef(false);

  const mutation = useMutation({
    mutationFn: async () => {
      if (isEdit && editTarget) {
        // Leaving Ongoing help defaults to pausing reminders (`true`) unless the
        // user explicitly unchecks it while switching to a non-reference purpose.
        const shouldPauseOnPurposeChange = leavingOngoing
          ? purpose === "reference"
            ? true
            : pauseRemindersOnConvert
          : undefined;
        await updateHelperProfile(client, queryClient, {
          agentId: editTarget.actorId,
          description: intent.trim(),
          existingInstructions: editTarget.instructions,
          expectation: currentExpectation.trim(),
          expectedConfigurationRevision: editTarget.configurationRevision,
          name: name.trim(),
          neverRules,
          pauseEnabledRoutines: cadenceChangedWithRoutines
            ? resolvedEnabledRoutines
            : undefined,
          pauseRoutinesOnPurposeChange: shouldPauseOnPurposeChange,
          purpose,
          tenantId,
        });
        return { actorId: editTarget.actorId, roomId: undefined };
      }

      const placementInput = placementState.resolvedPlacement;
      if (!placementInput) {
        throw new Error(t(m.deviceSetupNeeded));
      }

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
        neverRules,
        placement: placementInput,
        purpose,
        tenantId,
      });
    },
    onError: async (error) => {
      if (
        !editTarget ||
        !(error instanceof TeamHubError) ||
        (error.status !== 409 && !isConfigurationConflict(error))
      )
        return;
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(tenantId),
        }),
        // The dialog observer can be disabled when its caller supplied routines.
        queryClient.invalidateQueries({
          queryKey: helperOverviewQueryKey(tenantId, editTarget.actorId),
          refetchType: "none",
        }),
        editOverviewQuery.refetch(),
      ]);
    },
    onSettled: () => {
      submitPendingRef.current = false;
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
      const parsed = parseDictatedHelperBrief(nextValue);
      const nextPurpose = manualPurpose ? purpose : rec.purpose;
      if (!manualPurpose) {
        setPurpose(rec.purpose);
      }
      if (!nameManuallyEdited) {
        setName(parsed.name || rec.suggestedName);
      }
      if (!expectationManuallyEdited && parsed.deliverable) {
        setExpectationsByPurpose((current) => ({
          ...current,
          [nextPurpose]: parsed.deliverable ?? current[nextPurpose],
        }));
      }
      if (parsed.neverRules.length > 0) {
        setNeverRules((current) =>
          dedupeRuleLines(
            [...(current ?? neverRules), ...parsed.neverRules],
            MAX_NEVER_REDLINES,
          ),
        );
      }
    }
  }

  function toggleNeverRule(ruleText: string) {
    const clean = ruleText.trim();
    if (!clean) return;
    setNeverRules((current = neverRules) => {
      const exists = current.some(
        (item) => item.toLowerCase() === clean.toLowerCase(),
      );
      if (exists) {
        return current.filter(
          (item) => item.toLowerCase() !== clean.toLowerCase(),
        );
      }
      return dedupeRuleLines([...current, clean], MAX_NEVER_REDLINES);
    });
  }

  function addCustomNeverRule() {
    const clean = customNeverDraft.trim();
    if (!clean) return;
    setNeverRules((current) =>
      dedupeRuleLines([...(current ?? neverRules), clean], MAX_NEVER_REDLINES),
    );
    setCustomNeverDraft("");
  }

  function toggleVoiceDictation() {
    if (dictating) {
      recognitionRef.current?.stop();
      recognitionRef.current = null;
      setDictating(false);
      return;
    }
    if (airgap.enabled) return;
    const SpeechCtor = getSpeechRecognitionConstructor();
    if (!SpeechCtor) return;
    const recognition = new SpeechCtor();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang =
      typeof document !== "undefined" && document.documentElement.lang
        ? document.documentElement.lang
        : "zh-CN";
    recognition.onresult = (event) => {
      let transcript = "";
      for (let i = 0; i < event.results.length; i += 1) {
        transcript += event.results[i]?.[0]?.transcript ?? "";
      }
      if (transcript.trim()) {
        handleIntentChange(transcript.trim());
      }
    };
    recognition.onerror = () => {
      setDictating(false);
      recognitionRef.current = null;
    };
    recognition.onend = () => {
      setDictating(false);
      recognitionRef.current = null;
    };
    recognitionRef.current = recognition;
    setDictating(true);
    recognition.start();
  }

  function handleUseExistingHelper(
    helper: HelperProfileSummary,
    option?: DistinctHelperOption,
  ) {
    if (!helper.roomId) return;
    const trimmed = intent.trim();
    if (trimmed && accountId && !option?.ambiguous) {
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
    if (!option?.ambiguous) {
      showToast({
        message: t(m.reusedHelperToast, {
          name: option?.label ?? helper.name,
        }),
        tone: "neutral",
      });
    }
    void navigate(roomChatPath(tenantId, helper.roomId), {
      state: { focusComposer: !option?.ambiguous },
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || submitPendingRef.current || mutation.isPending) return;
    if (isEdit && editTarget?.isWorking) return;
    if (
      isEdit &&
      (conversionImpact || cadenceChangedWithRoutines) &&
      !confirmConversion
    ) {
      setPauseRemindersOnConvert(true);
      setConfirmConversion(true);
      return;
    }
    submitPendingRef.current = true;
    mutation.mutate();
  }

  const requiresNeverRedline = mode === "create";
  const hasRequiredNeverRedline =
    !requiresNeverRedline || neverRules.length > 0;

  const canSubmit =
    name.trim().length > 0 &&
    intent.trim().length > 0 &&
    hasRequiredNeverRedline &&
    placementState.placementReady &&
    !(isEdit && editTarget?.isWorking) &&
    (!isReuse || confirmedReuseExperiences.length > 0);

  const errorAlert = mutation.error ? (
    <p
      className="w-full text-xs text-app-danger [overflow-wrap:anywhere]"
      role="alert"
    >
      {isEdit && isConfigurationConflict(mutation.error)
        ? t(m.configurationConflict)
        : mutation.error instanceof TeamHubError && mutation.error.message
          ? mutation.error.message
          : t(isEdit ? m.saveFailed : m.createFailed)}
    </p>
  ) : null;

  const title = isEdit
    ? t(m.editHelperTitle)
    : isReuse
      ? t(m.reuseHelperTitle)
      : t(sm.createHelperTitle);

  // Purpose / schedule conversion confirmation step inside Edit mode
  if (
    confirmConversion &&
    isEdit &&
    editTarget &&
    (conversionImpact || cadenceChangedWithRoutines)
  ) {
    const fromLabel = editTarget.purpose
      ? t(HELPER_PURPOSE_META[editTarget.purpose].label)
      : t(sm.purposeUnclassified);
    const toLabel = t(HELPER_PURPOSE_META[purpose].label);
    const showPauseToggle =
      leavingOngoing &&
      resolvedEnabledRoutines.length > 0 &&
      purpose !== "reference";
    const willPauseReminders = Boolean(
      conversionImpact?.willPauseRoutines ||
      cadenceChangedWithRoutines ||
      (leavingOngoing && pauseRemindersOnConvert),
    );
    return (
      <ModalDialog
        onClose={() => {
          if (!mutation.isPending) setConfirmConversion(false);
        }}
        size="sm"
        title={t(m.convertPurposeTitle)}
        footer={
          <div className="flex w-full flex-wrap justify-end gap-2">
            {errorAlert}
            <Button
              disabled={mutation.isPending}
              onClick={() => setConfirmConversion(false)}
              tone="ghost"
              type="button"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              disabled={mutation.isPending}
              loading={mutation.isPending}
              onClick={() => {
                if (submitPendingRef.current || mutation.isPending) return;
                submitPendingRef.current = true;
                mutation.mutate();
              }}
              tone="primary"
              type="button"
            >
              {t(m.convertPurposeConfirm)}
            </Button>
          </div>
        }
      >
        <div
          className="space-y-3 px-5 py-4 text-sm text-app-body"
          data-testid="helper-convert-confirm-dialog"
        >
          <p>
            {t(m.convertPurposeBody, {
              from: fromLabel,
              name: editTarget.name,
              to: toLabel,
            })}
          </p>
          <div className="space-y-2 rounded-xl border border-border bg-muted/45 px-3.5 py-3 text-xs leading-5 text-app-muted">
            <p>{t(m.convertPurposeNoteKeep)}</p>
            {showPauseToggle ? (
              <label
                className="flex cursor-pointer items-start gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-2 text-foreground"
                htmlFor={`${formId}-pause-reminders`}
              >
                <input
                  checked={pauseRemindersOnConvert}
                  className="mt-0.5 size-4 shrink-0 accent-primary"
                  data-testid="helper-convert-pause-reminders-checkbox"
                  id={`${formId}-pause-reminders`}
                  onChange={(event) =>
                    setPauseRemindersOnConvert(event.target.checked)
                  }
                  type="checkbox"
                />
                <span className="min-w-0 flex-1 font-medium">
                  {t(m.convertPurposePauseToggleLabel, {
                    count: resolvedEnabledRoutines.length,
                  })}
                  <span className="mt-0.5 block text-2xs font-normal text-app-muted">
                    {t(m.convertPurposePauseDefaultHint)}
                  </span>
                </span>
              </label>
            ) : null}
            {willPauseReminders ? (
              <p className="font-medium text-(--app-status-warning-text)">
                {t(m.convertPurposeNotePauseReminders)}
              </p>
            ) : null}
          </div>
        </div>
      </ModalDialog>
    );
  }

  const purposeMeta = PURPOSE_DIALOG_COPY[purpose];

  return (
    <ModalDialog
      onClose={() => {
        if (!mutation.isPending) onClose();
      }}
      size="md"
      title={title}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          {errorAlert}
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
                  className={HELPER_INPUT_CLASS}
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

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              className="block text-xs font-medium text-app-ink"
              htmlFor={`${formId}-intent`}
            >
              {t(m.intentLabel)}
            </label>
            {mode === "create" ? (
              <button
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                  dictating
                    ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text) border-(--app-status-danger-border)"
                    : "border-border bg-card text-app-muted hover:border-border-hover hover:text-foreground",
                )}
                data-testid="helper-voice-dictate-button"
                disabled={airgap.enabled || !speechSupported}
                onClick={toggleVoiceDictation}
                title={
                  airgap.enabled
                    ? t(m.dictateAirgapHint)
                    : !speechSupported
                      ? t(m.dictateUnsupportedHint)
                      : undefined
                }
                type="button"
              >
                <Icon icon={dictating ? StopIcon : Mic01Icon} size={12} />
                <span>{t(dictating ? m.dictateStop : m.dictateButton)}</span>
              </button>
            ) : null}
          </div>
          <textarea
            className={HELPER_TEXTAREA_CLASS}
            id={`${formId}-intent`}
            maxLength={240}
            onChange={(event) => handleIntentChange(event.target.value)}
            placeholder={
              dictating ? t(m.dictateListening) : t(m.intentPlaceholder)
            }
            ref={intentInputRef}
            rows={2}
            value={intent}
          />
          {mode === "create" && airgap.enabled ? (
            <p className="text-2xs text-app-muted">{t(m.dictateAirgapHint)}</p>
          ) : null}
        </div>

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
            className="grid grid-cols-1 gap-2 sm:grid-cols-3"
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
                    "relative flex flex-row items-center gap-2 rounded-xl border px-3 py-2.5 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-col sm:items-start",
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
                      className="top-2 right-2 text-foreground sm:absolute"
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

        <div className="block space-y-1.5">
          <label
            className="block text-xs font-medium text-app-ink"
            htmlFor={`${formId}-follow-up`}
          >
            {t(purposeMeta.followUpLabel)}
          </label>
          <input
            aria-label={t(purposeMeta.followUpLabel)}
            className={HELPER_INPUT_CLASS}
            data-helper-followup-purpose={purpose}
            id={`${formId}-follow-up`}
            maxLength={140}
            onChange={(event) => {
              setExpectationManuallyEdited(true);
              setExpectationsByPurpose((current) => ({
                ...current,
                [purpose]: event.target.value,
              }));
            }}
            placeholder={t(purposeMeta.followUpPlaceholder)}
            type="text"
            value={currentExpectation}
          />
        </div>

        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.nicknameLabel)}
          </span>
          <input
            className={HELPER_INPUT_CLASS}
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

        {!isReuse ? (
          <section
            aria-label={t(m.fourLinePreviewTitle)}
            className="space-y-3 rounded-xl border border-border bg-muted/30 p-3.5"
            data-testid="helper-four-line-preview"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Icon
                  className="shrink-0 text-app-muted"
                  icon={Shield01Icon}
                  size={14}
                />
                <span className="text-xs font-medium text-app-ink">
                  {t(m.fourLinePreviewTitle)}
                </span>
              </div>
              <span className="text-2xs text-app-muted">
                {t(m.fourLinePreviewHint)}
              </span>
            </div>

            <dl className="grid grid-cols-1 gap-1.5 rounded-lg border border-border/70 bg-card px-3 py-2.5 text-xs">
              <div className="flex items-baseline gap-2">
                <dt className="w-24 shrink-0 text-2xs font-medium text-app-muted">
                  {t(m.fourLineNameLabel)}
                </dt>
                <dd className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {name.trim() || (
                    <span className="font-normal text-app-muted">
                      {t(m.fourLineNameEmpty)}
                    </span>
                  )}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="w-24 shrink-0 text-2xs font-medium text-app-muted">
                  {t(m.fourLineJobLabel)}
                </dt>
                <dd className="min-w-0 flex-1 break-words text-app-body">
                  {(mode === "create"
                    ? parseDictatedHelperBrief(intent).job
                    : intent.trim()) || (
                    <span className="text-app-muted">
                      {t(m.fourLineJobEmpty)}
                    </span>
                  )}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="w-24 shrink-0 text-2xs font-medium text-app-muted">
                  {t(m.fourLineScopeLabel)}
                </dt>
                <dd className="min-w-0 flex-1 break-words text-app-body">
                  {currentExpectation.trim() || (
                    <span className="text-app-muted">
                      {t(m.fourLineScopeEmpty)}
                    </span>
                  )}
                </dd>
              </div>
            </dl>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-app-ink">
                  {t(m.fourLineNeverLabel)}
                </span>
                {requiresNeverRedline ? (
                  <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-app-muted">
                    {t(m.fourLineNeverRequiredBadge)}
                  </span>
                ) : null}
              </div>

              <div
                className="flex flex-wrap gap-1.5"
                data-testid="helper-never-presets"
              >
                {presetNeverTexts.map((preset) => {
                  const active = neverRules.some(
                    (item) => item.toLowerCase() === preset.text.toLowerCase(),
                  );
                  return (
                    <button
                      aria-pressed={active}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "border-foreground/30 bg-accent text-foreground"
                          : "border-border bg-card text-app-muted hover:border-border-hover hover:text-foreground",
                      )}
                      data-never-preset={preset.id}
                      key={preset.id}
                      onClick={() => toggleNeverRule(preset.text)}
                      type="button"
                    >
                      {active ? (
                        <Icon icon={Tick02Icon} size={11} />
                      ) : (
                        <Icon icon={Add01Icon} size={11} />
                      )}
                      <span>{preset.text}</span>
                    </button>
                  );
                })}
              </div>

              {neverRules.some(
                (rule) =>
                  !presetNeverTexts.some(
                    (preset) =>
                      preset.text.toLowerCase() === rule.toLowerCase(),
                  ),
              ) ? (
                <div
                  className="flex flex-wrap gap-1.5"
                  data-testid="helper-never-custom-list"
                >
                  {neverRules
                    .filter(
                      (rule) =>
                        !presetNeverTexts.some(
                          (preset) =>
                            preset.text.toLowerCase() === rule.toLowerCase(),
                        ),
                    )
                    .map((rule) => (
                      <span
                        className="inline-flex max-w-full items-center gap-1 rounded-full border border-foreground/25 bg-card px-2.5 py-1 text-2xs font-medium text-foreground"
                        key={rule}
                      >
                        <span className="truncate">{rule}</span>
                        <button
                          aria-label={t(m.neverRemoveAction, { rule })}
                          className="shrink-0 rounded-full p-0.5 text-app-muted transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          data-voice-risk="never"
                          onClick={() => toggleNeverRule(rule)}
                          type="button"
                        >
                          <Icon icon={Cancel01Icon} size={10} />
                        </button>
                      </span>
                    ))}
                </div>
              ) : null}

              <div className="flex items-center gap-1.5">
                <input
                  aria-label={t(m.fourLineNeverLabel)}
                  className={HELPER_INPUT_CLASS}
                  data-testid="helper-never-custom-input"
                  maxLength={MAX_NEVER_REDLINE_LENGTH}
                  onChange={(event) => setCustomNeverDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !isImeComposition(event)) {
                      event.preventDefault();
                      addCustomNeverRule();
                    }
                  }}
                  placeholder={t(m.neverCustomPlaceholder)}
                  type="text"
                  value={customNeverDraft}
                />
                <Button
                  disabled={
                    !customNeverDraft.trim() ||
                    neverRules.length >= MAX_NEVER_REDLINES
                  }
                  onClick={addCustomNeverRule}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(m.neverAddAction)}
                </Button>
              </div>

              {!hasRequiredNeverRedline ? (
                <p
                  className="text-2xs font-medium text-(--app-status-warning-text)"
                  data-testid="helper-never-required-warning"
                  role="status"
                >
                  {t(m.fourLineNeverRequiredHint)}
                </p>
              ) : null}
            </div>
          </section>
        ) : null}

        {similarHelpers.length > 0 ? (
          <div
            className="space-y-1.5"
            data-testid="similar-helpers-suggestions"
          >
            {hasAmbiguousSimilarHelper ? (
              <div
                className="flex items-start gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs leading-5 text-(--app-status-warning-text)"
                data-testid="reuse-ambiguous-helper-warning"
                role="alert"
              >
                <Icon
                  className="mt-0.5 shrink-0"
                  icon={AlertCircleIcon}
                  size={14}
                />
                <span>{t(m.ambiguousReuseWarning)}</span>
              </div>
            ) : null}
            {similarHelpers.map(({ helper }) => {
              const option = existingHelperOptionById.get(helper.actorId);
              return (
                <button
                  className="flex w-full items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  key={helper.actorId}
                  onClick={() => handleUseExistingHelper(helper, option)}
                  type="button"
                >
                  <HelperPurposeIconTile purpose={helper.purpose} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-xs font-medium text-foreground">
                      {t(m.similarHelperHeading, {
                        name: option?.label ?? helper.name,
                      })}
                    </span>
                    <span className="block break-words text-2xs text-app-muted">
                      {option?.ambiguous
                        ? t(m.ambiguousReuseHint)
                        : t(m.similarHelperHint)}
                    </span>
                  </span>
                  <Icon
                    className="shrink-0 text-app-muted"
                    icon={ArrowRight01Icon}
                    size={14}
                  />
                </button>
              );
            })}
          </div>
        ) : null}

        {needsPlacement ? (
          <LocalComputerPlacementSection
            hideLabel={t(m.deviceSummaryHide)}
            onNavigateAway={onClose}
            setupNeededLabel={t(m.deviceSetupNeeded)}
            showLabel={t(m.deviceSummaryConfigure)}
            state={placementState}
            summaryLabel={(computer, model) =>
              t(m.deviceSummaryLabel, { computer, model })
            }
            tenantId={tenantId}
          />
        ) : null}
      </form>
    </ModalDialog>
  );
}
