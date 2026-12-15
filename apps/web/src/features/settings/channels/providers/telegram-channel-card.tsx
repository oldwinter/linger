import {
  ArrowUpRight01Icon,
  Copy01Icon,
  Delete02Icon,
  RefreshIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { ChannelCard } from "../../channel-card";
import {
  ChannelSetupGuide,
  type ChannelSetupStep,
} from "../channel-setup-guide";
import {
  channelBindingStatusMeta,
  telegramBindingErrorHint,
  telegramErrorMessage,
} from "../channel-status";
import { telegramChannelMessages as tm } from "./telegram.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelTestResponse = components["schemas"]["IMChannelTestResponse"];
type IMChannelPairingChallengeResponse =
  components["schemas"]["IMChannelPairingChallengeResponse"];

const CHANNELS_QUERY_KEY = ["teamhub", "im-channels"] as const;
const BOTFATHER_URL = "https://t.me/BotFather";

interface ActiveCodeState {
  readonly bindingId: string;
  readonly code: string;
  readonly expiresAtIso: string;
}

function formatCountdown(remainingMs: number): {
  readonly min: string;
  readonly sec: string;
} {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return {
    min: String(minutes),
    sec: String(seconds).padStart(2, "0"),
  };
}

function formatCodeDisplay(code: string): string {
  const clean = code.trim().toUpperCase();
  if (clean.length === 6) {
    return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  }
  return clean;
}

function telegramLinkForUsername(
  username: string | undefined,
): string | undefined {
  const clean = username?.replace(/^@+/, "").trim();
  if (!clean || !/^[A-Za-z0-9_]{3,64}$/.test(clean)) return undefined;
  return `https://t.me/${clean}`;
}

/**
 * Settings › Channels › Telegram card:
 * 30-second beginner BotFather guide, connectivity test, encrypted token save,
 * one-time 6-character owner pairing code with countdown, and pause/re-pair/disconnect.
 */
export function TelegramChannelCard({
  available,
  binding,
  defaultOpen = false,
  loading,
}: {
  readonly available: boolean;
  readonly binding: IMChannelBinding | undefined;
  readonly defaultOpen?: boolean;
  readonly loading: boolean;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tokenInputId = useId();

  const status = channelBindingStatusMeta(binding, t);
  const statusError = telegramBindingErrorHint(binding, t);
  const isPaired = Boolean(binding?.remote_user_id);
  const isWaitingPair = Boolean(binding && !isPaired);
  const hasError = Boolean(statusError);

  const [open, setOpen] = useState(defaultOpen || hasError || isWaitingPair);
  const [prevDefaultOpen, setPrevDefaultOpen] = useState(defaultOpen);
  if (prevDefaultOpen !== defaultOpen) {
    setPrevDefaultOpen(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  const [hadWaitingPair, setHadWaitingPair] = useState(isWaitingPair);
  if (hadWaitingPair !== isWaitingPair) {
    setHadWaitingPair(isWaitingPair);
    if (isWaitingPair) setOpen(true);
  }
  const [hadError, setHadError] = useState(hasError);
  if (hadError !== hasError) {
    setHadError(hasError);
    if (hasError) setOpen(true);
  }

  const [botToken, setBotToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [editingToken, setEditingToken] = useState(false);
  const [testResult, setTestResult] = useState<IMChannelTestResponse | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [activeCode, setActiveCode] = useState<ActiveCodeState | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<"code" | "owner" | null>(
    null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  const copyTimer = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  // Hold the plaintext Bot Token in a short-lived ref instead of TanStack Query
  // mutation variables so credentials never linger in MutationCache or Devtools.
  const pendingTokenRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingTokenRef.current = null;
      if (copyTimer.current !== undefined) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  // Live countdown ticker while a pairing challenge is active; stops immediately at 0.
  const effectiveExpiresIso =
    activeCode && binding?.id === activeCode.bindingId
      ? activeCode.expiresAtIso
      : binding?.pairing_expires_at;
  const expiresAtMs = effectiveExpiresIso ? Date.parse(effectiveExpiresIso) : 0;
  const remainingMs = Number.isFinite(expiresAtMs) ? expiresAtMs - nowMs : 0;
  const shouldTickCountdown = Boolean(
    binding &&
    !isPaired &&
    !binding.pairing_locked &&
    Number.isFinite(expiresAtMs) &&
    expiresAtMs > 0 &&
    remainingMs > 0,
  );

  useEffect(() => {
    if (!shouldTickCountdown) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= expiresAtMs) {
        window.clearInterval(id);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [shouldTickCountdown, expiresAtMs]);

  function copyWithFeedback(value: string, target: "code" | "owner") {
    void writeClipboardText(value)
      .then(() => {
        if (!mountedRef.current) return;
        setCopiedTarget(target);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          if (mountedRef.current) setCopiedTarget(null);
        }, 1_500);
      })
      .catch(() => undefined);
  }

  function mapMutationError(err: unknown): string {
    if (err instanceof TeamHubError) {
      if (err.code) {
        const mapped = telegramErrorMessage(err.code, t);
        if (err.code !== "INTERNAL_ERROR" && err.code !== "INVALID_REQUEST") {
          return mapped;
        }
      }
      if (err.status === 403) {
        return t(tm.errorAirgapBlocked);
      }
    }
    return t(tm.actionFailed);
  }

  const testMutation = useMutation<IMChannelTestResponse, unknown, void>({
    mutationFn: async () => {
      const token = pendingTokenRef.current ?? "";
      pendingTokenRef.current = null;
      try {
        return await teamHubData(
          client.api.POST("/v0/channels/{provider}/test", {
            params: { path: { provider: "telegram" } },
            body: { credentials: { bot_token: token } },
          }),
        );
      } finally {
        pendingTokenRef.current = null;
      }
    },
    onMutate: () => {
      setActionError(null);
      setTestResult(null);
    },
    onSuccess: (res) => {
      setTestResult(res);
    },
    onError: (err) => {
      setActionError(mapMutationError(err));
    },
  });

  const configureMutation = useMutation<
    IMChannelPairingChallengeResponse,
    unknown,
    void
  >({
    mutationFn: async () => {
      const token = pendingTokenRef.current ?? "";
      pendingTokenRef.current = null;
      try {
        return await teamHubData(
          client.api.PUT("/v0/channels/{provider}/config", {
            params: { path: { provider: "telegram" } },
            body: { credentials: { bot_token: token } },
          }),
        );
      } finally {
        pendingTokenRef.current = null;
      }
    },
    onMutate: () => {
      setActionError(null);
    },
    onSuccess: (res) => {
      // Wipe plaintext token from browser memory and mutation cache immediately after saving.
      pendingTokenRef.current = null;
      setBotToken("");
      setShowToken(false);
      setEditingToken(false);
      setTestResult(null);
      setNowMs(Date.now());
      setActiveCode({
        bindingId: res.binding.id,
        code: res.pairing_code,
        expiresAtIso: res.pairing_expires_at,
      });
      setOpen(true);
      testMutation.reset();
      configureMutation.reset();
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(mapMutationError(err));
    },
  });

  const refreshCodeMutation = useMutation<
    IMChannelPairingChallengeResponse,
    unknown,
    void
  >({
    mutationFn: () =>
      teamHubData(
        client.api.POST("/v0/channels/{provider}/pairing-code", {
          params: { path: { provider: "telegram" } },
        }),
      ),
    onMutate: () => {
      setActionError(null);
    },
    onSuccess: (res) => {
      setEditingToken(false);
      setNowMs(Date.now());
      setActiveCode({
        bindingId: res.binding.id,
        code: res.pairing_code,
        expiresAtIso: res.pairing_expires_at,
      });
      setOpen(true);
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: (err) => {
      setActionError(mapMutationError(err));
    },
  });

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) =>
      teamHubData(
        client.api.PATCH("/v0/channels/{provider}", {
          params: { path: { provider: "telegram" } },
          body: { enabled },
        }),
      ),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      setActiveCode(null);
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: (err) => setActionError(mapMutationError(err)),
  });

  const disconnectMutation = useMutation({
    mutationFn: () =>
      teamHubDone(
        client.api.DELETE("/v0/channels/{provider}", {
          params: { path: { provider: "telegram" } },
        }),
      ),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      pendingTokenRef.current = null;
      setActiveCode(null);
      setBotToken("");
      setShowToken(false);
      setEditingToken(false);
      setTestResult(null);
      testMutation.reset();
      configureMutation.reset();
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: (err) => setActionError(mapMutationError(err)),
  });

  const busy =
    testMutation.isPending ||
    configureMutation.isPending ||
    refreshCodeMutation.isPending ||
    toggleMutation.isPending ||
    disconnectMutation.isPending;

  const trimmedToken = botToken.trim();
  const visibleActiveCode =
    !isPaired && activeCode && binding && activeCode.bindingId === binding.id
      ? activeCode
      : null;

  const isCodeExpired = Boolean(
    binding && !isPaired && expiresAtMs > 0 && remainingMs <= 0,
  );
  const countdown = formatCountdown(remainingMs);
  const botLink = telegramLinkForUsername(binding?.bot_username);

  const setupSteps: readonly ChannelSetupStep[] = [
    {
      title: t(tm.guideStep1Title),
      description: t(tm.guideStep1Description),
      linkHref: BOTFATHER_URL,
      linkLabel: t(tm.guideStep1Link),
    },
    {
      title: t(tm.guideStep2Title),
      description: t(tm.guideStep2Description),
    },
    {
      title: t(tm.guideStep3Title),
      description: t(tm.guideStep3Description),
    },
  ];

  const subtitle = binding
    ? [
        binding.bot_username
          ? `@${binding.bot_username}`
          : binding.display_label,
        binding.remote_display_name || binding.remote_user_id,
      ]
        .filter((part): part is string => Boolean(part))
        .join(" · ")
    : t(tm.unconfiguredSubtitle);

  const notice =
    statusError || actionError ? (
      <div className="flex flex-col gap-2">
        {statusError ? (
          <FormFeedback tone="danger">{statusError}</FormFeedback>
        ) : null}
        {actionError ? (
          <FormFeedback tone="danger">{actionError}</FormFeedback>
        ) : null}
      </div>
    ) : undefined;

  function handleConfigureSubmit(event: FormEvent) {
    event.preventDefault();
    if (!trimmedToken || busy) return;
    pendingTokenRef.current = trimmedToken;
    configureMutation.mutate();
  }

  const showTokenForm = !binding || editingToken;

  return (
    <ChannelCard
      collapsible
      enabled={Boolean(binding?.enabled)}
      expanded={open}
      icon={<ChannelBrandIcon channel="telegram" size={32} />}
      notice={notice}
      onToggle={() => {
        if (!binding) {
          setOpen(true);
          return;
        }
        const nextEnabled = !binding.enabled;
        setOpen(nextEnabled);
        toggleMutation.mutate(nextEnabled);
      }}
      onToggleExpanded={() => setOpen((current) => !current)}
      statusLabel={status.label}
      statusPending={status.pending}
      statusTone={status.tone}
      subtitle={subtitle}
      switchDisabled={
        binding
          ? busy || (!binding.enabled && !available)
          : !available || loading || busy
      }
      switchLabel={t(tm.useTelegram)}
      title={t(tm.name)}
    >
      {showTokenForm ? (
        <div className="flex flex-col gap-3.5">
          <ChannelSetupGuide
            defaultOpen={!binding}
            durationBadge={t(tm.guideDuration)}
            steps={setupSteps}
            title={t(tm.guideTitle)}
          />

          <form
            className="flex flex-col gap-3"
            onSubmit={handleConfigureSubmit}
          >
            <div className="flex flex-col gap-1.5">
              <label
                className="text-sm font-medium text-foreground"
                htmlFor={tokenInputId}
              >
                {t(tm.tokenLabel)}
              </label>
              <div className="flex items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <input
                    autoComplete="off"
                    className="h-9 w-full rounded-lg border border-border bg-background pr-9 pl-3 font-mono text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={busy || !available}
                    id={tokenInputId}
                    onChange={(event) => {
                      setBotToken(event.target.value);
                      if (testResult) setTestResult(null);
                      if (actionError) setActionError(null);
                    }}
                    placeholder={t(tm.tokenPlaceholder)}
                    spellCheck={false}
                    type={showToken ? "text" : "password"}
                    value={botToken}
                  />
                  <button
                    aria-label={showToken ? t(tm.hideToken) : t(tm.showToken)}
                    className="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setShowToken((prev) => !prev)}
                    type="button"
                  >
                    <Icon icon={showToken ? ViewOffIcon : ViewIcon} size={14} />
                  </button>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {t(tm.tokenPrivacyHint)}
              </p>
            </div>

            {testResult ? (
              testResult.ok ? (
                <FormFeedback tone="success">
                  {testResult.bot_username
                    ? t(tm.testSuccess, { username: testResult.bot_username })
                    : t(tm.testSuccessNoUsername, {
                        label: testResult.display_label || t(tm.name),
                      })}
                </FormFeedback>
              ) : (
                <FormFeedback tone="danger">
                  {telegramErrorMessage(testResult.error_code, t)}
                </FormFeedback>
              )
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                className="px-3"
                disabled={!available || !trimmedToken || busy}
                loading={testMutation.isPending}
                onClick={() => {
                  pendingTokenRef.current = trimmedToken;
                  testMutation.mutate();
                }}
                size="compact"
                tone="subtle"
                type="button"
              >
                {testMutation.isPending
                  ? t(tm.testingConnection)
                  : t(tm.testConnection)}
              </Button>
              <Button
                className="px-3"
                disabled={!available || !trimmedToken || busy}
                loading={configureMutation.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {configureMutation.isPending
                  ? t(tm.savingConfig)
                  : t(tm.saveAndGenerateCode)}
              </Button>
              {binding && editingToken ? (
                <Button
                  className="px-3"
                  disabled={busy}
                  onClick={() => {
                    pendingTokenRef.current = null;
                    setEditingToken(false);
                    setBotToken("");
                    setShowToken(false);
                    setTestResult(null);
                    testMutation.reset();
                    configureMutation.reset();
                  }}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  {t(tm.cancelUpdateToken)}
                </Button>
              ) : null}
            </div>
          </form>
        </div>
      ) : null}

      {binding && !isPaired && !editingToken ? (
        <div
          className="flex flex-col gap-3 rounded-xl border border-border bg-muted/30 p-4"
          data-testid="telegram-pairing-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">
              {t(tm.pairingCodeHeading)}
            </p>
            {!binding.pairing_locked && !isCodeExpired && remainingMs > 0 ? (
              <span className="rounded-full bg-background px-2.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground shadow-outline">
                {t(tm.expiresIn, countdown)}
              </span>
            ) : null}
          </div>

          {binding.pairing_locked ? (
            <FormFeedback tone="danger">{t(tm.codeLocked)}</FormFeedback>
          ) : isCodeExpired ? (
            <FormFeedback tone="danger">{t(tm.codeExpired)}</FormFeedback>
          ) : visibleActiveCode ? (
            <>
              <p className="text-xs text-muted-foreground">
                {binding.bot_username
                  ? t(tm.pairingCodeInstructions, {
                      username: binding.bot_username,
                    })
                  : t(tm.pairingCodeInstructionsGeneric)}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background px-4 py-3">
                <span
                  className="font-mono text-2xl font-semibold tracking-[0.22em] text-foreground select-all"
                  data-testid="telegram-pairing-code"
                >
                  {formatCodeDisplay(visibleActiveCode.code)}
                </span>
                <Button
                  className="shrink-0 px-3"
                  onClick={() =>
                    copyWithFeedback(visibleActiveCode.code, "code")
                  }
                  size="compact"
                  tone="subtle"
                  type="button"
                >
                  <Icon
                    icon={copiedTarget === "code" ? Tick02Icon : Copy01Icon}
                    size={13}
                  />
                  {copiedTarget === "code" ? t(tm.copied) : t(tm.copyCode)}
                </Button>
              </div>
              {typeof binding.pairing_attempts_remaining === "number" &&
              binding.pairing_attempts_remaining < 5 ? (
                <p className="text-xs text-app-warning">
                  {t(tm.attemptsRemaining, {
                    count: String(binding.pairing_attempts_remaining),
                  })}
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              {binding.pairing_active
                ? t(tm.codeActiveHidden)
                : t(tm.codeNeeded)}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {botLink && !binding.pairing_locked && !isCodeExpired ? (
              <a
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href={botLink}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span>
                  {t(tm.openBotInTelegram, {
                    username: binding.bot_username ?? "",
                  })}
                </span>
                <Icon icon={ArrowUpRight01Icon} size={13} />
              </a>
            ) : null}
            <Button
              className="px-3"
              disabled={!available || busy}
              loading={refreshCodeMutation.isPending}
              onClick={() => refreshCodeMutation.mutate()}
              size="compact"
              tone={
                binding.pairing_locked || isCodeExpired || !visibleActiveCode
                  ? "primary"
                  : "subtle"
              }
              type="button"
            >
              <Icon icon={RefreshIcon} size={13} />
              {refreshCodeMutation.isPending
                ? t(tm.generatingCode)
                : t(tm.generateNewCode)}
            </Button>
          </div>
        </div>
      ) : null}

      {binding && isPaired && !editingToken ? (
        <div className="flex flex-col gap-4">
          {binding.bot_username ? (
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  {t(tm.botAccountLabel)}
                </p>
                <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                  @{binding.bot_username}
                </p>
              </div>
              {botLink ? (
                <a
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href={botLink}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <span>
                    {t(tm.openBotInTelegram, {
                      username: binding.bot_username,
                    })}
                  </span>
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </a>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(tm.ownerAccountLabel)}
              </p>
              <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                {binding.remote_display_name
                  ? `${binding.remote_display_name} (${binding.remote_user_id})`
                  : binding.remote_user_id}
              </p>
            </div>
            <Button
              className="shrink-0 px-3"
              onClick={() => copyWithFeedback(binding.remote_user_id!, "owner")}
              size="compact"
              tone="subtle"
              type="button"
            >
              {copiedTarget === "owner" ? t(tm.copied) : t(tm.copyOwnerId)}
            </Button>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(tm.repairTitle)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(tm.repairDescription)}
              </p>
            </div>
            <Button
              className="shrink-0 px-3"
              disabled={!available || busy}
              loading={refreshCodeMutation.isPending}
              onClick={() => refreshCodeMutation.mutate()}
              size="compact"
              tone="subtle"
              type="button"
            >
              {t(tm.repairAction)}
            </Button>
          </div>
        </div>
      ) : null}

      {binding && !editingToken ? (
        <div className="flex flex-col gap-4 border-t border-border/60 pt-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(tm.updateTokenTitle)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(tm.updateTokenDescription)}
              </p>
            </div>
            <Button
              className="shrink-0 px-3"
              disabled={!available || busy}
              onClick={() => setEditingToken(true)}
              size="compact"
              tone="subtle"
              type="button"
            >
              {t(tm.updateTokenAction)}
            </Button>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {t(tm.disconnectTitle)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(tm.disconnectDescription)}
              </p>
            </div>
            <Button
              className="shrink-0 border-transparent"
              data-voice-risk="never"
              disabled={busy}
              loading={disconnectMutation.isPending}
              onClick={() => disconnectMutation.mutate()}
              size="compact"
              tone="danger"
              type="button"
            >
              <Icon icon={Delete02Icon} size={13} />
              {disconnectMutation.isPending
                ? t(tm.disconnecting)
                : t(tm.disconnectAction)}
            </Button>
          </div>
        </div>
      ) : null}
    </ChannelCard>
  );
}
