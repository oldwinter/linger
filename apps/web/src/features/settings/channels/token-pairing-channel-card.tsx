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
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { writeClipboardText } from "@/lib/clipboard";

import { ChannelCard } from "../channel-card";
import {
  extractChannelActiveCode,
  isValidChannelConfigureResponse,
  isValidChannelRefreshCodeResponse,
  isValidChannelTestResponse,
  normalizeTrimmedString,
  type ActiveChannelCodeState,
} from "./channel-payload-guards";
import {
  ChannelSetupGuide,
  type ChannelSetupStep,
} from "./channel-setup-guide";
import { channelBindingStatusMeta } from "./channel-status";
import { useDisconnectConfirmation } from "./use-disconnect-confirmation";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelProvider = components["schemas"]["IMChannelProvider"];
type IMChannelTestResponse = components["schemas"]["IMChannelTestResponse"];
type IMChannelPairingChallengeResponse =
  components["schemas"]["IMChannelPairingChallengeResponse"];

const CHANNELS_QUERY_KEY = ["teamhub", "im-channels"] as const;

export interface TokenPairingCardCopy {
  readonly name: string;
  readonly switchLabel: string;
  readonly unconfiguredSubtitle: string;
  readonly guideTitle: string;
  readonly guideDuration: string;
  readonly tokenLabel: string;
  readonly tokenPlaceholder: string;
  readonly tokenPrivacyHint: string;
  readonly showTokenLabel: string;
  readonly hideTokenLabel: string;
  readonly testConnection: string;
  readonly testingConnection: string;
  readonly formatTestSuccess: (res: IMChannelTestResponse) => string;
  readonly saveAndGenerateCode: string;
  readonly savingConfig: string;
  readonly cancelUpdateToken: string;
  readonly pairingCodeHeading: string;
  readonly formatPairingInstructions: (botUsername?: string) => string;
  readonly copyCode: string;
  readonly copied: string;
  readonly formatExpiresIn: (min: string, sec: string) => string;
  readonly codeExpired: string;
  readonly codeActiveHidden: string;
  readonly codeNeeded: string;
  readonly codeLocked: string;
  readonly formatAttemptsRemaining: (count: number) => string;
  readonly generateNewCode: string;
  readonly generatingCode: string;
  readonly botAccountLabel: string;
  readonly ownerAccountLabel: string;
  readonly copyOwnerId: string;
  readonly repairTitle: string;
  readonly repairDescription: string;
  readonly repairAction: string;
  readonly updateTokenTitle: string;
  readonly updateTokenDescription: string;
  readonly updateTokenAction: string;
  readonly disconnectTitle: string;
  readonly disconnectDescription: string;
  readonly disconnectAction: string;
  readonly disconnecting: string;
  readonly errorAirgapBlocked: string;
  readonly actionFailed: string;
}

export interface TokenPairingChannelCardProps {
  readonly provider: Exclude<IMChannelProvider, "wechat">;
  readonly available: boolean;
  readonly binding: IMChannelBinding | undefined;
  readonly defaultOpen?: boolean;
  readonly headerAction?: ReactNode;
  readonly loading: boolean;
  readonly setupSteps: readonly ChannelSetupStep[];
  readonly copy: TokenPairingCardCopy;
  readonly mapErrorCode: (errorCode: string | undefined) => string;
  readonly bindingErrorHint: (
    binding: IMChannelBinding | undefined,
    airgapEnabled: boolean,
  ) => string | undefined;
  readonly externalBotLink?: {
    readonly href: string;
    readonly label: string;
  };
  readonly config?: Record<string, unknown>;
  readonly configFields?: ReactNode;
  readonly credentialKey?: string;
  readonly credentials?: Record<string, unknown>;
  /** Allows a configured provider to submit an empty secret, preserving it server-side. */
  readonly allowEmptyCredentialOnEdit?: boolean;
  readonly allowEmptyConfiguredToken?: boolean;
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

function formatCodeDisplay(code: unknown): string {
  if (typeof code !== "string") return "";
  const clean = code.trim().toUpperCase();
  if (clean.length === 6) {
    return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  }
  return clean;
}

/**
 * Shared Settings › Channels card for credentials + one-time owner pairing code
 * providers (Telegram, Discord, and Wave 1B/2 bot-token channels).
 * Keeps plaintext credentials out of TanStack Query MutationCache and browser storage.
 */
export function TokenPairingChannelCard({
  provider,
  available,
  binding,
  defaultOpen = false,
  headerAction,
  loading,
  setupSteps,
  copy,
  mapErrorCode,
  bindingErrorHint,
  externalBotLink,
  config,
  configFields,
  credentialKey = "bot_token",
  credentials,
  allowEmptyCredentialOnEdit = false,
  allowEmptyConfiguredToken = false,
}: TokenPairingChannelCardProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { enabled: airgapEnabled } = useAirgap();
  const tokenInputId = useId();

  const safeBotUsername =
    typeof binding?.bot_username === "string" && binding.bot_username.trim()
      ? binding.bot_username
      : undefined;
  const safeDisplayLabel =
    typeof binding?.display_label === "string" && binding.display_label.trim()
      ? binding.display_label
      : undefined;
  const safeRemoteDisplayName =
    typeof binding?.remote_display_name === "string" &&
    binding.remote_display_name.trim()
      ? binding.remote_display_name
      : undefined;
  const safeRemoteUserId =
    typeof binding?.remote_user_id === "string" && binding.remote_user_id.trim()
      ? binding.remote_user_id
      : undefined;
  const status = channelBindingStatusMeta(binding, t, airgapEnabled);
  const statusError = bindingErrorHint(binding, airgapEnabled);
  const isPaired = Boolean(safeRemoteUserId);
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
  const [activeCode, setActiveCode] = useState<ActiveChannelCodeState | null>(
    null,
  );
  const [copiedTarget, setCopiedTarget] = useState<"code" | "owner" | null>(
    null,
  );
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] =
    useDisconnectConfirmation(binding);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const copyTimer = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const testInFlightRef = useRef(false);
  const configureInFlightRef = useRef(false);
  const refreshCodeInFlightRef = useRef(false);
  const toggleInFlightRef = useRef(false);
  const disconnectInFlightRef = useRef(false);
  // Keep plaintext Bot Token strictly in a short-lived ref instead of TanStack
  // Query mutation variables so credentials never persist in MutationCache/Devtools.
  const pendingTokenRef = useRef<string | null>(null);

  function credentialPayload(token: string): Record<string, unknown> {
    return { ...(credentials ?? {}), [credentialKey]: token };
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingTokenRef.current = null;
      testInFlightRef.current = false;
      configureInFlightRef.current = false;
      refreshCodeInFlightRef.current = false;
      toggleInFlightRef.current = false;
      disconnectInFlightRef.current = false;
      if (copyTimer.current !== undefined) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  const effectiveExpiresIso =
    activeCode && binding?.id === activeCode.bindingId
      ? activeCode.expiresAtIso
      : binding?.pairing_expires_at;
  const expiresAtMs =
    typeof effectiveExpiresIso === "string" && effectiveExpiresIso
      ? Date.parse(effectiveExpiresIso)
      : 0;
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
      if (
        err.code &&
        err.code !== "INTERNAL_ERROR" &&
        err.code !== "INVALID_REQUEST"
      ) {
        return mapErrorCode(err.code);
      }
      if (err.status === 403) {
        return copy.errorAirgapBlocked;
      }
    }
    return copy.actionFailed;
  }

  const testMutation = useMutation<IMChannelTestResponse, unknown, void>({
    mutationFn: async () => {
      const token = pendingTokenRef.current ?? "";
      pendingTokenRef.current = null;
      try {
        const res: unknown = await teamHubData(
          client.api.POST("/v0/channels/{provider}/test", {
            params: { path: { provider } },
            body: {
              credentials: credentialPayload(token),
              ...(config ? { config } : {}),
            },
          }),
        );
        if (!isValidChannelTestResponse(res)) {
          throw new Error("Invalid channel test response");
        }
        return res;
      } finally {
        pendingTokenRef.current = null;
        testInFlightRef.current = false;
      }
    },
    onMutate: () => {
      setActionError(null);
      setTestResult(null);
    },
    onSuccess: (res) => setTestResult(res),
    onError: (err) => setActionError(mapMutationError(err)),
    onSettled: () => {
      testInFlightRef.current = false;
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
        const res: unknown = await teamHubData(
          client.api.PUT("/v0/channels/{provider}/config", {
            params: { path: { provider } },
            body: {
              credentials: credentialPayload(token),
              ...(config ? { config } : {}),
            },
          }),
        );
        if (
          !isValidChannelConfigureResponse(
            res,
            normalizeTrimmedString(binding?.id).length > 0,
          )
        ) {
          throw new Error("Invalid channel configuration response");
        }
        return res;
      } finally {
        pendingTokenRef.current = null;
        configureInFlightRef.current = false;
      }
    },
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      pendingTokenRef.current = null;
      setBotToken("");
      setShowToken(false);
      setEditingToken(false);
      setTestResult(null);
      setNowMs(Date.now());
      setActiveCode(extractChannelActiveCode(res, binding?.id));
      setOpen(true);
      testMutation.reset();
      configureMutation.reset();
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: (err) => setActionError(mapMutationError(err)),
    onSettled: () => {
      configureInFlightRef.current = false;
    },
  });

  const refreshCodeMutation = useMutation<
    IMChannelPairingChallengeResponse,
    unknown,
    void
  >({
    mutationFn: async () => {
      try {
        const res: unknown = await teamHubData(
          client.api.POST("/v0/channels/{provider}/pairing-code", {
            params: { path: { provider } },
          }),
        );
        if (!isValidChannelRefreshCodeResponse(res)) {
          throw new Error("Invalid channel pairing code response");
        }
        return res;
      } finally {
        refreshCodeInFlightRef.current = false;
      }
    },
    onMutate: () => setActionError(null),
    onSuccess: (res) => {
      const nextCode = extractChannelActiveCode(res, binding?.id);
      if (!nextCode) {
        setActionError(copy.actionFailed);
        return;
      }
      setEditingToken(false);
      setNowMs(Date.now());
      setActiveCode(nextCode);
      setOpen(true);
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: (err) => setActionError(mapMutationError(err)),
    onSettled: () => {
      refreshCodeInFlightRef.current = false;
    },
  });

  const toggleMutation = useMutation({
    mutationFn: async (enabled: boolean) => {
      try {
        return await teamHubData(
          client.api.PATCH("/v0/channels/{provider}", {
            params: { path: { provider } },
            body: { enabled },
          }),
        );
      } finally {
        toggleInFlightRef.current = false;
      }
    },
    onMutate: () => setActionError(null),
    onSuccess: () => {
      setActiveCode(null);
      void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
    },
    onError: (err) => setActionError(mapMutationError(err)),
    onSettled: () => {
      toggleInFlightRef.current = false;
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: async () => {
      try {
        return await teamHubDone(
          client.api.DELETE("/v0/channels/{provider}", {
            params: { path: { provider } },
          }),
        );
      } finally {
        disconnectInFlightRef.current = false;
      }
    },
    onMutate: () => setActionError(null),
    onSuccess: () => {
      pendingTokenRef.current = null;
      setConfirmDisconnectOpen(false);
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
    onSettled: () => {
      disconnectInFlightRef.current = false;
    },
  });

  const busy =
    testMutation.isPending ||
    configureMutation.isPending ||
    refreshCodeMutation.isPending ||
    toggleMutation.isPending ||
    disconnectMutation.isPending;

  const trimmedToken = botToken.trim();
  const canSubmitCredentials = Boolean(
    trimmedToken ||
    ((allowEmptyCredentialOnEdit || allowEmptyConfiguredToken) &&
      Boolean(binding)),
  );
  const visibleActiveCode =
    !isPaired &&
    activeCode &&
    typeof activeCode.code === "string" &&
    activeCode.code.trim().length > 0 &&
    binding &&
    activeCode.bindingId === binding.id
      ? activeCode
      : null;

  const isCodeExpired = Boolean(
    binding && !isPaired && expiresAtMs > 0 && remainingMs <= 0,
  );
  const countdown = formatCountdown(remainingMs);

  const subtitle = binding
    ? [
        safeBotUsername ? `@${safeBotUsername}` : safeDisplayLabel,
        safeRemoteDisplayName || safeRemoteUserId,
      ]
        .filter((part): part is string => Boolean(part))
        .join(" \u00b7 ")
    : copy.unconfiguredSubtitle;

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

  function isAnyMutationInFlight(): boolean {
    return (
      busy ||
      testInFlightRef.current ||
      configureInFlightRef.current ||
      refreshCodeInFlightRef.current ||
      toggleInFlightRef.current ||
      disconnectInFlightRef.current
    );
  }

  function handleTestConnection() {
    if (!available || !trimmedToken || isAnyMutationInFlight()) return;
    testInFlightRef.current = true;
    pendingTokenRef.current = trimmedToken;
    testMutation.mutate();
  }

  function handleConfigureSubmit(event: FormEvent) {
    event.preventDefault();
    if (!available || !canSubmitCredentials || isAnyMutationInFlight()) return;
    configureInFlightRef.current = true;
    pendingTokenRef.current = trimmedToken;
    configureMutation.mutate();
  }

  function handleRefreshCode() {
    if (!available || isAnyMutationInFlight()) return;
    refreshCodeInFlightRef.current = true;
    refreshCodeMutation.mutate();
  }

  function handleToggleChannel() {
    if (!binding) {
      setOpen(true);
      return;
    }
    if ((!binding.enabled && !available) || isAnyMutationInFlight()) return;
    const nextEnabled = !binding.enabled;
    toggleInFlightRef.current = true;
    setOpen(nextEnabled);
    toggleMutation.mutate(nextEnabled);
  }

  const showTokenForm = !binding || editingToken;

  return (
    <ChannelCard
      collapsible
      dataProvider={provider}
      enabled={Boolean(binding?.enabled)}
      expanded={open}
      headerAction={headerAction}
      icon={<ChannelBrandIcon channel={provider} size={32} />}
      notice={notice}
      onToggle={handleToggleChannel}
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
      switchLabel={copy.switchLabel}
      title={copy.name}
    >
      {showTokenForm ? (
        <div className="flex flex-col gap-3.5">
          <ChannelSetupGuide
            defaultOpen={!binding}
            durationBadge={copy.guideDuration}
            steps={setupSteps}
            title={copy.guideTitle}
          />

          <form
            className="flex flex-col gap-3"
            data-testid={`${provider}-token-form`}
            onSubmit={handleConfigureSubmit}
          >
            {configFields}
            <div className="flex flex-col gap-1.5">
              <label
                className="text-sm font-medium text-foreground"
                htmlFor={tokenInputId}
              >
                {copy.tokenLabel}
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
                    placeholder={copy.tokenPlaceholder}
                    spellCheck={false}
                    type={showToken ? "text" : "password"}
                    value={botToken}
                  />
                  <button
                    aria-label={
                      showToken ? copy.hideTokenLabel : copy.showTokenLabel
                    }
                    className="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setShowToken((prev) => !prev)}
                    type="button"
                  >
                    <Icon icon={showToken ? ViewOffIcon : ViewIcon} size={14} />
                  </button>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {copy.tokenPrivacyHint}
              </p>
            </div>

            {testResult ? (
              testResult.ok ? (
                <FormFeedback tone="success">
                  {copy.formatTestSuccess(testResult)}
                </FormFeedback>
              ) : (
                <FormFeedback tone="danger">
                  {mapErrorCode(testResult.error_code)}
                </FormFeedback>
              )
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                className="px-3"
                disabled={!available || !trimmedToken || busy}
                loading={testMutation.isPending}
                onClick={handleTestConnection}
                size="compact"
                tone="subtle"
                type="button"
              >
                {testMutation.isPending
                  ? copy.testingConnection
                  : copy.testConnection}
              </Button>
              <Button
                className="px-3"
                disabled={!available || !canSubmitCredentials || busy}
                loading={configureMutation.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {configureMutation.isPending
                  ? copy.savingConfig
                  : copy.saveAndGenerateCode}
              </Button>
              {binding && editingToken ? (
                <Button
                  className="px-3"
                  disabled={busy}
                  onClick={() => {
                    if (isAnyMutationInFlight()) return;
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
                  {copy.cancelUpdateToken}
                </Button>
              ) : null}
            </div>
          </form>
        </div>
      ) : null}

      {binding && !isPaired && !editingToken ? (
        <div
          className="flex flex-col gap-3 rounded-xl border border-border bg-muted/30 p-4"
          data-testid={`${provider}-pairing-panel`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-foreground">
              {copy.pairingCodeHeading}
            </p>
            {!binding.pairing_locked && !isCodeExpired && remainingMs > 0 ? (
              <span className="rounded-full bg-background px-2.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground shadow-outline">
                {copy.formatExpiresIn(countdown.min, countdown.sec)}
              </span>
            ) : null}
          </div>

          {binding.pairing_locked ? (
            <FormFeedback tone="danger">{copy.codeLocked}</FormFeedback>
          ) : isCodeExpired ? (
            <FormFeedback tone="danger">{copy.codeExpired}</FormFeedback>
          ) : visibleActiveCode ? (
            <>
              <p className="text-xs text-muted-foreground">
                {copy.formatPairingInstructions(safeBotUsername)}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background px-4 py-3">
                <span
                  className="font-mono text-2xl font-semibold tracking-[0.22em] text-foreground select-all"
                  data-testid={`${provider}-pairing-code`}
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
                  {copiedTarget === "code" ? copy.copied : copy.copyCode}
                </Button>
              </div>
              {typeof binding.pairing_attempts_remaining === "number" &&
              binding.pairing_attempts_remaining < 5 ? (
                <p className="text-xs text-app-warning">
                  {copy.formatAttemptsRemaining(
                    binding.pairing_attempts_remaining,
                  )}
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              {binding.pairing_active ? copy.codeActiveHidden : copy.codeNeeded}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {externalBotLink && !binding.pairing_locked && !isCodeExpired ? (
              <a
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href={externalBotLink.href}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span>{externalBotLink.label}</span>
                <Icon icon={ArrowUpRight01Icon} size={13} />
              </a>
            ) : null}
            <Button
              className="px-3"
              disabled={!available || busy}
              loading={refreshCodeMutation.isPending}
              onClick={handleRefreshCode}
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
                ? copy.generatingCode
                : copy.generateNewCode}
            </Button>
          </div>
        </div>
      ) : null}

      {binding && isPaired && !editingToken ? (
        <div className="flex flex-col gap-4">
          {safeBotUsername ? (
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">
                  {copy.botAccountLabel}
                </p>
                <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                  @{safeBotUsername}
                </p>
              </div>
              {externalBotLink ? (
                <a
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  href={externalBotLink.href}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <span>{externalBotLink.label}</span>
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </a>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {copy.ownerAccountLabel}
              </p>
              <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                {safeRemoteDisplayName
                  ? `${safeRemoteDisplayName} (${safeRemoteUserId})`
                  : safeRemoteUserId}
              </p>
            </div>
            <Button
              className="shrink-0 px-3"
              onClick={() => {
                if (safeRemoteUserId) {
                  copyWithFeedback(safeRemoteUserId, "owner");
                }
              }}
              size="compact"
              tone="subtle"
              type="button"
            >
              {copiedTarget === "owner" ? copy.copied : copy.copyOwnerId}
            </Button>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {copy.repairTitle}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {copy.repairDescription}
              </p>
            </div>
            <Button
              className="shrink-0 px-3"
              disabled={!available || busy}
              loading={refreshCodeMutation.isPending}
              onClick={handleRefreshCode}
              size="compact"
              tone="subtle"
              type="button"
            >
              {copy.repairAction}
            </Button>
          </div>
        </div>
      ) : null}

      {binding && !editingToken ? (
        <div className="flex flex-col gap-4 border-t border-border/60 pt-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {copy.updateTokenTitle}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {copy.updateTokenDescription}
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
              {copy.updateTokenAction}
            </Button>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {copy.disconnectTitle}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {copy.disconnectDescription}
              </p>
            </div>
            <Button
              className="shrink-0 border-transparent"
              data-voice-risk="never"
              disabled={busy}
              loading={disconnectMutation.isPending}
              onClick={() => {
                setActionError(null);
                setConfirmDisconnectOpen(true);
              }}
              size="compact"
              tone="danger"
              type="button"
            >
              <Icon icon={Delete02Icon} size={13} />
              {disconnectMutation.isPending
                ? copy.disconnecting
                : copy.disconnectAction}
            </Button>
          </div>
          {confirmDisconnectOpen ? (
            <ConfirmDialog
              confirmLabel={t(uxr.channelDisconnectConfirm)}
              confirmTone="danger"
              description={t(uxr.channelDisconnectDescription, {
                channel: copy.name,
              })}
              error={actionError}
              onCancel={() => setConfirmDisconnectOpen(false)}
              onConfirm={() => {
                if (isAnyMutationInFlight()) {
                  return;
                }
                disconnectInFlightRef.current = true;
                disconnectMutation.mutate();
              }}
              pending={disconnectMutation.isPending}
              title={t(uxr.channelDisconnectTitle, { channel: copy.name })}
              voiceRisk="never"
            />
          ) : null}
        </div>
      ) : null}
    </ChannelCard>
  );
}
