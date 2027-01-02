import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  LinkSquare01Icon,
  Loading03Icon,
  RefreshIcon,
  Tick02Icon,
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
import { virtualLanDirectLingerxMessages as vl } from "@/features/remote-relay/virtual-lan-direct-lingerx.messages";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { invokeBridge, subscribeBridge } from "./use-desktop-prevent-sleep";
import {
  type DesktopTailscaleMeshBridge,
  type DesktopTailscaleMeshCommand,
  type DesktopTailscaleMeshEndpointKind,
  type DesktopTailscaleMeshState,
  buildMeshPeerCandidateUrl,
  meshAllowsLan,
  normalizeDesktopTailscaleMeshState,
  resolveMeshEndpoints,
  resolveTailscaleMeshError,
  resolveTailscaleMeshHubError,
} from "./desktop-tailscale-mesh";
import { ServerConnection } from "./server-connection";
import { tailscaleMeshMessages as m } from "./tailscale-mesh.messages";

export interface DesktopConnectComputerDialogProps {
  readonly bridge: DesktopTailscaleMeshBridge;
  readonly tenantId: string;
  readonly connected: boolean;
  readonly onClose: () => void;
  readonly onResetConnected?: () => void;
}

const CONNECT_TABS = [
  ["add", m.tabAddDevice],
  ["join", m.tabJoinHub],
] as const;

/**
 * Guided Settings › Computers › Connect modal for LingerX Desktop:
 * - Tab 1: Enable this computer as a LAN / Tailscale Hub, copy its LAN address,
 *   generate one-time join invites for other LingerX Desktop devices, or create
 *   a CLI token pointing at the active LAN Hub URL.
 * - Tab 2: Join another device's LAN or Tailscale Hub from this computer.
 */
export function DesktopConnectComputerDialog({
  bridge,
  tenantId,
  connected,
  onClose,
  onResetConnected,
}: DesktopConnectComputerDialogProps) {
  const t = useT();
  const allowLanId = useId();
  const allowLanHintId = useId();
  const [state, setState] = useState<DesktopTailscaleMeshState | null>(null);
  const [loadError, setLoadError] = useState<Message<string> | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [tab, setTab] = useState<"add" | "join">("add");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabInitializedRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [joining, setJoining] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<Message<string> | null>(
    null,
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [selectedHubUrl, setSelectedHubUrl] = useState<string>("");
  const [joinTarget, setJoinTarget] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<number | null>(null);
  const runInFlightRef = useRef(false);
  const revisionRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runInFlightRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoadError(null);
    const reqRev = revisionRef.current;
    const off = subscribeBridge(() =>
      bridge.onState?.((next) => {
        if (!active) return;
        const normalized = normalizeDesktopTailscaleMeshState(next);
        if (!normalized) return;
        revisionRef.current += 1;
        setLoadError(null);
        setState(normalized);
        if (!tabInitializedRef.current) {
          tabInitializedRef.current = true;
          setTab(normalized.mode === "remote_spoke" ? "join" : "add");
        }
      }),
    );

    void invokeBridge(() => bridge.getState())
      .then((initial) => {
        if (!active || revisionRef.current !== reqRev) return;
        const normalized = normalizeDesktopTailscaleMeshState(initial);
        if (!normalized) {
          setLoadError(m.loadFailed);
          return;
        }
        revisionRef.current += 1;
        setLoadError(null);
        setState(normalized);
        if (!tabInitializedRef.current) {
          tabInitializedRef.current = true;
          setTab(normalized.mode === "remote_spoke" ? "join" : "add");
        }
      })
      .catch((error: unknown) => {
        if (!active || revisionRef.current !== reqRev) return;
        setLoadError(resolveTailscaleMeshError(error, "load"));
      });

    return () => {
      active = false;
      off();
    };
  }, [bridge, reloadNonce]);

  const inviteExpiresAt = state?.invite?.expiresAt;
  useEffect(() => {
    if (!inviteExpiresAt) return;
    const now = Date.now();
    setNowMs(now);
    if (now >= inviteExpiresAt) return;
    const id = window.setInterval(() => {
      const tick = Date.now();
      setNowMs(tick);
      if (tick >= inviteExpiresAt) {
        window.clearInterval(id);
      }
    }, 1_000);
    return () => {
      window.clearInterval(id);
    };
  }, [inviteExpiresAt]);

  const endpoints = useMemo(
    () => (state ? resolveMeshEndpoints(state) : []),
    [state],
  );

  const effectiveHubUrl = useMemo(() => {
    if (
      selectedHubUrl &&
      endpoints.some((endpoint) => endpoint.url === selectedHubUrl)
    ) {
      return selectedHubUrl;
    }
    const preferredLan = endpoints.find((endpoint) => endpoint.kind === "lan");
    return preferredLan?.url ?? endpoints[0]?.url ?? "";
  }, [endpoints, selectedHubUrl]);

  const onlinePeers = useMemo(
    () =>
      (state?.tailscale.peers ?? []).filter(
        (peer) => peer.online && !peer.self,
      ),
    [state?.tailscale.peers],
  );

  async function run(command: DesktopTailscaleMeshCommand): Promise<boolean> {
    if (runInFlightRef.current) return false;
    runInFlightRef.current = true;
    setBusy(true);
    setErrorMessage(null);
    const reqRev = revisionRef.current;
    try {
      const rawNext = await invokeBridge(() => bridge.run(command));
      const next = normalizeDesktopTailscaleMeshState(rawNext);
      if (mountedRef.current && next && revisionRef.current === reqRev) {
        revisionRef.current += 1;
        setState(next);
      }
      return Boolean(next);
    } catch (error) {
      if (mountedRef.current) {
        setErrorMessage(resolveTailscaleMeshError(error, "action"));
      }
      return false;
    } finally {
      runInFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  function handleCopy(key: string, value: string): void {
    void writeClipboardText(value).then(
      () => {
        if (!mountedRef.current) return;
        setCopiedKey(key);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopiedKey(null);
        }, 1_800);
      },
      () => undefined,
    );
  }

  async function handleJoinHub(): Promise<void> {
    if (runInFlightRef.current) return;
    const trimmed = joinTarget.trim();
    if (!trimmed) {
      setErrorMessage(m.joinTargetRequired);
      return;
    }
    setJoining(true);
    try {
      const ok = await run({ op: "hub.join", target: trimmed });
      if (ok && mountedRef.current) {
        setJoinTarget("");
      }
    } finally {
      if (mountedRef.current) setJoining(false);
    }
  }

  async function handleLeaveToLocal(): Promise<void> {
    if (runInFlightRef.current) return;
    setLeaving(true);
    try {
      await run({ op: "hub.leaveToLocal" });
    } finally {
      if (mountedRef.current) setLeaving(false);
    }
  }

  async function handleCreateInvite(): Promise<void> {
    if (runInFlightRef.current) return;
    if (connected) {
      onResetConnected?.();
    }
    await run({
      op: "invite.create",
      ...(effectiveHubUrl ? { hubUrl: effectiveHubUrl } : {}),
    });
  }

  function endpointKindLabel(kind: DesktopTailscaleMeshEndpointKind): string {
    switch (kind) {
      case "lan":
        return t(m.endpointLan);
      case "tailscale":
        return t(m.endpointTailscale);
      case "vpn":
        return t(vl.meshEndpointVpn);
      case "custom":
        return t(m.endpointCustom);
      default: {
        const _exhaustive: never = kind;
        return _exhaustive;
      }
    }
  }

  function handleTabKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % CONNECT_TABS.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + CONNECT_TABS.length) % CONNECT_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = CONNECT_TABS.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextEntry = CONNECT_TABS[nextIndex];
    if (!nextEntry) return;
    setErrorMessage(null);
    tabInitializedRef.current = true;
    setTab(nextEntry[0]);
    tabRefs.current[nextIndex]?.focus();
  }

  const allowLan = state ? meshAllowsLan(state) : true;
  const primaryLanIp = state?.lanAddresses?.[0];
  const inviteRemainingSec = state?.invite
    ? Math.max(0, Math.ceil((state.invite.expiresAt - nowMs) / 1_000))
    : 0;
  const inviteExpired = Boolean(state?.invite && inviteRemainingSec <= 0);

  return (
    <ModalDialog
      description={t(m.connectDialogDescription)}
      footer={
        <>
          <Button data-voice-close onClick={onClose}>
            {connected ? t(commonMessages.done) : t(commonMessages.close)}
          </Button>
        </>
      }
      onClose={onClose}
      size="lg"
      title={t(m.connectDialogTitle)}
    >
      <div className="space-y-4 px-5 py-4">
        <div
          aria-label={t(m.connectDialogTitle)}
          className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-muted/40 p-1"
          role="tablist"
        >
          {CONNECT_TABS.map(([id, label], index) => {
            const active = tab === id;
            return (
              <button
                aria-selected={active}
                className={cn(
                  "rounded-lg px-3 py-2 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                key={id}
                onClick={() => {
                  setErrorMessage(null);
                  tabInitializedRef.current = true;
                  setTab(id);
                }}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                role="tab"
                tabIndex={active ? 0 : -1}
                type="button"
              >
                {t(label)}
              </button>
            );
          })}
        </div>

        {state?.hubError ? (
          <FormFeedback tone="danger">
            {t(resolveTailscaleMeshHubError(state.hubError))}
          </FormFeedback>
        ) : null}
        {errorMessage ? (
          <FormFeedback tone="danger">{t(errorMessage)}</FormFeedback>
        ) : null}

        {!state ? (
          loadError ? (
            <div className="space-y-3 py-4">
              <FormFeedback tone="danger">{t(loadError)}</FormFeedback>
              <Button
                onClick={() => setReloadNonce((n) => n + 1)}
                size="compact"
                tone="secondary"
              >
                {t(m.retryLoad)}
              </Button>
            </div>
          ) : (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Icon
                className="animate-spin motion-reduce:animate-none"
                icon={Loading03Icon}
                size={14}
              />
              {t(m.joiningButton)}
            </p>
          )
        ) : tab === "add" ? (
          state.mode === "remote_spoke" ? (
            <div className="space-y-3 rounded-xl border border-border bg-muted/30 p-4">
              <p className="text-sm text-foreground">
                {t(m.hubModeRequiredForAdd)}
              </p>
              {state.currentServerUrl ? (
                <p className="font-mono text-xs text-muted-foreground">
                  {t(m.remoteConnectedAddress, {
                    url: state.currentServerUrl,
                  })}
                </p>
              ) : null}
              {state.hasLocalInstance ? (
                <Button
                  disabled={busy || leaving}
                  onClick={() => void handleLeaveToLocal()}
                  size="compact"
                  tone="secondary"
                >
                  {leaving ? t(m.switchingToLocal) : t(m.switchToLocal)}
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-4">
              {connected ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-4 py-3"
                  role="status"
                >
                  <div className="flex items-start gap-2.5">
                    <Icon
                      className="mt-0.5 shrink-0 text-app-success"
                      icon={Tick02Icon}
                      size={16}
                    />
                    <div className="space-y-0.5">
                      <p className="text-sm font-medium text-foreground">
                        {t(m.deviceConnectedTitle)}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t(m.deviceConnectedHint)}
                      </p>
                    </div>
                  </div>
                  {onResetConnected ? (
                    <Button
                      disabled={busy}
                      onClick={() => void handleCreateInvite()}
                      size="compact"
                      tone="secondary"
                    >
                      {t(m.addAnotherDevice)}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {/* Step 1: Enable Hub & LAN access */}
              <div className="space-y-3 rounded-xl border border-border bg-muted/30 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-medium text-foreground">
                        {t(m.stepEnableHubTitle)}
                      </h3>
                      <StatusPill
                        tone={state.hubRunning ? "success" : "neutral"}
                      >
                        {state.hubRunning
                          ? t(m.statusHubActive)
                          : t(m.statusHubOff)}
                      </StatusPill>
                      {primaryLanIp ? (
                        <StatusPill tone="info">
                          {t(m.statusLanReady, { ip: primaryLanIp })}
                        </StatusPill>
                      ) : null}
                      {state.tailscale.running ? (
                        <StatusPill tone="success">
                          {t(m.statusTailscaleOnline)}
                        </StatusPill>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t(m.stepEnableHubBody)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      disabled={busy}
                      onClick={() => void run({ op: "refresh" })}
                      size="compact"
                      tone="ghost"
                    >
                      <Icon icon={RefreshIcon} size={14} />
                      {t(m.refresh)}
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void run({
                          op: "config.update",
                          patch: {
                            enabled: !state.config.enabled,
                            ...(!state.config.enabled ? { allowLan } : {}),
                          },
                        })
                      }
                      size="compact"
                      tone={state.config.enabled ? "secondary" : "primary"}
                    >
                      {state.config.enabled ? t(m.disableHub) : t(m.enableHub)}
                    </Button>
                  </div>
                </div>

                <div className="flex items-start gap-2.5 rounded-lg border border-border/70 bg-card/70 px-3 py-2.5 text-xs">
                  <input
                    aria-describedby={allowLanHintId}
                    checked={allowLan}
                    className="mt-0.5 size-4 cursor-pointer rounded border-border accent-primary"
                    disabled={busy}
                    id={allowLanId}
                    onChange={(event) =>
                      void run({
                        op: "config.update",
                        patch: { allowLan: event.target.checked },
                      })
                    }
                    type="checkbox"
                  />
                  <div className="space-y-0.5">
                    <label
                      className="block cursor-pointer font-medium text-foreground"
                      htmlFor={allowLanId}
                    >
                      {t(m.allowLanLabel)}
                    </label>
                    <p className="text-muted-foreground" id={allowLanHintId}>
                      {t(m.allowLanHint)}
                    </p>
                  </div>
                </div>
              </div>

              {/* Step 2: Select endpoint & generate one-time invite */}
              {state.hubRunning ? (
                <div className="space-y-3 rounded-xl border border-border bg-muted/20 p-4">
                  <div className="space-y-1">
                    <h3 className="text-sm font-medium text-foreground">
                      {t(m.stepShareInviteTitle)}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t(m.stepShareInviteBody)}
                    </p>
                  </div>

                  {endpoints.length > 0 ? (
                    <div className="space-y-1.5">
                      {endpoints.length > 1 ? (
                        <p className="text-xs text-muted-foreground">
                          {t(m.endpointSelectHint)}
                        </p>
                      ) : null}
                      <div className="space-y-1.5">
                        {endpoints.map((endpoint) => {
                          const selected = endpoint.url === effectiveHubUrl;
                          return (
                            <div
                              className={cn(
                                "flex items-center justify-between gap-2 rounded-lg border px-3 py-2 transition-colors",
                                selected
                                  ? "border-foreground/40 bg-card"
                                  : "border-border bg-card/60",
                              )}
                              key={endpoint.url}
                            >
                              {endpoints.length > 1 ? (
                                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                  <input
                                    checked={selected}
                                    className="size-3.5 accent-primary"
                                    name="mesh-dialog-hub-url"
                                    onChange={() =>
                                      setSelectedHubUrl(endpoint.url)
                                    }
                                    type="radio"
                                  />
                                  <StatusPill
                                    tone={
                                      endpoint.kind === "lan"
                                        ? "info"
                                        : endpoint.kind === "tailscale"
                                          ? "success"
                                          : "neutral"
                                    }
                                  >
                                    {endpointKindLabel(endpoint.kind)}
                                  </StatusPill>
                                  <code className="min-w-0 flex-1 truncate text-xs text-foreground">
                                    {endpoint.url}
                                  </code>
                                </label>
                              ) : (
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  <StatusPill
                                    tone={
                                      endpoint.kind === "lan"
                                        ? "info"
                                        : endpoint.kind === "tailscale"
                                          ? "success"
                                          : "neutral"
                                    }
                                  >
                                    {endpointKindLabel(endpoint.kind)}
                                  </StatusPill>
                                  <code className="min-w-0 flex-1 truncate text-xs text-foreground">
                                    {endpoint.url}
                                  </code>
                                </div>
                              )}
                              <Button
                                onClick={() =>
                                  handleCopy(
                                    `url:${endpoint.url}`,
                                    endpoint.url,
                                  )
                                }
                                size="compact"
                                tone="ghost"
                              >
                                <Icon
                                  icon={
                                    copiedKey === `url:${endpoint.url}`
                                      ? CheckmarkCircle02Icon
                                      : Copy01Icon
                                  }
                                  size={14}
                                />
                                {copiedKey === `url:${endpoint.url}`
                                  ? t(m.copied)
                                  : t(m.copyUrl)}
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <FormFeedback tone="warning">
                      {t(m.noAddressesHint)}
                    </FormFeedback>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="text-xs text-muted-foreground">
                      {state.activeConnections > 0
                        ? t(m.activeConnections, {
                            count: state.activeConnections,
                          })
                        : t(m.waitingForDeviceHint)}
                    </div>
                    <div className="flex items-center gap-2">
                      {state.invite ? (
                        <Button
                          data-voice-risk="confirm"
                          disabled={busy}
                          onClick={() => void run({ op: "invite.revoke" })}
                          size="compact"
                          tone="ghost"
                        >
                          {t(m.revokeInvite)}
                        </Button>
                      ) : null}
                      <Button
                        disabled={busy || endpoints.length === 0}
                        onClick={() => void handleCreateInvite()}
                        size="compact"
                        tone="primary"
                      >
                        {t(m.createInvite)}
                      </Button>
                    </div>
                  </div>

                  {state.invite ? (
                    <div className="space-y-2 rounded-lg border border-border bg-card p-3">
                      <div className="flex items-center justify-between gap-2">
                        <code className="max-h-20 min-w-0 flex-1 overflow-auto break-all text-xs text-foreground">
                          {state.invite.inviteToken}
                        </code>
                        <Button
                          disabled={inviteExpired}
                          onClick={() =>
                            handleCopy("invite", state.invite!.inviteToken)
                          }
                          size="compact"
                          tone="secondary"
                        >
                          <Icon
                            icon={
                              copiedKey === "invite"
                                ? CheckmarkCircle02Icon
                                : Copy01Icon
                            }
                            size={14}
                          />
                          {copiedKey === "invite"
                            ? t(m.copied)
                            : t(m.copyInvite)}
                        </Button>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span className="break-all">
                          {t(m.inviteForAddress, { url: state.invite.hubUrl })}
                        </span>
                        <span
                          className={
                            inviteExpired
                              ? "font-medium text-destructive"
                              : undefined
                          }
                        >
                          {inviteExpired
                            ? t(m.inviteExpired)
                            : t(m.inviteExpiresIn, {
                                seconds: inviteRemainingSec,
                              })}
                        </span>
                      </div>
                      {!connected ? (
                        <p
                          className="flex items-center gap-1.5 text-xs text-muted-foreground"
                          role="status"
                        >
                          <Icon
                            className="animate-spin motion-reduce:animate-none"
                            icon={Loading03Icon}
                            size={13}
                          />
                          <span className="town-shimmer-text">
                            {t(m.waitingForDeviceTitle)}
                          </span>
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Optional headless / CLI computer connection using the active LAN/Tailscale Hub URL */}
              {state.hubRunning && effectiveHubUrl ? (
                <ServerConnection
                  key={`${tenantId}:${effectiveHubUrl}`}
                  originOverride={effectiveHubUrl}
                  tenantId={tenantId}
                />
              ) : null}
            </div>
          )
        ) : (
          <div className="space-y-4">
            {state.mode === "remote_spoke" ? (
              <div className="space-y-3 rounded-xl border border-border bg-muted/40 p-4">
                <div className="space-y-1">
                  <h3 className="text-sm font-medium text-foreground">
                    {t(m.remoteConnectedHeading)}
                  </h3>
                  {state.currentServerUrl ? (
                    <p className="font-mono text-xs text-foreground">
                      {t(m.remoteConnectedAddress, {
                        url: state.currentServerUrl,
                      })}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {t(m.remoteConnectedHint)}
                  </p>
                </div>
                {state.hasLocalInstance ? (
                  <div>
                    <Button
                      disabled={busy || leaving}
                      onClick={() => void handleLeaveToLocal()}
                      size="compact"
                      tone="secondary"
                    >
                      {leaving ? t(m.switchingToLocal) : t(m.switchToLocal)}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-3 rounded-xl border border-border bg-muted/20 p-4">
              <div className="space-y-0.5">
                <h3 className="text-sm font-medium text-foreground">
                  {t(m.joinSectionTitle)}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {t(m.joinSectionHint)}
                </p>
              </div>

              <form
                className="flex flex-col gap-2 sm:flex-row sm:items-end"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleJoinHub();
                }}
              >
                <label className="min-w-0 flex-1 text-xs text-muted-foreground">
                  {t(m.joinInputLabel)}
                  <input
                    className="ui-field-control mt-1 block w-full"
                    disabled={busy || joining}
                    onChange={(event) => setJoinTarget(event.target.value)}
                    placeholder={t(m.joinInputPlaceholder)}
                    value={joinTarget}
                  />
                </label>
                <Button
                  disabled={busy || joining || !joinTarget.trim()}
                  size="compact"
                  tone="primary"
                  type="submit"
                >
                  <Icon icon={LinkSquare01Icon} size={14} />
                  {joining ? t(m.joiningButton) : t(m.joinButton)}
                </Button>
              </form>

              {onlinePeers.length > 0 ? (
                <div className="space-y-1.5 pt-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t(m.peersHeading)}
                  </p>
                  <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                    {onlinePeers.map((peer) => {
                      const candidateUrl = buildMeshPeerCandidateUrl(
                        peer,
                        state.config.port,
                      );
                      return (
                        <Button
                          className="max-w-full"
                          disabled={busy || joining || !candidateUrl}
                          key={peer.id}
                          onClick={() => {
                            if (candidateUrl) setJoinTarget(candidateUrl);
                          }}
                          size="compact"
                          title={candidateUrl ?? peer.hostName}
                          tone="secondary"
                        >
                          <span className="truncate">
                            {t(m.peerUseAddress, { host: peer.hostName })}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </ModalDialog>
  );
}
