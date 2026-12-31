import { Delete02Icon, Message01Icon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { canPairChannel } from "@/features/local-computer/local-plugin";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import { useDesktopIMessage } from "@/features/local-computer/desktop-imessage";
import { DesktopIMessageDetail } from "@/features/local-computer/desktop-imessage-card";
import {
  ChannelBrandIcon,
  channelsQueryKey,
} from "@/features/rooms/channel-icon";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { tenantRoomsQueryOptions } from "@/features/rooms/room-queries";
import { roomChatPath } from "@/features/rooms/room-routes";
import { anotherMeChannelsMessages } from "@/features/rooms/side-chat/another-me-channels-lingerx/another-me-channels.messages";
import {
  normalizeChannelProvider,
  type KnownChannelProvider,
} from "@/features/rooms/side-chat/another-me-channels-lingerx/channel-registry";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { channelName } from "@/i18n/channel-name";
import type { Message } from "@/i18n/messages";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { writeClipboardText } from "@/lib/clipboard";

import { ChannelCard, type ChannelStatusTone } from "./channel-card";
import { ChannelPairingView } from "./channel-pairing-view";
import { DiscordChannelCard } from "./channels/providers/discord-channel-card";
import { FeishuChannelCard } from "./channels/providers/feishu-channel-card";
import { TelegramChannelCard } from "./channels/providers/telegram-channel-card";
import { SlackChannelCard } from "./channels/providers/slack-channel-card";
import { DingTalkChannelCard } from "./channels/providers/dingtalk-channel-card";
import { MatrixChannelCard } from "./channels/providers/matrix-channel-card";
import { MattermostChannelCard } from "./channels/providers/mattermost-channel-card";
import { useDisconnectConfirmation } from "./channels/use-disconnect-confirmation";
import { channelsMessages, scanPairingMessages } from "./channels.messages";
import { SettingsPageHeading } from "./settings-page-heading";
import { SettingsCard } from "./settings-ui";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelListResponse = components["schemas"]["IMChannelListResponse"];
type IMChannelPairingSession = components["schemas"]["IMChannelPairingSession"];

const PAIRING_POLL_INTERVAL_MS = 1_500;

const DEDICATED_PROVIDER_CARDS: ReadonlySet<string> = new Set([
  "telegram",
  "discord",
  "feishu",
  "slack",
  "dingtalk",
  "matrix",
  "mattermost",
]);

const CHANNEL_DISPLAY_NAME_MESSAGES: Readonly<
  Record<KnownChannelProvider, Message<string>>
> = {
  wechat: anotherMeChannelsMessages.channelWeChat,
  imessage: anotherMeChannelsMessages.channelIMessage,
  telegram: anotherMeChannelsMessages.channelTelegram,
  discord: anotherMeChannelsMessages.channelDiscord,
  feishu: anotherMeChannelsMessages.channelFeishu,
  slack: anotherMeChannelsMessages.channelSlack,
  dingtalk: anotherMeChannelsMessages.channelDingTalk,
  matrix: anotherMeChannelsMessages.channelMatrix,
  mattermost: anotherMeChannelsMessages.channelMattermost,
};

interface PairingTarget {
  provider: string;
  name: string;
  pairingHint?: components["schemas"]["IMChannelPlugin"]["pairing_hint"];
  computerId?: string;
  computerName?: string;
  fingerprint?: string;
  icon?: string;
  capabilities?: readonly string[] | undefined;
}

interface ChannelStatusMeta {
  label?: string;
  pending?: boolean;
  tone: ChannelStatusTone;
}

function channelStatusMeta(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): ChannelStatusMeta {
  if (!binding) return { tone: "neutral" };
  if (!binding.enabled) {
    return { label: t(channelsMessages.statusDisconnected), tone: "neutral" };
  }
  switch (binding.runtime_status) {
    case "connected":
      return { label: t(channelsMessages.statusConnected), tone: "success" };
    case "starting":
      return {
        label: t(channelsMessages.statusStarting),
        pending: true,
        tone: "info",
      };
    case "cooldown":
      return { label: t(channelsMessages.statusCooldown), tone: "warning" };
    case "conflict":
      return { label: t(channelsMessages.statusConflict), tone: "danger" };
    case "auth_expired":
      return { label: t(channelsMessages.statusAuthExpired), tone: "danger" };
    case "disconnected":
      return { label: t(channelsMessages.statusDisconnected), tone: "neutral" };
    case "error":
      return { label: t(channelsMessages.statusError), tone: "danger" };
    default:
      return { label: t(channelsMessages.statusUnknown), tone: "neutral" };
  }
}

function bindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  if (binding.runtime_error_code === "NO_ANOTHER_ME")
    return t(channelsMessages.errorNoAnotherMe);
  switch (binding.runtime_status) {
    case "cooldown":
      return t(channelsMessages.errorCooldown);
    case "conflict":
      return t(channelsMessages.errorConflict);
    default:
      return binding.runtime_status === "error" ||
        binding.runtime_status === "auth_expired"
        ? t(channelsMessages.errorGeneric)
        : undefined;
  }
}

function awaitingConfirmation(
  status: IMChannelPairingSession["status"] | undefined,
) {
  return (
    status === "waiting" ||
    status === "waiting_scan" ||
    status === "scanned" ||
    status === "waiting_browser"
  );
}

function ChannelPairingSessionBody({
  target,
  onConnected,
  onRefresh,
}: {
  target: PairingTarget;
  onConnected: () => void;
  onRefresh: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [session, setSession] = useState<IMChannelPairingSession | undefined>();
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState(false);
  const [verifyError, setVerifyError] = useState<"invalid" | "failed" | null>(
    null,
  );
  const [verifying, setVerifying] = useState(false);
  const verifyingRef = useRef(false);
  const mountedRef = useRef(true);
  const activePairingIdRef = useRef<string | undefined>(undefined);
  const verifyControllerRef = useRef<AbortController | undefined>(undefined);

  function updateSession(next: IMChannelPairingSession) {
    if (activePairingIdRef.current !== next.pairing_id) {
      verifyControllerRef.current?.abort();
      verifyingRef.current = false;
      setVerifying(false);
    }
    activePairingIdRef.current = next.pairing_id;
    setSession(next);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      verifyingRef.current = false;
      verifyControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void teamHubData(
      client.api.POST("/v0/channels/{provider}/pairings", {
        params: {
          path: { provider: target.provider },
          ...(target.computerId
            ? {
                query: {
                  computer_id: target.computerId,
                  fingerprint: target.fingerprint,
                },
              }
            : {}),
        },
        signal: controller.signal,
      }),
    )
      .then((next) => {
        if (!active) return;
        updateSession(next);
        if (next.status === "confirmed") onConnectedRef.current();
        setStarting(false);
      })
      .catch(() => {
        if (!active) return;
        setError(true);
        setStarting(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [client.api, target.provider, target.computerId, target.fingerprint]);

  const onConnectedRef = useRef(onConnected);
  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  const pairingId = session?.pairing_id;
  const pairingStatus = session?.status;
  const shouldPoll = Boolean(pairingId) && awaitingConfirmation(pairingStatus);

  useEffect(() => {
    if (!shouldPoll || !pairingId) return;
    let active = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const next = await teamHubData(
          client.api.GET("/v0/channels/pairings/{pairingId}", {
            params: { path: { pairingId } },
            signal: controller.signal,
          }),
        );
        if (!active) return;
        updateSession(next);
        if (next.status === "confirmed") {
          onConnectedRef.current();
          return;
        }
        if (awaitingConfirmation(next.status)) {
          timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS);
        }
      } catch (pollError) {
        if (!active) return;
        const isTerminalClientError =
          pollError instanceof TeamHubError &&
          pollError.status >= 400 &&
          pollError.status < 500 &&
          pollError.status !== 408 &&
          pollError.status !== 429;
        if (isTerminalClientError) {
          setError(true);
          setSession((current) =>
            current ? { ...current, status: "failed" } : current,
          );
          return;
        }
        timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS * 2);
      }
    };

    timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS);
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [client.api, pairingId, shouldPoll]);

  async function submitVerification(input: string) {
    const trimmed = input.trim();
    const submittedPairingId = pairingId;
    if (!trimmed || !submittedPairingId || verifying || verifyingRef.current)
      return false;
    verifyingRef.current = true;
    verifyControllerRef.current?.abort();
    const controller = new AbortController();
    verifyControllerRef.current = controller;
    setVerifying(true);
    setVerifyError(null);
    try {
      const next = await teamHubData(
        client.api.POST("/v0/channels/pairings/{pairingId}/verify-code", {
          params: { path: { pairingId: submittedPairingId } },
          body: { verify_code: input },
          signal: controller.signal,
        }),
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        activePairingIdRef.current !== submittedPairingId
      ) {
        return false;
      }
      updateSession(next);
      if (next.status === "confirmed") {
        onConnected();
      } else if (next.status === "need_verify_code") {
        setVerifyError("invalid");
      }
      return true;
    } catch (submitError) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        activePairingIdRef.current !== submittedPairingId
      ) {
        return false;
      }
      if (
        submitError instanceof TeamHubError &&
        (submitError.status === 404 || submitError.status === 409)
      ) {
        setError(true);
        setSession((current) =>
          current ? { ...current, status: "failed" } : current,
        );
      } else {
        setVerifyError("failed");
      }
      return false;
    } finally {
      if (verifyControllerRef.current === controller) {
        verifyingRef.current = false;
      }
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        activePairingIdRef.current === submittedPairingId
      ) {
        setVerifying(false);
      }
    }
  }

  const copy =
    target.pairingHint === "scan" ? scanPairingMessages : channelsMessages;
  const showRefresh =
    error ||
    pairingStatus === "expired" ||
    pairingStatus === "failed" ||
    pairingStatus === "verify_code_blocked";

  return (
    <div className="flex flex-col items-center gap-4 px-5 pt-2 pb-5 text-center">
      {target.computerName ? (
        <span className="text-xs text-muted-foreground">
          {target.computerName}
        </span>
      ) : null}
      {starting ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Spinner />
          <span>{t(copy.pairingStarting)}</span>
        </div>
      ) : null}

      {!starting && !showRefresh && session && pairingStatus !== "confirmed" ? (
        <ChannelPairingView
          session={session}
          name={target.name}
          busy={verifying}
          error={
            verifyError
              ? t(
                  verifyError === "invalid"
                    ? channelsMessages.pairingVerifyInvalid
                    : channelsMessages.actionFailed,
                )
              : undefined
          }
          onEdit={() => setVerifyError(null)}
          submit={submitVerification}
        />
      ) : null}

      {pairingStatus === "verify_code_blocked" ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(copy.pairingVerifyBlocked)}
        </p>
      ) : null}

      {pairingStatus === "expired" ? (
        <p className="text-sm text-muted-foreground">
          {t(copy.pairingExpired)}
        </p>
      ) : null}

      {pairingStatus === "confirmed" ? (
        <p className="text-sm text-foreground">
          {t(channelsMessages.pairingConfirmed, { name: target.name })}
        </p>
      ) : null}

      {error || pairingStatus === "failed" ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(copy.pairingFailed)}
        </p>
      ) : null}

      {showRefresh ? (
        <Button
          className="px-3"
          onClick={onRefresh}
          size="compact"
          tone="primary"
          type="button"
        >
          {t(copy.pairingRefresh)}
        </Button>
      ) : null}
    </div>
  );
}

function ChannelPairingDialog({
  target,
  onClose,
  onConnected,
}: {
  target: PairingTarget;
  onClose: () => void;
  onConnected: () => void;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);

  return (
    <ModalDialog
      closeOnBackdrop
      description={
        target.pairingHint === "scan"
          ? t(scanPairingMessages.pairingDescription, { name: target.name })
          : t(channelsMessages.pairingDescription)
      }
      onClose={onClose}
      size="sm"
      title={t(channelsMessages.pairingTitle, { name: target.name })}
    >
      <ChannelPairingSessionBody
        target={target}
        key={attempt}
        onConnected={onConnected}
        onRefresh={() => setAttempt((count) => count + 1)}
      />
    </ModalDialog>
  );
}

function PairedChannelCard({
  target,
  actionError,
  available,
  binding,
  busy,
  defaultOpen = false,
  disconnecting,
  headerAction,
  loading,
  onClearActionError,
  onConnect,
  onDisconnect,
  onToggle,
  status,
  statusError,
}: {
  target: PairingTarget;
  actionError: boolean;
  available: boolean;
  binding: IMChannelBinding | undefined;
  busy: boolean;
  defaultOpen?: boolean;
  disconnecting: boolean;
  headerAction?: ReactNode;
  loading: boolean;
  onClearActionError: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
  onToggle: (enabled: boolean) => void;
  status: ChannelStatusMeta;
  statusError: string | undefined;
}) {
  const t = useT();
  const hasError = Boolean(statusError || actionError);
  const [open, setOpen] = useState(defaultOpen || hasError);
  const [prevDefaultOpen, setPrevDefaultOpen] = useState(defaultOpen);
  if (prevDefaultOpen !== defaultOpen) {
    setPrevDefaultOpen(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  const [hadError, setHadError] = useState(hasError);
  if (hadError !== hasError) {
    setHadError(hasError);
    if (hasError) setOpen(true);
  }
  const [copiedId, setCopiedId] = useState(false);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] =
    useDisconnectConfirmation(binding);
  const copyTimer = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimer.current !== undefined) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  function handleCopyId(id: string) {
    void writeClipboardText(id)
      .then(() => {
        if (!mountedRef.current) return;
        setCopiedId(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          if (mountedRef.current) setCopiedId(false);
        }, 1_500);
      })
      .catch(() => undefined);
  }

  const enabled = Boolean(binding?.enabled);

  const notice =
    statusError || actionError ? (
      <div className="flex flex-col gap-2">
        {statusError ? (
          <FormFeedback tone="danger">{statusError}</FormFeedback>
        ) : null}
        {actionError ? (
          <FormFeedback tone="danger">
            {t(channelsMessages.actionFailed)}
          </FormFeedback>
        ) : null}
      </div>
    ) : undefined;

  return (
    <ChannelCard
      collapsible={Boolean(binding)}
      dataProvider={target.provider}
      enabled={enabled}
      expanded={open}
      headerAction={headerAction}
      icon={
        target.icon ? (
          <PluginLogo size={32} iconSvg={target.icon} />
        ) : (
          <ChannelBrandIcon channel={target.provider} size={32} />
        )
      }
      notice={notice}
      onToggle={() => {
        if (
          !binding ||
          (!binding.enabled &&
            ((binding.computer_id &&
              binding.computer_id !== target.computerId) ||
              (binding.fingerprint &&
                binding.fingerprint !== target.fingerprint)))
        ) {
          onConnect();
          return;
        }
        const nextEnabled = !binding.enabled;
        setOpen(nextEnabled);
        onToggle(nextEnabled);
      }}
      onToggleExpanded={() => setOpen((current) => !current)}
      statusLabel={status.label}
      statusPending={status.pending}
      statusTone={status.tone}
      subtitle={binding?.remote_user_id ?? target.computerName}
      switchDisabled={
        binding
          ? busy || (!binding.enabled && !available)
          : !available || loading || busy
      }
      switchLabel={t(channelsMessages.useChannel, { name: target.name })}
      title={target.name}
    >
      {target.capabilities?.length ? (
        <p className="text-xs text-muted-foreground">
          {target.capabilities
            .map((c) =>
              t(
                c === "file"
                  ? channelsMessages.file
                  : c === "image"
                    ? channelsMessages.image
                    : c === "typing"
                      ? channelsMessages.typing
                      : channelsMessages.text,
              ),
            )
            .join(" · ")}
        </p>
      ) : null}
      {binding?.remote_user_id ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {t(channelsMessages.accountId)}
            </p>
            <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
              {binding.remote_user_id}
            </p>
          </div>
          <Button
            className="shrink-0 px-3"
            onClick={() => handleCopyId(binding.remote_user_id!)}
            size="compact"
            tone="subtle"
            type="button"
          >
            {copiedId
              ? t(channelsMessages.pairingLinkCopied)
              : t(channelsMessages.copyId)}
          </Button>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            {t(channelsMessages.reconnect)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {target.computerName ??
              t(
                target.pairingHint === "scan"
                  ? scanPairingMessages.reconnectDescription
                  : channelsMessages.reconnectDescription,
              )}
          </p>
        </div>
        <Button
          className="shrink-0 px-3"
          disabled={!available || busy}
          onClick={onConnect}
          size="compact"
          tone="subtle"
          type="button"
        >
          {t(channelsMessages.reconnect)}
        </Button>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            {t(channelsMessages.disconnect)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {target.pairingHint === "scan"
              ? t(scanPairingMessages.disconnectDescription, {
                  name: target.name,
                })
              : t(channelsMessages.disconnectDescription)}
          </p>
        </div>
        <Button
          className="shrink-0 border-transparent"
          data-voice-risk="never"
          disabled={busy}
          loading={disconnecting}
          onClick={() => {
            onClearActionError();
            setConfirmDisconnectOpen(true);
          }}
          size="compact"
          tone="danger"
          type="button"
        >
          <Icon icon={Delete02Icon} size={13} />
          {disconnecting
            ? t(channelsMessages.disconnecting)
            : t(channelsMessages.disconnect)}
        </Button>
      </div>
      {confirmDisconnectOpen ? (
        <ConfirmDialog
          confirmLabel={t(uxr.channelDisconnectConfirm)}
          confirmTone="danger"
          description={t(uxr.channelDisconnectDescription, {
            channel: target.name,
          })}
          error={actionError ? t(channelsMessages.actionFailed) : null}
          onCancel={() => {
            onClearActionError();
            setConfirmDisconnectOpen(false);
          }}
          onConfirm={onDisconnect}
          pending={disconnecting}
          title={t(uxr.channelDisconnectTitle, {
            channel: target.name,
          })}
          voiceRisk="never"
        />
      ) : null}
    </ChannelCard>
  );
}

/** Settings › Channels: external messaging channels bridged to Another Me. */
export function ChannelsSettingsPage() {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const isEveryday = Boolean(interfaceMode?.simple);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const location = useLocation();
  const { tenantId } = useParams();
  const [searchParams] = useSearchParams();
  const [pairing, setPairing] = useState<PairingTarget>();
  const [errorProvider, setErrorProvider] = useState<string>();
  const actionInFlightRef = useRef(false);
  const cardsContainerRef = useRef<HTMLDivElement>(null);
  const scrolledTargetKeyRef = useRef<string | null>(null);
  const { data: computers } = useQuery({
    ...localComputersQueryOptions(client, tenantId ?? ""),
    enabled: Boolean(
      tenantId && typeof client.listTenantLocalComputers === "function",
    ),
    refetchInterval: tenantId ? 10_000 : false,
  });
  const imessage = useDesktopIMessage();
  const imessageStatus = imessage?.status;
  const hasDesktopIMessageBridge = Boolean(imessage);
  const hasDesktopIMessageCard = Boolean(imessage && imessageStatus);

  const rawOpenParam = searchParams.get("open")?.trim() || undefined;
  const normalizedOpenParam = normalizeChannelProvider(rawOpenParam);
  const openParam = normalizedOpenParam ?? rawOpenParam;
  const openIMessage = openParam === "imessage";
  const addIMessage = searchParams.get("add") === "imessage";
  const openTelegram = openParam === "telegram";
  const openDiscord = openParam === "discord";
  const openFeishu = openParam === "feishu";
  const openSlack = openParam === "slack";
  const openDingTalk = openParam === "dingtalk";
  const openMatrix = openParam === "matrix";
  const openMattermost = openParam === "mattermost";

  const roomsQuery = useQuery({
    ...tenantRoomsQueryOptions(client, tenantId ?? ""),
    enabled: Boolean(tenantId),
    retry: false,
  });

  const channelRoomIdByProvider = useMemo(() => {
    const map = new Map<KnownChannelProvider, string>();
    const items = Array.isArray(roomsQuery.data?.items)
      ? roomsQuery.data.items
      : [];
    for (const room of items) {
      const provider = normalizeChannelProvider(room.channel);
      if (!provider || room.archived_at) continue;
      if (!map.has(provider)) {
        map.set(provider, room.id);
      }
    }
    return map;
  }, [roomsQuery.data?.items]);

  function viewChatAction(provider: KnownChannelProvider): ReactNode {
    if (!tenantId) return undefined;
    const roomId = channelRoomIdByProvider.get(provider);
    if (!roomId) return undefined;
    const channelLabel = t(CHANNEL_DISPLAY_NAME_MESSAGES[provider]);
    return (
      <Link
        aria-label={t(a11y.viewChannelConversationTarget, {
          channel: channelLabel,
        })}
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border/80 bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid={`channel-settings-view-chat-${provider}`}
        to={roomChatPath(tenantId, roomId)}
      >
        <Icon icon={Message01Icon} size={13} />
        <span>{t(anotherMeChannelsMessages.viewConversation)}</span>
      </Link>
    );
  }

  const channelsQuery = useQuery<IMChannelListResponse>({
    queryFn: () => teamHubData(client.api.GET("/v0/channels")),
    queryKey: channelsQueryKey,
    refetchInterval: (query) => {
      const bindings = Array.isArray(query.state.data?.bindings)
        ? query.state.data.bindings
        : [];
      return bindings.some(
        (binding) =>
          Boolean(binding?.enabled) &&
          (binding?.runtime_status === "starting" ||
            Boolean(binding?.pairing_active)),
      )
        ? PAIRING_POLL_INTERVAL_MS
        : false;
    },
    retry: false,
  });

  const toggleMutation = useMutation({
    mutationFn: ({
      enabled,
      provider,
    }: {
      enabled: boolean;
      provider: string;
    }) =>
      teamHubData(
        client.api.PATCH("/v0/channels/{provider}", {
          params: { path: { provider } },
          body: { enabled },
        }),
      ),
    onMutate: () => setErrorProvider(undefined),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: channelsQueryKey }),
    onError: (_, { provider }) => setErrorProvider(provider),
    onSettled: () => {
      actionInFlightRef.current = false;
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: (provider: string) =>
      teamHubDone(
        client.api.DELETE("/v0/channels/{provider}", {
          params: { path: { provider } },
        }),
      ),
    onMutate: () => setErrorProvider(undefined),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: channelsQueryKey }),
    onError: (_, provider) => setErrorProvider(provider),
    onSettled: () => {
      actionInFlightRef.current = false;
    },
  });

  const handleConnected = useCallback(() => {
    setPairing(undefined);
    void queryClient.invalidateQueries({ queryKey: channelsQueryKey });
  }, [queryClient]);

  const data = channelsQuery.data;
  const supportedProvidersList = Array.isArray(data?.supported_providers)
    ? data.supported_providers
    : [];
  const supportedProviders = data ? new Set(supportedProvidersList) : undefined;
  const safeBindings = Array.isArray(data?.bindings)
    ? data.bindings.filter(Boolean)
    : [];
  const bindingByProvider = (provider: string) =>
    safeBindings.find((binding) => binding.provider === provider);
  const telegramBinding = bindingByProvider("telegram");
  const discordBinding = bindingByProvider("discord");
  const feishuBinding = bindingByProvider("feishu");
  const slackBinding = bindingByProvider("slack");
  const dingtalkBinding = bindingByProvider("dingtalk");
  const matrixBinding = bindingByProvider("matrix");
  const mattermostBinding = bindingByProvider("mattermost");
  const showTelegram = Boolean(supportedProviders?.has("telegram"));
  const showDiscord = Boolean(supportedProviders?.has("discord"));
  const showFeishu = Boolean(supportedProviders?.has("feishu"));
  const showSlack = Boolean(supportedProviders?.has("slack"));
  const showDingTalk = Boolean(supportedProviders?.has("dingtalk"));
  const showMatrix = Boolean(supportedProviders?.has("matrix"));
  const showMattermost = Boolean(supportedProviders?.has("mattermost"));
  const nicheChannelCount = Number(showMatrix) + Number(showMattermost);
  const tuckNicheChannelsInEveryday =
    isEveryday &&
    nicheChannelCount > 0 &&
    !matrixBinding?.enabled &&
    !mattermostBinding?.enabled &&
    !openMatrix &&
    !openMattermost;

  const pairedTargets = new Map<string, PairingTarget>();
  if (!data && channelsQuery.isPending) {
    pairedTargets.set("wechat", {
      provider: "wechat",
      name: channelName(t, "wechat", "WeChat"),
      pairingHint: "scan",
    });
  }
  for (const provider of supportedProvidersList) {
    if (DEDICATED_PROVIDER_CARDS.has(provider)) continue;
    const plugin = data?.plugins?.find((p) => p.id === provider);
    pairedTargets.set(provider, {
      provider,
      name: channelName(t, provider, plugin?.name ?? provider),
      pairingHint: plugin?.pairing_hint,
      capabilities: plugin?.capabilities,
      ...(plugin?.icon_svg ? { icon: plugin.icon_svg } : {}),
    });
  }
  for (const computer of computers?.items ?? []) {
    if (computer.status !== "online") continue;
    for (const plugin of computer.local_plugins ?? []) {
      if (
        !plugin.fingerprint ||
        (plugin.source === "local" &&
          computer.allow_unverified_plugins === false)
      )
        continue;
      for (const channel of plugin.channels ?? []) {
        if (!canPairChannel(plugin, channel)) continue;
        const provider = "plugin." + plugin.id + "." + channel.id;
        const binding = safeBindings.find((item) => item.provider === provider);
        // A deep link pins only its channel. Otherwise prefer the bound Computer
        // over the first available target, without moving the binding on read.
        const pinned = openParam === provider && searchParams.get("computer");
        if (pinned && pinned !== computer.computer_id) continue;
        if (
          pairedTargets.has(provider) &&
          binding?.computer_id !== computer.computer_id
        )
          continue;
        pairedTargets.set(provider, {
          provider,
          name: channel.name,
          capabilities: channel.capabilities ?? ["text"],
          computerId: computer.computer_id,
          computerName: computer.display_name || computer.computer_id,
          fingerprint: plugin.fingerprint,
          ...(plugin.icon_svg ? { icon: plugin.icon_svg } : {}),
        });
      }
    }
  }
  for (const binding of safeBindings) {
    // Server/built-in providers are strictly gated by supported_providers;
    // only local Computer plugin bindings keep a fallback row when offline.
    if (
      !binding.provider.startsWith("plugin.") ||
      pairedTargets.has(binding.provider)
    ) {
      continue;
    }
    pairedTargets.set(binding.provider, {
      provider: binding.provider,
      name:
        binding.display_label ||
        binding.provider.split(".")[1] ||
        binding.provider,
    });
  }
  const hasVisibleChannelCard =
    hasDesktopIMessageCard ||
    pairedTargets.size > 0 ||
    showTelegram ||
    showDiscord ||
    showFeishu ||
    showSlack ||
    showDingTalk ||
    showMatrix ||
    showMattermost;
  const busy = toggleMutation.isPending || disconnectMutation.isPending;

  useEffect(() => {
    if (!openParam) {
      scrolledTargetKeyRef.current = null;
      return;
    }
    const targetKey = `${location.key}:${openParam}`;
    if (scrolledTargetKeyRef.current === targetKey) return;
    const escapedProvider = openParam.replace(/["\\]/g, "\\$&");
    const target = cardsContainerRef.current?.querySelector(
      `[data-channel-settings-provider="${escapedProvider}"]`,
    );
    if (!target) return;
    scrolledTargetKeyRef.current = targetKey;
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({
        behavior: navigationScrollBehavior(),
        block: "center",
      });
    }
  }, [
    openParam,
    location.key,
    channelsQuery.isSuccess,
    hasDesktopIMessageCard,
  ]);

  return (
    <main className="mx-auto flex min-h-0 w-full max-w-(--app-settings-width) flex-col pb-10">
      <SettingsPageHeading
        description={t(channelsMessages.hint)}
        title={t(channelsMessages.title)}
      />

      <div className="mt-6 flex min-w-0 flex-col gap-4" ref={cardsContainerRef}>
        {channelsQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2"
            data-testid="channels-load-error"
          >
            <div className="min-w-0 flex-1">
              <FormFeedback tone="danger">
                {t(channelsMessages.loadFailed)}
              </FormFeedback>
            </div>
            <Button
              data-testid="channels-load-retry"
              loading={channelsQuery.isFetching}
              onClick={() => void channelsQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(uxr.channelRetryLoad)}
            </Button>
          </div>
        ) : null}

        {openIMessage && !hasDesktopIMessageBridge ? (
          <section
            aria-label={t(anotherMeChannelsMessages.imessageDesktopOnlyTitle)}
            className="flex items-start gap-3.5 rounded-2xl border border-border bg-card px-4 py-3.5 shadow-outline"
            data-channel-settings-provider="imessage"
            data-testid="imessage-desktop-only-notice"
          >
            <ChannelBrandIcon channel="imessage" size={32} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(anotherMeChannelsMessages.imessageDesktopOnlyTitle)}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                {t(anotherMeChannelsMessages.imessageDesktopOnlyDescription)}
              </p>
            </div>
            {viewChatAction("imessage")}
          </section>
        ) : null}

        {data && !data.available ? (
          <p className="rounded-2xl bg-card px-4 py-3 text-xs text-muted-foreground shadow-outline">
            {t(channelsMessages.unavailable)}
          </p>
        ) : null}

        {hasVisibleChannelCard ? (
          <SettingsCard>
            {imessage && imessageStatus ? (
              <DesktopIMessageDetail
                defaultAdding={addIMessage}
                defaultOpen={openIMessage}
                headerAction={viewChatAction("imessage")}
                imessage={imessage}
                status={imessageStatus}
                suppressAutoPairing={openIMessage && !addIMessage}
              />
            ) : null}

            {Array.from(pairedTargets.values(), (target) => {
              const { provider } = target;
              const binding = safeBindings.find(
                (item) => item.provider === provider,
              );
              const local = provider.startsWith("plugin.");
              const available = Boolean(
                data?.available &&
                (local ? target.computerId : supportedProviders?.has(provider)),
              );
              return (
                <PairedChannelCard
                  actionError={errorProvider === provider}
                  available={available}
                  binding={binding}
                  busy={busy}
                  defaultOpen={openParam === provider}
                  disconnecting={
                    disconnectMutation.isPending &&
                    disconnectMutation.variables === provider
                  }
                  headerAction={
                    provider === "wechat" ? viewChatAction("wechat") : undefined
                  }
                  key={provider}
                  loading={channelsQuery.isPending}
                  onClearActionError={() =>
                    setErrorProvider((current) =>
                      current === provider ? undefined : current,
                    )
                  }
                  onConnect={() => setPairing(target)}
                  onDisconnect={() => {
                    if (actionInFlightRef.current) return;
                    actionInFlightRef.current = true;
                    disconnectMutation.mutate(provider);
                  }}
                  onToggle={(enabled) => {
                    if (actionInFlightRef.current) return;
                    actionInFlightRef.current = true;
                    toggleMutation.mutate({ enabled, provider });
                  }}
                  status={channelStatusMeta(binding, t)}
                  statusError={
                    local
                      ? binding?.runtime_status === "error"
                        ? t(channelsMessages.localError)
                        : undefined
                      : bindingErrorHint(binding, t)
                  }
                  target={target}
                />
              );
            })}

            {showTelegram ? (
              <TelegramChannelCard
                available={Boolean(data?.available)}
                binding={telegramBinding}
                defaultOpen={openTelegram}
                headerAction={viewChatAction("telegram")}
                loading={channelsQuery.isPending}
              />
            ) : null}

            {showDiscord ? (
              <DiscordChannelCard
                available={Boolean(data?.available)}
                binding={discordBinding}
                defaultOpen={openDiscord}
                headerAction={viewChatAction("discord")}
                loading={channelsQuery.isPending}
              />
            ) : null}

            {showFeishu ? (
              <FeishuChannelCard
                available={Boolean(data?.available)}
                binding={feishuBinding}
                defaultOpen={openFeishu}
                headerAction={viewChatAction("feishu")}
                loading={channelsQuery.isPending}
              />
            ) : null}

            {showSlack ? (
              <SlackChannelCard
                available={Boolean(data?.available)}
                binding={slackBinding}
                defaultOpen={openSlack}
                headerAction={viewChatAction("slack")}
                loading={channelsQuery.isPending}
              />
            ) : null}
            {showDingTalk ? (
              <DingTalkChannelCard
                available={Boolean(data?.available)}
                binding={dingtalkBinding}
                defaultOpen={openDingTalk}
                headerAction={viewChatAction("dingtalk")}
                loading={channelsQuery.isPending}
              />
            ) : null}
            {!tuckNicheChannelsInEveryday && showMatrix ? (
              <MatrixChannelCard
                available={Boolean(data?.available)}
                binding={matrixBinding}
                defaultOpen={openMatrix}
                headerAction={viewChatAction("matrix")}
                loading={channelsQuery.isPending}
              />
            ) : null}
            {!tuckNicheChannelsInEveryday && showMattermost ? (
              <MattermostChannelCard
                available={Boolean(data?.available)}
                binding={mattermostBinding}
                defaultOpen={openMattermost}
                headerAction={viewChatAction("mattermost")}
                loading={channelsQuery.isPending}
              />
            ) : null}
          </SettingsCard>
        ) : null}

        {tuckNicheChannelsInEveryday ? (
          <details
            className="rounded-2xl border border-border/70 bg-card/70 px-4 py-3 shadow-outline"
            data-testid="channels-more-disclosure"
          >
            <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
              {t(dm.channelsMoreSummary, { count: nicheChannelCount })}
            </summary>
            <div className="mt-3">
              <SettingsCard>
                {showMatrix ? (
                  <MatrixChannelCard
                    available={Boolean(data?.available)}
                    binding={matrixBinding}
                    defaultOpen={openMatrix}
                    headerAction={viewChatAction("matrix")}
                    loading={channelsQuery.isPending}
                  />
                ) : null}
                {showMattermost ? (
                  <MattermostChannelCard
                    available={Boolean(data?.available)}
                    binding={mattermostBinding}
                    defaultOpen={openMattermost}
                    headerAction={viewChatAction("mattermost")}
                    loading={channelsQuery.isPending}
                  />
                ) : null}
              </SettingsCard>
            </div>
          </details>
        ) : null}
      </div>

      {pairing ? (
        <ChannelPairingDialog
          onClose={() => setPairing(undefined)}
          onConnected={handleConnected}
          target={pairing}
        />
      ) : null}
    </main>
  );
}
