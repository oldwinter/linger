import {
  SentIcon,
  Shield01Icon,
  SparklesIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  encodeArchiveFileToBase64,
  MAX_AGENT_PACKAGE_ARCHIVE_BASE64_CHARS,
  MAX_AGENT_PACKAGE_PREVIEW_MESSAGE_CHARS,
  MAX_AGENT_PACKAGE_PREVIEW_TURNS,
  previewChatAgentPackage,
  type AgentPackageBlockedResponse,
  type AgentPackageManifestSummary,
  type AgentPackagePreviewMessage,
  type AgentPackageSandboxGuarantee,
} from "./agent-package-api";
import { AgentPackageBlockedAlert } from "./agent-package-blocked-alert";
import { isPlainRecord, trimmedString } from "./agent-package-guards";
import { agentPackageMessages as m } from "./agent-package.messages";

const DEFAULT_GUARANTEES: readonly AgentPackageSandboxGuarantee[] = [
  "zero_persistence",
  "zero_tools",
  "zero_personal_data",
];

function guaranteeMessage(key: AgentPackageSandboxGuarantee) {
  switch (key) {
    case "zero_persistence":
      return m.guaranteeZeroPersistence;
    case "zero_tools":
      return m.guaranteeZeroTools;
    case "zero_personal_data":
      return m.guaranteeZeroPersonalData;
    default:
      return null;
  }
}

/**
 * Stateless, zero-permission 3-turn sandbox interview modal for v1.0 / v1.1
 * .linger-agent.zip packages (#06-B). Never persists transcript state.
 */
export function AgentPackageTrialModal({
  canImport,
  file,
  initialManifest,
  initialPrompt,
  onClose,
  onConfirmImport,
  tenantId,
}: {
  canImport: boolean;
  file: File;
  initialManifest: AgentPackageManifestSummary | null;
  initialPrompt?: string | null;
  onClose: () => void;
  onConfirmImport: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();

  const [manifest, setManifest] = useState<AgentPackageManifestSummary | null>(
    isPlainRecord(initialManifest) ? initialManifest : null,
  );
  const [messages, setMessages] = useState<AgentPackagePreviewMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [maxTurns, setMaxTurns] = useState(MAX_AGENT_PACKAGE_PREVIEW_TURNS);
  const [turnsUsed, setTurnsUsed] = useState(0);
  const [guarantees, setGuarantees] =
    useState<readonly AgentPackageSandboxGuarantee[]>(DEFAULT_GUARANTEES);
  const [busy, setBusy] = useState(false);
  const [pendingUserPrompt, setPendingUserPrompt] = useState<string | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<AgentPackageBlockedResponse | null>(
    null,
  );

  const archiveBase64Ref = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const sendInFlightRef = useRef(false);
  const sendEpochRef = useRef(0);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const autoSentInitialRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sendEpochRef.current += 1;
      sendInFlightRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      setPendingUserPrompt(null);
      setBusy(false);
    };
  }, []);

  useEffect(() => {
    archiveBase64Ref.current = null;
  }, [file]);

  useEffect(() => {
    const endNode = transcriptEndRef.current;
    if (endNode && typeof endNode.scrollIntoView === "function") {
      endNode.scrollIntoView({ block: "nearest" });
    }
  }, [messages.length, busy]);

  const validDemoPrompts = Array.isArray(manifest?.demo_prompts)
    ? manifest.demo_prompts.filter(
        (prompt): prompt is string =>
          typeof prompt === "string" && prompt.trim().length > 0,
      )
    : [];
  const starterPrompts =
    validDemoPrompts.length > 0
      ? validDemoPrompts.slice(0, 3)
      : [
          t(m.trialDefaultPrompt1),
          t(m.trialDefaultPrompt2),
          t(m.trialDefaultPrompt3),
        ];

  const remainingTurns = Math.max(0, maxTurns - turnsUsed);
  const trialComplete = turnsUsed >= maxTurns;
  const manifestName = trimmedString(manifest?.name);
  const manifestSubtitle =
    trimmedString(manifest?.tagline) || trimmedString(manifest?.description);
  const manifestSchemaVersion = trimmedString(manifest?.schema_version);
  const displayName = manifestName || file.name;

  function resolvePreviewError(error: unknown): {
    text: string;
    exhausted?: boolean;
  } {
    if (error instanceof TeamHubError) {
      const code = error.code?.toUpperCase() ?? "";
      if (code === "TRIAL_TURN_LIMIT_REACHED") {
        return { text: t(m.trialErrorTurnLimit), exhausted: true };
      }
      if (
        error.status === 413 ||
        code === "PACKAGE_TOO_LARGE" ||
        code === "PAYLOAD_TOO_LARGE"
      ) {
        return { text: t(m.trialErrorTooLarge) };
      }
      if (error.status === 429) {
        return { text: t(m.trialErrorRateLimited) };
      }
      if (error.status === 503 || code === "PREVIEW_MODEL_UNAVAILABLE") {
        return { text: t(m.trialErrorUnavailable) };
      }
      if (error.status === 403) {
        return { text: t(m.trialErrorForbidden) };
      }
      if (error.message) {
        return { text: error.message };
      }
    }
    return { text: t(m.trialErrorGeneric) };
  }

  async function sendTurn(rawText: string) {
    const trimmed = rawText.trim();
    if (!trimmed || sendInFlightRef.current || trialComplete) return;
    if (trimmed.length > MAX_AGENT_PACKAGE_PREVIEW_MESSAGE_CHARS) return;

    sendInFlightRef.current = true;
    const epoch = sendEpochRef.current + 1;
    sendEpochRef.current = epoch;
    setBusy(true);
    setPendingUserPrompt(trimmed);
    setErrorMessage(null);
    setBlocked(null);

    const priorMessages = messages;
    const nextPayload: AgentPackagePreviewMessage[] = [
      ...priorMessages,
      { role: "user", content: trimmed },
    ];
    setDraft("");

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const maxDecodedBytes = Math.floor(
        (MAX_AGENT_PACKAGE_ARCHIVE_BASE64_CHARS * 3) / 4,
      );
      if (file.size > maxDecodedBytes) {
        if (mountedRef.current && sendEpochRef.current === epoch) {
          setDraft(trimmed);
          setErrorMessage(t(m.trialErrorTooLarge));
        }
        return;
      }

      let encoded = archiveBase64Ref.current;
      if (!encoded) {
        encoded = await encodeArchiveFileToBase64(file);
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          sendEpochRef.current !== epoch
        ) {
          return;
        }
        if (encoded.length > MAX_AGENT_PACKAGE_ARCHIVE_BASE64_CHARS) {
          setDraft(trimmed);
          setErrorMessage(t(m.trialErrorTooLarge));
          return;
        }
        archiveBase64Ref.current = encoded;
      }

      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        sendEpochRef.current !== epoch
      ) {
        return;
      }

      const outcome = await previewChatAgentPackage(
        client,
        tenantId,
        {
          archiveBase64: encoded,
          messages: nextPayload,
        },
        controller.signal,
      );

      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        sendEpochRef.current !== epoch
      ) {
        return;
      }

      if (outcome.blocked) {
        setDraft(trimmed);
        setBlocked(outcome.response);
        return;
      }

      const { response } = outcome;
      const replyText = isPlainRecord(response)
        ? trimmedString(response.reply)
        : "";
      if (!replyText) {
        setDraft(trimmed);
        setErrorMessage(t(m.trialErrorGeneric));
        return;
      }

      if (isPlainRecord(response.manifest_summary)) {
        setManifest(response.manifest_summary);
      }
      setMaxTurns(
        typeof response.max_turns === "number" &&
          Number.isInteger(response.max_turns) &&
          response.max_turns > 0
          ? response.max_turns
          : MAX_AGENT_PACKAGE_PREVIEW_TURNS,
      );
      setTurnsUsed(
        typeof response.turn_index === "number" &&
          Number.isInteger(response.turn_index) &&
          response.turn_index >= 0
          ? response.turn_index
          : turnsUsed + 1,
      );
      if (
        Array.isArray(response.sandbox_guarantees) &&
        response.sandbox_guarantees.length > 0
      ) {
        setGuarantees(response.sandbox_guarantees);
      }
      setMessages([
        ...nextPayload,
        {
          role: "assistant",
          content:
            typeof response.reply === "string" ? response.reply : replyText,
        },
      ]);
    } catch (error) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        sendEpochRef.current !== epoch
      ) {
        return;
      }
      const mapped = resolvePreviewError(error);
      setDraft(trimmed);
      setErrorMessage(mapped.text);
      if (mapped.exhausted) {
        setTurnsUsed(maxTurns);
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (sendEpochRef.current === epoch) {
        sendInFlightRef.current = false;
        if (mountedRef.current) {
          setPendingUserPrompt(null);
          setBusy(false);
        }
      }
    }
  }

  useEffect(() => {
    const prompt = initialPrompt?.trim();
    if (!prompt || autoSentInitialRef.current) return;
    autoSentInitialRef.current = true;
    let settled = false;
    const runEpoch = sendEpochRef.current + 1;
    void sendTurn(prompt).finally(() => {
      settled = true;
    });
    return () => {
      if (!settled) {
        autoSentInitialRef.current = false;
        if (sendEpochRef.current === runEpoch) {
          sendEpochRef.current += 1;
          sendInFlightRef.current = false;
          abortRef.current?.abort();
          abortRef.current = null;
          setPendingUserPrompt(null);
          setBusy(false);
        }
      }
    };
    // Intentionally fires once when launched from a starter prompt chip.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt]);

  function handleReset() {
    sendEpochRef.current += 1;
    sendInFlightRef.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setPendingUserPrompt(null);
    setMessages([]);
    setTurnsUsed(0);
    setDraft("");
    setErrorMessage(null);
    setBlocked(null);
  }

  return (
    <ModalDialog
      closeOnBackdrop={false}
      description={t(m.trialDialogSubtitle)}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">
            {canImport
              ? t(m.trialNothingSavedNote)
              : t(m.trialHireDisabledHint)}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {messages.length > 0 ? (
              <Button
                disabled={busy}
                onClick={handleReset}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(m.trialResetAction)}
              </Button>
            ) : null}
            <Button
              data-voice-close=""
              onClick={onClose}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.trialDiscardAction)}
            </Button>
            <Button
              data-testid="agent-package-trial-hire-button"
              disabled={!canImport || busy || Boolean(blocked)}
              onClick={onConfirmImport}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={Upload01Icon} size={13} />
              {t(m.trialHireAction)}
            </Button>
          </div>
        </div>
      }
      headerActions={
        <span
          className={cn(
            "inline-flex min-h-7 items-center rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums",
            trialComplete
              ? "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)"
              : "border-border bg-muted/40 text-foreground",
          )}
          data-testid="agent-package-trial-turn-counter"
        >
          {trialComplete
            ? t(m.trialTurnLimitBadge, { max: maxTurns, used: turnsUsed })
            : `${t(m.trialTurnCounter, { used: turnsUsed, max: maxTurns })} · ${t(m.trialTurnsRemaining, { remaining: remainingTurns })}`}
        </span>
      }
      onClose={onClose}
      size="lg"
      title={
        manifestName
          ? t(m.trialDialogTitle, { name: manifestName })
          : t(m.trialDialogTitleFallback)
      }
    >
      <div
        className="flex flex-col gap-3 px-5 pt-1 pb-2"
        data-testid="agent-package-trial-modal"
      >
        {/* Blind-box identity header + zero-permission guarantee strip */}
        <section className="space-y-2 rounded-xl border border-border bg-muted/30 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-primary/30 bg-primary/10 text-primary">
                <Icon icon={SparklesIcon} size={14} />
              </span>
              <div className="min-w-0">
                <p className="truncate font-semibold text-foreground">
                  {displayName}
                </p>
                {manifestSubtitle ? (
                  <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                    {manifestSubtitle}
                  </p>
                ) : null}
              </div>
            </div>
            {manifestSchemaVersion ? (
              <span className="shrink-0 rounded-md border border-border bg-app-surface px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                v{manifestSchemaVersion}
              </span>
            ) : null}
          </div>

          <div
            className="flex flex-wrap gap-1.5"
            data-testid="agent-package-sandbox-guarantees"
          >
            {guarantees.map((guarantee) => (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text)"
                key={guarantee}
              >
                <Icon icon={Shield01Icon} size={11} />
                {(() => {
                  const msg = guaranteeMessage(guarantee);
                  return msg ? t(msg) : String(guarantee);
                })()}
              </span>
            ))}
          </div>
        </section>

        {/* Transcript viewport */}
        <div className="workspace-scrollbar flex max-h-80 min-h-48 flex-col gap-2.5 overflow-y-auto rounded-xl border border-border bg-app-surface p-3">
          {messages.length === 0 && !busy && !pendingUserPrompt ? (
            <div className="m-auto max-w-md space-y-2 py-6 text-center">
              <p className="text-sm font-medium text-foreground">
                {t(m.trialEmptyTitle)}
              </p>
              <p className="text-xs leading-5 text-muted-foreground">
                {t(m.trialEmptyBody)}
              </p>
            </div>
          ) : (
            <>
              {messages.map((msg, idx) => (
                <div
                  className={cn(
                    "flex flex-col gap-1",
                    msg.role === "user" ? "items-end" : "items-start",
                  )}
                  data-role={msg.role}
                  key={`${msg.role}-${idx}`}
                >
                  <span className="px-1 text-[10px] font-medium text-muted-foreground">
                    {msg.role === "user" ? t(m.trialRoleUser) : displayName}
                  </span>
                  <div
                    className={cn(
                      "max-w-[85%] whitespace-pre-wrap rounded-xl border px-3 py-2 text-xs leading-5 [overflow-wrap:anywhere]",
                      msg.role === "user"
                        ? "border-primary/25 bg-primary/10 text-foreground"
                        : "border-border bg-muted/35 text-foreground",
                    )}
                  >
                    {msg.content}
                  </div>
                </div>
              ))}
              {pendingUserPrompt ? (
                <div
                  className="flex flex-col items-end gap-1"
                  data-testid="agent-package-trial-pending-user"
                >
                  <span className="px-1 text-[10px] font-medium text-muted-foreground">
                    {t(m.trialRoleUser)}
                  </span>
                  <div className="max-w-[85%] whitespace-pre-wrap rounded-xl border border-primary/25 bg-primary/10 px-3 py-2 text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
                    {pendingUserPrompt}
                  </div>
                </div>
              ) : null}
            </>
          )}
          {busy ? (
            <div
              className="inline-flex items-center gap-1.5 self-start rounded-xl border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
              role="status"
            >
              <Spinner size={13} />
              <span>{t(m.trialSendingAction)}</span>
            </div>
          ) : null}
          <div ref={transcriptEndRef} />
        </div>

        {/* Starter prompt chips (shown only before the first turn) */}
        {messages.length === 0 && !pendingUserPrompt && !trialComplete ? (
          <div className="flex flex-wrap gap-1.5">
            {starterPrompts.map((prompt, idx) => (
              <button
                className="max-w-full rounded-full border border-border bg-card px-2.5 py-1 text-left text-[11px] text-foreground transition-colors hover:border-border-hover hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [overflow-wrap:anywhere]"
                data-testid={`agent-package-trial-starter-${idx}`}
                disabled={busy}
                key={`${prompt}-${idx}`}
                onClick={() => void sendTurn(prompt)}
                type="button"
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : null}
        {trialComplete ? (
          <p
            className="rounded-xl border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2 text-xs text-(--app-status-success-text)"
            role="status"
          >
            {t(m.trialCompleteBanner)}
          </p>
        ) : null}

        {blocked ? (
          <AgentPackageBlockedAlert mode="import" response={blocked} />
        ) : null}

        {errorMessage ? (
          <p
            className="rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
            role="alert"
          >
            {errorMessage}
          </p>
        ) : null}

        {/* Input row */}
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void sendTurn(draft);
          }}
        >
          <textarea
            aria-label={t(m.trialInputLabel)}
            className="max-h-28 min-h-10 flex-1 resize-y rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
            data-autofocus=""
            disabled={busy || trialComplete}
            maxLength={MAX_AGENT_PACKAGE_PREVIEW_MESSAGE_CHARS}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) {
                return;
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void sendTurn(draft);
              }
            }}
            placeholder={t(
              trialComplete
                ? m.trialInputCompletePlaceholder
                : m.trialInputPlaceholder,
            )}
            rows={2}
            value={draft}
          />
          <Button
            className="shrink-0"
            data-voice-risk="never"
            disabled={busy || trialComplete || !draft.trim()}
            size="compact"
            tone="primary"
            type="submit"
          >
            <Icon icon={SentIcon} size={13} />
            {t(busy ? m.trialSendingAction : m.trialSendAction)}
          </Button>
        </form>
      </div>
    </ModalDialog>
  );
}
