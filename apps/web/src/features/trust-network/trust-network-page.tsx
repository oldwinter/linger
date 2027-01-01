import {
  InviteStatus,
  useInlineInvite,
  type InviteState,
} from "../rooms/privacy-hold-lingerx/inline-invite";
import {
  AirplaneModeIcon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  LockIcon,
  LockKeyIcon,
  RefreshIcon,
  Shield01Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  UserAdd01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { fieldControlClassName } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { QrCodeGraphic } from "@/features/settings/qr-code-graphic";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import {
  trustExchangesQueryOptions,
  trustGroupMessagesQueryOptions,
  trustGroupsQueryOptions,
  trustInvitesQueryOptions,
  trustPeersQueryOptions,
  trustStatusQueryOptions,
  useTrustNetworkMutations,
  type TrustInviteRecord,
} from "./trust-network-queries";
import {
  trustNetworkMessages as m,
  trustNetworkRelayStatusMessages as r,
} from "./trust-network.messages";

type TrustNetworkTab = "contacts" | "approvals" | "groups";
type ProtocolChoice = "schedule_availability" | "file_transfer" | "task_sync";
type TrustDestructiveAction =
  | { readonly kind: "revoke-peer"; readonly id: string; readonly name: string }
  | {
      readonly kind: "close-group";
      readonly id: string;
      readonly title: string;
    }
  | {
      readonly kind: "revoke-invite";
      readonly id: string;
      readonly label: string;
    };

function formatRemainingCountdown(
  expiresAt: string | undefined,
  nowMs: number,
): string | null {
  if (!expiresAt) return null;
  const targetMs = Date.parse(expiresAt);
  if (!Number.isFinite(targetMs)) return null;
  const remainingSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (remainingSec <= 0) return "0:00";
  const hours = Math.floor(remainingSec / 3600);
  const minutes = Math.floor((remainingSec % 3600) / 60);
  const seconds = remainingSec % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function parseTab(raw: string | null): TrustNetworkTab {
  if (raw === "contacts" || raw === "approvals" || raw === "groups") {
    return raw;
  }
  return "contacts";
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

function defaultSlotRange(): { start: string; end: string } {
  const now = new Date();
  now.setUTCMinutes(0, 0, 0);
  const start = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

function peerStatusTone(
  status: string,
): "danger" | "info" | "neutral" | "success" | "warning" {
  switch (status) {
    case "active":
      return "success";
    case "pending_local_consent":
      return "warning";
    case "pending_remote_consent":
      return "info";
    case "revoked":
      return "danger";
    default:
      return "neutral";
  }
}

function peerStatusMessage(status: string) {
  switch (status) {
    case "active":
      return m.peerStatusActive;
    case "pending_local_consent":
      return m.peerStatusPendingLocal;
    case "pending_remote_consent":
      return m.peerStatusPendingRemote;
    case "revoked":
      return m.peerStatusRevoked;
    default:
      return m.peerStatusUnknown;
  }
}

function inviteStatusMessage(status: string) {
  switch (status) {
    case "pending":
      return m.inviteStatusPending;
    case "claimed":
      return m.inviteStatusClaimed;
    case "revoked":
      return m.inviteStatusRevoked;
    case "expired":
      return m.inviteStatusExpired;
    default:
      return m.statusUnknown;
  }
}

function protocolShortMessage(protocol: string) {
  switch (protocol) {
    case "schedule_availability":
      return m.protocolScheduleShort;
    case "file_transfer":
      return m.protocolFileShort;
    case "task_sync":
      return m.protocolTaskShort;
    default:
      return m.protocolUnknown;
  }
}

function directionMessage(direction: string) {
  switch (direction) {
    case "outbound":
      return m.directionOutbound;
    case "inbound":
      return m.directionInbound;
    default:
      return m.statusUnknown;
  }
}

function exchangeStatusMessage(status: string) {
  switch (status) {
    case "pending_owner_approval":
      return m.exchangeStatusPendingApproval;
    case "approved_and_sent":
      return m.exchangeStatusApprovedSent;
    case "accepted":
      return m.exchangeStatusAccepted;
    case "rejected":
      return m.exchangeStatusRejected;
    case "expired":
      return m.exchangeStatusExpired;
    default:
      return m.statusUnknown;
  }
}

/**
 * Lazy-loaded C-side E2EE Trusted Person A2A Network settings page mounted at
 * `/t/:tenantId/settings/trust-network`.
 */
export function TrustNetworkPage() {
  const { tenantId = "" } = useParams();
  return <TrustNetworkPageBody key={tenantId} tenantId={tenantId} />;
}

function TrustNetworkPageBody({ tenantId }: { tenantId: string }) {
  const t = useT();
  const syncHintId = useId();
  const [searchParams, setSearchParams] = useSearchParams();
  const { client } = useTeamHubRuntime();
  const activeTab = parseTab(searchParams.get("tab"));

  const statusQuery = useQuery({
    ...trustStatusQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const invitesQuery = useQuery({
    ...trustInvitesQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const peersQuery = useQuery({
    ...trustPeersQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const exchangesQuery = useQuery({
    ...trustExchangesQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const groupsQuery = useQuery({
    ...trustGroupsQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });

  const mutations = useTrustNetworkMutations(client, tenantId);

  const [feedback, setFeedback] = useState<{
    tone: "danger" | "info" | "success";
    text: string;
  } | null>(null);
  const pendingActionsRef = useRef<Set<string>>(new Set());
  const [inviteLabel, setInviteLabel] = useState("");
  const [inviteTtl, setInviteTtl] = useState("15");
  const [latestInvite, setLatestInvite] = useState<TrustInviteRecord | null>(
    null,
  );
  const [redeemInput, setRedeemInput] = useState("");
  const [redeemName, setRedeemName] = useState("");
  const invite = useInlineInvite(client.api);
  const [receipt, setReceipt] = useState<InviteState>();

  // A2A Collaboration composer state
  const defaults = defaultSlotRange();
  const [selectedPeerId, setSelectedPeerId] = useState("");
  const [protocol, setProtocol] = useState<ProtocolChoice>(
    "schedule_availability",
  );
  const [slotStart, setSlotStart] = useState(defaults.start);
  const [slotEnd, setSlotEnd] = useState(defaults.end);
  const [durationMinutes, setDurationMinutes] = useState("30");
  const [timezone, setTimezone] = useState("UTC");
  const [fileName, setFileName] = useState("notes.md");
  const [fileMediaType, setFileMediaType] = useState("text/markdown");
  const [fileContent, setFileContent] = useState("");
  const [taskItemId, setTaskItemId] = useState("collab-1");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskStatus, setTaskStatus] = useState<
    "todo" | "in_progress" | "waiting" | "blocked" | "done" | "cancelled"
  >("in_progress");
  const [taskNote, setTaskNote] = useState("");

  // Isolated Group state
  const [groupTitle, setGroupTitle] = useState("");
  const [groupPurpose, setGroupPurpose] = useState("");
  const [groupTtlHours, setGroupTtlHours] = useState("48");
  const [groupMemberIds, setGroupMemberIds] = useState<string[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState("");
  const [groupMsgBody, setGroupMsgBody] = useState("");
  const [pendingConfirm, setPendingConfirm] =
    useState<TrustDestructiveAction | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const groups = Array.isArray(groupsQuery.data?.items)
    ? groupsQuery.data.items.filter(Boolean)
    : [];
  const rawInvites = Array.isArray(invitesQuery.data?.items)
    ? invitesQuery.data.items.filter(Boolean)
    : [];
  const hasLiveCountdown =
    rawInvites.some(
      (inv) => inv.status === "pending" && Boolean(inv.expires_at),
    ) ||
    groups.some((grp) => grp.status === "active" && Boolean(grp.expires_at));

  useEffect(() => {
    if (!hasLiveCountdown) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [hasLiveCountdown]);
  const effectiveGroupId = selectedGroupId || groups[0]?.id || "";
  const groupMessagesQuery = useQuery({
    ...trustGroupMessagesQueryOptions(client, tenantId, effectiveGroupId),
    enabled: Boolean(tenantId && effectiveGroupId && activeTab === "groups"),
  });

  const tabs: readonly SegmentedTab<TrustNetworkTab>[] = [
    { id: "contacts", label: t(m.tabContacts) },
    { id: "approvals", label: t(m.tabApprovals) },
    { id: "groups", label: t(m.tabGroups) },
  ];

  function handleSelectTab(nextTab: TrustNetworkTab) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("tab", nextTab);
        return next;
      },
      { replace: true },
    );
  }

  if (statusQuery.isLoading) {
    return (
      <main
        aria-busy="true"
        aria-label={t(m.loading)}
        className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-6"
        role="status"
      >
        <Skeleton className="h-10 w-80 rounded-xl" />
        <Skeleton className="h-32 w-full rounded-2xl" />
        <Skeleton className="h-64 w-full rounded-2xl" />
      </main>
    );
  }

  if (statusQuery.isError || !statusQuery.data) {
    return (
      <main className="mx-auto flex w-full max-w-5xl flex-col gap-3 pb-6">
        <FormFeedback tone="danger">
          {errorMessage(statusQuery.error) || t(m.loadError)}
        </FormFeedback>
        <div>
          <Button
            onClick={() => void statusQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(m.retryAction)}
          </Button>
        </div>
      </main>
    );
  }

  const status = statusQuery.data;
  const relayUrl = status.relay_url?.trim() ?? "";
  const hasRelayUrl = Boolean(relayUrl);
  const hasCompanionSync = Boolean(status.companion_configured);
  const canSyncRelay = !status.air_gapped && hasCompanionSync;
  const relaySummaryText = hasRelayUrl
    ? relayUrl
    : canSyncRelay
      ? t(r.relayAwaitingSync)
      : t(m.relayLocalOnly);
  const syncDisabled = !canSyncRelay || mutations.syncRelay.isPending;
  const syncDisabledHint =
    !status.air_gapped && !hasCompanionSync
      ? hasRelayUrl
        ? t(r.syncSignInRequiredHint)
        : t(r.syncNoRelayHint)
      : undefined;
  const relayBadge = status.air_gapped
    ? {
        icon: AirplaneModeIcon,
        label: t(m.airGappedBadge),
        tone: "warning" as const,
      }
    : hasCompanionSync
      ? hasRelayUrl
        ? {
            icon: ShieldCheckIcon,
            label: t(m.onlineBadge),
            tone: "success" as const,
          }
        : {
            icon: ShieldCheckIcon,
            label: t(r.companionConnectedBadge),
            tone: "info" as const,
          }
      : hasRelayUrl
        ? {
            icon: Shield01Icon,
            label: t(r.companionSignInRequiredBadge),
            tone: "neutral" as const,
          }
        : {
            icon: Shield01Icon,
            label: t(r.localOnlyBadge),
            tone: "neutral" as const,
          };
  const invites = Array.isArray(invitesQuery.data?.items)
    ? invitesQuery.data.items.filter(Boolean)
    : [];
  const peers = Array.isArray(peersQuery.data?.items)
    ? peersQuery.data.items.filter(Boolean)
    : [];
  const activePeers = peers.filter((p) => p.status === "active");
  const exchanges = Array.isArray(exchangesQuery.data?.items)
    ? exchangesQuery.data.items.filter((item) => item && !item.origin_room_id)
    : [];
  const pendingApprovals = exchanges.filter(
    (ex) => ex.status === "pending_owner_approval",
  );
  const effectivePeerId = selectedPeerId || activePeers[0]?.id || "";

  async function runLockedAction<T>(
    lockKey: string,
    fn: () => Promise<T>,
  ): Promise<
    { ok: true; value: T } | { ok: false; locked?: true; error?: string }
  > {
    if (pendingActionsRef.current.has(lockKey)) {
      return { ok: false, locked: true };
    }
    pendingActionsRef.current.add(lockKey);
    setFeedback(null);
    try {
      const value = await fn();
      return { ok: true, value };
    } catch (err) {
      const message = errorMessage(err);
      setFeedback({ tone: "danger", text: message });
      return { ok: false, error: message };
    } finally {
      pendingActionsRef.current.delete(lockKey);
    }
  }

  async function handleSync() {
    if (!canSyncRelay) return;
    const res = await runLockedAction("sync", () =>
      mutations.syncRelay.mutateAsync(),
    );
    if (!res.ok) return;
    setFeedback({
      tone: "success",
      text: t(m.syncedNotice, {
        claimed: res.value.claimed_invites,
        received: res.value.received_envelopes,
      }),
    });
  }

  async function handleCreateInvite(e: FormEvent) {
    e.preventDefault();
    const res = await runLockedAction("createInvite", () =>
      mutations.createInvite.mutateAsync({
        label: inviteLabel.trim() || undefined,
        ttl_minutes: Number(inviteTtl) || 15,
      }),
    );
    if (!res.ok) return;
    setLatestInvite(res.value);
    setInviteLabel("");
  }

  async function handleRevokeInvite(inviteId: string) {
    const res = await runLockedAction(`revokeInvite:${inviteId}`, () =>
      mutations.revokeInvite.mutateAsync(inviteId),
    );
    if (res.ok) {
      setPendingConfirm(null);
      setConfirmError(null);
    }
    return res;
  }

  async function handleRedeemInvite(e: FormEvent) {
    e.preventDefault();
    if (!redeemInput.trim()) return;
    let confirmedName = redeemName.trim();
    await invite.submit(
      "redeem",
      async () => {
        const peer = await mutations.redeemInvite.mutateAsync({
          invite_input: redeemInput.trim(),
          display_name: redeemName.trim() || undefined,
        });
        confirmedName = peer.display_name || confirmedName;
        if (peer.status === "active") return "joined";
        if (peer.status === "pending_remote_consent") return "invited";
        throw new Error();
      },
      (state) => {
        setReceipt(state);
        setRedeemInput("");
        setRedeemName(confirmedName);
        setFeedback({ tone: "success", text: t(m.redeemedNotice) });
      },
    );
  }

  async function handleRespondConsent(
    peerId: string,
    decision: "approve" | "reject",
  ) {
    await runLockedAction(`consent:${peerId}`, () =>
      mutations.respondConsent.mutateAsync({
        peerId,
        body: { decision },
      }),
    );
  }

  async function handleRevokePeer(peerId: string) {
    const res = await runLockedAction(`revokePeer:${peerId}`, () =>
      mutations.revokePeer.mutateAsync(peerId),
    );
    if (res.ok) {
      setPendingConfirm(null);
      setConfirmError(null);
    }
    return res;
  }

  async function handleApproveExchange(
    exchangeId: string,
    payloadSha256: string,
  ) {
    const res = await runLockedAction(`exchange:${exchangeId}`, () =>
      mutations.approveExchange.mutateAsync({
        exchangeId,
        body: { expected_payload_sha256: payloadSha256 },
      }),
    );
    if (!res.ok) return;
    setFeedback({
      tone: "success",
      text: t(m.approveSuccessNotice),
    });
  }

  async function handleRejectExchange(exchangeId: string) {
    await runLockedAction(`exchange:${exchangeId}`, () =>
      mutations.rejectExchange.mutateAsync(exchangeId),
    );
  }

  async function handleStageExchange(e: FormEvent) {
    e.preventDefault();
    if (!effectivePeerId) return;
    const res = await runLockedAction("stageExchange", async () => {
      if (protocol === "schedule_availability") {
        await mutations.proposeSchedule.mutateAsync({
          peer_id: effectivePeerId,
          timezone: timezone.trim() || "UTC",
          duration_minutes: Number(durationMinutes) || 30,
          free_slots: [
            {
              start_at: slotStart.trim(),
              end_at: slotEnd.trim(),
              preference: "preferred",
            },
          ],
        });
      } else if (protocol === "file_transfer") {
        await mutations.proposeFile.mutateAsync({
          peer_id: effectivePeerId,
          file_name: fileName.trim(),
          media_type: fileMediaType.trim() || "text/plain",
          content_base64: encodeUtf8Base64(fileContent),
        });
        setFileContent("");
      } else {
        await mutations.proposeTaskSync.mutateAsync({
          peer_id: effectivePeerId,
          collab_item_id: taskItemId.trim(),
          title: taskTitle.trim(),
          status: taskStatus,
          owner_side: "local",
          revision: 1,
          checkpoint_note: taskNote.trim() || undefined,
        });
        setTaskTitle("");
        setTaskNote("");
      }
    });
    if (!res.ok) return;
    setFeedback({ tone: "success", text: t(m.stagedNotice) });
  }

  async function handleCreateGroup(e: FormEvent) {
    e.preventDefault();
    if (!groupTitle.trim()) return;
    const res = await runLockedAction("createGroup", () => {
      const memberIds =
        groupMemberIds.length > 0
          ? groupMemberIds
          : activePeers.map((p) => p.id);
      return mutations.createGroup.mutateAsync({
        title: groupTitle.trim(),
        purpose: groupPurpose.trim() || undefined,
        member_peer_ids: memberIds,
        ttl_hours: Number(groupTtlHours) || 48,
      });
    });
    if (!res.ok) return;
    setSelectedGroupId(res.value.id);
    setGroupTitle("");
    setGroupPurpose("");
  }

  async function handleCloseGroup(groupId: string) {
    const res = await runLockedAction(`closeGroup:${groupId}`, () =>
      mutations.closeGroup.mutateAsync(groupId),
    );
    if (res.ok) {
      setPendingConfirm(null);
      setConfirmError(null);
    }
    return res;
  }

  async function handleCopyInviteCode(code: string) {
    try {
      await writeClipboardText(code);
      if (!mountedRef.current) return;
      setFeedback({
        tone: "info",
        text: t(m.copiedCodeNotice),
      });
    } catch {
      if (!mountedRef.current) return;
      setFeedback({
        tone: "danger",
        text: t(uxr.copyFailed),
      });
    }
  }

  const confirmPending =
    (pendingConfirm?.kind === "revoke-peer" &&
      mutations.revokePeer.isPending) ||
    (pendingConfirm?.kind === "close-group" &&
      mutations.closeGroup.isPending) ||
    (pendingConfirm?.kind === "revoke-invite" &&
      mutations.revokeInvite.isPending);

  async function handleConfirmDestructiveAction() {
    if (!pendingConfirm || confirmPending) return;
    setConfirmError(null);
    const res =
      pendingConfirm.kind === "revoke-peer"
        ? await handleRevokePeer(pendingConfirm.id)
        : pendingConfirm.kind === "close-group"
          ? await handleCloseGroup(pendingConfirm.id)
          : await handleRevokeInvite(pendingConfirm.id);
    if (!res.ok && res.error) {
      setConfirmError(res.error);
    }
  }

  async function handleSendGroupMessage(e: FormEvent) {
    e.preventDefault();
    if (!effectiveGroupId || !groupMsgBody.trim()) return;
    const res = await runLockedAction("sendGroupMessage", () =>
      mutations.postGroupMessage.mutateAsync({
        groupId: effectiveGroupId,
        body: { body: groupMsgBody.trim() },
      }),
    );
    if (!res.ok) return;
    setGroupMsgBody("");
  }

  return (
    <main
      className="mx-auto flex w-full max-w-5xl flex-col gap-5 pb-8"
      data-trust-network-page="true"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-[min(100%,18rem)] flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-foreground">
              {t(m.pageTitle)}
            </h1>
            <StatusPill tone="info">
              <span className="inline-flex items-center gap-1">
                <Icon icon={LockIcon} size={12} />
                {t(m.ownerGateBadge)}
              </span>
            </StatusPill>
            <StatusPill tone={relayBadge.tone}>
              <span className="inline-flex items-center gap-1">
                <Icon icon={relayBadge.icon} size={12} />
                {relayBadge.label}
              </span>
            </StatusPill>
          </div>
          <p className="max-w-3xl text-sm text-muted-foreground">
            {t(m.pageDescription)}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
          <span className="inline-flex" title={syncDisabledHint}>
            <Button
              aria-describedby={syncDisabledHint ? syncHintId : undefined}
              disabled={syncDisabled}
              onClick={() => void handleSync()}
              size="compact"
              title={syncDisabledHint}
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={14} />
              {mutations.syncRelay.isPending
                ? t(m.syncingAction)
                : t(m.syncAction)}
            </Button>
          </span>
          {syncDisabledHint ? (
            <p
              className="max-w-xs text-[11px] leading-snug text-muted-foreground sm:text-right"
              id={syncHintId}
            >
              {syncDisabledHint}
            </p>
          ) : null}
        </div>
      </header>

      {status.air_gapped ? (
        <div
          className="[--app-card-info-text:var(--composer-send-queue-foreground)]"
          data-trust-airgap-banner="true"
        >
          <FormFeedback tone="info">{t(m.airGapBanner)}</FormFeedback>
        </div>
      ) : null}

      {feedback ? (
        <div
          className={cn(
            feedback.tone === "info" &&
              "[--app-card-info-text:var(--composer-send-queue-foreground)]",
          )}
        >
          <FormFeedback tone={feedback.tone}>{feedback.text}</FormFeedback>
        </div>
      ) : null}

      <section className="grid gap-3 rounded-2xl border border-border bg-card p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs text-muted-foreground">{t(m.hostIdLabel)}</p>
          <p
            className="min-w-0 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
            title={status.identity?.host_id || undefined}
          >
            {status.identity?.host_id || "—"}
          </p>
          <p className="min-w-0 text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            {t(m.fingerprintLabel)}:{" "}
            {status.identity?.safety_fingerprint || "—"}
          </p>
        </div>
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs text-muted-foreground">{t(m.relayLabel)}</p>
          <p
            className={cn(
              "min-w-0 text-xs text-foreground [overflow-wrap:anywhere]",
              hasRelayUrl && "font-mono",
            )}
            data-trust-relay-summary="true"
            title={relaySummaryText}
          >
            {relaySummaryText}
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:col-span-2">
          <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">
              {t(m.statActivePeers)}
            </p>
            <p className="text-base font-semibold tabular-nums text-foreground">
              {status.active_peer_count}
            </p>
          </div>
          <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">
              {t(m.statPendingApprovals)}
            </p>
            <p className="text-base font-semibold tabular-nums text-foreground">
              {status.pending_approval_count}
            </p>
          </div>
          <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">
              {t(m.statPendingConsent)}
            </p>
            <p className="text-base font-semibold tabular-nums text-foreground">
              {status.pending_consent_count}
            </p>
          </div>
          <div className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">
              {t(m.statIsolatedGroups)}
            </p>
            <p className="text-base font-semibold tabular-nums text-foreground">
              {status.active_group_count}
            </p>
          </div>
        </div>
      </section>

      <SegmentedTabs
        items={tabs}
        label={t(m.tabsAria)}
        onChange={handleSelectTab}
        value={activeTab}
      />

      {activeTab === "contacts" ? (
        <div className="grid gap-5 lg:grid-cols-2">
          <section className="space-y-4 rounded-2xl border border-border bg-card p-4">
            <div className="space-y-1">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Icon icon={UserAdd01Icon} size={15} />
                {t(m.createInviteHeading)}
              </h2>
              <p className="text-xs text-muted-foreground">
                {t(m.createInviteHint)}
              </p>
            </div>
            <form
              className="space-y-3"
              onSubmit={(e) => void handleCreateInvite(e)}
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <label className="space-y-1 sm:col-span-2">
                  <span className="text-xs font-medium text-foreground">
                    {t(m.inviteLabelInput)}
                  </span>
                  <input
                    className={fieldControlClassName}
                    onChange={(e) => setInviteLabel(e.target.value)}
                    placeholder={t(m.inviteLabelPlaceholder)}
                    value={inviteLabel}
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    {t(m.inviteTtlInput)}
                  </span>
                  <input
                    className={fieldControlClassName}
                    max={1440}
                    min={1}
                    onChange={(e) => setInviteTtl(e.target.value)}
                    type="number"
                    value={inviteTtl}
                  />
                </label>
              </div>
              <Button
                disabled={mutations.createInvite.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {t(m.createInviteAction)}
              </Button>
            </form>

            {latestInvite?.qr_uri ? (
              <div
                className="flex flex-col items-center gap-3 rounded-xl border border-border bg-muted/30 p-4"
                data-trust-invite-qr="true"
              >
                <QrCodeGraphic
                  label={t(m.qrLabel)}
                  sizePx={164}
                  value={latestInvite.qr_uri}
                />
                {latestInvite.invite_code ? (
                  <div className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2">
                    <code
                      className="min-w-0 flex-1 truncate text-xs text-foreground"
                      title={latestInvite.invite_code}
                    >
                      {latestInvite.invite_code}
                    </code>
                    <Button
                      className="shrink-0"
                      onClick={() => {
                        if (latestInvite.invite_code) {
                          void handleCopyInviteCode(latestInvite.invite_code);
                        }
                      }}
                      size="compact"
                      tone="secondary"
                    >
                      <Icon icon={Copy01Icon} size={13} />
                      {t(m.copyCodeAction)}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t(m.activeInvitesHeading)}
              </h3>
              {invites.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t(m.emptyInvites)}
                </p>
              ) : (
                <ul className="space-y-2">
                  {invites.map((inv) => {
                    const countdown =
                      inv.status === "pending"
                        ? formatRemainingCountdown(inv.expires_at, nowMs)
                        : null;
                    return (
                      <li
                        className="flex items-center justify-between gap-2 rounded-xl border border-border/70 px-3 py-2 text-xs"
                        key={inv.id}
                      >
                        <div className="min-w-0">
                          <p
                            className="truncate font-medium text-foreground"
                            title={inv.label || inv.id}
                          >
                            {inv.label || inv.id}
                          </p>
                          <p className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span>{t(inviteStatusMessage(inv.status))}</span>
                            {countdown ? (
                              <span
                                className="font-mono tabular-nums"
                                data-testid={`trust-invite-countdown-${inv.id}`}
                              >
                                · {t(uxr.trustExpiresIn, { time: countdown })}
                              </span>
                            ) : null}
                          </p>
                        </div>
                        {inv.status === "pending" ? (
                          <Button
                            data-voice-risk="never"
                            disabled={mutations.revokeInvite.isPending}
                            onClick={() => {
                              setConfirmError(null);
                              setPendingConfirm({
                                kind: "revoke-invite",
                                id: inv.id,
                                label: inv.label || inv.id,
                              });
                            }}
                            size="compact"
                            tone="danger"
                          >
                            {t(m.revokeInviteAction)}
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>

          <div className="min-w-0 space-y-5">
            <section className="space-y-3 rounded-2xl border border-border bg-card p-4">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Icon icon={LockKeyIcon} size={15} />
                {t(m.redeemInviteHeading)}
              </h2>
              <form
                className="space-y-3"
                onSubmit={(e) => void handleRedeemInvite(e)}
              >
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    {t(m.redeemInputLabel)}
                  </span>
                  <input
                    className={fieldControlClassName}
                    disabled={Boolean(invite.busy)}
                    onChange={(e) => {
                      if (receipt) setRedeemName("");
                      setReceipt(undefined);
                      invite.reset();
                      setRedeemInput(e.target.value);
                    }}
                    placeholder={t(m.redeemInputPlaceholder)}
                    required
                    value={redeemInput}
                  />
                </label>
                <div className="flex min-w-0 items-end gap-2">
                  <label className="min-w-0 flex-1 space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      {t(m.redeemDisplayNameLabel)}
                    </span>
                    <input
                      className={fieldControlClassName}
                      disabled={Boolean(invite.busy || receipt)}
                      onChange={(e) => setRedeemName(e.target.value)}
                      placeholder={t(m.redeemDisplayNamePlaceholder)}
                      value={redeemName}
                    />
                  </label>
                  {receipt || invite.busy ? (
                    <div className="flex min-h-9 items-center">
                      <InviteStatus
                        status={receipt}
                        busy={Boolean(invite.busy)}
                      />
                    </div>
                  ) : (
                    <Button
                      aria-label={t(m.redeemAction)}
                      title={t(m.redeemAction)}
                      data-voice-risk="never"
                      disabled={!redeemInput.trim()}
                      size="compact"
                      tone="secondary"
                      type="submit"
                    >
                      <InviteStatus />
                    </Button>
                  )}
                </div>
                {invite.error ? (
                  <p role="alert" className="text-xs text-app-danger">
                    {invite.error}
                  </p>
                ) : null}
              </form>
            </section>

            <section className="min-w-0 space-y-3 rounded-2xl border border-border bg-card p-4">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Icon icon={Shield01Icon} size={15} />
                {t(m.peersHeading)}
              </h2>
              {peers.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t(m.emptyPeers)}
                </p>
              ) : (
                <ul className="min-w-0 space-y-2.5">
                  {peers.map((peer) => (
                    <li
                      className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/20 p-3"
                      key={peer.id}
                    >
                      <div className="min-w-0 max-w-full space-y-0.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                            {peer.display_name}
                          </span>
                          <StatusPill tone={peerStatusTone(peer.status)}>
                            {t(peerStatusMessage(peer.status))}
                          </StatusPill>
                        </div>
                        <p className="min-w-0 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                          {peer.peer_host_id} · {peer.safety_fingerprint}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {peer.status === "active" ||
                        peer.status === "pending_remote_consent" ? (
                          <InviteStatus
                            status={
                              peer.status === "active" ? "joined" : "invited"
                            }
                          />
                        ) : null}
                        {peer.status === "pending_local_consent" ? (
                          <>
                            <Button
                              data-voice-risk="confirm"
                              disabled={mutations.respondConsent.isPending}
                              onClick={() =>
                                void handleRespondConsent(peer.id, "approve")
                              }
                              size="compact"
                              tone="primary"
                            >
                              <Icon icon={CheckmarkCircle02Icon} size={13} />
                              {t(m.approveConsentAction)}
                            </Button>
                            <Button
                              data-voice-risk="confirm"
                              disabled={mutations.respondConsent.isPending}
                              onClick={() =>
                                void handleRespondConsent(peer.id, "reject")
                              }
                              size="compact"
                              tone="secondary"
                            >
                              {t(m.rejectConsentAction)}
                            </Button>
                          </>
                        ) : null}
                        {peer.status !== "revoked" ? (
                          <Button
                            data-voice-risk="never"
                            disabled={mutations.revokePeer.isPending}
                            onClick={() => {
                              setConfirmError(null);
                              setPendingConfirm({
                                kind: "revoke-peer",
                                id: peer.id,
                                name: peer.display_name,
                              });
                            }}
                            size="compact"
                            tone="danger"
                          >
                            {t(m.revokePeerAction)}
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      ) : null}

      {activeTab === "approvals" ? (
        <div className="space-y-5">
          <section
            className="space-y-3 rounded-2xl border border-border bg-card p-4"
            data-trust-approval-gate="true"
          >
            <div className="space-y-1">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Icon icon={ShieldAlertIcon} size={15} />
                {t(m.pendingGateHeading)}
              </h2>
              <p className="text-xs text-muted-foreground">
                {t(m.pendingGateHint)}
              </p>
            </div>
            {pendingApprovals.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(m.emptyPendingGate)}
              </p>
            ) : (
              <ul className="space-y-3">
                {pendingApprovals.map((ex) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 p-3"
                    key={ex.id}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusPill tone="warning">
                          {t(protocolShortMessage(ex.protocol))}
                        </StatusPill>
                        <span className="text-sm font-medium text-foreground">
                          {ex.disclosure_summary}
                        </span>
                      </div>
                      <p
                        className="truncate font-mono text-[11px] text-muted-foreground"
                        title={`${t(m.payloadHashLabel)}: ${ex.payload_sha256}`}
                      >
                        {t(m.payloadHashLabel)}: {ex.payload_sha256}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        data-voice-risk="never"
                        disabled={mutations.approveExchange.isPending}
                        onClick={() =>
                          void handleApproveExchange(ex.id, ex.payload_sha256)
                        }
                        size="compact"
                        tone="primary"
                      >
                        <Icon icon={CheckmarkCircle02Icon} size={13} />
                        {t(m.approveAndSendAction)}
                      </Button>
                      <Button
                        data-voice-risk="confirm"
                        disabled={mutations.rejectExchange.isPending}
                        onClick={() => void handleRejectExchange(ex.id)}
                        size="compact"
                        tone="danger"
                      >
                        {t(m.rejectExchangeAction)}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-4 rounded-2xl border border-border bg-card p-4">
            <h2 className="text-sm font-semibold text-foreground">
              {t(m.composerHeading)}
            </h2>
            {activePeers.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(m.composerNoActivePeers)}
              </p>
            ) : (
              <form
                className="space-y-3"
                onSubmit={(e) => void handleStageExchange(e)}
              >
                <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                  <div className="min-w-0 space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      {t(m.selectPeerLabel)}
                    </span>
                    <Select
                      aria-label={t(m.selectPeerLabel)}
                      className="w-full max-w-full"
                      onValueChange={setSelectedPeerId}
                      value={effectivePeerId}
                    >
                      {activePeers.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.display_name} ({p.peer_host_id})
                        </SelectItem>
                      ))}
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-1">
                    <span className="text-xs font-medium text-foreground">
                      {t(m.protocolLabel)}
                    </span>
                    <Select
                      aria-label={t(m.protocolLabel)}
                      className="w-full max-w-full"
                      onValueChange={(val) =>
                        setProtocol(val as ProtocolChoice)
                      }
                      value={protocol}
                    >
                      <SelectItem value="schedule_availability">
                        {t(m.protocolSchedule)}
                      </SelectItem>
                      <SelectItem
                        data-voice-risk="confirm"
                        value="file_transfer"
                      >
                        {t(m.protocolFile)}
                      </SelectItem>
                      <SelectItem value="task_sync">
                        {t(m.protocolTask)}
                      </SelectItem>
                    </Select>
                  </div>
                </div>

                {protocol === "schedule_availability" ? (
                  <div className="space-y-3">
                    <StatusPill tone="success">
                      {t(m.schedulePrivacyBadge)}
                    </StatusPill>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="text-xs font-medium text-foreground">
                          {t(m.slotStartLabel)}
                        </span>
                        <input
                          className={fieldControlClassName}
                          onChange={(e) => setSlotStart(e.target.value)}
                          required
                          value={slotStart}
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-xs font-medium text-foreground">
                          {t(m.slotEndLabel)}
                        </span>
                        <input
                          className={fieldControlClassName}
                          onChange={(e) => setSlotEnd(e.target.value)}
                          required
                          value={slotEnd}
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-xs font-medium text-foreground">
                          {t(m.durationMinutesLabel)}
                        </span>
                        <input
                          className={fieldControlClassName}
                          min={5}
                          onChange={(e) => setDurationMinutes(e.target.value)}
                          type="number"
                          value={durationMinutes}
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-xs font-medium text-foreground">
                          {t(m.timezoneLabel)}
                        </span>
                        <input
                          className={fieldControlClassName}
                          onChange={(e) => setTimezone(e.target.value)}
                          value={timezone}
                        />
                      </label>
                    </div>
                  </div>
                ) : null}

                {protocol === "file_transfer" ? (
                  <div className="space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="space-y-1">
                        <span className="text-xs font-medium text-foreground">
                          {t(m.fileNameLabel)}
                        </span>
                        <input
                          className={fieldControlClassName}
                          onChange={(e) => setFileName(e.target.value)}
                          placeholder={t(m.fileNamePlaceholder)}
                          required
                          value={fileName}
                        />
                      </label>
                      <label className="space-y-1">
                        <span className="text-xs font-medium text-foreground">
                          {t(m.fileMediaTypeLabel)}
                        </span>
                        <input
                          className={fieldControlClassName}
                          onChange={(e) => setFileMediaType(e.target.value)}
                          value={fileMediaType}
                        />
                      </label>
                    </div>
                    <label className="block space-y-1">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.fileContentLabel)}
                      </span>
                      <textarea
                        className={fieldControlClassName}
                        onChange={(e) => setFileContent(e.target.value)}
                        placeholder={t(m.fileContentPlaceholder)}
                        required
                        rows={3}
                        value={fileContent}
                      />
                    </label>
                  </div>
                ) : null}

                {protocol === "task_sync" ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.taskItemIdLabel)}
                      </span>
                      <input
                        className={fieldControlClassName}
                        onChange={(e) => setTaskItemId(e.target.value)}
                        required
                        value={taskItemId}
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.taskTitleLabel)}
                      </span>
                      <input
                        className={fieldControlClassName}
                        onChange={(e) => setTaskTitle(e.target.value)}
                        placeholder={t(m.taskTitlePlaceholder)}
                        required
                        value={taskTitle}
                      />
                    </label>
                    <div className="space-y-1">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.taskStatusLabel)}
                      </span>
                      <Select
                        aria-label={t(m.taskStatusLabel)}
                        onValueChange={(val) =>
                          setTaskStatus(
                            val as
                              | "todo"
                              | "in_progress"
                              | "waiting"
                              | "blocked"
                              | "done"
                              | "cancelled",
                          )
                        }
                        value={taskStatus}
                      >
                        <SelectItem value="todo">
                          {t(m.taskStatusTodo)}
                        </SelectItem>
                        <SelectItem value="in_progress">
                          {t(m.taskStatusInProgress)}
                        </SelectItem>
                        <SelectItem value="waiting">
                          {t(m.taskStatusWaiting)}
                        </SelectItem>
                        <SelectItem data-voice-risk="confirm" value="blocked">
                          {t(m.taskStatusBlocked)}
                        </SelectItem>
                        <SelectItem value="done">
                          {t(m.taskStatusDone)}
                        </SelectItem>
                        <SelectItem value="cancelled">
                          {t(m.taskStatusCancelled)}
                        </SelectItem>
                      </Select>
                    </div>
                    <label className="space-y-1">
                      <span className="text-xs font-medium text-foreground">
                        {t(m.taskNoteLabel)}
                      </span>
                      <input
                        className={fieldControlClassName}
                        onChange={(e) => setTaskNote(e.target.value)}
                        value={taskNote}
                      />
                    </label>
                  </div>
                ) : null}

                <Button
                  disabled={
                    mutations.proposeSchedule.isPending ||
                    mutations.proposeFile.isPending ||
                    mutations.proposeTaskSync.isPending
                  }
                  size="compact"
                  tone="primary"
                  type="submit"
                >
                  {t(m.stageExchangeAction)}
                </Button>
              </form>
            )}
          </section>

          <section className="space-y-2 rounded-2xl border border-border bg-card p-4">
            <h2 className="text-sm font-semibold text-foreground">
              {t(m.historyHeading)}
            </h2>
            {exchanges.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(m.emptyHistory)}
              </p>
            ) : (
              <ul className="space-y-2">
                {exchanges.map((ex) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 px-3 py-2 text-xs"
                    key={ex.id}
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-foreground">
                        {ex.disclosure_summary}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {t(directionMessage(ex.direction))} ·{" "}
                        {t(protocolShortMessage(ex.protocol))} ·{" "}
                        <span className="font-mono">
                          {typeof ex.payload_sha256 === "string" &&
                          ex.payload_sha256
                            ? `${ex.payload_sha256.slice(0, 16)}…`
                            : "—"}
                        </span>
                      </p>
                    </div>
                    <StatusPill
                      tone={
                        ex.status === "approved_and_sent" ||
                        ex.status === "accepted"
                          ? "success"
                          : ex.status === "pending_owner_approval"
                            ? "warning"
                            : "neutral"
                      }
                    >
                      {t(exchangeStatusMessage(ex.status))}
                    </StatusPill>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      ) : null}

      {activeTab === "groups" ? (
        <div className="grid gap-5 lg:grid-cols-2">
          <section className="min-w-0 space-y-4 rounded-2xl border border-border bg-card p-4">
            <div className="space-y-1">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Icon icon={UserGroupIcon} size={15} />
                {t(m.createGroupHeading)}
              </h2>
              <p className="text-xs text-muted-foreground">{t(m.groupsHint)}</p>
              <div className="flex flex-wrap gap-1.5 pt-1">
                <StatusPill tone="info">{t(m.lockMemoryOff)}</StatusPill>
                <StatusPill tone="info">{t(m.lockVaultOff)}</StatusPill>
                <StatusPill tone="info">{t(m.lockConnectorsOff)}</StatusPill>
              </div>
            </div>
            <form
              className="space-y-3"
              onSubmit={(e) => void handleCreateGroup(e)}
            >
              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.groupTitleLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setGroupTitle(e.target.value)}
                  placeholder={t(m.groupTitlePlaceholder)}
                  required
                  value={groupTitle}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.groupPurposeLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  onChange={(e) => setGroupPurpose(e.target.value)}
                  placeholder={t(m.groupPurposePlaceholder)}
                  value={groupPurpose}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">
                  {t(m.groupTtlLabel)}
                </span>
                <input
                  className={fieldControlClassName}
                  max={720}
                  min={1}
                  onChange={(e) => setGroupTtlHours(e.target.value)}
                  type="number"
                  value={groupTtlHours}
                />
              </label>
              {activePeers.length > 0 ? (
                <div className="space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    {t(m.groupMembersLabel)}
                  </span>
                  <div className="flex min-w-0 flex-wrap gap-2">
                    {activePeers.map((peer) => {
                      const checked = groupMemberIds.includes(peer.id);
                      return (
                        <label
                          className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-xs"
                          key={peer.id}
                        >
                          <input
                            checked={checked}
                            className="shrink-0"
                            onChange={(e) =>
                              setGroupMemberIds((prev) =>
                                e.target.checked
                                  ? [...prev, peer.id]
                                  : prev.filter((id) => id !== peer.id),
                              )
                            }
                            type="checkbox"
                          />
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            {peer.display_name}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              <Button
                disabled={mutations.createGroup.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {t(m.createGroupAction)}
              </Button>
            </form>
          </section>

          <section className="space-y-4 rounded-2xl border border-border bg-card p-4">
            <h2 className="text-sm font-semibold text-foreground">
              {t(m.groupsHeading)}
            </h2>
            {groups.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(m.emptyGroups)}
              </p>
            ) : (
              <ul className="space-y-2">
                {groups.map((grp) => {
                  const isSelected = grp.id === effectiveGroupId;
                  const groupCountdown =
                    grp.status === "active"
                      ? formatRemainingCountdown(grp.expires_at, nowMs)
                      : null;
                  return (
                    <li
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 transition-colors",
                        isSelected
                          ? "border-primary bg-primary/10 ring-1 ring-primary/30"
                          : "border-border/80 bg-muted/20 hover:bg-muted/35",
                      )}
                      data-selected={isSelected ? "true" : "false"}
                      data-trust-group-card={grp.id}
                      key={grp.id}
                    >
                      <button
                        aria-current={isSelected ? "true" : undefined}
                        className="min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => setSelectedGroupId(grp.id)}
                        type="button"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-foreground">
                            {grp.title}
                          </span>
                          {isSelected ? (
                            <StatusPill tone="info">
                              {t(uxr.trustSelectedGroupBadge)}
                            </StatusPill>
                          ) : null}
                          <StatusPill
                            tone={
                              grp.status === "active" ? "success" : "neutral"
                            }
                          >
                            {grp.status === "active"
                              ? t(m.groupStatusActive)
                              : grp.status === "closed"
                                ? t(m.groupStatusClosed)
                                : t(m.statusUnknown)}
                          </StatusPill>
                          {groupCountdown ? (
                            <span
                              className="font-mono text-[11px] tabular-nums text-muted-foreground"
                              data-testid={`trust-group-countdown-${grp.id}`}
                            >
                              {t(uxr.trustExpiresIn, { time: groupCountdown })}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {grp.purpose}
                        </p>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {!grp.allow_personal_memory ? (
                            <StatusPill tone="neutral">
                              {t(m.lockMemoryOff)}
                            </StatusPill>
                          ) : null}
                          {!grp.allow_local_vault ? (
                            <StatusPill tone="neutral">
                              {t(m.lockVaultOff)}
                            </StatusPill>
                          ) : null}
                          {!grp.allow_personal_connectors ? (
                            <StatusPill tone="neutral">
                              {t(m.lockConnectorsOff)}
                            </StatusPill>
                          ) : null}
                        </div>
                      </button>
                      {grp.status === "active" ? (
                        <Button
                          data-voice-risk="never"
                          disabled={mutations.closeGroup.isPending}
                          onClick={() => {
                            setConfirmError(null);
                            setPendingConfirm({
                              kind: "close-group",
                              id: grp.id,
                              title: grp.title,
                            });
                          }}
                          size="compact"
                          tone="danger"
                        >
                          <Icon icon={Delete02Icon} size={13} />
                          {t(m.closeGroupAction)}
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}

            {effectiveGroupId ? (
              <div className="space-y-2 border-t border-border pt-3">
                <h3 className="text-xs font-semibold text-foreground">
                  {t(m.groupMessagesHeading)}
                </h3>
                {(groupMessagesQuery.data?.items ?? []).length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t(m.emptyGroupMessages)}
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {(groupMessagesQuery.data?.items ?? []).map((msg) => (
                      <li
                        className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs"
                        key={msg.id}
                      >
                        <span className="font-semibold text-foreground">
                          {msg.sender_label}:{" "}
                        </span>
                        <span className="text-foreground">{msg.body}</span>
                      </li>
                    ))}
                  </ul>
                )}
                <form
                  className="flex min-w-0 gap-2"
                  onSubmit={(e) => void handleSendGroupMessage(e)}
                >
                  <input
                    className={`${fieldControlClassName} min-w-0 flex-1`}
                    onChange={(e) => setGroupMsgBody(e.target.value)}
                    placeholder={t(m.groupMessagePlaceholder)}
                    value={groupMsgBody}
                  />
                  <Button
                    className="shrink-0"
                    disabled={mutations.postGroupMessage.isPending}
                    size="compact"
                    tone="primary"
                    type="submit"
                  >
                    {t(m.sendGroupMessageAction)}
                  </Button>
                </form>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
      {pendingConfirm ? (
        <ConfirmDialog
          confirmLabel={
            pendingConfirm.kind === "revoke-peer"
              ? t(uxr.trustRevokePeerConfirm)
              : pendingConfirm.kind === "close-group"
                ? t(uxr.trustCloseGroupConfirm)
                : t(uxr.trustRevokeInviteConfirm)
          }
          confirmTone="danger"
          description={
            pendingConfirm.kind === "revoke-peer"
              ? t(uxr.trustRevokePeerDescription, { name: pendingConfirm.name })
              : pendingConfirm.kind === "close-group"
                ? t(uxr.trustCloseGroupDescription)
                : t(uxr.trustRevokeInviteDescription)
          }
          error={confirmError}
          onCancel={() => {
            setConfirmError(null);
            setPendingConfirm(null);
          }}
          onConfirm={() => void handleConfirmDestructiveAction()}
          pending={confirmPending}
          title={
            pendingConfirm.kind === "revoke-peer"
              ? t(uxr.trustRevokePeerTitle, { name: pendingConfirm.name })
              : pendingConfirm.kind === "close-group"
                ? t(uxr.trustCloseGroupTitle, { title: pendingConfirm.title })
                : t(uxr.trustRevokeInviteTitle, {
                    label: pendingConfirm.label,
                  })
          }
          voiceRisk="never"
        />
      ) : null}
    </main>
  );
}
