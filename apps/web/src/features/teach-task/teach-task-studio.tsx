import {
  ArrowRight01Icon,
  Clock01Icon,
  Cursor02Icon,
  MicOff01Icon,
  PauseIcon,
  PlayIcon,
  RefreshIcon,
  ShieldCheckIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { desktopTeachTask } from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { tenantAgentsQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  appendSanitizedRecordedStep,
  formatTeachElapsedClock,
  type AppendLocalRecordedStepInput,
} from "./dom-recorder";
import { executeSafeSampleDryRun } from "./dry-run-service";
import {
  buildAutomationPrefillFromDraft,
  buildSkillDraftFromTrajectory,
  refineDraftWithAssistant,
  saveTeachTaskSkillAndMirror,
} from "./skill-draft-generator";
import { TeachTaskBrowserSandbox } from "./teach-task-browser-sandbox";
import { TeachTaskDraftEditor } from "./teach-task-draft-editor";
import { TeachTaskDryRunPanel } from "./teach-task-dry-run-panel";
import {
  upsertTeachTaskDraft,
  writeTeachTaskAutomationPrefill,
} from "./teach-task-storage";
import { teachTaskMessages as m } from "./teach-task.messages";
import {
  TEACH_TASK_MASK_PLACEHOLDER,
  TEACH_TASK_MAX_DURATION_MS,
  type TeachTaskCaptureMode,
  type TeachTaskOpenRequest,
  type TeachTaskRecordedStep,
  type TeachTaskRecorderStatus,
  type TeachTaskSkillDraft,
  type TeachTaskStepKind,
  type TeachTaskStudioStage,
} from "./types";

function createStepId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `rec-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function stepKindLabel(
  kind: TeachTaskStepKind,
  t: ReturnType<typeof useT>,
): string {
  switch (kind) {
    case "navigate":
      return t(m.stepKindNavigate);
    case "click":
      return t(m.stepKindClick);
    case "input":
      return t(m.stepKindInput);
    case "select":
      return t(m.stepKindSelect);
    case "submit":
      return t(m.stepKindSubmit);
    case "shortcut":
      return t(m.stepKindShortcut);
    case "checkpoint":
      return t(m.stepKindCheckpoint);
  }
}

export function TeachTaskStudioModal({
  accountId,
  activeRoomId,
  anotherMeActorId,
  anotherMeRoomId,
  onClose,
  request,
  rooms,
  tenantId,
}: {
  readonly accountId: string;
  readonly activeRoomId?: string;
  readonly anotherMeActorId?: string;
  readonly anotherMeRoomId?: string;
  readonly onClose: () => void;
  readonly request: TeachTaskOpenRequest;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktopBridge = desktopTeachTask();

  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const agents = useMemo(
    () =>
      (agentsQuery.data?.items ?? []).filter(
        (agent) => agent.status !== "archived",
      ),
    [agentsQuery.data?.items],
  );

  const defaultAgentId = useMemo(() => {
    if (request.targetAgentActorId) return request.targetAgentActorId;
    // A group or human chat has a room for the trial, but no implicit
    // recipient for the skill. Leave the assistant picker unselected.
    if (request.entry === "composer_menu" && request.roomId) return "";
    if (anotherMeActorId) return anotherMeActorId;
    return agents[0]?.actor.id ?? "";
  }, [
    agents,
    anotherMeActorId,
    request.entry,
    request.roomId,
    request.targetAgentActorId,
  ]);

  const preferredRoomId = useMemo(() => {
    if (request.roomId) return request.roomId;
    if (activeRoomId) return activeRoomId;
    if (anotherMeRoomId) return anotherMeRoomId;
    return rooms.find((room) => !room.archived_at && !room.channel)?.id;
  }, [activeRoomId, anotherMeRoomId, request.roomId, rooms]);

  const [stage, setStage] = useState<TeachTaskStudioStage>("record");
  const [captureMode, setCaptureMode] = useState<TeachTaskCaptureMode>(
    desktopBridge && request.entry !== "isolated_browser"
      ? "hybrid"
      : "isolated_browser",
  );
  const [recorderStatus, setRecorderStatus] =
    useState<TeachTaskRecorderStatus>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [maxDurationHit, setMaxDurationHit] = useState(false);
  const [steps, setSteps] = useState<readonly TeachTaskRecordedStep[]>([]);
  const [draft, setDraft] = useState<TeachTaskSkillDraft | null>(null);
  const [polishing, setPolishing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [runningDryRun, setRunningDryRun] = useState(false);
  const [promoting, setPromoting] = useState(false);

  const runStartedAtRef = useRef<number | null>(null);
  const accumulatedMsRef = useRef(0);
  const stepsRef = useRef<readonly TeachTaskRecordedStep[]>(steps);

  useEffect(() => {
    stepsRef.current = steps;
  }, [steps]);

  const maskedCount = useMemo(
    () => steps.filter((step) => step.masked).length,
    [steps],
  );

  // Subscribe to Desktop recorder updates when running inside Electron Desktop.
  useEffect(() => {
    if (!desktopBridge) return;
    return desktopBridge.onState((snapshot) => {
      setRecorderStatus(snapshot.status);
      setElapsedMs(snapshot.elapsedMs);
      if (snapshot.stopReason === "max_duration") {
        setMaxDurationHit(true);
      }
      if (snapshot.steps.length > 0) {
        setSteps(snapshot.steps);
      }
    });
  }, [desktopBridge]);

  const finishAndGenerateDraft = useCallback(
    (finalSteps: readonly TeachTaskRecordedStep[]) => {
      const synthesized = buildSkillDraftFromTrajectory({
        steps: finalSteps,
        targetAgentActorId: defaultAgentId,
        t,
      });
      setDraft(synthesized);
      setSaveError(null);
      setStage("draft");
      upsertTeachTaskDraft(accountId, tenantId, synthesized);
    },
    [accountId, defaultAgentId, t, tenantId],
  );

  // Live 1-second timer enforcing the 10-minute hard cap in browser recording.
  useEffect(() => {
    if (recorderStatus !== "recording") return;
    const timer = window.setInterval(() => {
      const startedAt = runStartedAtRef.current;
      if (startedAt === null) return;
      const nextElapsed = Math.min(
        TEACH_TASK_MAX_DURATION_MS,
        accumulatedMsRef.current + Math.max(0, Date.now() - startedAt),
      );
      setElapsedMs(nextElapsed);
      if (nextElapsed >= TEACH_TASK_MAX_DURATION_MS) {
        accumulatedMsRef.current = TEACH_TASK_MAX_DURATION_MS;
        runStartedAtRef.current = null;
        setRecorderStatus("stopped");
        setMaxDurationHit(true);
        void desktopBridge?.stopSession().catch(() => undefined);
        finishAndGenerateDraft(stepsRef.current);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [desktopBridge, finishAndGenerateDraft, recorderStatus]);

  // Keep draft's targetAgentActorId synced once tenant agents finish loading.
  useEffect(() => {
    if (!draft || draft.targetAgentActorId || !defaultAgentId) return;
    setDraft((current) =>
      current && !current.targetAgentActorId
        ? { ...current, targetAgentActorId: defaultAgentId }
        : current,
    );
  }, [defaultAgentId, draft]);

  const handleStartRecording = async () => {
    accumulatedMsRef.current = 0;
    runStartedAtRef.current = Date.now();
    setElapsedMs(0);
    setMaxDurationHit(false);
    setSteps([]);
    setRecorderStatus("recording");
    if (desktopBridge) {
      await desktopBridge
        .startSession({
          mode: captureMode,
          ...(request.previewViewId
            ? { previewId: request.previewViewId }
            : {}),
          ...(request.initialUrl ? { initialUrl: request.initialUrl } : {}),
        })
        .catch(() => undefined);
    }
  };

  const handlePauseRecording = async () => {
    if (recorderStatus !== "recording") return;
    if (runStartedAtRef.current !== null) {
      accumulatedMsRef.current = Math.min(
        TEACH_TASK_MAX_DURATION_MS,
        accumulatedMsRef.current + (Date.now() - runStartedAtRef.current),
      );
      runStartedAtRef.current = null;
      setElapsedMs(accumulatedMsRef.current);
    }
    setRecorderStatus("paused");
    await desktopBridge?.pauseSession().catch(() => undefined);
  };

  const handleResumeRecording = async () => {
    if (recorderStatus !== "paused") return;
    runStartedAtRef.current = Date.now();
    setRecorderStatus("recording");
    await desktopBridge?.resumeSession().catch(() => undefined);
  };

  const handleStopAndGenerate = async () => {
    if (runStartedAtRef.current !== null) {
      accumulatedMsRef.current = Math.min(
        TEACH_TASK_MAX_DURATION_MS,
        accumulatedMsRef.current + (Date.now() - runStartedAtRef.current),
      );
      runStartedAtRef.current = null;
      setElapsedMs(accumulatedMsRef.current);
    }
    setRecorderStatus("stopped");
    let finalSteps = stepsRef.current;
    if (desktopBridge) {
      const res = await desktopBridge.stopSession().catch(() => null);
      if (res?.snapshot.steps.length) {
        finalSteps = res.snapshot.steps;
        setSteps(finalSteps);
      }
    }
    finishAndGenerateDraft(finalSteps);
  };

  const handleDiscard = async () => {
    accumulatedMsRef.current = 0;
    runStartedAtRef.current = null;
    setElapsedMs(0);
    setMaxDurationHit(false);
    setRecorderStatus("idle");
    setSteps([]);
    setDraft(null);
    setStage("record");
    await desktopBridge?.discardSession().catch(() => undefined);
  };

  const handleCaptureDesktopPoint = async () => {
    if (!desktopBridge || recorderStatus !== "recording") return;
    const res = await desktopBridge
      .captureNativePoint({
        x: Math.round(window.screenX + window.outerWidth / 2),
        y: Math.round(window.screenY + window.outerHeight / 2),
        kind: "click",
      })
      .catch(() => null);
    if (res?.ok) {
      setSteps(res.snapshot.steps);
      showToast({
        message: t(m.desktopElementCapturedHint),
        tone: "success",
      });
    }
  };

  const handleBrowserSandboxStep = useCallback(
    (step: AppendLocalRecordedStepInput) => {
      if (recorderStatus !== "recording") return;
      const nowMs = Date.now();
      const nextElapsed =
        runStartedAtRef.current !== null
          ? Math.min(
              TEACH_TASK_MAX_DURATION_MS,
              accumulatedMsRef.current +
                Math.max(0, nowMs - runStartedAtRef.current),
            )
          : accumulatedMsRef.current;
      setSteps((current) =>
        appendSanitizedRecordedStep(current, step, {
          nowMs,
          elapsedMs: nextElapsed,
          createId: createStepId,
        }),
      );
    },
    [recorderStatus],
  );

  const handleDraftChange = useCallback(
    (next: TeachTaskSkillDraft) => {
      setDraft(next);
      upsertTeachTaskDraft(accountId, tenantId, next);
    },
    [accountId, tenantId],
  );

  const polishingRef = useRef(false);
  const savingRef = useRef(false);
  const runningDryRunRef = useRef(false);
  const promotingRef = useRef(false);

  const handlePolishDraft = async () => {
    if (!draft || !preferredRoomId || polishingRef.current || polishing) return;
    polishingRef.current = true;
    setPolishing(true);
    try {
      const result = await refineDraftWithAssistant({
        client,
        roomId: preferredRoomId,
        draft,
        t,
      });
      if (result.refined) {
        handleDraftChange(result.draft);
        showToast({ message: t(m.draftPolishedToast), tone: "success" });
      } else {
        showToast({
          message: t(m.draftPolishFallbackNotice),
          tone: "neutral",
        });
      }
    } finally {
      polishingRef.current = false;
      setPolishing(false);
    }
  };

  const persistSkillToTeamHub = async (
    targetDraft: TeachTaskSkillDraft,
  ): Promise<TeachTaskSkillDraft> => {
    const saved = await saveTeachTaskSkillAndMirror({
      client,
      queryClient,
      tenantId,
      draft: targetDraft,
      t,
    });
    const updated: TeachTaskSkillDraft = {
      ...targetDraft,
      slug: saved.slug,
      versionMinor: saved.nextVersionMinor,
      savedSkill: saved.savedSkill,
      updatedAtIso: new Date().toISOString(),
    };
    handleDraftChange(updated);
    return updated;
  };

  const handleSaveSkill = async () => {
    if (!draft || savingRef.current || saving) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await persistSkillToTeamHub(draft);
      showToast({ message: t(m.draftSavedToast), tone: "success" });
    } catch (error) {
      setSaveError(
        error instanceof Error && error.message
          ? error.message
          : t(m.draftSaveErrorFallback),
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleRunDryRun = async (sampleInput: string) => {
    if (!draft || runningDryRunRef.current || runningDryRun) return;
    runningDryRunRef.current = true;
    setRunningDryRun(true);
    try {
      const record = await executeSafeSampleDryRun({
        client,
        roomId: preferredRoomId,
        draft,
        sampleInput,
        t,
      });
      const updated: TeachTaskSkillDraft = {
        ...draft,
        dryRuns: [record, ...draft.dryRuns].slice(0, 10),
        passedDryRunCount:
          draft.passedDryRunCount + (record.status === "passed" ? 1 : 0),
        updatedAtIso: new Date().toISOString(),
      };
      handleDraftChange(updated);
    } finally {
      runningDryRunRef.current = false;
      setRunningDryRun(false);
    }
  };

  const handlePromoteToAutomation = async () => {
    if (!draft || promotingRef.current || promoting) return;
    promotingRef.current = true;
    setPromoting(true);
    setSaveError(null);
    try {
      let readyDraft = draft;
      if (!readyDraft.savedSkill && readyDraft.targetAgentActorId) {
        try {
          readyDraft = await persistSkillToTeamHub(readyDraft);
        } catch {
          // Keep proceeding with the local slug if the skill upload is offline.
        }
      }
      const prefill = buildAutomationPrefillFromDraft({
        draft: readyDraft,
        preferredRoomId,
        t,
      });
      writeTeachTaskAutomationPrefill(tenantId, prefill);
      onClose();
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/automations?teachTaskPrefill=1`,
      );
    } finally {
      promotingRef.current = false;
      setPromoting(false);
    }
  };

  const handleClose = () => {
    if (recorderStatus === "recording" || recorderStatus === "paused") {
      void desktopBridge?.stopSession().catch(() => undefined);
    }
    onClose();
  };

  return (
    <ModalDialog
      closeOnBackdrop={recorderStatus !== "recording"}
      description={t(m.modalDescription)}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {stage !== "record" ? (
              <Button
                onClick={() =>
                  setStage(stage === "verify" ? "draft" : "record")
                }
                size="compact"
                tone="ghost"
                type="button"
              >
                {stage === "verify"
                  ? t(m.verifyBackToDraft)
                  : t(m.discardRecording)}
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              data-voice-close
              onClick={handleClose}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.close)}
            </Button>
            {stage === "draft" && draft ? (
              <Button
                data-testid="teach-task-next-verify-button"
                onClick={() => setStage("verify")}
                size="compact"
                tone="primary"
                type="button"
              >
                <span>{t(m.verifyContinueToTest)}</span>
                <Icon icon={ArrowRight01Icon} size={14} />
              </Button>
            ) : null}
          </div>
        </div>
      }
      onClose={handleClose}
      size="xl"
      title={t(m.modalTitle)}
    >
      <div
        className="flex flex-col gap-4 px-5 py-4"
        data-testid="teach-task-studio"
      >
        {/* 3-stage progress tabs */}
        <div
          aria-label={t(m.modalTitle)}
          className="grid grid-cols-3 gap-2"
          role="tablist"
        >
          {(
            [
              ["record", m.stageRecord, false],
              ["draft", m.stageDraft, !draft],
              ["verify", m.stageVerify, !draft],
            ] as const
          ).map(([id, labelMsg, disabled]) => (
            <button
              aria-selected={stage === id}
              className={`rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                stage === id
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border bg-card text-muted-foreground hover:text-foreground"
              } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
              data-testid={`teach-task-stage-${id}`}
              disabled={disabled}
              key={id}
              onClick={() => setStage(id)}
              role="tab"
              type="button"
            >
              {t(labelMsg)}
            </button>
          ))}
        </div>

        {/* Always-visible privacy shield banner */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-success-text)/25 bg-(--app-status-success-surface) px-3.5 py-2.5 text-xs"
          data-testid="teach-task-privacy-banner"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Icon
              className="mt-0.5 shrink-0 text-(--app-status-success-text)"
              icon={ShieldCheckIcon}
              size={15}
            />
            <div className="min-w-0">
              <p className="font-medium text-foreground">
                {t(m.privacyBannerTitle)}
              </p>
              <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
                {t(m.privacyBannerDetail, {
                  placeholder: TEACH_TASK_MASK_PLACEHOLDER,
                })}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusPill tone="neutral">
              <Icon icon={MicOff01Icon} size={12} />
              <span>{t(m.micOffBadge)}</span>
            </StatusPill>
            <StatusPill tone="neutral">
              <Icon icon={Clock01Icon} size={12} />
              <span>{t(m.maxTenMinBadge)}</span>
            </StatusPill>
            {maskedCount > 0 ? (
              <StatusPill tone="success">
                <span data-testid="teach-task-masked-count">
                  {t(m.maskedCountBadge, { count: maskedCount })}
                </span>
              </StatusPill>
            ) : null}
          </div>
        </div>

        {/* STAGE 1: RECORDING */}
        {stage === "record" ? (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
            <div className="flex flex-col gap-3">
              {/* Recorder control bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium tabular-nums ${
                      recorderStatus === "recording"
                        ? "bg-(--app-status-danger-surface) text-destructive"
                        : "bg-muted text-foreground"
                    }`}
                    data-testid="teach-task-recorder-clock"
                  >
                    <span
                      aria-hidden="true"
                      className={`size-2 rounded-full ${
                        recorderStatus === "recording"
                          ? "bg-destructive motion-safe:animate-pulse"
                          : "bg-muted-foreground"
                      }`}
                    />
                    <span>
                      {formatTeachElapsedClock(elapsedMs)} /{" "}
                      {formatTeachElapsedClock(TEACH_TASK_MAX_DURATION_MS)}
                    </span>
                  </span>

                  {desktopBridge ? (
                    <div
                      aria-label={t(m.captureModeLabel)}
                      className="inline-flex rounded-lg border border-border bg-background p-0.5 text-[11px]"
                      role="group"
                    >
                      <button
                        aria-pressed={captureMode === "isolated_browser"}
                        className={`rounded-md px-2 py-1 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          captureMode === "isolated_browser"
                            ? "bg-card text-foreground shadow-xs"
                            : "text-muted-foreground"
                        }`}
                        disabled={recorderStatus === "recording"}
                        onClick={() => setCaptureMode("isolated_browser")}
                        type="button"
                      >
                        {t(m.captureModeBrowser)}
                      </button>
                      <button
                        aria-pressed={captureMode !== "isolated_browser"}
                        className={`rounded-md px-2 py-1 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          captureMode !== "isolated_browser"
                            ? "bg-card text-foreground shadow-xs"
                            : "text-muted-foreground"
                        }`}
                        disabled={recorderStatus === "recording"}
                        onClick={() => setCaptureMode("hybrid")}
                        type="button"
                      >
                        {t(m.captureModeDesktop)}
                      </button>
                    </div>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {recorderStatus === "idle" || recorderStatus === "stopped" ? (
                    <Button
                      data-testid="teach-task-start-button"
                      onClick={() => void handleStartRecording()}
                      size="compact"
                      tone="primary"
                      type="button"
                    >
                      <Icon icon={PlayIcon} size={13} />
                      <span>{t(m.startRecording)}</span>
                    </Button>
                  ) : null}

                  {recorderStatus === "recording" ? (
                    <>
                      <Button
                        data-testid="teach-task-pause-button"
                        onClick={() => void handlePauseRecording()}
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        <Icon icon={PauseIcon} size={13} />
                        <span>{t(m.pauseRecording)}</span>
                      </Button>
                      {desktopBridge ? (
                        <Button
                          onClick={() => void handleCaptureDesktopPoint()}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          <Icon icon={Cursor02Icon} size={13} />
                          <span>{t(m.pickDesktopElementButton)}</span>
                        </Button>
                      ) : null}
                    </>
                  ) : null}

                  {recorderStatus === "paused" ? (
                    <Button
                      data-testid="teach-task-resume-button"
                      onClick={() => void handleResumeRecording()}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon icon={PlayIcon} size={13} />
                      <span>{t(m.resumeRecording)}</span>
                    </Button>
                  ) : null}

                  {recorderStatus === "recording" ||
                  recorderStatus === "paused" ||
                  steps.length > 0 ? (
                    <Button
                      data-testid="teach-task-stop-generate-button"
                      onClick={() => void handleStopAndGenerate()}
                      size="compact"
                      tone="primary"
                      type="button"
                    >
                      <Icon icon={StopIcon} size={13} />
                      <span>{t(m.stopAndGenerate)}</span>
                    </Button>
                  ) : null}

                  {steps.length > 0 ? (
                    <Button
                      aria-label={t(m.discardRecording)}
                      onClick={() => void handleDiscard()}
                      size="compactIcon"
                      title={t(m.discardRecording)}
                      tone="ghost"
                      type="button"
                    >
                      <Icon icon={RefreshIcon} size={13} />
                    </Button>
                  ) : null}
                </div>
              </div>

              {maxDurationHit ? (
                <p
                  className="rounded-lg border border-(--app-status-warning-text)/30 bg-(--app-status-warning-surface) px-3 py-2 text-xs text-foreground"
                  role="status"
                >
                  {t(m.maxDurationReached)}
                </p>
              ) : null}

              <TeachTaskBrowserSandbox
                initialUrl={request.initialUrl}
                isRecording={recorderStatus === "recording"}
                onStepCaptured={handleBrowserSandboxStep}
              />
            </div>

            {/* Live step trajectory column */}
            <aside className="flex min-h-72 flex-col gap-2 rounded-xl border border-border bg-card p-3.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-foreground">
                  {t(m.recordedFeedTitle, { count: steps.length })}
                </h3>
                <span className="text-[11px] text-muted-foreground">
                  {recorderStatus === "recording"
                    ? t(m.recordingStatusLive)
                    : recorderStatus === "paused"
                      ? t(m.recordingStatusPaused)
                      : recorderStatus === "stopped"
                        ? t(m.recordingStatusStopped)
                        : t(m.recordingStatusIdle)}
                </span>
              </div>

              {steps.length === 0 ? (
                <p className="py-6 text-center text-xs leading-5 text-muted-foreground">
                  {t(m.recordedFeedEmpty)}
                </p>
              ) : (
                <ol
                  className="workspace-scrollbar flex max-h-96 flex-col gap-2 overflow-y-auto pr-1"
                  data-testid="teach-task-recorded-feed"
                >
                  {steps.map((step) => (
                    <li
                      className="flex flex-col gap-1 rounded-lg border border-border/80 bg-background px-3 py-2 text-xs"
                      key={step.id}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">
                          {step.sequence}. {stepKindLabel(step.kind, t)}:{" "}
                          {step.targetLabel}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {formatTeachElapsedClock(step.elapsedMs)}
                        </span>
                      </div>
                      {step.valueSummary ? (
                        <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                            {step.valueSummary}
                          </code>
                          {step.masked ? (
                            <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-(--app-status-success-text)">
                              <Icon icon={ShieldCheckIcon} size={11} />
                              <span>{t(m.stepMaskedTag)}</span>
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ol>
              )}
            </aside>
          </div>
        ) : null}

        {/* STAGE 2: 6-SECTION SKILL DRAFT EDITOR */}
        {stage === "draft" && draft ? (
          <TeachTaskDraftEditor
            agents={agents}
            draft={draft}
            onChange={handleDraftChange}
            onPolish={
              preferredRoomId ? () => void handlePolishDraft() : undefined
            }
            onSaveSkill={() => void handleSaveSkill()}
            polishing={polishing}
            saveError={saveError}
            saving={saving}
          />
        ) : null}

        {/* STAGE 3: SAFE SAMPLE DRY RUN -> PROMOTE TO AUTOMATION */}
        {stage === "verify" && draft ? (
          <TeachTaskDryRunPanel
            draft={draft}
            onPromoteToAutomation={() => void handlePromoteToAutomation()}
            onRunDryRun={(sample) => void handleRunDryRun(sample)}
            promoting={promoting}
            runningDryRun={runningDryRun}
          />
        ) : null}
      </div>
    </ModalDialog>
  );
}
