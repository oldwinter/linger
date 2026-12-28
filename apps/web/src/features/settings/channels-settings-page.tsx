import { Delete02Icon, Message01Icon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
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
import { useDesktopIMessage } from "@/features/local-computer/desktop-imessage";
import { DesktopIMessageDetail } from "@/features/local-computer/desktop-imessage-card";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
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
import type { Message } from "@/i18n/messages";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { writeClipboardText } from "@/lib/clipboard";

import { ChannelCard, type ChannelStatusTone } from "./channel-card";
import { DiscordChannelCard } from "./channels/providers/discord-channel-card";
import { FeishuChannelCard } from "./channels/providers/feishu-channel-card";
import { TelegramChannelCard } from "./channels/providers/telegram-channel-card";
import { SlackChannelCard } from "./channels/providers/slack-channel-card";
import { DingTalkChannelCard } from "./channels/providers/dingtalk-channel-card";
import { MatrixChannelCard } from "./channels/providers/matrix-channel-card";
import { MattermostChannelCard } from "./channels/providers/mattermost-channel-card";
import { useDisconnectConfirmation } from "./channels/use-disconnect-confirmation";
import { channelsMessages } from "./channels.messages";
import { QrCodeGraphic } from "./qr-code-graphic";
import { SettingsPageHeading } from "./settings-page-heading";
import { SettingsCard } from "./settings-ui";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelListResponse = components["schemas"]["IMChannelListResponse"];
type IMChannelPairingSession = components["schemas"]["IMChannelPairingSession"];

const CHANNELS_QUERY_KEY = ["teamhub", "im-channels"] as const;
const PAIRING_POLL_INTERVAL_MS = 1_500;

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

interface WeChatStatusMeta {
  label?: string;
  pending?: boolean;
  tone: ChannelStatusTone;
}

function weChatStatusMeta(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): WeChatStatusMeta {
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
  switch (binding.runtime_error_code) {
    case "WECHAT_SESSION_COOLDOWN":
      return t(channelsMessages.errorCooldown);
    case "WECHAT_CONFLICT":
      return t(channelsMessages.errorConflict);
    case "NO_ANOTHER_ME":
      return t(channelsMessages.errorNoAnotherMe);
    default:
      return binding.runtime_status === "error" ||
        binding.runtime_status === "auth_expired"
        ? t(channelsMessages.errorGeneric)
        : undefined;
  }
}

function WeChatPairingSessionBody({
  onConnected,
  onRefresh,
}: {
  onConnected: () => void;
  onRefresh: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [session, setSession] = useState<IMChannelPairingSession | undefined>();
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState(false);
  const [verifyCode, setVerifyCode] = useState("");
  const [verifyError, setVerifyError] = useState<"invalid" | "failed" | null>(
    null,
  );
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const activePairingIdRef = useRef<string | undefined>(undefined);
  const verifyControllerRef = useRef<AbortController | undefined>(undefined);

  function updateSession(next: IMChannelPairingSession) {
    activePairingIdRef.current = next.pairing_id;
    setSession(next);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      verifyControllerRef.current?.abort();
      if (copyTimer.current !== undefined) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void teamHubData(
      client.api.POST("/v0/channels/{provider}/pairings", {
        params: { path: { provider: "wechat" } },
        signal: controller.signal,
      }),
    )
      .then((next) => {
        if (!active) return;
        updateSession(next);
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
  }, [client.api]);

  const onConnectedRef = useRef(onConnected);
  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  const pairingId = session?.pairing_id;
  const pairingStatus = session?.status;
  const shouldPoll =
    Boolean(pairingId) &&
    (pairingStatus === "waiting_scan" || pairingStatus === "scanned");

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
        if (next.status === "waiting_scan" || next.status === "scanned") {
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

  async function handleSubmitVerifyCode(event: FormEvent) {
    event.preventDefault();
    const trimmed = verifyCode.trim();
    const submittedPairingId = pairingId;
    if (!trimmed || !submittedPairingId || verifying) return;
    verifyControllerRef.current?.abort();
    const controller = new AbortController();
    verifyControllerRef.current = controller;
    setVerifying(true);
    setVerifyError(null);
    try {
      const next = await teamHubData(
        client.api.POST("/v0/channels/pairings/{pairingId}/verify-code", {
          params: { path: { pairingId: submittedPairingId } },
          body: { verify_code: trimmed },
          signal: controller.signal,
        }),
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        activePairingIdRef.current !== submittedPairingId
      ) {
        return;
      }
      updateSession(next);
      setVerifyCode("");
      if (next.status === "confirmed") {
        onConnected();
      } else if (next.status === "need_verify_code") {
        setVerifyError("invalid");
      }
    } catch (submitError) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        activePairingIdRef.current !== submittedPairingId
      ) {
        return;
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
    } finally {
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        activePairingIdRef.current === submittedPairingId
      ) {
        setVerifying(false);
      }
    }
  }

  function handleCopyLink() {
    if (!session?.qr_code_url) return;
    void writeClipboardText(session.qr_code_url)
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
        }, 2_000);
      })
      .catch(() => undefined);
  }

  const showRefresh =
    error ||
    pairingStatus === "expired" ||
    pairingStatus === "failed" ||
    pairingStatus === "verify_code_blocked";

  const showLiveQr =
    !starting &&
    !error &&
    Boolean(session?.qr_code_url) &&
    (pairingStatus === "waiting_scan" ||
      pairingStatus === "scanned" ||
      pairingStatus === "need_verify_code");

  return (
    <div className="flex flex-col items-center gap-4 px-5 pt-2 pb-5 text-center">
      {starting ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Spinner />
          <span>{t(channelsMessages.pairingStarting)}</span>
        </div>
      ) : null}

      {showLiveQr && session?.qr_code_url ? (
        <>
          <QrCodeGraphic
            label={t(channelsMessages.qrAlt)}
            value={session.qr_code_url}
          />
          <Button
            onClick={handleCopyLink}
            size="compact"
            tone="ghost"
            type="button"
          >
            {copied
              ? t(channelsMessages.pairingLinkCopied)
              : t(channelsMessages.pairingCopyLink)}
          </Button>
        </>
      ) : null}

      {!error && pairingStatus === "waiting_scan" ? (
        <p className="text-sm text-muted-foreground">
          {t(channelsMessages.pairingWaitingScan)}
        </p>
      ) : null}

      {!error && pairingStatus === "scanned" ? (
        <p className="text-sm text-foreground">
          {t(channelsMessages.pairingScanned)}
        </p>
      ) : null}

      {!error && pairingStatus === "need_verify_code" ? (
        <form
          className="flex w-full max-w-xs flex-col gap-2"
          onSubmit={(event) => {
            void handleSubmitVerifyCode(event);
          }}
        >
          <label
            className="text-sm text-foreground"
            htmlFor="wechat-verify-code"
          >
            {t(channelsMessages.pairingNeedVerifyCode)}
          </label>
          <div className="flex gap-2">
            <input
              autoComplete="one-time-code"
              className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id="wechat-verify-code"
              maxLength={32}
              onChange={(event) => {
                if (verifyError) setVerifyError(null);
                setVerifyCode(event.target.value);
              }}
              placeholder={t(channelsMessages.pairingVerifyPlaceholder)}
              value={verifyCode}
            />
            <Button
              className="px-3"
              disabled={verifying || !verifyCode.trim()}
              size="compact"
              tone="primary"
              type="submit"
            >
              {verifying
                ? t(channelsMessages.pairingVerifySubmitting)
                : t(channelsMessages.pairingVerifySubmit)}
            </Button>
          </div>
          {verifyError ? (
            <p className="text-xs text-app-danger" role="alert">
              {t(
                verifyError === "invalid"
                  ? channelsMessages.pairingVerifyInvalid
                  : channelsMessages.actionFailed,
              )}
            </p>
          ) : null}
        </form>
      ) : null}

      {pairingStatus === "verify_code_blocked" ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(channelsMessages.pairingVerifyBlocked)}
        </p>
      ) : null}

      {pairingStatus === "expired" ? (
        <p className="text-sm text-muted-foreground">
          {t(channelsMessages.pairingExpired)}
        </p>
      ) : null}

      {pairingStatus === "confirmed" ? (
        <p className="text-sm text-foreground">
          {t(channelsMessages.pairingConfirmed)}
        </p>
      ) : null}

      {error || pairingStatus === "failed" ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(channelsMessages.pairingFailed)}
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
          {t(channelsMessages.pairingRefresh)}
        </Button>
      ) : null}
    </div>
  );
}

function WeChatPairingDialog({
  onClose,
  onConnected,
}: {
  onClose: () => void;
  onConnected: () => void;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(channelsMessages.pairingDescription)}
      onClose={onClose}
      size="sm"
      title={t(channelsMessages.pairingTitle)}
    >
      <WeChatPairingSessionBody
        key={attempt}
        onConnected={onConnected}
        onRefresh={() => setAttempt((count) => count + 1)}
      />
    </ModalDialog>
  );
}

function WeChatChannelCard({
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
  status: WeChatStatusMeta;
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
      dataProvider="wechat"
      enabled={enabled}
      expanded={open}
      headerAction={headerAction}
      icon={<ChannelBrandIcon channel="wechat" size={32} />}
      notice={notice}
      onToggle={() => {
        if (!binding) {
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
      subtitle={binding?.remote_user_id}
      switchDisabled={
        binding
          ? busy || (!binding.enabled && !available)
          : !available || loading || busy
      }
      switchLabel={t(channelsMessages.useWeChat)}
      title={t(channelsMessages.wechatName)}
    >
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
            {t(channelsMessages.reconnectWeChat)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(channelsMessages.reconnectDescription)}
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
          {t(channelsMessages.reconnectWeChat)}
        </Button>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            {t(channelsMessages.disconnect)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(channelsMessages.disconnectDescription)}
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
            channel: t(channelsMessages.wechatName),
          })}
          error={actionError ? t(channelsMessages.actionFailed) : null}
          onCancel={() => {
            onClearActionError();
            setConfirmDisconnectOpen(false);
          }}
          onConfirm={onDisconnect}
          pending={disconnecting}
          title={t(uxr.channelDisconnectTitle, {
            channel: t(channelsMessages.wechatName),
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
  const [pairingOpen, setPairingOpen] = useState(false);
  const [actionError, setActionError] = useState(false);
  const actionInFlightRef = useRef(false);
  const cardsContainerRef = useRef<HTMLDivElement>(null);
  const scrolledTargetKeyRef = useRef<string | null>(null);
  const imessage = useDesktopIMessage();
  const imessageStatus = imessage?.status;
  const hasDesktopIMessageBridge = Boolean(imessage);
  const hasDesktopIMessageCard = Boolean(imessage && imessageStatus);

  const openParam = normalizeChannelProvider(searchParams.get("open"));
  const openIMessage = openParam === "imessage";
  const addIMessage = searchParams.get("add") === "imessage";
  const openWeChat = openParam === "wechat";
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
    queryKey: CHANNELS_QUERY_KEY,
    refetchInterval: (query) => {
      const supported = new Set(query.state.data?.supported_providers ?? []);
      const bindings = Array.isArray(query.state.data?.bindings)
        ? query.state.data.bindings
        : [];
      return bindings.some(
        (binding) =>
          Boolean(binding?.provider && supported.has(binding.provider)) &&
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
    mutationFn: (enabled: boolean) =>
      teamHubData(
        client.api.PATCH("/v0/channels/{provider}", {
          params: { path: { provider: "wechat" } },
          body: { enabled },
        }),
      ),
    onMutate: () => setActionError(false),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY }),
    onError: () => setActionError(true),
    onSettled: () => {
      actionInFlightRef.current = false;
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: () =>
      teamHubDone(
        client.api.DELETE("/v0/channels/{provider}", {
          params: { path: { provider: "wechat" } },
        }),
      ),
    onMutate: () => setActionError(false),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY }),
    onError: () => setActionError(true),
    onSettled: () => {
      actionInFlightRef.current = false;
    },
  });

  const handleWeChatConnected = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
  }, [queryClient]);

  const data = channelsQuery.data;
  const supportedProviders = Array.isArray(data?.supported_providers)
    ? new Set(data.supported_providers)
    : undefined;
  const bindings = Array.isArray(data?.bindings)
    ? data.bindings.filter(
        (binding) =>
          Boolean(binding?.provider) &&
          Boolean(supportedProviders?.has(binding.provider)),
      )
    : [];
  const wechatBinding = bindings.find(
    (binding) => binding?.provider === "wechat",
  );
  const telegramBinding = bindings.find(
    (binding) => binding?.provider === "telegram",
  );
  const discordBinding = bindings.find(
    (binding) => binding?.provider === "discord",
  );
  const feishuBinding = bindings.find(
    (binding) => binding?.provider === "feishu",
  );
  const slackBinding = bindings.find(
    (binding) => binding?.provider === "slack",
  );
  const dingtalkBinding = bindings.find(
    (binding) => binding?.provider === "dingtalk",
  );
  const matrixBinding = bindings.find(
    (binding) => binding?.provider === "matrix",
  );
  const mattermostBinding = bindings.find(
    (binding) => binding?.provider === "mattermost",
  );
  const showWeChat = supportedProviders
    ? supportedProviders.has("wechat")
    : channelsQuery.isPending;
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
  const hasMainstreamChannelCard =
    Boolean(imessage && imessageStatus) ||
    showWeChat ||
    showTelegram ||
    showDiscord ||
    showFeishu ||
    showSlack ||
    showDingTalk;
  const hasVisibleChannelCard =
    hasMainstreamChannelCard || showMatrix || showMattermost;
  const wechatStatus = weChatStatusMeta(wechatBinding, t);
  const wechatError = bindingErrorHint(wechatBinding, t);
  const busy = toggleMutation.isPending || disconnectMutation.isPending;

  useEffect(() => {
    if (!openParam) {
      scrolledTargetKeyRef.current = null;
      return;
    }
    const targetKey = `${location.key}:${openParam}`;
    if (scrolledTargetKeyRef.current === targetKey) return;
    const target = cardsContainerRef.current?.querySelector(
      `[data-channel-settings-provider="${openParam}"]`,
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

            {showWeChat ? (
              <WeChatChannelCard
                actionError={actionError}
                available={Boolean(data?.available)}
                binding={wechatBinding}
                busy={busy}
                defaultOpen={openWeChat}
                disconnecting={disconnectMutation.isPending}
                headerAction={viewChatAction("wechat")}
                loading={channelsQuery.isPending}
                onClearActionError={() => setActionError(false)}
                onConnect={() => setPairingOpen(true)}
                onDisconnect={() => {
                  if (actionInFlightRef.current) return;
                  actionInFlightRef.current = true;
                  disconnectMutation.mutate();
                }}
                onToggle={(enabled) => {
                  if (actionInFlightRef.current) return;
                  actionInFlightRef.current = true;
                  toggleMutation.mutate(enabled);
                }}
                status={wechatStatus}
                statusError={wechatError}
              />
            ) : null}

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

      {showWeChat && pairingOpen ? (
        <WeChatPairingDialog
          onClose={() => setPairingOpen(false)}
          onConnected={handleWeChatConnected}
        />
      ) : null}
    </main>
  );
}
