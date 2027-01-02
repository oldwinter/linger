import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  LinkSquare01Icon,
  RefreshIcon,
  SmartPhone01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { relativeTime } from "@/features/local-computer/computer-relative-time";
import { commonMessages } from "@/i18n/common.messages";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  computeCompanionReachableUrls,
  normalizeCompanionDevices,
  parseDesktopMobileCompanionState,
  type DesktopMobileCompanionBridge,
  type DesktopMobileCompanionCommand,
  type DesktopMobileCompanionDeviceState,
  type DesktopMobileCompanionState,
} from "./desktop-mobile-companion";
import { pairedPhoneMessages as pairedLabels } from "./paired-phone-label.messages";
import { phonesMessages as m } from "./phones-settings.messages";
import { phonesCompanionUxMessages as ux } from "./phones-companion-ux.messages";
import { SettingsPageHeading } from "./settings-page-heading";
import { settingsMessages } from "./settings.messages";

interface ParsedQrShape {
  readonly viewBox: string;
  readonly rects: readonly {
    readonly x?: string;
    readonly y?: string;
    readonly width?: string;
    readonly height?: string;
    readonly fill?: string;
  }[];
  readonly paths: readonly {
    readonly d: string;
    readonly fill?: string;
  }[];
}

function parseSafeQrSvg(svgText: unknown): ParsedQrShape | null {
  if (
    typeof svgText !== "string" ||
    !svgText ||
    typeof DOMParser === "undefined"
  )
    return null;
  try {
    const doc = new DOMParser().parseFromString(svgText, "image/svg+xml");
    const root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== "svg") return null;
    const viewBox = root.getAttribute("viewBox") ?? "0 0 29 29";
    const rects: {
      x?: string;
      y?: string;
      width?: string;
      height?: string;
      fill?: string;
    }[] = [];
    const paths: { d: string; fill?: string }[] = [];

    const visit = (node: Element) => {
      for (const child of Array.from(node.children)) {
        const tag = child.nodeName.toLowerCase();
        if (tag === "rect") {
          rects.push({
            x: child.getAttribute("x") ?? undefined,
            y: child.getAttribute("y") ?? undefined,
            width: child.getAttribute("width") ?? undefined,
            height: child.getAttribute("height") ?? undefined,
            fill: child.getAttribute("fill") ?? undefined,
          });
        } else if (tag === "path") {
          const d = child.getAttribute("d");
          if (d) {
            paths.push({
              d,
              fill: child.getAttribute("fill") ?? undefined,
            });
          }
        } else if (tag === "g") {
          visit(child);
        }
      }
    };
    visit(root);
    return { viewBox, rects, paths };
  } catch {
    return null;
  }
}

function formatPin(pin: unknown): string {
  if (typeof pin !== "string") return "";
  return pin.length === 6 ? `${pin.slice(0, 3)} ${pin.slice(3)}` : pin;
}

function formatPlatform(platform: unknown, unknownLabel: string): string {
  if (typeof platform !== "string") return unknownLabel;
  const trimmed = platform.trim();
  if (!trimmed) return unknownLabel;
  const normalized = trimmed.toLowerCase();
  if (normalized === "ios") return "iOS";
  if (normalized === "android") return "Android";
  if (normalized === "macos" || normalized === "darwin") return "macOS";
  if (normalized === "windows" || normalized === "win32") return "Windows";
  if (normalized === "linux") return "Linux";
  return trimmed;
}

async function copyText(text: string): Promise<void> {
  if (
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error("clipboard_unavailable");
}

export interface DesktopMobileCompanionSectionProps {
  readonly bridge: DesktopMobileCompanionBridge;
  readonly relayPairedCount?: number;
  readonly onOpenRelayTab?: () => void;
}

/**
 * Settings › Phones surface when running inside LingerX Desktop: manages the
 * live LAN/Tailscale Mobile Companion gateway, single-use QR/PIN pairing, and
 * paired mobile devices directly through the Desktop IPC bridge.
 */
export function DesktopMobileCompanionSection({
  bridge,
  onOpenRelayTab,
  relayPairedCount = 0,
}: DesktopMobileCompanionSectionProps) {
  const translation = useTranslation();
  const { t } = translation;

  const [state, setState] = useState<DesktopMobileCompanionState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pendingRevokeDeviceId, setPendingRevokeDeviceId] = useState<
    string | null
  >(null);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);

  const [draftPort, setDraftPort] = useState("48210");
  const [draftCustomHost, setDraftCustomHost] = useState("");
  const [draftTls, setDraftTls] = useState(true);
  const [draftMdns, setDraftMdns] = useState(true);
  const draftInitializedRef = useRef(false);
  const lastConfigRef = useRef<{
    port: string;
    customHost: string;
    tls: boolean;
    advertiseMdns: boolean;
  } | null>(null);
  const draftRef = useRef({
    port: "48210",
    customHost: "",
    tls: true,
    advertiseMdns: true,
  });
  useEffect(() => {
    draftRef.current = {
      port: draftPort,
      customHost: draftCustomHost,
      tls: draftTls,
      advertiseMdns: draftMdns,
    };
  }, [draftPort, draftCustomHost, draftTls, draftMdns]);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const stateVersionRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    const initVersion = ++stateVersionRef.current;
    draftInitializedRef.current = false;
    setLoading(true);
    setLocalError(null);

    const applyNext = (rawNext: unknown): boolean => {
      if (!active) return false;
      const next = parseDesktopMobileCompanionState(rawNext);
      if (!next) return false;
      stateVersionRef.current += 1;
      setState(next);
      setLoading(false);
      setNowMs(Date.now());
      const nextCfg = {
        port: String(next.config.port),
        customHost: next.config.customHost ?? "",
        tls: next.config.tls,
        advertiseMdns: next.config.advertiseMdns,
      };
      const prevCfg = lastConfigRef.current;
      const curDraft = draftRef.current;
      const isDirty =
        prevCfg !== null &&
        (curDraft.port !== prevCfg.port ||
          curDraft.customHost !== prevCfg.customHost ||
          curDraft.tls !== prevCfg.tls ||
          curDraft.advertiseMdns !== prevCfg.advertiseMdns);
      lastConfigRef.current = nextCfg;
      if (!draftInitializedRef.current || !isDirty) {
        draftInitializedRef.current = true;
        setDraftPort(nextCfg.port);
        setDraftCustomHost(nextCfg.customHost);
        setDraftTls(nextCfg.tls);
        setDraftMdns(nextCfg.advertiseMdns);
      }
      return true;
    };

    const unsubscribe: unknown = bridge.onState((rawNext) => {
      applyNext(rawNext);
    });
    void bridge
      .getState()
      .then((initial) => {
        if (!active || stateVersionRef.current !== initVersion) return;
        if (!applyNext(initial)) {
          setLocalError(t(m.companionLoadFailed));
        }
      })
      .catch((error: unknown) => {
        if (!active || stateVersionRef.current !== initVersion) return;
        setLocalError(formatSafeUiError(error, t(m.companionLoadFailed)));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (typeof unsubscribe === "function") (unsubscribe as () => void)();
    };
    // Depend only on bridge identity; UI copy helper stays outside subscription lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge]);

  const pairingExpiresAt = state?.pairing?.expiresAt;
  const livePairing = Boolean(
    state?.running &&
    state.pairing &&
    typeof pairingExpiresAt === "number" &&
    Number.isFinite(pairingExpiresAt) &&
    pairingExpiresAt > nowMs,
  );
  const activePairingId = state?.pairing?.pairId ?? null;
  useEffect(() => {
    if (!activePairingId || !livePairing) return undefined;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [activePairingId, livePairing]);

  const reachableUrls = useMemo(
    () => (state ? computeCompanionReachableUrls(state) : []),
    [state],
  );
  const hasReachableAddress = reachableUrls.length > 0;
  const pairedDevices = normalizeCompanionDevices(state?.devices);
  const parsedQr = useMemo(
    () =>
      livePairing && state?.pairing?.qrSvg
        ? parseSafeQrSvg(state.pairing.qrSvg)
        : null,
    [livePairing, state?.pairing?.qrSvg],
  );

  const settingsDirty = Boolean(
    state &&
    (draftPort.trim() !== String(state.config.port) ||
      draftCustomHost.trim() !== (state.config.customHost ?? "").trim() ||
      draftTls !== state.config.tls ||
      draftMdns !== state.config.advertiseMdns),
  );

  async function runCommand(command: DesktopMobileCompanionCommand) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setLocalError(null);
    try {
      const rawNext: unknown = await bridge.run(command);
      if (!mountedRef.current) return;
      const next = parseDesktopMobileCompanionState(rawNext);
      if (!next) {
        setLocalError(t(m.companionLoadFailed));
        return;
      }
      stateVersionRef.current += 1;
      setState(next);
      setNowMs(Date.now());
      if (command.op === "config.update") {
        setDraftPort(String(next.config.port));
        setDraftCustomHost(next.config.customHost ?? "");
        setDraftTls(next.config.tls);
        setDraftMdns(next.config.advertiseMdns);
      }
      if (command.op === "device.revoke") {
        setPendingRevokeDeviceId(null);
      }
      if (command.op === "device.revokeAll") {
        setConfirmRevokeAll(false);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setLocalError(formatSafeUiError(error, t(m.companionLoadFailed)));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  async function handleRefresh() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setLocalError(null);
    try {
      const rawNext: unknown = await bridge.getState();
      if (!mountedRef.current) return;
      const next = parseDesktopMobileCompanionState(rawNext);
      if (!next) {
        setLocalError(t(m.companionLoadFailed));
        return;
      }
      stateVersionRef.current += 1;
      setState(next);
      setNowMs(Date.now());
    } catch (error) {
      if (!mountedRef.current) return;
      setLocalError(formatSafeUiError(error, t(m.companionLoadFailed)));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  function markCopied(key: string) {
    if (!mountedRef.current) return;
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    setCopiedKey(key);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      if (!mountedRef.current) return;
      setCopiedKey((current) => (current === key ? null : current));
    }, 1_600);
  }

  async function handleCopyValue(key: string, value: string) {
    setLocalError(null);
    try {
      await copyText(value);
      markCopied(key);
    } catch {
      if (!mountedRef.current) return;
      setLocalError(t(m.companionCopyFailed));
    }
  }

  async function handleCopyPairingUri() {
    if (busyRef.current || !livePairing) return;
    busyRef.current = true;
    setBusy(true);
    setLocalError(null);
    try {
      const rawNext: unknown = await bridge.run({ op: "pairing.copyUri" });
      if (!mountedRef.current) return;
      const next = parseDesktopMobileCompanionState(rawNext);
      if (next) {
        stateVersionRef.current += 1;
        setState(next);
      }
      markCopied("uri");
    } catch (error) {
      if (!mountedRef.current) return;
      setLocalError(formatSafeUiError(error, t(m.companionCopyFailed)));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  function handleSaveSettings() {
    const parsedPort = Number(draftPort.trim());
    if (
      !Number.isInteger(parsedPort) ||
      parsedPort < 1024 ||
      parsedPort > 65535
    ) {
      setLocalError(t(m.companionPortError));
      return;
    }
    const trimmedHost = draftCustomHost.trim();
    void runCommand({
      op: "config.update",
      patch: {
        port: parsedPort,
        tls: draftTls,
        advertiseMdns: draftMdns,
        customHost: trimmedHost || null,
      },
    });
  }

  const remainingSeconds =
    livePairing && state?.pairing
      ? Math.max(0, Math.ceil((state.pairing.expiresAt - nowMs) / 1000))
      : 0;
  const countdownMin = Math.floor(remainingSeconds / 60);
  const countdownSec = String(remainingSeconds % 60).padStart(2, "0");

  const localCountdownExpired = Boolean(
    state?.running &&
    state.pairing &&
    (typeof pairingExpiresAt !== "number" ||
      !Number.isFinite(pairingExpiresAt) ||
      pairingExpiresAt <= nowMs) &&
    !state.pairingInProgress,
  );
  const outcome = state?.lastPairingOutcome;
  const showCompleting = Boolean(
    state?.running && !livePairing && state.pairingInProgress,
  );
  const showPairedSuccess = Boolean(
    state?.running &&
    !livePairing &&
    !showCompleting &&
    outcome?.kind === "paired",
  );
  const showLockedNotice = Boolean(
    state?.running &&
    !livePairing &&
    !showCompleting &&
    outcome?.kind === "locked",
  );
  const showSessionUnavailable = Boolean(
    state?.running &&
    !livePairing &&
    !showCompleting &&
    outcome?.kind === "session_unavailable",
  );
  const showExpiredNotice = Boolean(
    state?.running &&
    !livePairing &&
    !showCompleting &&
    !showPairedSuccess &&
    !showLockedNotice &&
    !showSessionUnavailable &&
    (outcome?.kind === "expired" || localCountdownExpired),
  );

  if (loading && !state) {
    return (
      <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6 pb-4">
        <SettingsPageHeading title={t(settingsMessages.phones)} />
        <Skeleton className="h-36 w-full rounded-2xl" />
        <Skeleton className="h-44 w-full rounded-2xl" />
      </div>
    );
  }

  const safeStateError = state?.error
    ? formatSafeUiError({ message: state.error }, t(m.companionLoadFailed))
    : null;
  const errorBannerText = localError ?? safeStateError;
  const statusSummary = state?.running
    ? t(m.companionStatusRunning, {
        port: String(state.listenPort ?? state.config.port),
        proto: state.config.tls
          ? t(m.companionProtoHttps)
          : t(m.companionProtoHttp),
        mdns: state.mdnsActive ? t(m.companionMdnsSuffix) : "",
      })
    : state?.error
      ? t(m.companionStatusError)
      : t(m.companionStatusDisabled);

  return (
    <div
      className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6 pb-6"
      data-desktop-mobile-companion="true"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <SettingsPageHeading title={t(settingsMessages.phones)} />
          <p className="mt-1 text-sm text-muted-foreground">
            {t(m.companionSubtitle)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={busy}
            onClick={() => void handleRefresh()}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={14} />
            {t(m.companionRefresh)}
          </Button>
          <Button
            onClick={() =>
              void Promise.resolve(bridge.openWindow()).catch(
                (error: unknown) => {
                  if (mountedRef.current) {
                    setLocalError(
                      formatSafeUiError(error, t(m.companionLoadFailed)),
                    );
                  }
                },
              )
            }
            size="compact"
            tone="secondary"
          >
            <Icon icon={LinkSquare01Icon} size={14} />
            {t(m.companionOpenWindow)}
          </Button>
        </div>
      </div>

      {errorBannerText ? (
        <FormFeedback tone="danger">{errorBannerText}</FormFeedback>
      ) : null}

      {state ? (
        <>
          {/* Gateway Status & Connection Info */}
          <section className="rounded-2xl border border-border/70 bg-card p-5 shadow-outline">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="flex size-9 items-center justify-center rounded-xl bg-muted text-foreground">
                  <Icon icon={SmartPhone01Icon} size={18} />
                </span>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold text-foreground">
                      {t(m.companionGatewayToggle)}
                    </h2>
                    <StatusPill
                      tone={
                        state.running
                          ? "success"
                          : state.error
                            ? "danger"
                            : "neutral"
                      }
                    >
                      {statusSummary}
                    </StatusPill>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2.5">
                {state.config.enabled ? (
                  <span className="text-xs font-medium text-app-success">
                    {t(m.companionToggleOn)}
                  </span>
                ) : null}
                <button
                  aria-checked={state.config.enabled}
                  aria-label={t(m.companionGatewayToggle)}
                  className={cn(
                    "inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                    state.config.enabled ? "bg-app-success" : "bg-muted",
                  )}
                  data-voice-risk="never"
                  disabled={busy}
                  onClick={() =>
                    void runCommand({
                      op: "config.update",
                      patch: { enabled: !state.config.enabled },
                    })
                  }
                  role="switch"
                  type="button"
                >
                  <span
                    className={cn(
                      "pointer-events-none block h-5 w-5 rounded-full bg-background shadow-xs transition-transform",
                      state.config.enabled ? "translate-x-5" : "translate-x-0",
                    )}
                  />
                </button>
              </div>
            </div>

            <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 border-t border-border pt-4 text-xs sm:grid-cols-[auto_1fr]">
              <dt className="text-muted-foreground">
                {t(m.companionHostLabel)}
              </dt>
              <dd className="font-medium text-foreground">
                {state.hostName || "—"}
              </dd>

              <dt className="text-muted-foreground">
                {t(m.companionAddressesLabel)}
              </dt>
              <dd className="flex flex-wrap items-center justify-between gap-2">
                {hasReachableAddress ? (
                  <div
                    className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-foreground"
                    data-testid="companion-reachable-addresses"
                  >
                    <ul className="flex min-w-0 flex-1 flex-col gap-1">
                      {reachableUrls.map((url) => {
                        const copyKey = `addr:${url}`;
                        const copyLabel = t(ux.copyAddress, { url });
                        const copiedLabel = t(ux.copiedAddress, { url });
                        return (
                          <li
                            className="flex min-w-0 items-center gap-2"
                            key={url}
                          >
                            <span
                              className="min-w-0 flex-1 whitespace-nowrap [overflow-wrap:anywhere] max-sm:whitespace-normal"
                              data-reachable-url=""
                            >
                              {url}
                            </span>
                            <Button
                              aria-label={
                                copiedKey === copyKey ? copiedLabel : copyLabel
                              }
                              onClick={() => void handleCopyValue(copyKey, url)}
                              size="compact"
                              tone="secondary"
                            >
                              <Icon
                                icon={
                                  copiedKey === copyKey
                                    ? CheckmarkCircle02Icon
                                    : Copy01Icon
                                }
                                size={13}
                              />
                              {copiedKey === copyKey
                                ? t(m.companionCopied)
                                : t(m.companionCopyAddress)}
                            </Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ) : (
                  <span className="font-mono text-foreground">
                    {t(m.companionNoReachableShort)}
                  </span>
                )}
              </dd>

              <dt className="text-muted-foreground">
                {t(m.companionTlsPinLabel)}
              </dt>
              <dd className="flex flex-wrap items-center justify-between gap-2">
                <span
                  className="break-all font-mono text-foreground"
                  title={state.config.tls ? state.tlsFingerprint : undefined}
                >
                  {state.config.tls
                    ? state.shortFingerprint || "—"
                    : t(m.companionTlsDisabled)}
                </span>
                {state.config.tls &&
                (state.tlsFingerprint || state.shortFingerprint) ? (
                  <Button
                    onClick={() =>
                      void handleCopyValue(
                        "tls",
                        state.tlsFingerprint || state.shortFingerprint,
                      )
                    }
                    size="compact"
                    tone="secondary"
                  >
                    <Icon
                      icon={
                        copiedKey === "tls" ? CheckmarkCircle02Icon : Copy01Icon
                      }
                      size={13}
                    />
                    {copiedKey === "tls"
                      ? t(m.companionCopied)
                      : t(m.companionCopyTlsPin)}
                  </Button>
                ) : null}
              </dd>
            </dl>
          </section>

          {/* Pair Mobile Device */}
          <section className="rounded-2xl border border-border/70 bg-card p-5 shadow-outline">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-foreground">
                  {t(m.companionPairHeading)}
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t(m.companionPairHint)}
                </p>
              </div>
              <Button
                data-voice-risk="never"
                disabled={!state.running || !hasReachableAddress || busy}
                onClick={() => void runCommand({ op: "pairing.open" })}
                size="compact"
                tone="primary"
              >
                {livePairing
                  ? t(m.companionRotatePairing)
                  : t(m.companionOpenPairing)}
              </Button>
            </div>

            {!state.running ? (
              <div className="mt-4">
                <FormFeedback tone="info">
                  {t(m.companionPairDisabledHint)}
                </FormFeedback>
              </div>
            ) : !hasReachableAddress ? (
              <div className="mt-4">
                <FormFeedback tone="danger">
                  {t(m.companionNoReachableHint)}
                </FormFeedback>
              </div>
            ) : null}

            {showCompleting ? (
              <div className="mt-4" role="status">
                <FormFeedback tone="info">
                  {t(m.companionPairingCompleting)}
                </FormFeedback>
              </div>
            ) : null}

            {showPairedSuccess ? (
              <div className="mt-4" role="status">
                <FormFeedback tone="success">
                  {t(m.companionPairingSucceeded, {
                    name:
                      outcome?.deviceName ?? t(m.companionDefaultDeviceName),
                  })}
                </FormFeedback>
              </div>
            ) : null}

            {showLockedNotice ? (
              <div className="mt-4">
                <FormFeedback tone="danger">
                  {t(m.companionPairingLocked)}
                </FormFeedback>
              </div>
            ) : null}

            {showSessionUnavailable ? (
              <div className="mt-4">
                <FormFeedback tone="danger">
                  {t(m.companionPairingSessionUnavailable)}
                </FormFeedback>
              </div>
            ) : null}

            {showExpiredNotice ? (
              <div className="mt-4" role="status">
                <FormFeedback tone="info">
                  {t(m.companionPairingExpired)}
                </FormFeedback>
              </div>
            ) : null}

            {livePairing && state.pairing ? (
              <div className="mt-4 flex flex-col items-center gap-4 rounded-xl border border-border bg-muted/40 p-5">
                {parsedQr ? (
                  <div
                    aria-label={t(m.companionQrLabel)}
                    className="flex size-52 items-center justify-center rounded-xl bg-white p-2.5 shadow-sm"
                    role="img"
                  >
                    <svg
                      aria-hidden="true"
                      className="size-full"
                      shapeRendering="crispEdges"
                      viewBox={parsedQr.viewBox}
                    >
                      {parsedQr.rects.map((rect, index) => (
                        <rect
                          fill={rect.fill}
                          height={rect.height}
                          key={`r-${String(index)}`}
                          width={rect.width}
                          x={rect.x}
                          y={rect.y}
                        />
                      ))}
                      {parsedQr.paths.map((pathEntry, index) => (
                        <path
                          d={pathEntry.d}
                          fill={pathEntry.fill}
                          key={`p-${String(index)}`}
                        />
                      ))}
                    </svg>
                  </div>
                ) : (
                  <div
                    className="flex size-52 flex-col items-center justify-center gap-1.5 rounded-xl border border-border bg-background/80 p-4 text-center text-muted-foreground"
                    data-testid="companion-qr-fallback"
                    role="status"
                  >
                    <p className="text-sm font-medium text-foreground">
                      {t(ux.qrUnavailableTitle)}
                    </p>
                    <p className="text-xs leading-relaxed">
                      {t(ux.qrUnavailableHint)}
                    </p>
                  </div>
                )}

                {formatPin(state.pairing.pin) ? (
                  <div className="flex flex-wrap items-center justify-center gap-3">
                    <span className="font-mono text-2xl font-bold tracking-[0.16em] tabular-nums text-foreground">
                      {formatPin(state.pairing.pin)}
                    </span>
                    <Button
                      onClick={() =>
                        void handleCopyValue("pin", state.pairing!.pin)
                      }
                      size="compact"
                      tone="secondary"
                    >
                      <Icon
                        icon={
                          copiedKey === "pin"
                            ? CheckmarkCircle02Icon
                            : Copy01Icon
                        }
                        size={13}
                      />
                      {copiedKey === "pin"
                        ? t(m.companionCopied)
                        : t(m.companionCopyPin)}
                    </Button>
                  </div>
                ) : null}

                <p className="text-xs tabular-nums text-muted-foreground">
                  {t(m.companionExpiresIn, {
                    min: String(countdownMin),
                    sec: countdownSec,
                  })}
                </p>

                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    disabled={busy}
                    onClick={() => void handleCopyPairingUri()}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon
                      icon={
                        copiedKey === "uri" ? CheckmarkCircle02Icon : Copy01Icon
                      }
                      size={13}
                    />
                    {copiedKey === "uri"
                      ? t(m.companionCopied)
                      : t(m.companionCopyPairingLink)}
                  </Button>
                  <Button
                    data-voice-close
                    disabled={busy}
                    onClick={() => void runCommand({ op: "pairing.close" })}
                    size="compact"
                    tone="ghost"
                  >
                    {t(m.companionClosePairing)}
                  </Button>
                </div>
              </div>
            ) : null}
          </section>

          {/* Paired Devices */}
          <section className="rounded-2xl border border-border/70 bg-card p-5 shadow-outline">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  {t(m.companionPairedDevices)}
                </h2>
                <StatusPill tone="neutral">
                  <span className="tabular-nums">
                    {String(pairedDevices.length)}
                  </span>
                </StatusPill>
              </div>
              {pairedDevices.length > 0 ? (
                <Button
                  data-voice-risk="never"
                  disabled={busy || confirmRevokeAll}
                  onClick={() => setConfirmRevokeAll(true)}
                  size="compact"
                  tone="danger"
                >
                  {t(m.companionRevokeAll)}
                </Button>
              ) : null}
            </div>

            {confirmRevokeAll && pairedDevices.length > 0 ? (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-4 py-3 text-xs">
                <p className="font-medium text-(--app-status-danger-text)">
                  {t(m.companionRevokeAllConfirm, {
                    count: String(pairedDevices.length),
                  })}
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    disabled={busy}
                    onClick={() => setConfirmRevokeAll(false)}
                    size="compact"
                    tone="secondary"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    disabled={busy}
                    onClick={() => void runCommand({ op: "device.revokeAll" })}
                    size="compact"
                    tone="danger"
                  >
                    {t(m.companionConfirmRevokeAll)}
                  </Button>
                </div>
              </div>
            ) : null}

            {pairedDevices.length === 0 ? (
              <>
                <p className="mt-3 text-xs text-muted-foreground">
                  {t(m.companionNoDevices)}
                </p>
                {relayPairedCount > 0 && onOpenRelayTab ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>
                      {t(ux.relayPairedHint, {
                        count: relayPairedCount,
                      })}
                    </span>
                    <Button
                      onClick={onOpenRelayTab}
                      size="compact"
                      tone="secondary"
                    >
                      {t(ux.openRelay)}
                    </Button>
                  </div>
                ) : null}
              </>
            ) : (
              <ul
                aria-label={t(m.companionPairedDevices)}
                className="mt-3 divide-y divide-border"
              >
                {pairedDevices.map((device) => (
                  <CompanionDeviceRow
                    busy={busy}
                    confirming={pendingRevokeDeviceId === device.deviceId}
                    device={device}
                    key={device.deviceId}
                    onCancelRevoke={() => setPendingRevokeDeviceId(null)}
                    onConfirmRevoke={() =>
                      void runCommand({
                        op: "device.revoke",
                        deviceId: device.deviceId,
                      })
                    }
                    onRequestRevoke={() =>
                      setPendingRevokeDeviceId(device.deviceId)
                    }
                    translation={translation}
                  />
                ))}
              </ul>
            )}
          </section>

          {/* Gateway Settings */}
          <section className="rounded-2xl border border-border/70 bg-card p-5 shadow-outline">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  {t(m.companionGatewaySettings)}
                </h2>
                {settingsDirty ? (
                  <StatusPill tone="warning">
                    {t(m.companionUnsavedChanges)}
                  </StatusPill>
                ) : null}
              </div>
              <Button
                data-voice-risk="never"
                disabled={!settingsDirty || busy}
                onClick={handleSaveSettings}
                size="compact"
                tone="primary"
              >
                {t(m.companionSaveSettings)}
              </Button>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-muted-foreground">
                  {t(m.companionListenPort)}
                </span>
                <input
                  className="rounded-lg border border-border bg-background px-3 py-1.5 text-sm tabular-nums text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={busy}
                  max={65535}
                  min={1024}
                  onChange={(event) => setDraftPort(event.target.value)}
                  type="number"
                  value={draftPort}
                />
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-muted-foreground">
                  {t(m.companionCustomHost)}
                </span>
                <input
                  className="rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={busy}
                  onChange={(event) => setDraftCustomHost(event.target.value)}
                  placeholder={t(m.companionCustomHostPlaceholder)}
                  type="text"
                  value={draftCustomHost}
                />
              </label>

              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  checked={draftTls}
                  className="size-4 cursor-pointer accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={busy}
                  onChange={(event) => setDraftTls(event.target.checked)}
                  type="checkbox"
                />
                <span>{t(m.companionRequireTls)}</span>
              </label>

              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <input
                  checked={draftMdns}
                  className="size-4 cursor-pointer accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  disabled={busy}
                  onChange={(event) => setDraftMdns(event.target.checked)}
                  type="checkbox"
                />
                <span>{t(m.companionAdvertiseMdns)}</span>
              </label>
            </div>

            {!draftTls ? (
              <div className="mt-3">
                <FormFeedback tone="danger">
                  {t(m.companionTlsDisableWarning)}
                </FormFeedback>
              </div>
            ) : null}
          </section>
        </>
      ) : null}
    </div>
  );
}

function CompanionDeviceRow({
  busy,
  confirming,
  device,
  onCancelRevoke,
  onConfirmRevoke,
  onRequestRevoke,
  translation,
}: {
  readonly busy: boolean;
  readonly confirming: boolean;
  readonly device: DesktopMobileCompanionDeviceState;
  readonly onCancelRevoke: () => void;
  readonly onConfirmRevoke: () => void;
  readonly onRequestRevoke: () => void;
  readonly translation: ReturnType<typeof useTranslation>;
}) {
  const { t } = translation;
  const platformLabel = formatPlatform(device.platform, t(ux.unknownPlatform));
  const appVersion =
    typeof device.appVersion === "string" ? device.appVersion.trim() : "";
  const versionPart = appVersion
    ? `${platformLabel} · v${appVersion}`
    : platformLabel;
  const sessionLabel =
    device.sessionMode === "dedicated"
      ? t(m.companionSessionDedicated)
      : t(m.companionSessionDelegated);
  const hasValidLastSeen =
    typeof device.lastSeenAt === "string" &&
    Number.isFinite(Date.parse(device.lastSeenAt));

  return (
    <li className="flex flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">
            {device.deviceName}
          </p>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{versionPart}</span>
            <span aria-hidden>·</span>
            <span>{sessionLabel}</span>
            <StatusPill tone={device.activeSse ? "success" : "neutral"}>
              {device.activeSse
                ? t(m.companionDeviceLive)
                : hasValidLastSeen
                  ? t(m.companionDeviceSeen, {
                      time: relativeTime(device.lastSeenAt, translation),
                    })
                  : t(pairedLabels.unknownLastSeen)}
            </StatusPill>
          </div>
        </div>
        {!confirming ? (
          <Button
            aria-label={t(a11y.revokeDeviceTarget, {
              device: device.deviceName,
            })}
            data-voice-risk="never"
            disabled={busy}
            onClick={onRequestRevoke}
            size="compact"
            tone="danger"
          >
            {t(m.companionRevoke)}
          </Button>
        ) : null}
      </div>

      {confirming ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs">
          <span className="font-medium text-(--app-status-danger-text) [overflow-wrap:anywhere]">
            {t(m.companionRevokeDeviceConfirm, { name: device.deviceName })}
          </span>
          <div className="flex items-center gap-2">
            <Button
              disabled={busy}
              onClick={onCancelRevoke}
              size="compact"
              tone="secondary"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              aria-label={t(a11y.confirmRevokeDeviceTarget, {
                device: device.deviceName,
              })}
              data-voice-risk="never"
              disabled={busy}
              onClick={onConfirmRevoke}
              size="compact"
              tone="danger"
            >
              {t(m.companionConfirmRevoke)}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
