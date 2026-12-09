import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  LaptopIcon,
  LinkSquare01Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import {
  type DesktopTailscaleMeshBridge,
  type DesktopTailscaleMeshCommand,
  type DesktopTailscaleMeshState,
} from "./desktop-tailscale-mesh";
import { tailscaleMeshMessages as m } from "./tailscale-mesh.messages";

const DEFAULT_MESH_PORT = 48220;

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
  const [state, setState] = useState<DesktopTailscaleMeshState | null>(null);
  const [busy, setBusy] = useState(false);
  const [joining, setJoining] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [draftPort, setDraftPort] = useState(String(DEFAULT_MESH_PORT));
  const [draftCustomHost, setDraftCustomHost] = useState("");
  const [joinTarget, setJoinTarget] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const draftInitializedRef = useRef(false);
  const mountedRef = useRef(true);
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
    void bridge
      .getState()
      .then((initial) => {
        if (!active) return;
        setState(initial);
        if (!draftInitializedRef.current) {
          draftInitializedRef.current = true;
          setDraftPort(String(initial.config.port));
          setDraftCustomHost(initial.config.customHost ?? "");
        }
      })
      .catch(() => undefined);

    const off = bridge.onState((next) => {
      if (!active) return;
      setState(next);
    });
    return () => {
      active = false;
      off();
    };
  }, [bridge]);

  const inviteExpiresAt = state?.invite?.expiresAt;
  useEffect(() => {
    if (!inviteExpiresAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(id);
    };
  }, [inviteExpiresAt]);

  const onlinePeers = useMemo(
    () =>
      (state?.tailscale.peers ?? []).filter(
        (peer) => peer.online && !peer.self,
      ),
    [state?.tailscale.peers],
  );

  if (!state) return null;

  async function run(command: DesktopTailscaleMeshCommand): Promise<boolean> {
    setBusy(true);
    setErrorMessage(null);
    try {
      const next = await bridge.run(command);
      if (mountedRef.current) {
        setState(next);
        if (command.op === "config.update") {
          setDraftPort(String(next.config.port));
          setDraftCustomHost(next.config.customHost ?? "");
        }
      }
      return true;
    } catch (error) {
      if (mountedRef.current) {
        setErrorMessage(
          error instanceof Error && error.message
            ? error.message
            : t(m.actionFailed),
        );
      }
      return false;
    } finally {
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
    const parsedPort = Number(draftPort.trim());
    if (
      !Number.isInteger(parsedPort) ||
      parsedPort < 1024 ||
      parsedPort > 65535
    ) {
      setErrorMessage(t(m.invalidPort));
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
    const trimmed = joinTarget.trim();
    if (!trimmed) {
      setErrorMessage(t(m.joinTargetRequired));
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
            <StatusPill tone={state.tailscale.running ? "success" : "warning"}>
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
          <FormFeedback tone="danger">{state.hubError}</FormFeedback>
        </div>
      ) : null}
      {errorMessage ? (
        <div className="mt-4">
          <FormFeedback tone="danger">{errorMessage}</FormFeedback>
        </div>
      ) : null}

      {state.mode === "remote_spoke" ? (
        <div className="mt-5 space-y-4 rounded-xl border border-border bg-muted/40 p-4">
          <div className="space-y-1">
            <h3 className="text-sm font-medium text-foreground">
              {t(m.remoteConnectedHeading)}
            </h3>
            {state.currentServerUrl ? (
              <p className="font-mono text-xs text-foreground">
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
                  {t(m.hubSectionHint)}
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

            <div className="grid gap-3 sm:grid-cols-[120px_1fr_auto] sm:items-end">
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
                onClick={() => void handleSaveConfig()}
                size="compact"
                tone="secondary"
              >
                {t(m.saveSettings)}
              </Button>
            </div>

            {state.hubRunning ? (
              <div className="space-y-3 border-t border-border/70 pt-3">
                {state.hubUrls.length > 0 ? (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-foreground">
                      {t(m.hubAddressLabel)}
                    </p>
                    <div className="space-y-1.5">
                      {state.hubUrls.map((url) => (
                        <div
                          className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2"
                          key={url}
                        >
                          <code className="min-w-0 flex-1 truncate text-xs text-foreground">
                            {url}
                          </code>
                          <Button
                            onClick={() => handleCopy(`url:${url}`, url)}
                            size="compact"
                            tone="ghost"
                          >
                            <Icon
                              icon={
                                copiedKey === `url:${url}`
                                  ? CheckmarkCircle02Icon
                                  : Copy01Icon
                              }
                              size={14}
                            />
                            {copiedKey === `url:${url}`
                              ? t(m.copied)
                              : t(m.copyUrl)}
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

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
                        disabled={busy || state.hubUrls.length === 0}
                        onClick={() => void run({ op: "invite.create" })}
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
                      <p className="text-xs text-muted-foreground">
                        {t(m.inviteExpiresIn, { seconds: inviteRemainingSec })}
                      </p>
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

        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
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
            onClick={() => void handleJoinHub()}
            size="compact"
            tone="primary"
          >
            <Icon icon={LinkSquare01Icon} size={14} />
            {joining ? t(m.joiningButton) : t(m.joinButton)}
          </Button>
        </div>

        {onlinePeers.length > 0 ? (
          <div className="space-y-1.5 pt-1">
            <p className="text-xs font-medium text-muted-foreground">
              {t(m.peersHeading)}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {onlinePeers.map((peer) => {
                const candidateHost = peer.dnsName ?? peer.ip;
                const candidateUrl = `http://${candidateHost}:${state.config.port || DEFAULT_MESH_PORT}`;
                return (
                  <Button
                    disabled={busy || joining}
                    key={peer.id}
                    onClick={() => setJoinTarget(candidateUrl)}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.peerUseAddress, { host: peer.hostName })}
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
