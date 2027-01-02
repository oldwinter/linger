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
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import {
  isPlainRecord,
  nonEmptyString,
  safeString,
} from "@/lib/payload-records";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { companionMessages as m } from "./companion.messages";
import { formatCompanionError } from "./companion-error";
import {
  desktopCompanion,
  initializeCompanionRecoveryPhrase,
  invalidateCompanionQueries,
  type CompanionRecoveryPhraseResponse,
} from "./companion-queries";
import {
  CompanionMetaRow,
  CompanionSegmentedTabs,
  CompanionWarningCallout,
} from "./companion-ui";

export type CompanionRecoveryDialogMode = "generate" | "unlock";

const COPY_FEEDBACK_MS = 1_800;
const AUTO_HIDE_RECOVERY_MS = 30_000;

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
  const [prevWordsVisible, setPrevWordsVisible] = useState(true);
  const [wordsRemainingSeconds, setWordsRemainingSeconds] = useState(30);
  const [wordsAutoHiddenNotice, setWordsAutoHiddenNotice] = useState(false);
  if (prevWordsVisible !== wordsVisible) {
    setPrevWordsVisible(wordsVisible);
    if (wordsVisible) {
      setWordsRemainingSeconds(30);
      setWordsAutoHiddenNotice(false);
    }
  }
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [saveMessage, setSaveMessage] = useState<{
    readonly tone: "danger" | "info" | "success";
    readonly text: string;
  } | null>(null);
  const [unlockInput, setUnlockInput] = useState("");
  const [unlockVaultId, setUnlockVaultId] = useState("");
  const [unlockSuccess, setUnlockSuccess] = useState(false);
  const unlockInputId = useId();
  const unlockVaultIdInputId = useId();
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const generatedWords = useMemo(
    () =>
      (typeof generated?.mnemonic === "string" ? generated.mnemonic : "")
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

  const mountedRef = useRef(true);
  const generateInFlightRef = useRef(false);
  const unlockInFlightRef = useRef(false);
  const saveKitInFlightRef = useRef(false);
  const pendingUnlockMnemonicRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingUnlockMnemonicRef.current = null;
    };
  }, []);

  // Auto-hide revealed recovery mnemonic after 30s and clean up timers on hide/close/unmount.
  useEffect(() => {
    if (!generated || !wordsVisible) return;
    const deadline = Date.now() + AUTO_HIDE_RECOVERY_MS;
    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setWordsRemainingSeconds(remaining);
    };
    const hideTimer = window.setTimeout(() => {
      setWordsVisible(false);
      setWordsAutoHiddenNotice(true);
    }, AUTO_HIDE_RECOVERY_MS);
    const tickInterval = window.setInterval(updateRemaining, 1_000);
    return () => {
      window.clearTimeout(hideTimer);
      window.clearInterval(tickInterval);
    };
  }, [generated, wordsVisible]);

  const generateMutation = useMutation<void, unknown, void>({
    mutationFn: async () => {
      // Keep generated plaintext mnemonic strictly in local component state
      // and return void so TanStack Query MutationCache never retains it.
      const response = await initializeCompanionRecoveryPhrase(
        client,
        tenantId,
        {
          action: "generate",
        },
      );
      if (!mountedRef.current) return;
      setGenerated(response);
      setWordsVisible(true);
      setWordsRemainingSeconds(30);
      setWordsAutoHiddenNotice(false);
      setSaveMessage(null);
      void invalidateCompanionQueries(queryClient, tenantId);
    },
    onSettled: () => {
      generateInFlightRef.current = false;
    },
  });

  const unlockMutation = useMutation<
    void,
    unknown,
    { readonly vaultId: string }
  >({
    mutationFn: async ({ vaultId }) => {
      const mnemonic = pendingUnlockMnemonicRef.current ?? "";
      pendingUnlockMnemonicRef.current = null;
      const trimmedVaultId = vaultId.trim();
      try {
        // Return void so neither request variables nor response payloads can
        // leave plaintext mnemonic words in TanStack Query MutationCache.
        await initializeCompanionRecoveryPhrase(client, tenantId, {
          action: "unlock",
          mnemonic: mnemonic.trim(),
          ...(trimmedVaultId ? { vault_id: trimmedVaultId } : {}),
        });
      } finally {
        pendingUnlockMnemonicRef.current = null;
      }
    },
    onSuccess: () => {
      if (!mountedRef.current) return;
      setUnlockSuccess(true);
      void invalidateCompanionQueries(queryClient, tenantId);
    },
    onSettled: () => {
      pendingUnlockMnemonicRef.current = null;
      unlockInFlightRef.current = false;
    },
  });

  const saveKitMutation = useMutation({
    mutationFn: async () => {
      if (
        !desktopBridge ||
        typeof desktopBridge.saveRecoveryKit !== "function" ||
        typeof generated?.mnemonic !== "string"
      ) {
        throw new Error(t(m.recoverySavedKitFailed));
      }
      return await desktopBridge.saveRecoveryKit({
        companionEndpoint: companionEndpoint || undefined,
        createdAt: new Date().toISOString(),
        recoveryPhrase: generatedWords,
        vaultId: safeString(generated.vault_id),
      });
    },
    onError: () => {
      if (!mountedRef.current) return;
      setSaveMessage({ text: t(m.recoverySavedKitFailed), tone: "danger" });
    },
    onSuccess: (result) => {
      if (!mountedRef.current) return;
      if (!isPlainRecord(result)) {
        setSaveMessage({ text: t(m.recoverySavedKitFailed), tone: "danger" });
        return;
      }
      if (result.ok === true) {
        const savedPath = nonEmptyString(result.path);
        setSaveMessage({
          text: savedPath
            ? t(m.recoverySavedKitDesktop, { path: savedPath })
            : t(m.recoverySavedKitFailed),
          tone: savedPath ? "success" : "danger",
        });
      } else if (result.code === "CANCELLED") {
        setSaveMessage({
          text: t(m.recoverySavedKitCancelled),
          tone: "info",
        });
      } else {
        const rawMessage = nonEmptyString(result.message);
        setSaveMessage({
          text: rawMessage
            ? formatSafeUiError(
                { message: rawMessage },
                t(m.recoverySavedKitFailed),
              )
            : t(m.recoverySavedKitFailed),
          tone: "danger",
        });
      }
    },
    onSettled: () => {
      saveKitInFlightRef.current = false;
    },
  });

  function handleGenerate() {
    if (generateInFlightRef.current || generateMutation.isPending) return;
    generateInFlightRef.current = true;
    generateMutation.mutate();
  }

  function handleUnlock() {
    if (
      unlockInFlightRef.current ||
      unlockMutation.isPending ||
      unlockWordCount !== 24
    ) {
      return;
    }
    unlockInFlightRef.current = true;
    pendingUnlockMnemonicRef.current = unlockInput;
    unlockMutation.mutate({
      vaultId: unlockVaultId,
    });
  }

  function handleSaveKit() {
    if (saveKitInFlightRef.current || saveKitMutation.isPending) return;
    saveKitInFlightRef.current = true;
    saveKitMutation.mutate();
  }

  const handleCopyPhrase = async () => {
    const mnemonic =
      typeof generated?.mnemonic === "string" ? generated.mnemonic : "";
    if (!mnemonic) return;
    window.clearTimeout(copyTimerRef.current);
    try {
      await navigator.clipboard.writeText(mnemonic);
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
      closeDisabled={busy}
      closeOnBackdrop
      description={description}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button
            data-voice-close
            disabled={busy}
            onClick={onClose}
            tone="secondary"
          >
            {t(commonMessages.close)}
          </Button>
          {mode === "generate" && !generated ? (
            <Button
              data-voice-risk="never"
              loading={generateMutation.isPending}
              onClick={handleGenerate}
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
              data-voice-risk="never"
              disabled={unlockWordCount !== 24}
              loading={unlockMutation.isPending}
              onClick={handleUnlock}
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
      onClose={onClose}
      size="lg"
      title={title}
    >
      <div className="flex flex-col gap-4 px-5 pt-1 pb-5">
        <CompanionSegmentedTabs
          ariaLabel={title}
          disabled={busy}
          items={[
            { id: "generate", label: t(m.recoveryTabGenerate) },
            { id: "unlock", label: t(m.recoveryTabUnlock) },
          ]}
          onChange={(nextMode) => {
            generateMutation.reset();
            unlockMutation.reset();
            saveKitMutation.reset();
            setSaveMessage(null);
            setMode(nextMode);
          }}
          value={mode}
        />

        {mode === "generate" ? (
          generated ? (
            <div className="flex flex-col gap-3">
              <CompanionWarningCallout>
                {t(m.recoveryOnceWarning)}
              </CompanionWarningCallout>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <CompanionMetaRow>
                  <span className="font-mono">
                    {t(m.syncVaultIdLabel, {
                      id: safeString(generated.vault_id),
                    })}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">
                    {t(m.recoveryVerifyTagLabel, {
                      tag: safeString(generated.verify_tag),
                    })}
                  </span>
                </CompanionMetaRow>
                <Button
                  data-voice-risk="never"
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

              {wordsVisible ? (
                <p
                  className="text-[11px] tabular-nums text-muted-foreground"
                  data-testid="companion-recovery-autohide"
                >
                  {t(uxr.recoveryAutoHideHint, {
                    seconds: wordsRemainingSeconds,
                  })}
                </p>
              ) : wordsAutoHiddenNotice ? (
                <p
                  className="text-[11px] text-muted-foreground"
                  data-testid="companion-recovery-autohidden"
                  role="status"
                >
                  {t(uxr.recoveryAutoHiddenNotice)}
                </p>
              ) : null}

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
                    onClick={handleSaveKit}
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
                  {formatCompanionError(generateMutation.error, t)}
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
                onChange={(event) => {
                  unlockMutation.reset();
                  setUnlockInput(event.target.value);
                }}
                placeholder={t(m.recoveryPhraseInputPlaceholder)}
                rows={4}
                value={unlockInput}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                className="text-sm font-medium text-foreground"
                htmlFor={unlockVaultIdInputId}
              >
                {t(m.recoveryVaultIdInputLabel)}
              </label>
              <input
                autoComplete="off"
                className="h-9 w-full rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                disabled={unlockMutation.isPending || unlockSuccess}
                id={unlockVaultIdInputId}
                onChange={(event) => {
                  unlockMutation.reset();
                  setUnlockVaultId(event.target.value);
                }}
                placeholder={t(m.recoveryVaultIdInputPlaceholder)}
                spellCheck={false}
                type="text"
                value={unlockVaultId}
              />
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t(m.recoveryVaultIdInputHint)}
              </p>
            </div>
            {unlockMutation.isError ? (
              <FormFeedback tone="danger">
                {formatCompanionError(unlockMutation.error, t)}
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
