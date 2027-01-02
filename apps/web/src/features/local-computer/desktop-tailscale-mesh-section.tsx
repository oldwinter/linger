import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  LaptopIcon,
  LinkSquare01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { cn } from "@/lib/cn";

import { virtualLanDirectLingerxMessages as vl } from "@/features/remote-relay/virtual-lan-direct-lingerx.messages";

import { invokeBridge, subscribeBridge } from "./use-desktop-prevent-sleep";
import {
  DEFAULT_MESH_PORT,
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
import { tailscaleMeshMessages as m } from "./tailscale-mesh.messages";

export interface DesktopTailscaleMeshSectionProps {
  readonly bridge: DesktopTailscaleMeshBridge;
}

/**
 * Settings › Computers section for LingerX Desktop: turns this computer into
 * a Tailscale-only Hub (with single-use invite generation) or joins another
 * device's Hub so bots across machines share one live workspace and can
 * @mention each other.
 */
export function DesktopTailscaleMeshSection({
  bridge,
}: DesktopTailscaleMeshSectionProps) {
  const t = useT();
  const allowLanId = useId();
  const allowLanHintId = useId();
  const [state, setState] = useState<DesktopTailscaleMeshState | null>(null);
  const [loadError, setLoadError] = useState<Message<string> | null>(null);
  const [retryingLoad, setRetryingLoad] = useState(false);
  const [busy, setBusy] = useState(false);
  const [joining, setJoining] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<Message<string> | null>(
    null,
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [draftPort, setDraftPort] = useState(String(DEFAULT_MESH_PORT));
  const [draftCustomHost, setDraftCustomHost] = useState("");
  const [selectedHubUrl, setSelectedHubUrl] = useState("");
  const [joinTarget, setJoinTarget] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const draftInitializedRef = useRef(false);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<number | null>(null);
  const runInFlightRef = useRef(false);
  const retryingLoadRef = useRef(false);
  const revisionRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runInFlightRef.current = false;
      retryingLoadRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    const reqRev = revisionRef.current;
    const off = subscribeBridge(() =>
      bridge.onState?.((next) => {
        if (!active) return;
        const normalized = normalizeDesktopTailscaleMeshState(next);
        if (!normalized) return;
        revisionRef.current += 1;
        setLoadError(null);
        setState(normalized);
        if (!draftInitializedRef.current) {
          draftInitializedRef.current = true;
          setDraftPort(String(normalized.config.port));
          setDraftCustomHost(normalized.config.customHost ?? "");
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
        if (!draftInitializedRef.current) {
          draftInitializedRef.current = true;
          setDraftPort(String(normalized.config.port));
          setDraftCustomHost(normalized.config.customHost ?? "");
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
  }, [bridge]);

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
    return endpoints[0]?.url ?? "";
  }, [endpoints, selectedHubUrl]);

  const onlinePeers = useMemo(
    () =>
      (state?.tailscale.peers ?? []).filter(
        (peer) => peer.online && !peer.self,
      ),
    [state?.tailscale.peers],
  );

  async function handleRetryLoad(): Promise<void> {
    if (retryingLoadRef.current) return;
    retryingLoadRef.current = true;
    setRetryingLoad(true);
    const reqRev = revisionRef.current;
    try {
      const initial = await invokeBridge(() => bridge.getState());
      if (!mountedRef.current || revisionRef.current !== reqRev) return;
      const normalized = normalizeDesktopTailscaleMeshState(initial);
      if (!normalized) {
        setLoadError(m.loadFailed);
        return;
      }
      revisionRef.current += 1;
      setLoadError(null);
      setState(normalized);
      if (!draftInitializedRef.current) {
        draftInitializedRef.current = true;
        setDraftPort(String(normalized.config.port));
        setDraftCustomHost(normalized.config.customHost ?? "");
      }
    } catch (error: unknown) {
      if (!mountedRef.current || revisionRef.current !== reqRev) return;
      setLoadError(resolveTailscaleMeshError(error, "load"));
    } finally {
      retryingLoadRef.current = false;
      if (mountedRef.current) setRetryingLoad(false);
    }
  }

  if (!state) {
    if (!loadError) return null;
    return (
      <section
        aria-labelledby="tailscale-mesh-heading"
        className="mt-8 rounded-2xl border border-border bg-card p-5"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Icon icon={LaptopIcon} size={18} />
              <h2
                className="text-base font-medium text-foreground"
                id="tailscale-mesh-heading"
              >
                {t(m.title)}
              </h2>
            </div>
            <p className="text-sm text-muted-foreground">{t(m.description)}</p>
          </div>
          <Button
            disabled={retryingLoad}
            onClick={() => void handleRetryLoad()}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={14} />
            {t(m.retryLoad)}
          </Button>
        </div>
        <div className="mt-4">
          <FormFeedback tone="danger">{t(loadError)}</FormFeedback>
        </div>
      </section>
    );
  }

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
        if (command.op === "config.update") {
          setDraftPort(String(next.config.port));
          setDraftCustomHost(next.config.customHost ?? "");
        }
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

  async function handleSaveConfig(): Promise<void> {
    if (runInFlightRef.current) return;
    const parsedPort = Number(draftPort.trim());
    if (
      !Number.isInteger(parsedPort) ||
      parsedPort < 1024 ||
      parsedPort > 65535
    ) {
      setErrorMessage(m.invalidPort);
      return;
    }
    const trimmedHost = draftCustomHost.trim();
    await run({
      op: "config.update",
      patch: {
        port: parsedPort,
        customHost: trimmedHost ? trimmedHost : null,
      },
    });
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

  const inviteRemainingSec = state.invite
    ? Math.max(0, Math.ceil((state.invite.expiresAt - nowMs) / 1_000))
    : 0;
  const inviteExpired = Boolean(state.invite && inviteRemainingSec <= 0);

  const modeTone =
    state.mode === "remote_spoke"
      ? "info"
      : state.hubRunning
        ? "success"
        : "neutral";
  const modeLabel =
    state.mode === "remote_spoke"
      ? t(m.modeRemoteSpoke)
      : state.mode === "local_hub"
        ? t(m.modeLocalHub)
        : t(m.modeUnconfigured);

  const allowLan = meshAllowsLan(state);
  const primaryLanIp = state.lanAddresses?.[0];
  const primaryVpnIp = state.vpnAddresses?.[0];
  const hasAnyNetwork = Boolean(
    primaryLanIp || primaryVpnIp || state.tailscale.running,
  );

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

  return (
    <section
      aria-labelledby="tailscale-mesh-heading"
      className="mt-8 rounded-2xl border border-border bg-card p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Icon icon={LaptopIcon} size={18} />
            <h2
              className="text-base font-medium text-foreground"
              id="tailscale-mesh-heading"
            >
              {t(m.title)}
            </h2>
            <StatusPill tone={modeTone}>{modeLabel}</StatusPill>
            {primaryLanIp ? (
              <StatusPill tone="info">
                {t(m.statusLanReady, { ip: primaryLanIp })}
              </StatusPill>
            ) : null}
            {primaryVpnIp ? (
              <StatusPill tone="success">
                {t(vl.meshStatusVpnReady, { ip: primaryVpnIp })}
              </StatusPill>
            ) : null}
            <StatusPill
              tone={
                state.tailscale.running
                  ? "success"
                  : hasAnyNetwork
                    ? "neutral"
                    : "warning"
              }
            >
              {state.tailscale.running
                ? t(m.statusTailscaleOnline)
                : t(m.statusTailscaleOffline)}
            </StatusPill>
          </div>
          <p className="text-sm text-muted-foreground">{t(m.description)}</p>
        </div>
        <Button
          disabled={busy}
          onClick={() => void run({ op: "refresh" })}
          size="compact"
          tone="secondary"
        >
          <Icon icon={RefreshIcon} size={14} />
          {t(m.refresh)}
        </Button>
      </div>

      {state.hubError ? (
        <div className="mt-4">
          <FormFeedback tone="danger">
            {t(resolveTailscaleMeshHubError(state.hubError))}
          </FormFeedback>
        </div>
      ) : null}
      {errorMessage ? (
        <div className="mt-4">
          <FormFeedback tone="danger">{t(errorMessage)}</FormFeedback>
        </div>
      ) : null}

      {state.mode === "remote_spoke" ? (
        <div className="mt-5 space-y-4 rounded-xl border border-border bg-muted/40 p-4">
          <div className="space-y-1">
            <h3 className="text-sm font-medium text-foreground">
              {t(m.remoteConnectedHeading)}
            </h3>
            {state.currentServerUrl ? (
              <p className="break-all font-mono text-xs text-foreground">
                {t(m.remoteConnectedAddress, { url: state.currentServerUrl })}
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
      ) : (
        <div className="mt-5 space-y-5">
          {/* Local Hub hosting panel */}
          <div className="space-y-4 rounded-xl border border-border bg-muted/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-medium text-foreground">
                    {t(m.hubSectionTitle)}
                  </h3>
                  <StatusPill tone={state.hubRunning ? "success" : "neutral"}>
                    {state.hubRunning
                      ? t(m.statusHubActive)
                      : t(m.statusHubOff)}
                  </StatusPill>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t(allowLan ? m.hubSectionHintLan : m.hubSectionHint)}
                </p>
              </div>
              <Button
                disabled={busy}
                onClick={() =>
                  void run({
                    op: "config.update",
                    patch: { enabled: !state.config.enabled },
                  })
                }
                size="compact"
                tone={state.config.enabled ? "secondary" : "primary"}
              >
                {state.config.enabled ? t(m.disableHub) : t(m.enableHub)}
              </Button>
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

            <form
              className="grid gap-3 sm:grid-cols-[120px_1fr_auto] sm:items-end"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSaveConfig();
              }}
            >
              <label className="block text-xs text-muted-foreground">
                {t(m.portLabel)}
                <input
                  className="ui-field-control mt-1 block w-full"
                  disabled={busy}
                  inputMode="numeric"
                  onChange={(event) => setDraftPort(event.target.value)}
                  value={draftPort}
                />
              </label>
              <label className="block text-xs text-muted-foreground">
                {t(m.customHostLabel)}
                <input
                  className="ui-field-control mt-1 block w-full"
                  disabled={busy}
                  onChange={(event) => setDraftCustomHost(event.target.value)}
                  placeholder={t(m.customHostPlaceholder)}
                  value={draftCustomHost}
                />
              </label>
              <Button
                disabled={busy}
                size="compact"
                tone="secondary"
                type="submit"
              >
                {t(m.saveSettings)}
              </Button>
            </form>

            {state.hubRunning ? (
              <div className="space-y-3 border-t border-border/70 pt-3">
                {endpoints.length > 0 ? (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-foreground">
                      {t(m.hubAddressLabel)}
                    </p>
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
                              "flex items-center justify-between gap-2 rounded-lg border px-3 py-2",
                              selected
                                ? "border-foreground/40 bg-card"
                                : "border-border bg-card/70",
                            )}
                            key={endpoint.url}
                          >
                            {endpoints.length > 1 ? (
                              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                <input
                                  checked={selected}
                                  className="size-3.5 accent-primary"
                                  name="mesh-section-hub-url"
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
                                handleCopy(`url:${endpoint.url}`, endpoint.url)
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

                {state.activeConnections > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t(m.activeConnections, { count: state.activeConnections })}
                  </p>
                ) : null}

                <div className="space-y-2 border-t border-border/70 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-medium text-foreground">
                        {t(m.inviteTitle)}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t(m.inviteHint)}
                      </p>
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
                        onClick={() =>
                          void run({
                            op: "invite.create",
                            ...(effectiveHubUrl
                              ? { hubUrl: effectiveHubUrl }
                              : {}),
                          })
                        }
                        size="compact"
                        tone="primary"
                      >
                        {t(m.createInvite)}
                      </Button>
                    </div>
                  </div>

                  {state.invite ? (
                    <div className="space-y-1.5 rounded-lg border border-border bg-card p-3">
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
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Join another Hub section (available in both local and remote modes to switch Hubs) */}
      <div className="mt-5 space-y-3 rounded-xl border border-border bg-muted/20 p-4">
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
    </section>
  );
}
