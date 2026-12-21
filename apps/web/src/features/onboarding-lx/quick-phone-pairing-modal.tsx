import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  RefreshIcon,
  Settings02Icon,
  SmartPhone01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  desktopOnboardingLx,
  type DesktopOnboardingLxQuickPhonePairingState,
} from "@/app/desktop-shell";
import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import {
  approvePairedPhone,
  type PairedPhone,
  pairedPhonesQueryKey,
  pairedPhonesQueryOptions,
  phonePairingCodeQueryOptions,
  removePairedPhone,
} from "@/features/settings/phone-queries";
import { QrCodeGraphic } from "@/features/settings/qr-code-graphic";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { useOnboardingLx } from "./bridge";
import { ensureOnboardingLxStyles } from "./onboarding-lx-styles";
import { onboardingLxMessages as m } from "./onboarding-lx.messages";

type QuickPairMode = "lan" | "relay" | "pin";

const RELAY_POLL_INTERVAL_MS = 2_000;
const QR_DISPLAY_PX = 224;

function splitSixDigitCode(raw: string): string {
  const digits = raw.replace(/\s+/gu, "");
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : raw;
}

function formatCountdown(expiresAtMs: number | undefined, nowMs: number) {
  if (!expiresAtMs) return null;
  const remainingSec = Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1_000));
  const min = String(Math.floor(remainingSec / 60));
  const sec = String(remainingSec % 60).padStart(2, "0");
  return { expired: remainingSec === 0, min, sec };
}

/**
 * Unified single-QR phone pairing overlay shared by Desktop & Web.
 * - Eliminates the Local vs Remote dual-tab maze by presenting one large QR
 *   immediately (preferring zero-latency same-Wi-Fi LAN on Desktop and falling
 *   back cleanly to Encrypted Relay when needed) with a compact inline mode
 *   pill switcher directly beneath the QR.
 * - Auto-activates the Desktop companion channel strictly on demand while open
 *   and tears it down silently on close/timeout when no phone paired.
 * - Handles Relay 6-digit approval in place and automatically ticks off
 *   checklist item #5 (`phone_paired`) on success.
 */
export function OnboardingLxQuickPhonePairingModal() {
  ensureOnboardingLxStyles();
  const onboarding = useOnboardingLx();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const desktopApi = desktopOnboardingLx();
  const hasDesktopQuickPair = Boolean(desktopApi?.startQuickPhonePairing);

  const [manualMode, setManualMode] = useState<QuickPairMode | null>(null);
  const [relayAttempt, setRelayAttempt] = useState(0);
  const [desktopQuickState, setDesktopQuickState] =
    useState<DesktopOnboardingLxQuickPhonePairingState | null>(
      () => onboarding.desktopState?.quickPhonePairing ?? null,
    );
  const [startingDesktop, setStartingDesktop] = useState(hasDesktopQuickPair);
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pairedBannerName, setPairedBannerName] = useState<string | null>(null);
  const [knownRelayIds, setKnownRelayIds] =
    useState<ReadonlySet<string> | null>(null);

  const milestoneMarkedRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);

  // Sync live Desktop quick-pairing push updates from OnboardingLxProvider.
  const liveDesktopQuick =
    onboarding.desktopState?.quickPhonePairing ?? desktopQuickState;

  // Start temporary Desktop pairing channel on mount; stop cleanly on unmount.
  useEffect(() => {
    if (!desktopApi?.startQuickPhonePairing) return undefined;
    let active = true;
    setStartingDesktop(true);
    void desktopApi
      .startQuickPhonePairing()
      .then((next) => {
        if (!active) return;
        setDesktopQuickState(next);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setStartingDesktop(false);
      });
    return () => {
      active = false;
      void desktopApi.stopQuickPhonePairing?.().catch(() => undefined);
    };
  }, [desktopApi]);

  // Query Relay phones list to detect pending approval / approved completion.
  const phonesQuery = useQuery({
    ...pairedPhonesQueryOptions(client),
    refetchInterval: pairedBannerName ? false : RELAY_POLL_INTERVAL_MS,
  });
  const relayPhones = useMemo(
    () =>
      Array.isArray(phonesQuery.data?.items) ? phonesQuery.data.items : [],
    [phonesQuery.data],
  );

  // Snapshot already-approved Relay phone IDs once the initial list resolves so
  // any pending phone (including one that arrived before the modal opened or
  // raced the initial list fetch) surfaces immediately for confirmation.
  useEffect(() => {
    if (phonesQuery.data && knownRelayIds === null) {
      setKnownRelayIds(
        new Set(
          relayPhones
            .filter((item) => item.status !== "pending")
            .map((item) => item.id),
        ),
      );
    }
  }, [knownRelayIds, phonesQuery.data, relayPhones]);

  const pendingRelayPhone = useMemo(
    () => relayPhones.find((item) => item.status === "pending"),
    [relayPhones],
  );
  const approvedNewRelayPhone = useMemo(() => {
    if (!knownRelayIds) return undefined;
    return relayPhones.find(
      (item) => item.status === "approved" && !knownRelayIds.has(item.id),
    );
  }, [knownRelayIds, relayPhones]);

  const shouldLoadRelayCode =
    !pairedBannerName &&
    !pendingRelayPhone &&
    !approvedNewRelayPhone &&
    (knownRelayIds !== null || phonesQuery.isError);
  const relayCodeQuery = useQuery({
    ...phonePairingCodeQueryOptions(client, relayAttempt),
    enabled: shouldLoadRelayCode,
  });

  const lanPairing = liveDesktopQuick?.pairing;
  const lanReady = Boolean(liveDesktopQuick?.lanAvailable && lanPairing);
  const relayCode = relayCodeQuery.data;
  const relayReady = Boolean(
    relayCode &&
    (relayCode.relay_url ||
      (Array.isArray(relayCode.lan_urls) && relayCode.lan_urls.length > 0)),
  );
  const relayUnavailable =
    relayCodeQuery.isError &&
    relayCodeQuery.error instanceof TeamHubError &&
    relayCodeQuery.error.code === "MOBILE_UNAVAILABLE";

  // Auto-select optimal protocol: prefer LAN Direct on Desktop, fallback to Relay.
  const effectiveMode: QuickPairMode = useMemo(() => {
    if (manualMode) {
      if (manualMode === "pin" && !lanPairing) {
        return lanReady ? "lan" : "relay";
      }
      if (manualMode === "lan" && !hasDesktopQuickPair) {
        return "relay";
      }
      return manualMode;
    }
    if (!hasDesktopQuickPair) return "relay";
    if (lanReady || startingDesktop) return "lan";
    if (relayReady) return "relay";
    return "lan";
  }, [
    hasDesktopQuickPair,
    lanPairing,
    lanReady,
    manualMode,
    relayReady,
    startingDesktop,
  ]);

  // Detect LAN or Relay pairing completion and tick checklist item #5.
  const desktopPairedName =
    liveDesktopQuick?.status === "paired"
      ? (liveDesktopQuick.lastPairedDevice?.deviceName ??
        t(m.quickPairSuccessDefaultName))
      : null;
  const relayApprovedName = approvedNewRelayPhone?.name ?? null;
  const completedPhoneName =
    pairedBannerName ?? desktopPairedName ?? relayApprovedName;

  const { recordMilestone } = onboarding;
  useEffect(() => {
    if (!completedPhoneName) return;
    if (!pairedBannerName) setPairedBannerName(completedPhoneName);
    if (!milestoneMarkedRef.current) {
      milestoneMarkedRef.current = true;
      recordMilestone("phone_paired");
    }
  }, [completedPhoneName, pairedBannerName, recordMilestone]);

  // Tick countdown clock once per second while any QR/PIN code is active.
  const activeExpiresAtMs =
    effectiveMode === "relay"
      ? relayCode?.expires_at
        ? new Date(relayCode.expires_at).getTime()
        : undefined
      : lanPairing?.expiresAt;
  const hasCountdown = Boolean(activeExpiresAtMs && !completedPhoneName);
  useEffect(() => {
    if (!hasCountdown) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasCountdown]);

  // Clean up copied feedback timer & bind Escape key.
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const approveMutation = useMutation({
    mutationFn: (phoneId: string) => approvePairedPhone(client, phoneId),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() }),
  });

  const rejectMutation = useMutation({
    mutationFn: (phoneId: string) => removePairedPhone(client, phoneId),
    onSuccess: () => {
      // Rejecting spends the one-time invite code; mint a fresh QR code so the
      // user can scan again without manually hitting refresh.
      setRelayAttempt((value) => value + 1);
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() }),
  });

  const countdown = formatCountdown(activeExpiresAtMs, nowMs);

  async function copyToClipboard(key: string, value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedTarget(key);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedTarget(null);
      }, 1_600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleRefreshCode() {
    if (effectiveMode === "relay") {
      setRelayAttempt((value) => value + 1);
      return;
    }
    if (!desktopApi?.startQuickPhonePairing) return;
    setStartingDesktop(true);
    try {
      const next = await desktopApi.startQuickPhonePairing();
      setDesktopQuickState(next);
    } finally {
      setStartingDesktop(false);
    }
  }

  const statusLine = useMemo(() => {
    if (effectiveMode === "relay") {
      if (relayReady) {
        return {
          tone: "emerald" as const,
          text: t(m.quickPairStatusRelayReady),
        };
      }
      return {
        tone: "amber" as const,
        text: relayCodeQuery.isPending
          ? t(m.quickPairStatusStarting)
          : t(m.quickPairStatusUnavailable),
      };
    }
    if (startingDesktop || liveDesktopQuick?.status === "starting") {
      return { tone: "amber" as const, text: t(m.quickPairStatusStarting) };
    }
    if (lanReady) {
      return {
        tone: "emerald" as const,
        text: liveDesktopQuick?.temporaryActivation
          ? t(m.quickPairStatusTempReady)
          : t(m.quickPairStatusReady),
      };
    }
    return { tone: "amber" as const, text: t(m.quickPairStatusUnavailable) };
  }, [
    effectiveMode,
    lanReady,
    liveDesktopQuick?.status,
    liveDesktopQuick?.temporaryActivation,
    relayCodeQuery.isPending,
    relayReady,
    startingDesktop,
    t,
  ]);

  const showPendingRelayApproval =
    !completedPhoneName && Boolean(pendingRelayPhone);

  const activeQrUri =
    effectiveMode === "relay"
      ? relayReady
        ? relayCode?.pairing_uri
        : undefined
      : lanReady
        ? lanPairing?.pairingUri
        : undefined;

  return (
    <div
      className="olx-backdrop"
      data-testid="onboarding-lx-phone-pairing-backdrop"
    >
      <button
        aria-label={t(m.quickPairClose)}
        className="fixed inset-0 cursor-default bg-transparent"
        data-voice-close=""
        onClick={onboarding.closePhonePairing}
        tabIndex={-1}
        type="button"
      />
      <section
        aria-labelledby="olx-quick-pair-title"
        aria-modal="true"
        className="olx-modal olx-pair-modal z-10"
        data-testid="onboarding-lx-phone-pairing-modal"
        role="dialog"
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex items-center gap-2.5">
            <span className="olx-emerald-pill flex size-8 shrink-0 items-center justify-center rounded-xl">
              <Icon icon={SmartPhone01Icon} size={16} />
            </span>
            <div className="min-w-0">
              <h2
                className="text-base font-semibold tracking-tight text-foreground"
                id="olx-quick-pair-title"
              >
                {t(m.quickPairTitle)}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.quickPairSubtitle)}
              </p>
            </div>
          </div>
          <button
            aria-label={t(m.quickPairClose)}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            data-testid="onboarding-lx-phone-pairing-close"
            data-voice-close=""
            onClick={onboarding.closePhonePairing}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={15} />
          </button>
        </header>

        <div className="workspace-scrollbar flex-1 overflow-y-auto px-5 py-4">
          {completedPhoneName ? (
            <div
              className="flex flex-col items-center gap-3.5 py-6 text-center"
              data-testid="quick-pair-success"
              role="status"
            >
              <span className="olx-emerald-pill flex size-14 items-center justify-center rounded-2xl">
                <Icon icon={CheckmarkCircle02Icon} size={28} />
              </span>
              <div className="space-y-1">
                <h3 className="text-base font-semibold text-foreground">
                  {t(m.quickPairSuccessTitle)}
                </h3>
                <p className="text-sm text-muted-foreground">
                  {t(m.quickPairSuccessBody, { name: completedPhoneName })}
                </p>
              </div>
              <div className="olx-emerald-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium">
                <Icon icon={CheckmarkCircle02Icon} size={13} />
                <span>{t(m.quickPairSuccessChecklistNote)}</span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Button
                  data-testid="quick-pair-done-btn"
                  onClick={onboarding.closePhonePairing}
                  tone="primary"
                >
                  {t(m.quickPairDone)}
                </Button>
              </div>
            </div>
          ) : showPendingRelayApproval && pendingRelayPhone ? (
            <PendingRelayApprovalView
              approving={approveMutation.isPending}
              error={approveMutation.error ?? rejectMutation.error}
              onApprove={() => approveMutation.mutate(pendingRelayPhone.id)}
              onReject={() => rejectMutation.mutate(pendingRelayPhone.id)}
              phone={pendingRelayPhone}
              rejecting={rejectMutation.isPending}
            />
          ) : (
            <div className="flex flex-col items-center gap-4">
              {/* Live status indicator pill */}
              <div
                className={cn(
                  "inline-flex max-w-full items-center gap-2 rounded-full px-3 py-1 text-xs font-medium",
                  statusLine.tone === "emerald"
                    ? "olx-emerald-pill"
                    : "olx-warn-banner",
                )}
                data-testid="quick-pair-status-pill"
                role="status"
              >
                <span
                  className={
                    statusLine.tone === "emerald"
                      ? "olx-dot-emerald"
                      : "olx-dot-amber"
                  }
                />
                <span className="truncate">{statusLine.text}</span>
              </div>

              {/* Single-surface QR or 6-Digit Code stage */}
              {effectiveMode === "pin" && lanPairing ? (
                <div
                  className="olx-section-panel flex w-full flex-col items-center gap-3.5 px-4 py-5 text-center"
                  data-testid="quick-pair-pin-view"
                >
                  <p className="text-xs text-muted-foreground">
                    {t(m.quickPairPinHint)}
                  </p>
                  <p
                    className="olx-pin-digits"
                    data-testid="quick-pair-pin-code"
                  >
                    {splitSixDigitCode(lanPairing.pin)}
                  </p>
                  <Button
                    onClick={() => void copyToClipboard("pin", lanPairing.pin)}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon
                      icon={
                        copiedTarget === "pin"
                          ? CheckmarkCircle02Icon
                          : Copy01Icon
                      }
                      size={13}
                    />
                    {copiedTarget === "pin"
                      ? t(m.quickPairCopied)
                      : t(m.quickPairCopyPin)}
                  </Button>
                  {liveDesktopQuick?.reachableUrls[0] ? (
                    <dl className="mt-1 grid w-full grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 border-t border-border pt-3 text-left text-xs">
                      <dt className="text-muted-foreground">
                        {t(m.quickPairPinHostLabel)}
                      </dt>
                      <dd className="truncate font-mono text-foreground">
                        {liveDesktopQuick.reachableUrls[0]}
                      </dd>
                      {liveDesktopQuick.tls &&
                      liveDesktopQuick.shortFingerprint ? (
                        <>
                          <dt className="text-muted-foreground">
                            {t(m.quickPairPinFingerprintLabel)}
                          </dt>
                          <dd className="truncate font-mono text-foreground">
                            {liveDesktopQuick.shortFingerprint}
                          </dd>
                        </>
                      ) : null}
                    </dl>
                  ) : null}
                </div>
              ) : (
                <div
                  className="flex flex-col items-center gap-3"
                  data-testid="quick-pair-qr-stage"
                >
                  {startingDesktop && effectiveMode === "lan" ? (
                    <div
                      className="olx-section-panel grid place-items-center"
                      style={{
                        height: QR_DISPLAY_PX + 24,
                        width: QR_DISPLAY_PX + 24,
                      }}
                    >
                      <Spinner size={22} />
                    </div>
                  ) : effectiveMode === "relay" && relayCodeQuery.isPending ? (
                    <div
                      className="olx-section-panel grid place-items-center"
                      style={{
                        height: QR_DISPLAY_PX + 24,
                        width: QR_DISPLAY_PX + 24,
                      }}
                    >
                      <Spinner size={22} />
                    </div>
                  ) : activeQrUri && !countdown?.expired ? (
                    <div
                      className="olx-qr-frame"
                      data-pair-mode={effectiveMode}
                      data-testid="quick-pair-qr-box"
                    >
                      <QrCodeGraphic
                        errorCorrection="L"
                        label={t(m.quickPairQrLabel)}
                        sizePx={QR_DISPLAY_PX}
                        value={activeQrUri}
                      />
                    </div>
                  ) : countdown?.expired ? (
                    <div
                      className="olx-section-panel flex flex-col items-center justify-center gap-3 px-4 text-center"
                      style={{
                        height: QR_DISPLAY_PX + 24,
                        width: QR_DISPLAY_PX + 24,
                      }}
                    >
                      <p className="text-xs text-muted-foreground">
                        {t(m.quickPairExpired)}
                      </p>
                      <Button
                        onClick={() => void handleRefreshCode()}
                        size="compact"
                        tone="primary"
                      >
                        <Icon icon={RefreshIcon} size={13} />
                        {t(m.quickPairRefreshCode)}
                      </Button>
                    </div>
                  ) : (
                    <div className="w-full max-w-sm">
                      <FormFeedback tone="info">
                        {effectiveMode === "relay"
                          ? relayUnavailable
                            ? t(m.quickPairRelayUnavailable)
                            : (relayCodeQuery.error?.message ??
                              t(m.quickPairRelayUnavailable))
                          : (liveDesktopQuick?.error ??
                            t(m.quickPairLanUnavailable))}
                      </FormFeedback>
                    </div>
                  )}

                  {activeQrUri && countdown && !countdown.expired ? (
                    <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
                      <span className="tabular-nums">
                        {t(m.quickPairExpiresIn, {
                          min: countdown.min,
                          sec: countdown.sec,
                        })}
                      </span>
                      <span aria-hidden="true">·</span>
                      <button
                        className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                        onClick={() => void copyToClipboard("uri", activeQrUri)}
                        type="button"
                      >
                        <Icon
                          icon={
                            copiedTarget === "uri"
                              ? CheckmarkCircle02Icon
                              : Copy01Icon
                          }
                          size={12}
                        />
                        <span>
                          {copiedTarget === "uri"
                            ? t(m.quickPairCopied)
                            : t(m.quickPairCopyLink)}
                        </span>
                      </button>
                      <span aria-hidden="true">·</span>
                      <button
                        className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                        onClick={() => void handleRefreshCode()}
                        type="button"
                      >
                        <Icon icon={RefreshIcon} size={12} />
                        <span>{t(m.quickPairRefreshCode)}</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              )}

              {/* Compact inline protocol switcher capsule directly beneath QR */}
              <div
                aria-label={t(m.quickPairTitle)}
                className="olx-protocol-bar w-full"
                data-testid="quick-pair-protocol-switcher"
                role="tablist"
              >
                {hasDesktopQuickPair ? (
                  <button
                    aria-selected={effectiveMode === "lan"}
                    className={cn(
                      "olx-protocol-pill",
                      effectiveMode === "lan" && "olx-protocol-pill--active",
                    )}
                    data-testid="quick-pair-mode-lan"
                    onClick={() => setManualMode("lan")}
                    role="tab"
                    type="button"
                  >
                    <span>{t(m.quickPairModeLan)}</span>
                    <span className="olx-emerald-pill rounded-full px-1.5 py-0.5 text-[10px] font-medium">
                      {t(m.quickPairModeLanRecommended)}
                    </span>
                  </button>
                ) : null}
                <button
                  aria-selected={effectiveMode === "relay"}
                  className={cn(
                    "olx-protocol-pill",
                    effectiveMode === "relay" && "olx-protocol-pill--active",
                  )}
                  data-testid="quick-pair-mode-relay"
                  onClick={() => setManualMode("relay")}
                  role="tab"
                  type="button"
                >
                  <span>{t(m.quickPairModeRelay)}</span>
                </button>
                {hasDesktopQuickPair ? (
                  <button
                    aria-selected={effectiveMode === "pin"}
                    className={cn(
                      "olx-protocol-pill",
                      effectiveMode === "pin" && "olx-protocol-pill--active",
                    )}
                    data-testid="quick-pair-mode-pin"
                    disabled={!lanPairing}
                    onClick={() => setManualMode("pin")}
                    role="tab"
                    type="button"
                  >
                    <span>{t(m.quickPairModePin)}</span>
                  </button>
                ) : null}
              </div>

              {liveDesktopQuick?.temporaryActivation ? (
                <p className="text-center text-[11px] leading-relaxed text-muted-foreground">
                  {t(m.quickPairTempAutoCloseHint)}
                </p>
              ) : null}
            </div>
          )}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <button
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            data-testid="quick-pair-open-settings"
            onClick={() => {
              onboarding.closePhonePairing();
              onboarding.openSettingsSection("phones");
            }}
            type="button"
          >
            <Icon icon={Settings02Icon} size={13} />
            <span>{t(m.quickPairAdvancedSettings)}</span>
          </button>
          <Button
            data-voice-close=""
            onClick={onboarding.closePhonePairing}
            size="compact"
            tone="ghost"
          >
            {completedPhoneName ? t(m.quickPairDone) : t(m.quickPairClose)}
          </Button>
        </footer>
      </section>
    </div>
  );
}

function PendingRelayApprovalView({
  phone,
  approving,
  rejecting,
  error,
  onApprove,
  onReject,
}: {
  readonly phone: PairedPhone;
  readonly approving: boolean;
  readonly rejecting: boolean;
  readonly error: Error | null;
  readonly onApprove: () => void;
  readonly onReject: () => void;
}) {
  const t = useT();
  const busy = approving || rejecting;
  return (
    <div
      className="flex flex-col items-center gap-4 py-4 text-center"
      data-testid="quick-pair-relay-approval"
    >
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.quickPairRelayConfirmTitle)}
        </h3>
        <p className="text-xs text-muted-foreground">
          {phone.name} · {phone.platform === "ios" ? "iOS" : "Android"}
        </p>
      </div>
      <p className="olx-pin-digits" data-testid="quick-pair-relay-confirm-code">
        {splitSixDigitCode(phone.confirmation_code ?? "")}
      </p>
      <p className="max-w-xs text-xs text-muted-foreground">
        {t(m.quickPairRelayConfirmHint)}
      </p>
      {error ? (
        <div className="w-full">
          <FormFeedback tone="danger">{error.message}</FormFeedback>
        </div>
      ) : null}
      <div className="flex items-center justify-center gap-2 pt-1">
        <Button
          data-testid="quick-pair-relay-reject"
          data-voice-risk="confirm"
          disabled={busy}
          onClick={onReject}
          tone="secondary"
        >
          {t(m.quickPairRelayReject)}
        </Button>
        <Button
          data-testid="quick-pair-relay-approve"
          data-voice-risk="confirm"
          disabled={busy}
          onClick={onApprove}
          tone="primary"
        >
          {approving
            ? t(m.quickPairRelayApproving)
            : t(m.quickPairRelayApprove)}
        </Button>
      </div>
    </div>
  );
}
