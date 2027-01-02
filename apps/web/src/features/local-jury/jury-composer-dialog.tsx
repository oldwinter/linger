import { isRecord } from "@linger/service-kit";
import {
  Cancel01Icon,
  CpuIcon,
  JudgeIcon,
  Loading03Icon,
  PlayIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  createIdempotencyKey,
  createLocalJuryClient,
  guardHostMemoryGiB,
  isJuryProgressEvent,
  LocalJuryApiError,
  MAGI_READING_PRESET_IDS,
  MAX_JURY_TOPIC_RUNES,
  MIN_JURY_PERSONAS,
  normalizeJuryMemoryGuardStatus,
  normalizeVerdictCardForRoom,
  parseStrictVerdictCard,
  runeLength,
  sanitizeAndClipRunes,
  type JuryDebateProgressEvent,
  type JuryDebateProgressTurn,
  type JuryMemoryGuardStatus,
  type JuryRoomCardFormat,
  type JuryVerdictCard,
  type LocalJuryClient,
  type LocalJuryPresetId,
  type RunJuryPersonaInput,
} from "./jury-api";
import { JuryVerdictCardView } from "./jury-verdict-card";
import { localJuryMessages as m } from "./local-jury.messages";

interface PersonaPresetMeta {
  readonly id: LocalJuryPresetId;
  readonly nameMsg: Message<string>;
  readonly roleMsg: Message<string>;
}

const STANDARD_PERSONA_PRESETS: readonly PersonaPresetMeta[] = [
  {
    id: "sharp_pm",
    nameMsg: m.personaSharpPmName,
    roleMsg: m.personaSharpPmRole,
  },
  {
    id: "paranoid_security",
    nameMsg: m.personaParanoidSecurityName,
    roleMsg: m.personaParanoidSecurityRole,
  },
  {
    id: "pragmatic_architect",
    nameMsg: m.personaPragmaticArchitectName,
    roleMsg: m.personaPragmaticArchitectRole,
  },
  {
    id: "cost_controller",
    nameMsg: m.personaCostControllerName,
    roleMsg: m.personaCostControllerRole,
  },
];

const MAGI_PERSONA_PRESETS: readonly PersonaPresetMeta[] = [
  {
    id: "magi_melchior",
    nameMsg: m.personaMagiMelchiorName,
    roleMsg: m.personaMagiMelchiorRole,
  },
  {
    id: "magi_balthasar",
    nameMsg: m.personaMagiBalthasarName,
    roleMsg: m.personaMagiBalthasarRole,
  },
  {
    id: "magi_casper",
    nameMsg: m.personaMagiCasperName,
    roleMsg: m.personaMagiCasperRole,
  },
];

type ComposerPresetPack = "standard" | "magi";
type ComposerJuryMode = "single_local" | "hybrid";

export interface JuryComposerDialogProps {
  readonly roomId: string;
  readonly initialTopic?: string;
  readonly activeLocalModelId?: string;
  readonly client?: LocalJuryClient;
  readonly onClose: () => void;
  readonly onPosted?: (messageId: string) => void;
}

/**
 * Lazy-loaded `/jury` deliberation modal launched from the Room composer slash
 * menu. Streams live per-juror progress over SSE (eliminating long blocking
 * proxy timeouts), respects the 24 GB unified memory guard, and posts one
 * collapsed traffic-light verdict card via `POST /v0/rooms/:id/jury-verdicts`.
 */
export function JuryComposerDialog({
  activeLocalModelId,
  client: clientOverride,
  initialTopic = "",
  onClose,
  onPosted,
  roomId,
}: JuryComposerDialogProps) {
  const t = useT();
  const topicId = useId();
  const contextId = useId();
  const localModelFieldId = useId();

  const client = useMemo(
    () => clientOverride ?? createLocalJuryClient(),
    [clientOverride],
  );

  const [guard, setGuard] = useState<JuryMemoryGuardStatus | null>(null);
  const [guardLoading, setGuardLoading] = useState(true);
  const [guardUnavailable, setGuardUnavailable] = useState(false);

  const [presetPack, setPresetPack] = useState<ComposerPresetPack>("standard");
  const [topic, setTopic] = useState(() =>
    sanitizeAndClipRunes(initialTopic, MAX_JURY_TOPIC_RUNES),
  );
  const [contextText, setContextText] = useState("");
  const [mode, setMode] = useState<ComposerJuryMode>("single_local");
  const [localModelId, setLocalModelId] = useState(
    () => activeLocalModelId?.trim() ?? "",
  );
  const [selectedPresets, setSelectedPresets] = useState<
    readonly LocalJuryPresetId[]
  >(["sharp_pm", "paranoid_security", "pragmatic_architect"]);
  const [cloudPresetId, setCloudPresetId] =
    useState<LocalJuryPresetId>("paranoid_security");
  const [rounds, setRounds] = useState<1 | 2 | 3>(1);
  const [format, setFormat] = useState<JuryRoomCardFormat>("html_card");

  const [isRunning, setIsRunning] = useState(false);
  const [progressRound, setProgressRound] = useState<{
    readonly round: number;
    readonly total: number;
  } | null>(null);
  const [completedTurns, setCompletedTurns] = useState<
    readonly JuryDebateProgressTurn[]
  >([]);
  const [synthesizing, setSynthesizing] = useState(false);
  const [isPosting, setIsPosting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [verdictCard, setVerdictCard] = useState<JuryVerdictCard | null>(null);
  const [postIdempotencyKey, setPostIdempotencyKey] = useState<string>("");

  const runAbortRef = useRef<AbortController | null>(null);
  const postingRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setGuardLoading(true);
    setGuardUnavailable(false);
    void client
      .getGuardStatus(controller.signal)
      .then((status) => {
        if (controller.signal.aborted) return;
        setGuard(normalizeJuryMemoryGuardStatus(status));
        setGuardLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }
        setGuardUnavailable(true);
        setGuardLoading(false);
      });
    return () => {
      controller.abort();
      runAbortRef.current?.abort();
    };
  }, [client]);

  const topicLen = runeLength(topic.trim());
  const topicTooLong = topicLen > MAX_JURY_TOPIC_RUNES;
  const effectiveLocalModel =
    localModelId.trim() || activeLocalModelId?.trim() || "local-default";

  function formatError(
    error: unknown,
    runMode: ComposerJuryMode = effectiveMode,
  ): string {
    if (error instanceof LocalJuryApiError) {
      const code = error.code?.toLowerCase();
      if (code === "jury_busy" || error.status === 429) {
        return t(m.juryErrorBusy);
      }
      if (code === "multi_local_model_blocked" || error.status === 409) {
        return t(m.juryErrorMultiLocalBlocked);
      }
      if (code === "cloud_caller_unavailable") {
        return t(m.juryErrorCloudUnavailable);
      }
      if (
        code === "node_services_unavailable" ||
        code === "daemon_proxy_failed"
      ) {
        return t(m.juryErrorServiceUnavailable);
      }
      if (error.status === 503) {
        return runMode === "hybrid" && !code
          ? t(m.juryErrorCloudUnavailable)
          : t(m.juryErrorServiceUnavailable);
      }
      if (code === "sensitive_verdict_blocked" || error.status === 422) {
        return t(m.juryErrorSensitiveBlocked);
      }
      if (code === "stream_empty") return t(m.juryErrorStreamEmpty);
      if (code === "stream_incomplete") return t(m.juryErrorStreamIncomplete);
      if (code === "invalid_response") return t(m.juryErrorStreamFailed);
      return formatSafeUiError(error, t(m.juryErrorStreamFailed));
    }
    return formatSafeUiError(error, t(m.juryErrorStreamFailed));
  }

  function selectPresetPack(pack: ComposerPresetPack) {
    setPresetPack(pack);
    setErrorText(null);
    if (pack === "magi") {
      setMode("single_local");
      setSelectedPresets([...MAGI_READING_PRESET_IDS]);
      setCloudPresetId("paranoid_security");
      return;
    }
    setSelectedPresets([
      "sharp_pm",
      "paranoid_security",
      "pragmatic_architect",
    ]);
    setCloudPresetId("paranoid_security");
  }

  function togglePreset(presetId: LocalJuryPresetId) {
    if (selectedPresets.includes(presetId)) {
      if (selectedPresets.length <= MIN_JURY_PERSONAS) return;
      const next = selectedPresets.filter((item) => item !== presetId);
      setSelectedPresets(next);
      if (presetPack !== "magi" && cloudPresetId === presetId && next[0]) {
        setCloudPresetId(next[0]);
      }
      return;
    }
    setSelectedPresets([...selectedPresets, presetId]);
  }

  async function handleRunJury() {
    const trimmedTopic = topic.trim();
    if (!trimmedTopic) {
      setErrorText(t(m.juryErrorTopicRequired));
      return;
    }
    if (runeLength(trimmedTopic) > MAX_JURY_TOPIC_RUNES) {
      setErrorText(t(m.juryErrorTopicTooLong, { max: MAX_JURY_TOPIC_RUNES }));
      return;
    }
    if (selectedPresets.length < MIN_JURY_PERSONAS) {
      setErrorText(t(m.juryErrorPersonasRequired));
      return;
    }

    if (runAbortRef.current) return;
    const controller = new AbortController();
    runAbortRef.current = controller;
    setErrorText(null);
    setVerdictCard(null);
    setProgressRound(null);
    setCompletedTurns([]);
    setSynthesizing(false);
    setIsRunning(true);

    const isMagiPack = presetPack === "magi";
    const resolvedMode: ComposerJuryMode = isMagiPack ? "single_local" : mode;
    const useFullMagiPack =
      isMagiPack &&
      selectedPresets.length === MAGI_READING_PRESET_IDS.length &&
      MAGI_READING_PRESET_IDS.every((id) => selectedPresets.includes(id));

    const activeCloudPreset = selectedPresets.includes(cloudPresetId)
      ? cloudPresetId
      : selectedPresets[0];
    const personas: RunJuryPersonaInput[] = selectedPresets.map((presetId) => {
      const useCloud =
        !isMagiPack &&
        resolvedMode === "hybrid" &&
        presetId === activeCloudPreset;
      return {
        presetId,
        provider: useCloud ? "cloud" : "local",
        modelId: useCloud ? "cloud-default" : effectiveLocalModel,
      };
    });

    const trimmedContext = contextText.trim();
    const debateInput = {
      topic: trimmedTopic,
      ...(trimmedContext ? { context: trimmedContext } : {}),
      ...(useFullMagiPack
        ? {
            presetPack: "magi_reading_club" as const,
            modelId: effectiveLocalModel,
          }
        : { personas }),
      rounds,
      moderatorModelId: effectiveLocalModel,
      moderatorProvider: "local" as const,
    };

    const handleProgress = (event: JuryDebateProgressEvent) => {
      if (controller.signal.aborted || !isJuryProgressEvent(event)) return;
      if (event.kind === "round_started") {
        setProgressRound({
          round: event.roundNumber,
          total: event.totalRounds,
        });
      } else if (event.kind === "turn_completed") {
        setCompletedTurns((prev) => [...prev, event.turn]);
      } else if (event.kind === "synthesis_started") {
        setSynthesizing(true);
      }
    };

    try {
      const response = client.streamDebate
        ? await client.streamDebate(debateInput, {
            signal: controller.signal,
            onProgress: handleProgress,
          })
        : await client.runDebate(debateInput, controller.signal);
      if (controller.signal.aborted) return;
      if (!response?.verdict_card) {
        setErrorText(t(m.juryErrorMissingCard));
        return;
      }
      const normalized = parseStrictVerdictCard(response.verdict_card);
      if (!normalized) {
        setErrorText(
          formatError(
            new LocalJuryApiError({
              status: 502,
              code: "invalid_response",
            }),
            resolvedMode,
          ),
        );
        return;
      }
      setVerdictCard(normalized);
      setPostIdempotencyKey(createIdempotencyKey());
    } catch (error: unknown) {
      if (controller.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      setErrorText(formatError(error, resolvedMode));
    } finally {
      if (runAbortRef.current === controller) {
        runAbortRef.current = null;
        setIsRunning(false);
      }
    }
  }

  function handleCancelRun() {
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    setIsRunning(false);
    setProgressRound(null);
    setSynthesizing(false);
  }

  async function handlePostToRoom() {
    if (!verdictCard || postingRef.current || isPosting) return;
    postingRef.current = true;
    setErrorText(null);
    setIsPosting(true);
    const key = postIdempotencyKey || createIdempotencyKey();
    if (!postIdempotencyKey) setPostIdempotencyKey(key);
    try {
      const posted = await client.postRoomVerdict({
        roomId,
        verdictCard: normalizeVerdictCardForRoom(verdictCard),
        format,
        idempotencyKey: key,
      });
      if (
        !isRecord(posted) ||
        !isRecord(posted.message) ||
        typeof posted.message.id !== "string" ||
        posted.message.id.trim().length === 0
      ) {
        throw new LocalJuryApiError({
          status: 502,
          code: "invalid_response",
        });
      }
      onPosted?.(posted.message.id);
      onClose();
    } catch (error: unknown) {
      setErrorText(formatError(error, "single_local"));
    } finally {
      postingRef.current = false;
      setIsPosting(false);
    }
  }

  const isMagiPack = presetPack === "magi";
  const effectiveMode: ComposerJuryMode = isMagiPack ? "single_local" : mode;
  const singleLocalLocked =
    guard?.max_distinct_local_models === 1 || Boolean(guard?.constrained_24gb);
  const canRunDeliberation =
    !isRunning &&
    topicLen > 0 &&
    !topicTooLong &&
    selectedPresets.length >= MIN_JURY_PERSONAS;

  const visiblePresets = isMagiPack
    ? MAGI_PERSONA_PRESETS
    : STANDARD_PERSONA_PRESETS;

  function handleFieldKeyDown(
    event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>,
  ) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (canRunDeliberation) {
        void handleRunJury();
      }
    }
  }

  return (
    <ModalDialog
      description={t(m.juryDialogDescription)}
      footer={
        verdictCard ? (
          <>
            <Button
              disabled={isPosting}
              onClick={() => {
                setVerdictCard(null);
                setErrorText(null);
              }}
              size="compact"
              tone="ghost"
            >
              {t(m.juryRerunAction)}
            </Button>
            <Button
              disabled={isPosting}
              onClick={() => void handlePostToRoom()}
              size="compact"
              tone="primary"
            >
              {isPosting ? (
                <Icon
                  className="motion-safe:animate-spin"
                  icon={Loading03Icon}
                  size={14}
                />
              ) : (
                <Icon icon={JudgeIcon} size={14} />
              )}
              {isPosting
                ? t(m.juryPostingToRoomAction)
                : t(m.juryPostToRoomAction)}
            </Button>
          </>
        ) : (
          <>
            {isRunning ? (
              <Button onClick={handleCancelRun} size="compact" tone="ghost">
                <Icon icon={Cancel01Icon} size={14} />
                {t(m.juryCancelRunAction)}
              </Button>
            ) : (
              <Button onClick={onClose} size="compact" tone="ghost">
                {t(commonMessages.cancel)}
              </Button>
            )}
            <Button
              disabled={!canRunDeliberation}
              onClick={() => void handleRunJury()}
              size="compact"
              tone="primary"
            >
              {isRunning ? (
                <Icon
                  className="motion-safe:animate-spin"
                  icon={Loading03Icon}
                  size={14}
                />
              ) : (
                <Icon icon={PlayIcon} size={14} />
              )}
              {isRunning ? t(m.juryRunningAction) : t(m.juryRunAction)}
            </Button>
          </>
        )
      }
      onClose={() => {
        runAbortRef.current?.abort();
        onClose();
      }}
      size="lg"
      title={t(m.juryDialogTitle)}
    >
      <div
        className="flex flex-col gap-4 px-5 pt-1 pb-2"
        data-jury-composer-dialog="true"
      >
        {/* 24 GB unified memory guard strip */}
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/45 px-3 py-2 text-xs text-app-muted"
          data-jury-guard-banner="true"
        >
          <Icon className="shrink-0 text-app-ink" icon={CpuIcon} size={14} />
          {guardLoading ? (
            <span>{t(m.juryGuardLoading)}</span>
          ) : guard ? (
            <>
              <span className="font-medium text-app-ink tabular-nums">
                {guard.constrained_24gb
                  ? t(m.juryGuardConstrained24, {
                      active: guard.max_active_debates,
                      conc: guard.max_concurrency,
                    })
                  : t(m.juryGuardStandardHost, {
                      gib: guardHostMemoryGiB(guard),
                      conc: guard.max_concurrency,
                    })}
              </span>
              {singleLocalLocked ? (
                <StatusPill tone="neutral">
                  {t(m.juryGuardSingleLocalLock)}
                </StatusPill>
              ) : null}
              {effectiveMode === "single_local" &&
              selectedPresets.length >= MIN_JURY_PERSONAS ? (
                <StatusPill tone="success">
                  {t(m.juryGuardPrefixCacheOn)}
                </StatusPill>
              ) : null}
              {guard.active_debates > 0 ? (
                <StatusPill tone="warning">
                  {t(m.juryGuardBusy, {
                    active: guard.active_debates,
                    max: guard.max_active_debates,
                  })}
                </StatusPill>
              ) : null}
            </>
          ) : guardUnavailable ? (
            <span>{t(m.juryGuardUnavailable)}</span>
          ) : null}
        </div>

        {errorText ? (
          <FormFeedback tone="danger">{errorText}</FormFeedback>
        ) : null}

        {isRunning ? (
          <div
            aria-live="polite"
            className="flex flex-col gap-2 rounded-xl border border-border bg-muted/35 px-3.5 py-2.5 text-xs"
            data-jury-live-progress="true"
            role="status"
          >
            <div className="flex items-center gap-2 font-medium text-app-ink">
              <Icon
                className="shrink-0 motion-safe:animate-spin"
                icon={Loading03Icon}
                size={13}
              />
              <span>
                {synthesizing
                  ? t(m.juryProgressSynthesizing)
                  : progressRound
                    ? t(m.juryProgressRound, {
                        round: progressRound.round,
                        total: progressRound.total,
                      })
                    : t(m.juryProgressStarting)}
              </span>
            </div>
            {completedTurns.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {completedTurns.map((turn, idx) => (
                  <StatusPill
                    key={`${turn.personaId}:${String(idx)}`}
                    tone="success"
                  >
                    {t(m.juryProgressTurnDone, {
                      name: turn.personaName,
                      ms: Math.max(0, Math.round(turn.latencyMs)),
                    })}
                  </StatusPill>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {verdictCard ? (
          <div className="flex flex-col gap-3">
            <JuryVerdictCardView card={verdictCard} />
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs">
              <span className="font-medium text-app-ink">
                {t(m.juryFormatLabel)}
              </span>
              <div
                aria-label={t(m.juryFormatLabel)}
                className="inline-flex gap-1"
                role="group"
              >
                {(
                  [
                    { id: "html_card", label: t(m.juryFormatHtmlCard) },
                    { id: "text_summary", label: t(m.juryFormatTextSummary) },
                  ] as const
                ).map((option) => (
                  <button
                    aria-pressed={format === option.id}
                    className={cn(
                      "rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      format === option.id
                        ? "border-app-ink bg-app-ink text-background"
                        : "border-border bg-background text-app-muted hover:text-app-ink",
                    )}
                    disabled={isPosting}
                    key={option.id}
                    onClick={() => setFormat(option.id)}
                    type="button"
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3.5">
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-app-ink">
                {t(m.juryPackLabel)}
              </span>
              <div
                aria-label={t(m.juryPackLabel)}
                className="flex flex-wrap gap-1.5"
                data-jury-preset-pack="true"
                role="group"
              >
                {(
                  [
                    { id: "standard", label: t(m.juryPackStandard) },
                    { id: "magi", label: t(m.juryPackMagi) },
                  ] as const
                ).map((opt) => (
                  <button
                    aria-pressed={presetPack === opt.id}
                    className={cn(
                      "min-h-11 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8",
                      presetPack === opt.id
                        ? "border-app-ink bg-app-ink text-background"
                        : "border-border bg-background text-app-muted hover:text-app-ink",
                    )}
                    disabled={isRunning}
                    key={opt.id}
                    onClick={() => selectPresetPack(opt.id)}
                    type="button"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {presetPack === "magi" ? (
              <div
                className="flex items-center gap-2 rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2 text-xs text-(--app-status-success-text)"
                data-jury-magi-isolation="true"
              >
                <Icon className="shrink-0" icon={ShieldCheckIcon} size={14} />
                <span>{t(m.juryMagiIsolationHint)}</span>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  className="text-xs font-medium text-app-ink"
                  htmlFor={topicId}
                >
                  {t(m.juryTopicLabel)}
                </label>
                <span
                  className={cn(
                    "font-mono text-[11px] tabular-nums",
                    topicTooLong ? "text-destructive" : "text-app-muted",
                  )}
                  data-jury-topic-counter="true"
                >
                  {t(m.juryTopicCounter, {
                    count: topicLen,
                    max: MAX_JURY_TOPIC_RUNES,
                  })}
                </span>
              </div>
              <textarea
                className="min-h-20 w-full resize-y rounded-xl border border-border bg-background px-3 py-2 text-sm text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-autofocus=""
                disabled={isRunning}
                id={topicId}
                onChange={(event) => {
                  setTopic(event.target.value);
                  if (errorText) setErrorText(null);
                }}
                onKeyDown={handleFieldKeyDown}
                placeholder={t(m.juryTopicPlaceholder)}
                rows={3}
                value={topic}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-app-ink">
                  {t(m.juryModeLabel)}
                </span>
                <div
                  aria-label={t(m.juryModeLabel)}
                  className="flex flex-wrap gap-1.5"
                  role="group"
                >
                  {(
                    [
                      { id: "single_local", label: t(m.juryModeSingleLocal) },
                      { id: "hybrid", label: t(m.juryModeHybrid) },
                    ] as const
                  ).map((opt) => {
                    const lockedByMagi = isMagiPack && opt.id === "hybrid";
                    return (
                      <button
                        aria-pressed={effectiveMode === opt.id}
                        className={cn(
                          "min-h-11 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8",
                          effectiveMode === opt.id
                            ? "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)"
                            : "border-border bg-background text-app-muted hover:text-app-ink",
                        )}
                        disabled={isRunning || lockedByMagi}
                        key={opt.id}
                        onClick={() => {
                          if (lockedByMagi) return;
                          setMode(opt.id);
                        }}
                        type="button"
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-app-ink">
                  {t(m.juryRoundsLabel)}
                </span>
                <div
                  aria-label={t(m.juryRoundsLabel)}
                  className="flex gap-1.5"
                  role="group"
                >
                  {([1, 2, 3] as const).map((count) => (
                    <button
                      aria-pressed={rounds === count}
                      className={cn(
                        "min-h-11 rounded-full border px-3 py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8",
                        rounds === count
                          ? "border-app-ink bg-app-ink text-background"
                          : "border-border bg-background text-app-muted hover:text-app-ink",
                      )}
                      disabled={isRunning}
                      key={count}
                      onClick={() => setRounds(count)}
                      type="button"
                    >
                      {t(m.juryRoundOption, { count })}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {effectiveMode === "hybrid" ? (
              <div
                className="flex items-start gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-(--app-status-warning-text)"
                data-jury-hybrid-direct-warning="true"
              >
                <Icon
                  className="mt-0.5 shrink-0"
                  icon={ShieldAlertIcon}
                  size={14}
                />
                <span>{t(m.juryModeHybridDirectWarn)}</span>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-app-ink">
                {t(m.juryPersonasLabel, { count: selectedPresets.length })}
              </span>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {visiblePresets.map((preset) => {
                  const selected = selectedPresets.includes(preset.id);
                  const isCloudSlot =
                    effectiveMode === "hybrid" &&
                    selected &&
                    cloudPresetId === preset.id;
                  return (
                    <div
                      className={cn(
                        "flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition-colors",
                        selected
                          ? "border-app-ink/40 bg-app-surface text-app-ink"
                          : "border-border/70 bg-muted/20 text-app-muted",
                      )}
                      key={preset.id}
                    >
                      <button
                        aria-pressed={selected}
                        className="flex min-h-11 min-w-0 flex-1 flex-col justify-center text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
                        disabled={isRunning}
                        onClick={() => togglePreset(preset.id)}
                        type="button"
                      >
                        <span className="truncate font-medium">
                          {t(preset.nameMsg)}
                        </span>
                        <span className="truncate text-[11px] text-app-muted">
                          {t(preset.roleMsg)}
                        </span>
                      </button>
                      {effectiveMode === "hybrid" && selected ? (
                        <button
                          aria-pressed={isCloudSlot}
                          className={cn(
                            "min-h-11 shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-6",
                            isCloudSlot
                              ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                              : "border-border bg-muted/60 text-app-muted hover:text-app-ink",
                          )}
                          disabled={isRunning}
                          onClick={() => setCloudPresetId(preset.id)}
                          type="button"
                        >
                          {isCloudSlot
                            ? t(m.verdictProviderCloud)
                            : t(m.verdictProviderLocal)}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label
                className="text-xs font-medium text-app-muted"
                htmlFor={localModelFieldId}
              >
                {t(m.juryModelLabel)}
              </label>
              <input
                className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={isRunning}
                id={localModelFieldId}
                onChange={(event) => setLocalModelId(event.target.value)}
                placeholder={
                  activeLocalModelId?.trim() || t(m.juryModelPlaceholder)
                }
                type="text"
                value={localModelId}
              />
              {effectiveMode === "hybrid" ? (
                <p className="text-[11px] text-app-muted">
                  {t(m.juryCloudModelAutoNote)}
                </p>
              ) : null}
            </div>

            <div className="flex flex-col gap-1">
              <label
                className="text-xs font-medium text-app-muted"
                htmlFor={contextId}
              >
                {t(m.juryContextLabel)}
              </label>
              <textarea
                className="min-h-14 w-full resize-y rounded-xl border border-border bg-background px-3 py-1.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={isRunning}
                id={contextId}
                onChange={(event) => setContextText(event.target.value)}
                onKeyDown={handleFieldKeyDown}
                placeholder={t(m.juryContextPlaceholder)}
                rows={2}
                value={contextText}
              />
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
