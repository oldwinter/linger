import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download04Icon,
  Key01Icon,
  Shield01Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { companionMessages as m } from "./companion.messages";
import {
  desktopCompanion,
  initializeCompanionRecoveryPhrase,
  invalidateCompanionQueries,
  type CompanionRecoveryPhraseResponse,
} from "./companion-queries";

export type CompanionRecoveryDialogMode = "generate" | "unlock";

const COPY_FEEDBACK_MS = 1_800;

/**
 * Displays a one-time 24-word BIP-39 Recovery Kit (with clipboard copy and
 * optional Desktop 0o600 secure export) or unlocks an existing E2EE vault from
 * a 24-word recovery phrase on a new device.
 */
export function CompanionRecoveryDialog({
  companionEndpoint,
  initialMode,
  onClose,
  tenantId,
}: {
  companionEndpoint?: string;
  initialMode: CompanionRecoveryDialogMode;
  onClose: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktopBridge = desktopCompanion();

  const [mode, setMode] = useState<CompanionRecoveryDialogMode>(initialMode);
  const [generated, setGenerated] =
    useState<CompanionRecoveryPhraseResponse | null>(null);
  const [wordsVisible, setWordsVisible] = useState(true);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [saveMessage, setSaveMessage] = useState<{
    readonly tone: "danger" | "info" | "success";
    readonly text: string;
  } | null>(null);
  const [unlockInput, setUnlockInput] = useState("");
  const [unlockSuccess, setUnlockSuccess] = useState(false);
  const unlockInputId = useId();
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const generatedWords = useMemo(
    () =>
      (generated?.mnemonic ?? "")
        .trim()
        .split(/\s+/u)
        .filter((word) => word.length > 0),
    [generated?.mnemonic],
  );

  const unlockWordCount = useMemo(
    () =>
      unlockInput
        .trim()
        .split(/\s+/u)
        .filter((word) => word.length > 0).length,
    [unlockInput],
  );

  const generateMutation = useMutation({
    mutationFn: () =>
      initializeCompanionRecoveryPhrase(client, tenantId, {
        action: "generate",
      }),
    onSuccess: (response) => {
      setGenerated(response);
      setWordsVisible(true);
      setSaveMessage(null);
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const unlockMutation = useMutation({
    mutationFn: (mnemonic: string) =>
      initializeCompanionRecoveryPhrase(client, tenantId, {
        action: "unlock",
        mnemonic: mnemonic.trim(),
      }),
    onSuccess: () => {
      setUnlockSuccess(true);
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const saveKitMutation = useMutation({
    mutationFn: async () => {
      if (!desktopBridge || !generated?.mnemonic) {
        throw new Error(t(m.recoverySavedKitFailed));
      }
      return await desktopBridge.saveRecoveryKit({
        companionEndpoint: companionEndpoint || undefined,
        createdAt: new Date().toISOString(),
        recoveryPhrase: generatedWords,
        vaultId: generated.vault_id,
      });
    },
    onError: () => {
      setSaveMessage({ text: t(m.recoverySavedKitFailed), tone: "danger" });
    },
    onSuccess: (result) => {
      if (result.ok) {
        setSaveMessage({
          text: t(m.recoverySavedKitDesktop, { path: result.path }),
          tone: "success",
        });
      } else if (result.code === "CANCELLED") {
        setSaveMessage({
          text: t(m.recoverySavedKitCancelled),
          tone: "info",
        });
      } else {
        setSaveMessage({
          text: result.message || t(m.recoverySavedKitFailed),
          tone: "danger",
        });
      }
    },
  });

  const handleCopyPhrase = async () => {
    if (!generated?.mnemonic) return;
    window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(generated.mnemonic);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    copyTimerRef.current = window.setTimeout(
      () => setCopyState("idle"),
      COPY_FEEDBACK_MS,
    );
  };

  const title =
    mode === "generate"
      ? t(m.recoveryDialogGenerateTitle)
      : t(m.recoveryDialogUnlockTitle);
  const description =
    mode === "generate"
      ? t(m.recoveryDialogGenerateDescription)
      : t(m.recoveryDialogUnlockDescription);

  const busy =
    generateMutation.isPending ||
    unlockMutation.isPending ||
    saveKitMutation.isPending;

  return (
    <ModalDialog
      closeOnBackdrop={!busy}
      description={description}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button disabled={busy} onClick={onClose} tone="secondary">
            {t(commonMessages.close)}
          </Button>
          {mode === "generate" && !generated ? (
            <Button
              loading={generateMutation.isPending}
              onClick={() => generateMutation.mutate()}
              tone="primary"
            >
              <Icon icon={Key01Icon} size={14} />
              <span>
                {generateMutation.isPending
                  ? t(m.recoveryGeneratingButton)
                  : t(m.recoveryGenerateButton)}
              </span>
            </Button>
          ) : mode === "unlock" && !unlockSuccess ? (
            <Button
              disabled={unlockWordCount !== 24}
              loading={unlockMutation.isPending}
              onClick={() => unlockMutation.mutate(unlockInput)}
              tone="primary"
            >
              <Icon icon={Shield01Icon} size={14} />
              <span>
                {unlockMutation.isPending
                  ? t(m.recoveryUnlockingButton)
                  : t(m.recoveryUnlockButton)}
              </span>
            </Button>
          ) : null}
        </div>
      }
      onClose={() => {
        if (!busy) onClose();
      }}
      size="lg"
      title={title}
    >
      <div className="flex flex-col gap-4 px-5 pt-1 pb-5">
        <div
          aria-label={title}
          className="inline-flex w-fit items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
          role="tablist"
        >
          <button
            aria-selected={mode === "generate"}
            className={
              mode === "generate"
                ? "rounded-lg bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-xs"
                : "rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            }
            disabled={busy}
            onClick={() => setMode("generate")}
            role="tab"
            type="button"
          >
            {t(m.recoveryTabGenerate)}
          </button>
          <button
            aria-selected={mode === "unlock"}
            className={
              mode === "unlock"
                ? "rounded-lg bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-xs"
                : "rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            }
            disabled={busy}
            onClick={() => setMode("unlock")}
            role="tab"
            type="button"
          >
            {t(m.recoveryTabUnlock)}
          </button>
        </div>

        {mode === "generate" ? (
          generated ? (
            <div className="flex flex-col gap-3">
              <div
                className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs text-[var(--app-status-warning-text)]"
                role="status"
              >
                {t(m.recoveryOnceWarning)}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="font-mono">
                    {t(m.syncVaultIdLabel, { id: generated.vault_id })}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">
                    {t(m.recoveryVerifyTagLabel, { tag: generated.verify_tag })}
                  </span>
                </div>
                <Button
                  onClick={() => setWordsVisible((visible) => !visible)}
                  size="compact"
                  tone="ghost"
                >
                  <Icon
                    icon={wordsVisible ? ViewOffIcon : ViewIcon}
                    size={14}
                  />
                  <span>
                    {wordsVisible
                      ? t(m.recoveryHideWords)
                      : t(m.recoveryShowWords)}
                  </span>
                </Button>
              </div>

              <ol
                className="grid grid-cols-2 gap-2 rounded-xl border border-border bg-muted/40 p-3 sm:grid-cols-3"
                data-testid="companion-recovery-words"
              >
                {generatedWords.map((word, index) => (
                  <li
                    className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 font-mono text-xs text-foreground"
                    key={`${index + 1}-${word}`}
                  >
                    <span className="w-5 text-right text-muted-foreground tabular-nums">
                      {index + 1}.
                    </span>
                    <span className="truncate font-medium">
                      {wordsVisible ? word : "••••••"}
                    </span>
                  </li>
                ))}
              </ol>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  data-voice-risk="never"
                  onClick={() => void handleCopyPhrase()}
                  size="compact"
                  tone="secondary"
                >
                  <Icon
                    icon={
                      copyState === "copied"
                        ? CheckmarkCircle02Icon
                        : Copy01Icon
                    }
                    size={14}
                  />
                  <span>
                    {copyState === "copied"
                      ? t(m.recoveryCopiedPhrase)
                      : copyState === "failed"
                        ? t(m.recoveryCopyFailed)
                        : t(m.recoveryCopyPhrase)}
                  </span>
                </Button>

                {desktopBridge ? (
                  <Button
                    data-voice-risk="never"
                    loading={saveKitMutation.isPending}
                    onClick={() => saveKitMutation.mutate()}
                    size="compact"
                    tone="primary"
                  >
                    <Icon icon={Download04Icon} size={14} />
                    <span>
                      {saveKitMutation.isPending
                        ? t(m.recoverySavingKitDesktop)
                        : t(m.recoverySaveKitDesktop)}
                    </span>
                  </Button>
                ) : null}
              </div>

              {saveMessage ? (
                <FormFeedback tone={saveMessage.tone}>
                  {saveMessage.text}
                </FormFeedback>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-3 rounded-xl border border-border bg-muted/40 p-4 text-sm text-foreground">
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(m.recoveryGeneratePrompt)}
              </p>
              {generateMutation.isError ? (
                <FormFeedback tone="danger">
                  {generateMutation.error.message}
                </FormFeedback>
              ) : null}
            </div>
          )
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  className="text-sm font-medium text-foreground"
                  htmlFor={unlockInputId}
                >
                  {t(m.recoveryPhraseInputLabel)}
                </label>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t(m.recoveryWordCount, { count: unlockWordCount })}
                </span>
              </div>
              <textarea
                className="min-h-24 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={unlockMutation.isPending || unlockSuccess}
                id={unlockInputId}
                onChange={(event) => setUnlockInput(event.target.value)}
                placeholder={t(m.recoveryPhraseInputPlaceholder)}
                rows={4}
                value={unlockInput}
              />
            </div>
            {unlockMutation.isError ? (
              <FormFeedback tone="danger">
                {unlockMutation.error.message}
              </FormFeedback>
            ) : null}
            {unlockSuccess ? (
              <FormFeedback tone="success">
                {t(m.recoveryUnlockSuccess)}
              </FormFeedback>
            ) : null}
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
