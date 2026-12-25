import {
  AlertCircleIcon,
  Cancel01Icon,
  ComputerIcon,
  Globe02Icon,
  LaptopIcon,
  Logout01Icon,
  Message01Icon,
  Moon02Icon,
  Notification01Icon,
  RefreshIcon,
  SentIcon,
  Shield01Icon,
  SquareLock02Icon,
  Sun03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { setThemePreference, useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  focusRovingElement,
  resolveNextRovingIndex,
  resolveRovingTabStopIndex,
} from "@/components/ui/roving-focus";
import { Spinner } from "@/components/ui/spinner";
import { PointChatContextChip } from "@/features/rooms/chat/point-chat-context-chip";
import {
  parsePointChatContext,
  stripPointChatEnvelopeForPreview,
} from "@/features/teamhub/point-chat-envelope";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { formatDateTime } from "@/lib/date-format";

import { isPairUriExpired, parsePairUri, type ParsedPairUri } from "./pair-uri";
import {
  defaultBrowserDeviceName,
  RelayMuxClient,
  type RelaySseEvent,
  type RoutePreference,
  type WebSocketFactory,
} from "./relay-mux-client";
import {
  classifyConnectionError,
  formatDecisionStatus,
  formatSafeRoomCursor,
  INITIAL_WORKSPACE,
  mergeMessage,
  parseSseRoomMessage,
  routeTierLabel,
  sortMessagesChronologically,
  type ActivePanel,
  type Message,
  type MessagePage,
  type NeedsYouInboxResponse,
  type RoomListResponse,
  type SessionPhase,
  type TenantList,
  type WorkspaceState,
} from "./remote-connect-helpers";
import { remoteRelayMessages as m } from "./remote-relay.messages";
import { virtualLanDirectLingerxMessages as vl } from "./virtual-lan-direct-lingerx.messages";

interface RemoteConnectPageProps {
  webSocketFactory?: WebSocketFactory;
  pageProtocol?: string;
  keepaliveIntervalMs?: number;
}

export function RemoteConnectPage({
  webSocketFactory,
  pageProtocol,
  keepaliveIntervalMs,
}: RemoteConnectPageProps = {}) {
  const t = useT();
  const theme = useTheme();

  const [pairUriInput, setPairUriInput] = useState("");
  const [deviceName, setDeviceName] = useState(() =>
    defaultBrowserDeviceName(),
  );
  const [routePreference, setRoutePreference] =
    useState<RoutePreference>("auto");
  const [phase, setPhase] = useState<SessionPhase>("disconnected");
  const [activeClient, setActiveClient] = useState<RelayMuxClient | null>(null);
  const [hostName, setHostName] = useState("");
  const [confirmationCode, setConfirmationCode] = useState("");
  const [activePanel, setActivePanel] = useState<ActivePanel>("rooms");
  const [workspace, setWorkspace] = useState<WorkspaceState>(INITIAL_WORKSPACE);
  const [composerText, setComposerText] = useState("");
  const [sendingRoomId, setSendingRoomId] = useState<string | null>(null);
  const [streamReconnectNonce, setStreamReconnectNonce] = useState(0);
  const [submittingDecisionId, setSubmittingDecisionId] = useState<
    string | null
  >(null);
  const [submittingAction, setSubmittingAction] = useState<
    "approve" | "deny" | null
  >(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const clientRef = useRef<RelayMuxClient | null>(null);
  const intentionalDisconnectRef = useRef(false);
  const selectedRoomIdRef = useRef<string | null>(null);
  const roomLoadGenerationRef = useRef(0);
  const roomLoadAbortRef = useRef<AbortController | null>(null);
  const roomCursorRef = useRef<Map<string, number>>(new Map());
  const sendGenerationRef = useRef(0);
  const connectInFlightRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const decisionInFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);

  const sendingMessage =
    sendingRoomId !== null && sendingRoomId === workspace.selectedRoomId;

  const previewParsed = useMemo<ParsedPairUri | null>(() => {
    const trimmed = pairUriInput.trim();
    if (!trimmed) return null;
    try {
      return parsePairUri(trimmed);
    } catch {
      return null;
    }
  }, [pairUriInput]);

  const previewExpired = useMemo(
    () => (previewParsed ? isPairUriExpired(previewParsed) : false),
    [previewParsed],
  );

  const pendingDecisions = useMemo(
    () =>
      workspace.decisions.filter((item) => item?.card?.status === "pending"),
    [workspace.decisions],
  );

  const selectedRoom = useMemo(
    () =>
      workspace.rooms.find((room) => room.id === workspace.selectedRoomId) ??
      null,
    [workspace.rooms, workspace.selectedRoomId],
  );

  const recordRoomCursor = useCallback((roomId: string, seq: number) => {
    if (!roomId) return;
    const safeSeq = formatSafeRoomCursor(seq);
    const prev = roomCursorRef.current.get(roomId) ?? 0;
    if (safeSeq > prev) {
      roomCursorRef.current.set(roomId, safeSeq);
    }
  }, []);

  const loadRoomMessages = useCallback(
    async (client: RelayMuxClient, roomId: string) => {
      roomLoadAbortRef.current?.abort();
      const controller = new AbortController();
      roomLoadAbortRef.current = controller;
      const generation = ++roomLoadGenerationRef.current;

      setWorkspace((prev) => ({
        ...prev,
        loadingMessages: true,
        messagesError: null,
      }));
      try {
        const page = await client.requestJson<MessagePage>({
          method: "GET",
          path: `/v0/rooms/${encodeURIComponent(roomId)}/messages?limit=50`,
          signal: controller.signal,
        });
        if (
          roomLoadGenerationRef.current !== generation ||
          clientRef.current !== client
        ) {
          return;
        }
        const sorted = sortMessagesChronologically(
          Array.isArray(page?.items) ? page.items : [],
        );
        const maxMessageSeq = sorted.reduce(
          (maxSeq, item) => Math.max(maxSeq, item.room_seq ?? 0),
          page?.snapshot_room_seq ?? 0,
        );
        recordRoomCursor(roomId, maxMessageSeq);
        setWorkspace((prev) =>
          prev.selectedRoomId === roomId
            ? {
                ...prev,
                messages: sorted,
                messagesError: null,
                loadingMessages: false,
              }
            : prev,
        );
      } catch {
        if (
          controller.signal.aborted ||
          roomLoadGenerationRef.current !== generation ||
          clientRef.current !== client
        ) {
          return;
        }
        setWorkspace((prev) =>
          prev.selectedRoomId === roomId
            ? {
                ...prev,
                loadingMessages: false,
                messagesError: t(uxr.remoteMessagesLoadFailed),
              }
            : prev,
        );
      }
    },
    [recordRoomCursor, t],
  );

  const loadWorkspace = useCallback(
    async (client: RelayMuxClient, preferredRoomId?: string | null) => {
      setWorkspace((prev) => ({ ...prev, loadingRooms: true }));
      setErrorMessage(null);
      try {
        const tenantList = await client.requestJson<TenantList>({
          method: "GET",
          path: "/v0/tenants",
        });
        if (clientRef.current !== client) return;
        const tenant = Array.isArray(tenantList?.items)
          ? (tenantList.items[0] ?? null)
          : null;
        if (!tenant) {
          selectedRoomIdRef.current = null;
          setWorkspace({ ...INITIAL_WORKSPACE, loadingRooms: false });
          return;
        }
        const [roomsResp, inboxResp] = await Promise.all([
          client.requestJson<RoomListResponse>({
            method: "GET",
            path: `/v0/tenants/${encodeURIComponent(tenant.id)}/rooms`,
          }),
          client
            .requestJson<NeedsYouInboxResponse>({
              method: "GET",
              path: `/v0/tenants/${encodeURIComponent(tenant.id)}/inbox/needs-you`,
            })
            .catch(() => null),
        ]);
        if (clientRef.current !== client) return;

        const rooms = Array.isArray(roomsResp?.items) ? roomsResp.items : [];
        for (const room of rooms) {
          recordRoomCursor(room.id, room.latest_room_seq ?? 0);
        }
        const decisions = Array.isArray(inboxResp?.decisions)
          ? inboxResp.decisions
          : [];
        const nextRoomId =
          preferredRoomId && rooms.some((r) => r.id === preferredRoomId)
            ? preferredRoomId
            : (rooms[0]?.id ?? null);

        selectedRoomIdRef.current = nextRoomId;
        setWorkspace((prev) => ({
          ...prev,
          tenant,
          rooms,
          decisions,
          selectedRoomId: nextRoomId,
          loadingRooms: false,
        }));

        if (nextRoomId) {
          await loadRoomMessages(client, nextRoomId);
        }
      } catch {
        if (clientRef.current !== client) return;
        setWorkspace((prev) => ({ ...prev, loadingRooms: false }));
        setErrorMessage(t(m.errorLoadWorkspaceFailed));
      }
    },
    [loadRoomMessages, recordRoomCursor, t],
  );

  const wipeAndResetSession = useCallback(
    (showNotice: boolean) => {
      intentionalDisconnectRef.current = true;
      roomLoadAbortRef.current?.abort();
      roomLoadAbortRef.current = null;
      roomLoadGenerationRef.current += 1;
      sendGenerationRef.current += 1;
      selectedRoomIdRef.current = null;
      roomCursorRef.current.clear();
      const current = clientRef.current;
      clientRef.current = null;
      if (current) {
        current.disconnect();
      }
      setActiveClient(null);
      setPhase("disconnected");
      setHostName("");
      setConfirmationCode("");
      setWorkspace(INITIAL_WORKSPACE);
      setComposerText("");
      setSendingRoomId(null);
      setPairUriInput("");
      setActivePanel("rooms");
      setErrorMessage(null);
      if (showNotice) {
        setStatusNotice(t(m.disconnectedNotice));
      }
    },
    [t],
  );

  useEffect(() => {
    return () => {
      roomLoadAbortRef.current?.abort();
      roomLoadAbortRef.current = null;
      const current = clientRef.current;
      clientRef.current = null;
      if (current) {
        intentionalDisconnectRef.current = true;
        current.disconnect();
      }
    };
  }, []);

  const roomEventHandlerRef = useRef<(event: RelaySseEvent) => void>(() => {});
  useEffect(() => {
    roomEventHandlerRef.current = (event: RelaySseEvent) => {
      const incoming = parseSseRoomMessage(event);
      if (!incoming) return;
      if (incoming.room_id) {
        recordRoomCursor(incoming.room_id, incoming.room_seq ?? 0);
      }
      setWorkspace((prev) => {
        if (prev.selectedRoomId !== incoming.room_id) return prev;
        return {
          ...prev,
          messages: mergeMessage(prev.messages, incoming),
        };
      });
      if (incoming.card && clientRef.current && workspace.tenant) {
        const tenantId = workspace.tenant.id;
        const currentClient = clientRef.current;
        void currentClient
          .requestJson<NeedsYouInboxResponse>({
            method: "GET",
            path: `/v0/tenants/${encodeURIComponent(tenantId)}/inbox/needs-you`,
          })
          .then((inbox) => {
            if (clientRef.current !== currentClient) return;
            setWorkspace((prev) => ({
              ...prev,
              decisions: Array.isArray(inbox?.decisions) ? inbox.decisions : [],
            }));
          })
          .catch(() => undefined);
      }
    };
  }, [recordRoomCursor, workspace.tenant]);

  useEffect(() => {
    if (
      phase !== "connected" ||
      !activeClient ||
      !workspace.selectedRoomId ||
      activeClient.isClosed()
    ) {
      return;
    }

    const roomId = workspace.selectedRoomId;
    const cursor = formatSafeRoomCursor(roomCursorRef.current.get(roomId));
    const query = new URLSearchParams({
      room: `${roomId}:${cursor}`,
    }).toString();
    const controller = new AbortController();
    let subscription: { close: () => void } | null = null;
    let cancelled = false;

    const markStreamDegraded = () => {
      if (cancelled) return;
      setWorkspace((prev) =>
        prev.liveStreamActive || !prev.liveStreamDegraded
          ? { ...prev, liveStreamActive: false, liveStreamDegraded: true }
          : prev,
      );
    };

    void activeClient
      .openEventStream({
        path: `/v0/events?${query}`,
        onEvent: (event) => roomEventHandlerRef.current(event),
        signal: controller.signal,
      })
      .then((sub) => {
        if (cancelled) {
          sub.close();
          return;
        }
        subscription = sub;
        if (sub.isEnded()) {
          markStreamDegraded();
          return;
        }
        setWorkspace((prev) => ({
          ...prev,
          liveStreamActive: true,
          liveStreamDegraded: false,
        }));
        void sub.done.catch(() => undefined).finally(markStreamDegraded);
      })
      .catch(markStreamDegraded);

    return () => {
      cancelled = true;
      controller.abort();
      subscription?.close();
      setWorkspace((prev) =>
        prev.liveStreamActive || prev.liveStreamDegraded
          ? { ...prev, liveStreamActive: false, liveStreamDegraded: false }
          : prev,
      );
    };
  }, [activeClient, phase, streamReconnectNonce, workspace.selectedRoomId]);

  const handleConnect = async () => {
    if (connectInFlightRef.current) return;
    setErrorMessage(null);
    setStatusNotice(null);

    let parsed: ParsedPairUri;
    try {
      parsed = parsePairUri(pairUriInput);
    } catch (error) {
      setErrorMessage(classifyConnectionError(error, t));
      return;
    }

    connectInFlightRef.current = true;
    intentionalDisconnectRef.current = false;
    setPhase("connecting");

    try {
      const client = await RelayMuxClient.connectWithPairUri({
        pairUri: parsed,
        deviceName: deviceName.trim() || defaultBrowserDeviceName(),
        routePreference,
        pageProtocol,
        keepaliveIntervalMs,
        webSocketFactory,
        onClose: (closeErr) => {
          if (intentionalDisconnectRef.current) return;
          if (clientRef.current !== client) return;
          clientRef.current = null;
          setActiveClient(null);
          setPhase("disconnected");
          setWorkspace(INITIAL_WORKSPACE);
          setErrorMessage(classifyConnectionError(closeErr, t));
        },
      });

      clientRef.current = client;
      setActiveClient(client);
      setHostName(client.welcome.name || parsed.name);

      if (client.isPending()) {
        setConfirmationCode(client.getConfirmationCode());
        setPhase("pending");
        void client
          .waitApproved()
          .then(async () => {
            if (clientRef.current !== client) return;
            setConfirmationCode("");
            setPhase("connected");
            await loadWorkspace(client);
          })
          .catch((error) => {
            if (intentionalDisconnectRef.current) return;
            if (clientRef.current !== client) return;
            clientRef.current = null;
            setActiveClient(null);
            setConfirmationCode("");
            setPhase("disconnected");
            setWorkspace(INITIAL_WORKSPACE);
            setErrorMessage(
              error instanceof Error
                ? classifyConnectionError(error, t)
                : t(uxr.remoteApprovalFailed),
            );
          });
      } else {
        setPhase("connected");
        await loadWorkspace(client);
      }
    } catch (error) {
      setPhase("disconnected");
      setErrorMessage(classifyConnectionError(error, t));
    } finally {
      connectInFlightRef.current = false;
    }
  };

  const handleSelectRoom = (roomId: string) => {
    const isRoomSwitch = selectedRoomIdRef.current !== roomId;
    selectedRoomIdRef.current = roomId;
    if (isRoomSwitch) {
      setComposerText("");
    }
    setActivePanel("rooms");
    setWorkspace((prev) => ({
      ...prev,
      selectedRoomId: roomId,
      messages: prev.selectedRoomId === roomId ? prev.messages : [],
      messagesError: null,
    }));
    if (activeClient && !activeClient.isClosed()) {
      void loadRoomMessages(activeClient, roomId);
    }
  };

  const handleSendMessage = async () => {
    const trimmed = composerText.trim();
    if (
      !trimmed ||
      !activeClient ||
      !workspace.selectedRoomId ||
      sendingMessage ||
      sendInFlightRef.current
    ) {
      return;
    }
    sendInFlightRef.current = true;
    const client = activeClient;
    const roomId = workspace.selectedRoomId;
    const sendGen = ++sendGenerationRef.current;
    setSendingRoomId(roomId);
    setErrorMessage(null);
    try {
      const created = await client.requestJson<Message>({
        method: "POST",
        path: `/v0/rooms/${encodeURIComponent(roomId)}/messages`,
        body: {
          message_kind: "conversation",
          raw_message: trimmed,
          segments: [{ type: "text", content: trimmed }],
        },
      });
      if (clientRef.current !== client) return;
      if (selectedRoomIdRef.current === roomId) {
        setComposerText("");
      }
      if (created && typeof created.id === "string") {
        const createdRoomId = created.room_id || roomId;
        recordRoomCursor(createdRoomId, created.room_seq ?? 0);
        setWorkspace((prev) => {
          if (
            prev.selectedRoomId !== roomId ||
            (created.room_id && created.room_id !== prev.selectedRoomId)
          ) {
            return prev;
          }
          return {
            ...prev,
            messages: mergeMessage(prev.messages, created),
          };
        });
      }
    } catch {
      if (clientRef.current !== client) return;
      setErrorMessage(t(m.errorSendMessageFailed));
    } finally {
      sendInFlightRef.current = false;
      if (sendGenerationRef.current === sendGen) {
        setSendingRoomId(null);
      }
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSendMessage();
    }
  };

  const handleDecide = async (
    decisionId: string,
    version: number,
    title: string,
    action: "approve" | "deny",
    decisionRoomId?: string,
  ) => {
    if (!activeClient || submittingDecisionId || decisionInFlightRef.current)
      return;
    decisionInFlightRef.current = true;
    const client = activeClient;
    setSubmittingDecisionId(decisionId);
    setSubmittingAction(action);
    setErrorMessage(null);
    setStatusNotice(null);
    try {
      const updatedMessage = await client.requestJson<Message>({
        method: "POST",
        path: `/v0/decisions/${encodeURIComponent(decisionId)}`,
        body: {
          decision: action,
          expected_version: version,
        },
      });
      if (clientRef.current !== client) return;

      const nextStatus = action === "approve" ? "approved" : "denied";
      setWorkspace((prev) => {
        const targetRoomId = updatedMessage?.room_id || decisionRoomId || "";
        const canMergeIntoCurrentRoom =
          Boolean(updatedMessage && typeof updatedMessage.id === "string") &&
          Boolean(targetRoomId) &&
          prev.selectedRoomId === targetRoomId;
        return {
          ...prev,
          decisions: prev.decisions.map((item) =>
            item.decision_id === decisionId
              ? {
                  ...item,
                  card: {
                    ...item.card,
                    status: nextStatus,
                  },
                }
              : item,
          ),
          messages: canMergeIntoCurrentRoom
            ? mergeMessage(prev.messages, updatedMessage)
            : prev.messages,
        };
      });
      setStatusNotice(
        action === "approve"
          ? t(m.decisionApprovedNotice, { title })
          : t(m.decisionDeclinedNotice, { title }),
      );
    } catch {
      if (clientRef.current !== client) return;
      setErrorMessage(t(m.errorDecisionFailed));
    } finally {
      decisionInFlightRef.current = false;
      setSubmittingDecisionId(null);
      setSubmittingAction(null);
    }
  };

  const handleRefresh = () => {
    if (!activeClient || phase !== "connected" || refreshInFlightRef.current) {
      return;
    }
    refreshInFlightRef.current = true;
    void loadWorkspace(activeClient, workspace.selectedRoomId).finally(() => {
      refreshInFlightRef.current = false;
    });
  };

  const isDark = theme.resolved === "dark";
  const toggleTheme = () => {
    setThemePreference(isDark ? "light" : "dark");
  };

  return (
    <div className="flex min-h-dvh flex-col bg-app-canvas text-app-body">
      <header className="border-b border-app-border bg-app-surface px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-2">
              <span className="inline-flex size-8 items-center justify-center rounded-lg border border-app-border bg-app-surface-soft text-app-ink">
                <Icon icon={SquareLock02Icon} size={16} />
              </span>
              <span className="text-sm font-semibold text-app-ink">
                {t(m.pageTitle)}
              </span>
            </div>

            {activeClient ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className="inline-flex items-center gap-1.5 rounded-full bg-app-status-success-surface px-2.5 py-0.5 text-xs font-medium text-app-status-success-text"
                  data-testid="e2ee-lock-badge"
                >
                  <Icon icon={Shield01Icon} size={13} />
                  <span>{t(m.e2eeLockedBadge)}</span>
                </span>
                <span
                  className="inline-flex items-center gap-1 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-0.5 text-xs font-medium text-app-ink"
                  data-testid="route-tier-badge"
                >
                  <Icon
                    icon={
                      activeClient.routeTier === "relay"
                        ? Globe02Icon
                        : LaptopIcon
                    }
                    size={13}
                  />
                  <span>{routeTierLabel(activeClient.routeTier, t)}</span>
                </span>
                {hostName ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-0.5 text-xs text-app-muted">
                    <Icon icon={ComputerIcon} size={13} />
                    <span>{hostName}</span>
                  </span>
                ) : null}
              </div>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-0.5 text-xs text-app-muted">
                <Icon icon={Shield01Icon} size={13} />
                <span>{t(m.e2eeReadyBadge)}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {phase === "connected" ? (
              <Button onClick={handleRefresh} size="compact" tone="secondary">
                <Icon icon={RefreshIcon} size={14} />
                <span>{t(m.refreshButton)}</span>
              </Button>
            ) : null}

            {activeClient ? (
              <Button
                data-voice-risk="never"
                onClick={() => wipeAndResetSession(true)}
                size="compact"
                tone="danger"
              >
                <Icon icon={Logout01Icon} size={14} />
                <span>{t(m.disconnectButton)}</span>
              </Button>
            ) : null}

            <Button
              aria-label={isDark ? t(m.themeLight) : t(m.themeDark)}
              onClick={toggleTheme}
              size="compactIcon"
              tone="ghost"
            >
              <Icon icon={isDark ? Sun03Icon : Moon02Icon} size={15} />
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 py-6 sm:px-6">
        {statusNotice ? (
          <div
            className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-app-border bg-app-status-success-surface px-4 py-2.5 text-xs font-medium text-app-status-success-text"
            role="status"
          >
            <div className="flex items-center gap-2">
              <Icon icon={Tick02Icon} size={15} />
              <span>{statusNotice}</span>
            </div>
            <button
              aria-label={t(m.dismissNotice)}
              className="rounded-md p-1 opacity-75 hover:opacity-100"
              data-voice-close=""
              onClick={() => setStatusNotice(null)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={13} />
            </button>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            className="mb-4 flex items-center gap-2 rounded-xl border border-app-danger-border bg-app-status-danger-surface px-4 py-2.5 text-xs font-medium text-app-danger"
            role="alert"
          >
            <Icon icon={AlertCircleIcon} size={15} />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {phase === "disconnected" || phase === "connecting" ? (
          <section className="mx-auto my-auto w-full max-w-xl">
            <div className="rounded-2xl border border-app-border bg-app-surface p-6 shadow-sm sm:p-8">
              <div className="mb-6">
                <h1 className="text-xl font-semibold tracking-tight text-app-ink">
                  {t(m.connectCardTitle)}
                </h1>
                <p className="mt-1.5 text-sm text-app-muted">
                  {t(m.pageSubtitle)}
                </p>
              </div>

              <div className="space-y-4">
                <div>
                  <label
                    className="mb-1.5 block text-xs font-medium text-app-ink"
                    htmlFor="remote-pair-uri"
                  >
                    {t(m.pairUriLabel)}
                  </label>
                  <textarea
                    className="min-h-24 w-full resize-y rounded-xl border border-app-border bg-app-canvas px-3.5 py-2.5 font-mono text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={phase === "connecting"}
                    id="remote-pair-uri"
                    onChange={(event) => {
                      setPairUriInput(event.target.value);
                      if (errorMessage) setErrorMessage(null);
                    }}
                    placeholder={t(m.pairUriPlaceholder)}
                    rows={3}
                    value={pairUriInput}
                  />
                  <p className="mt-1.5 text-xs text-app-muted">
                    {t(m.connectCardHint)}
                  </p>
                </div>

                {previewParsed ? (
                  <div className="rounded-xl border border-app-border bg-app-surface-soft px-3.5 py-3 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-app-ink">
                        {t(m.previewHost, { name: previewParsed.name })}
                      </span>
                      <span className="rounded-md border border-app-border bg-app-surface px-1.5 py-0.5 font-mono text-app-muted">
                        {t(m.previewHostId, {
                          hostId: previewParsed.hostId.slice(0, 10),
                        })}
                      </span>
                      {previewParsed.relays.length > 0 ? (
                        <span className="rounded-md border border-app-border bg-app-surface px-1.5 py-0.5 text-app-muted">
                          {t(m.previewRelays, {
                            count: previewParsed.relays.length,
                          })}
                        </span>
                      ) : null}
                      {previewParsed.lan.length +
                        previewParsed.tailscale.length >
                      0 ? (
                        <span className="rounded-md border border-app-border bg-app-surface px-1.5 py-0.5 text-app-muted">
                          {t(m.previewLan, {
                            count:
                              previewParsed.lan.length +
                              previewParsed.tailscale.length,
                          })}
                        </span>
                      ) : null}
                      {previewParsed.vpn.length > 0 ? (
                        <span
                          className="rounded-md border border-app-border bg-app-surface px-1.5 py-0.5 text-app-muted"
                          data-testid="preview-vpn-endpoints"
                        >
                          {t(vl.previewVpn, {
                            count: previewParsed.vpn.length,
                          })}
                        </span>
                      ) : null}
                    </div>
                    {previewExpired ? (
                      <p className="mt-2 text-app-warning">
                        {t(m.previewExpiredWarning)}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                <div className="space-y-4">
                  <div>
                    <label
                      className="mb-1.5 block text-xs font-medium text-app-ink"
                      htmlFor="remote-device-name"
                    >
                      {t(m.deviceNameLabel)}
                    </label>
                    <input
                      className="h-9 w-full rounded-lg border border-app-border bg-app-canvas px-3 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={phase === "connecting"}
                      id="remote-device-name"
                      maxLength={80}
                      onChange={(event) => setDeviceName(event.target.value)}
                      placeholder={t(m.deviceNamePlaceholder)}
                      type="text"
                      value={deviceName}
                    />
                  </div>

                  <div>
                    <span
                      className="mb-1.5 block text-xs font-medium text-app-ink"
                      id="remote-route-preference-label"
                    >
                      {t(m.routePreferenceLabel)}
                    </span>
                    <div
                      aria-describedby="remote-route-preference-hint"
                      aria-labelledby="remote-route-preference-label"
                      className="flex flex-wrap gap-1.5 rounded-lg border border-app-border bg-app-surface-soft p-1.5"
                      data-testid="route-preference-group"
                      role="radiogroup"
                    >
                      {(() => {
                        const routeOptions = [
                          ["auto", t(vl.routePrefAuto)],
                          ["virtual_lan_only", t(vl.routePrefVirtualLanOnly)],
                          ["skip_virtual_lan", t(vl.routePrefSkipVirtualLan)],
                          ["lan", t(vl.routePrefLanOnly)],
                          ["relay", t(vl.routePrefRelayOnly)],
                        ] as const;
                        const routeDisabled = phase === "connecting";
                        const selectedRouteIndex = routeOptions.findIndex(
                          ([val]) => val === routePreference,
                        );
                        const routeTabStop = resolveRovingTabStopIndex(
                          routeOptions,
                          selectedRouteIndex,
                          () => routeDisabled,
                        );
                        return routeOptions.map(([value, label], index) => {
                          const checked = routePreference === value;
                          return (
                            <button
                              aria-checked={checked}
                              className={
                                checked
                                  ? "rounded-md border border-app-border bg-app-surface px-2.5 py-1.5 text-xs font-medium text-app-ink shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  : "rounded-md border border-transparent px-2.5 py-1.5 text-xs text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              }
                              data-testid={`route-pref-${value}`}
                              disabled={routeDisabled}
                              key={value}
                              onClick={() => setRoutePreference(value)}
                              onKeyDown={(event) => {
                                const nextIndex = resolveNextRovingIndex(
                                  routeOptions,
                                  index,
                                  event.key,
                                  () => routeDisabled,
                                  { vertical: true },
                                );
                                if (nextIndex === null) return;
                                event.preventDefault();
                                const nextOption = routeOptions[nextIndex];
                                if (!nextOption) return;
                                setRoutePreference(nextOption[0]);
                                focusRovingElement(
                                  event,
                                  '[role="radiogroup"]',
                                  '[role="radio"]',
                                  nextIndex,
                                );
                              }}
                              role="radio"
                              tabIndex={index === routeTabStop ? 0 : -1}
                              type="button"
                            >
                              {label}
                            </button>
                          );
                        });
                      })()}
                    </div>
                    <p
                      className="mt-1.5 text-xs leading-relaxed text-app-muted"
                      id="remote-route-preference-hint"
                    >
                      {routePreference === "auto"
                        ? t(vl.routePrefAutoHint)
                        : routePreference === "virtual_lan_only"
                          ? t(vl.routePrefVirtualLanOnlyHint)
                          : routePreference === "skip_virtual_lan"
                            ? t(vl.routePrefSkipVirtualLanHint)
                            : routePreference === "lan"
                              ? t(vl.routePrefLanOnlyHint)
                              : t(vl.routePrefRelayOnlyHint)}
                    </p>
                  </div>
                </div>

                <Button
                  className="w-full"
                  data-voice-risk="never"
                  disabled={!pairUriInput.trim()}
                  loading={phase === "connecting"}
                  onClick={() => void handleConnect()}
                  size="large"
                  tone="primary"
                >
                  <Icon icon={SquareLock02Icon} size={15} />
                  <span>
                    {phase === "connecting"
                      ? t(m.connectingButton)
                      : t(m.connectButton)}
                  </span>
                </Button>
              </div>

              <div className="mt-6 flex items-start gap-2.5 border-t border-app-border pt-4 text-xs text-app-muted">
                <Icon
                  className="mt-0.5 shrink-0 text-app-ink"
                  icon={Shield01Icon}
                  size={15}
                />
                <p className="leading-relaxed">{t(m.securityFooter)}</p>
              </div>
            </div>
          </section>
        ) : phase === "pending" ? (
          <section className="mx-auto my-auto w-full max-w-md">
            <div className="rounded-2xl border border-app-border bg-app-surface p-6 text-center shadow-sm sm:p-8">
              <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-app-accent-surface text-app-accent-text">
                <Icon icon={SquareLock02Icon} size={22} />
              </div>
              <h1 className="text-lg font-semibold text-app-ink">
                {t(m.pendingTitle)}
              </h1>
              <p className="mt-1.5 text-sm text-app-muted">
                {t(m.pendingSubtitle, { host: hostName || "Desktop" })}
              </p>

              <div className="mt-6 rounded-xl border border-app-border bg-app-surface-soft px-4 py-5">
                <p className="text-xs font-medium text-app-muted">
                  {t(m.pendingCodeLabel)}
                </p>
                <p
                  className="mt-2 font-mono text-2xl font-semibold tracking-wider text-app-ink"
                  data-testid="pending-confirmation-code"
                >
                  {confirmationCode}
                </p>
              </div>

              <div
                className="mt-5 flex items-center justify-center gap-2 text-xs text-app-muted"
                role="status"
              >
                <Spinner size={14} />
                <span>{t(m.pendingWaitingStatus)}</span>
              </div>

              <div className="mt-6">
                <Button
                  className="w-full"
                  data-voice-risk="never"
                  onClick={() => wipeAndResetSession(true)}
                  tone="secondary"
                >
                  {t(m.pendingCancelButton)}
                </Button>
              </div>
            </div>
          </section>
        ) : (
          <div className="grid flex-1 grid-cols-1 gap-4 lg:grid-cols-[264px_minmax(0,1fr)]">
            <aside className="flex flex-col gap-3 rounded-2xl border border-app-border bg-app-surface p-3">
              <div className="border-b border-app-border pb-3">
                <p className="text-xs text-app-muted">{t(m.workspaceLabel)}</p>
                <p className="mt-0.5 truncate text-sm font-semibold text-app-ink">
                  {workspace.tenant?.name || hostName}
                </p>
              </div>

              <div
                aria-label={t(uxa.remotePanelsTablistAria)}
                className="grid grid-cols-2 gap-1 rounded-lg border border-app-border bg-app-surface-soft p-1"
                role="tablist"
              >
                {(["rooms", "needs-you"] as const).map((panelId, index) => {
                  const panelIds = ["rooms", "needs-you"] as const;
                  const selected = activePanel === panelId;
                  const tabStop = resolveRovingTabStopIndex(
                    panelIds,
                    panelIds.indexOf(activePanel),
                  );
                  return (
                    <button
                      aria-selected={selected}
                      className={
                        selected
                          ? "inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md bg-app-surface px-2 py-1.5 text-xs font-medium text-app-ink shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          : "inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1.5 text-xs text-app-muted hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      }
                      key={panelId}
                      onClick={() => setActivePanel(panelId)}
                      onKeyDown={(event) => {
                        const nextIndex = resolveNextRovingIndex(
                          panelIds,
                          index,
                          event.key,
                        );
                        if (nextIndex === null) return;
                        event.preventDefault();
                        const nextPanel = panelIds[nextIndex];
                        if (!nextPanel) return;
                        setActivePanel(nextPanel);
                        focusRovingElement(
                          event,
                          '[role="tablist"]',
                          '[role="tab"]',
                          nextIndex,
                        );
                      }}
                      role="tab"
                      tabIndex={index === tabStop ? 0 : -1}
                      type="button"
                    >
                      <Icon
                        className="shrink-0"
                        icon={
                          panelId === "rooms"
                            ? Message01Icon
                            : Notification01Icon
                        }
                        size={13}
                      />
                      <span>
                        {panelId === "rooms" ? t(m.tabRooms) : t(m.tabNeedsYou)}
                      </span>
                      {panelId === "rooms" ? (
                        <span className="shrink-0 rounded-full bg-app-surface-soft px-1.5 text-2xs text-app-muted">
                          {workspace.rooms.length}
                        </span>
                      ) : pendingDecisions.length > 0 ? (
                        <span className="shrink-0 rounded-full bg-primary px-1.5 text-2xs font-semibold text-primary-foreground">
                          {pendingDecisions.length}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {workspace.loadingRooms ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-app-muted">
                  <Spinner size={14} />
                  <span>{t(m.messagesLoading)}</span>
                </div>
              ) : workspace.rooms.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-app-muted">
                  {t(m.roomsEmpty)}
                </p>
              ) : (
                <ul className="space-y-1 overflow-y-auto">
                  {workspace.rooms.map((room) => {
                    const selected =
                      activePanel === "rooms" &&
                      workspace.selectedRoomId === room.id;
                    return (
                      <li key={room.id}>
                        <button
                          aria-current={selected ? "page" : undefined}
                          className={
                            selected
                              ? "flex w-full flex-col gap-0.5 rounded-xl bg-app-selected px-3 py-2 text-left ring-1 ring-app-border"
                              : "flex w-full flex-col gap-0.5 rounded-xl px-3 py-2 text-left transition-colors hover:bg-app-hover"
                          }
                          onClick={() => handleSelectRoom(room.id)}
                          type="button"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-xs font-medium text-app-ink">
                              {room.name}
                            </span>
                            {room.unread_message_count > 0 ? (
                              <span className="shrink-0 rounded-full bg-app-accent-surface px-1.5 py-0.5 text-2xs font-medium text-app-accent-text">
                                {t(m.unreadCount, {
                                  count: room.unread_message_count,
                                })}
                              </span>
                            ) : null}
                          </div>
                          {room.latest_message?.raw_message ? (
                            <span className="truncate text-2xs text-app-muted">
                              {stripPointChatEnvelopeForPreview(
                                room.latest_message.raw_message,
                              )}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </aside>

            <section className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-app-border bg-app-surface">
              {activePanel === "rooms" && pendingDecisions.length > 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-app-accent-border bg-app-accent-surface px-4 py-2.5 text-xs">
                  <div className="flex items-center gap-2 font-medium text-app-accent-text">
                    <Icon icon={Notification01Icon} size={14} />
                    <span>
                      {t(m.needsYouBanner, { count: pendingDecisions.length })}
                    </span>
                  </div>
                  <Button
                    onClick={() => setActivePanel("needs-you")}
                    size="compact"
                    tone="primary"
                  >
                    {t(m.needsYouOpenAction)}
                  </Button>
                </div>
              ) : null}

              {activePanel === "needs-you" ? (
                <div className="flex flex-1 flex-col p-5">
                  <div className="mb-4 flex items-center justify-between gap-2 border-b border-app-border pb-3">
                    <h2 className="text-base font-semibold text-app-ink">
                      {t(m.needsYouHeading)}
                    </h2>
                    <span className="text-xs text-app-muted">
                      {pendingDecisions.length}
                    </span>
                  </div>

                  {workspace.decisions.length === 0 ? (
                    <div className="flex flex-1 flex-col items-center justify-center py-12 text-center">
                      <Icon
                        className="mb-2 text-app-status-success-text"
                        icon={Tick02Icon}
                        size={24}
                      />
                      <p className="text-sm text-app-muted">
                        {t(m.needsYouEmpty)}
                      </p>
                    </div>
                  ) : (
                    <ul className="space-y-3">
                      {workspace.decisions.map((item) => {
                        const isPending = item.card.status === "pending";
                        const isBusy =
                          submittingDecisionId === item.decision_id;
                        return (
                          <li
                            className="rounded-xl border border-app-border bg-app-surface-soft p-4"
                            key={item.decision_id}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-semibold text-app-ink">
                                    {item.card.title}
                                  </span>
                                  <span className="rounded-full border border-app-border bg-app-surface px-2 py-0.5 text-2xs font-medium text-app-muted">
                                    {formatDecisionStatus(item.card.status, t)}
                                  </span>
                                </div>
                                <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-app-muted">
                                  <span>
                                    {t(m.needsYouRequestedBy, {
                                      name:
                                        item.card?.requester?.display_name ??
                                        t(m.messageAuthorUnknown),
                                    })}
                                  </span>
                                  <span>
                                    {t(m.needsYouRoomLabel, {
                                      room: item.room_name,
                                    })}
                                  </span>
                                </div>
                                {item.card.outcome ? (
                                  <p className="mt-2 text-xs text-app-body">
                                    {item.card.outcome}
                                  </p>
                                ) : null}
                              </div>

                              {isPending ? (
                                <div className="flex shrink-0 items-center gap-2">
                                  <Button
                                    data-voice-risk="never"
                                    disabled={Boolean(submittingDecisionId)}
                                    loading={
                                      isBusy && submittingAction === "approve"
                                    }
                                    onClick={() =>
                                      void handleDecide(
                                        item.decision_id,
                                        item.card.version,
                                        item.card.title,
                                        "approve",
                                        item.room_id,
                                      )
                                    }
                                    size="compact"
                                    tone="primary"
                                  >
                                    <Icon icon={Tick02Icon} size={14} />
                                    <span>
                                      {isBusy && submittingAction === "approve"
                                        ? t(m.approvingButton)
                                        : t(m.approveButton)}
                                    </span>
                                  </Button>
                                  <Button
                                    data-voice-risk="never"
                                    disabled={Boolean(submittingDecisionId)}
                                    loading={
                                      isBusy && submittingAction === "deny"
                                    }
                                    onClick={() =>
                                      void handleDecide(
                                        item.decision_id,
                                        item.card.version,
                                        item.card.title,
                                        "deny",
                                        item.room_id,
                                      )
                                    }
                                    size="compact"
                                    tone="danger"
                                  >
                                    <Icon icon={Cancel01Icon} size={14} />
                                    <span>
                                      {isBusy && submittingAction === "deny"
                                        ? t(m.decliningButton)
                                        : t(m.declineButton)}
                                    </span>
                                  </Button>
                                </div>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              ) : !selectedRoom ? (
                <div className="flex flex-1 items-center justify-center p-10 text-sm text-app-muted">
                  {t(m.roomsSelectPrompt)}
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-app-border px-5 py-3.5">
                    <div className="min-w-0">
                      <h2 className="truncate text-sm font-semibold text-app-ink">
                        {selectedRoom.name}
                      </h2>
                      {selectedRoom.description ? (
                        <p className="truncate text-xs text-app-muted">
                          {selectedRoom.description}
                        </p>
                      ) : null}
                    </div>
                    {workspace.liveStreamActive ? (
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full bg-app-status-success-surface px-2.5 py-0.5 text-2xs font-medium text-app-status-success-text"
                        data-testid="live-sync-badge"
                      >
                        <Icon icon={SquareLock02Icon} size={11} />
                        <span>{t(m.liveSyncBadge)}</span>
                      </span>
                    ) : workspace.liveStreamDegraded ? (
                      <div className="flex items-center gap-1.5">
                        <span
                          className="inline-flex items-center gap-1.5 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-0.5 text-2xs font-medium text-app-muted"
                          data-testid="live-sync-degraded-badge"
                        >
                          <Icon icon={AlertCircleIcon} size={11} />
                          <span>{t(m.liveSyncDegradedBadge)}</span>
                        </span>
                        <Button
                          onClick={() => {
                            setStreamReconnectNonce((n) => n + 1);
                            if (activeClient && selectedRoom) {
                              void loadRoomMessages(
                                activeClient,
                                selectedRoom.id,
                              );
                            }
                          }}
                          size="compact"
                          tone="ghost"
                        >
                          <Icon icon={RefreshIcon} size={12} />
                          <span>{t(m.liveSyncReconnectAction)}</span>
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
                    {workspace.loadingMessages ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-xs text-app-muted">
                        <Spinner size={15} />
                        <span>{t(m.messagesLoading)}</span>
                      </div>
                    ) : workspace.messagesError ? (
                      <div
                        className="flex flex-col items-center justify-center gap-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-4 py-8 text-center text-xs text-(--app-status-danger-text)"
                        data-testid="remote-messages-error"
                        role="alert"
                      >
                        <div className="flex items-center gap-1.5 font-medium">
                          <Icon icon={AlertCircleIcon} size={15} />
                          <span>{workspace.messagesError}</span>
                        </div>
                        <Button
                          data-testid="remote-messages-retry"
                          onClick={() => {
                            if (activeClient && selectedRoom) {
                              void loadRoomMessages(
                                activeClient,
                                selectedRoom.id,
                              );
                            }
                          }}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          <Icon icon={RefreshIcon} size={13} />
                          <span>{t(uxr.retryAction)}</span>
                        </Button>
                      </div>
                    ) : workspace.messages.length === 0 ? (
                      <p className="py-12 text-center text-xs text-app-muted">
                        {t(m.messagesEmpty)}
                      </p>
                    ) : (
                      workspace.messages.map((message) => {
                        const card = message.card;
                        const isCardPending = card?.status === "pending";
                        const isCardBusy =
                          card && submittingDecisionId === card.decision_id;
                        const author = message.author ?? null;
                        const authorName =
                          author?.display_name?.trim() ||
                          t(m.messageAuthorUnknown);
                        const authorKindLabel =
                          author?.kind === "agent"
                            ? t(m.messageAuthorAgent)
                            : author?.kind === "human"
                              ? t(m.messageAuthorHuman)
                              : t(m.messageAuthorSystem);
                        const {
                          cleanBody: renderedBody,
                          context: pointChatContext,
                        } =
                          author?.kind === "agent"
                            ? {
                                cleanBody: message.raw_message ?? "",
                                context: null,
                              }
                            : parsePointChatContext(message.raw_message ?? "");
                        return (
                          <article
                            className="rounded-xl border border-app-border bg-app-surface-soft px-4 py-3"
                            key={message.id}
                          >
                            <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-app-ink">
                                  {authorName}
                                </span>
                                <span className="rounded-md border border-app-border bg-app-surface px-1.5 py-0.5 text-2xs text-app-muted">
                                  {authorKindLabel}
                                </span>
                              </div>
                              {message.created_at ? (
                                <time
                                  className="text-2xs text-app-muted"
                                  dateTime={message.created_at}
                                >
                                  {formatDateTime(
                                    message.created_at,
                                    undefined,
                                    formatLocale(),
                                  )}
                                </time>
                              ) : null}
                            </div>
                            {pointChatContext ? (
                              <PointChatContextChip
                                context={pointChatContext}
                              />
                            ) : null}
                            {renderedBody ? (
                              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-app-body">
                                {renderedBody}
                              </p>
                            ) : null}
                            {card ? (
                              <div className="mt-2.5 rounded-lg border border-app-border bg-app-surface p-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-app-ink">
                                    {card.title}
                                  </span>
                                  <span className="rounded-full border border-app-border bg-app-surface-soft px-2 py-0.5 text-2xs text-app-muted">
                                    {formatDecisionStatus(card.status, t)}
                                  </span>
                                </div>
                                {isCardPending ? (
                                  <div className="mt-2.5 flex items-center gap-2">
                                    <Button
                                      data-voice-risk="never"
                                      disabled={Boolean(submittingDecisionId)}
                                      loading={
                                        Boolean(isCardBusy) &&
                                        submittingAction === "approve"
                                      }
                                      onClick={() =>
                                        void handleDecide(
                                          card.decision_id,
                                          card.version,
                                          card.title,
                                          "approve",
                                          message.room_id || selectedRoom.id,
                                        )
                                      }
                                      size="compact"
                                      tone="primary"
                                    >
                                      {t(m.approveButton)}
                                    </Button>
                                    <Button
                                      data-voice-risk="never"
                                      disabled={Boolean(submittingDecisionId)}
                                      loading={
                                        Boolean(isCardBusy) &&
                                        submittingAction === "deny"
                                      }
                                      onClick={() =>
                                        void handleDecide(
                                          card.decision_id,
                                          card.version,
                                          card.title,
                                          "deny",
                                          message.room_id || selectedRoom.id,
                                        )
                                      }
                                      size="compact"
                                      tone="danger"
                                    >
                                      {t(m.declineButton)}
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                          </article>
                        );
                      })
                    )}
                  </div>

                  <div className="border-t border-app-border bg-app-surface-soft p-3">
                    <div className="flex items-end gap-2">
                      <textarea
                        aria-label={t(m.composerLabel)}
                        className="min-h-10 max-h-32 flex-1 resize-none rounded-xl border border-app-border bg-app-surface px-3 py-2 text-sm text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring"
                        disabled={sendingMessage}
                        onChange={(event) =>
                          setComposerText(event.target.value)
                        }
                        onKeyDown={handleComposerKeyDown}
                        placeholder={t(m.composerPlaceholder, {
                          room: selectedRoom.name,
                        })}
                        rows={1}
                        value={composerText}
                      />
                      <Button
                        data-voice-risk="never"
                        disabled={!composerText.trim() || sendingMessage}
                        loading={sendingMessage}
                        onClick={() => void handleSendMessage()}
                        tone="primary"
                      >
                        <Icon icon={SentIcon} size={14} />
                        <span>
                          {sendingMessage
                            ? t(m.sendingButton)
                            : t(m.sendButton)}
                        </span>
                      </Button>
                    </div>
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
