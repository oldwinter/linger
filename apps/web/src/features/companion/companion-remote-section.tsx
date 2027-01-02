import {
  Delete02Icon,
  QrCodeIcon,
  RefreshIcon,
  Shield01Icon,
  SmartPhone01Icon,
  Wifi01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { StatusDot } from "@/features/local-computer/computer-row";
import { virtualLanDirectLingerxMessages as vl } from "@/features/remote-relay/virtual-lan-direct-lingerx.messages";
import {
  pairedPhoneLabel,
  PairedPhoneName,
  pairedPhoneRows,
} from "@/features/settings/paired-phone-label";
import { pairedPhoneMessages as labels } from "@/features/settings/paired-phone-label.messages";
import { PhonePairingDialog } from "@/features/settings/phone-pairing-dialog";
import {
  approvePairedPhone,
  pairedPhonesQueryKey,
  pairedPhonesQueryOptions,
  removePairedPhone,
} from "@/features/settings/phone-queries";
import { VirtualLanManualHostsField } from "@/features/settings/virtual-lan-manual-hosts-field";
import {
  activityPath,
  isLocalClient,
} from "@/features/teamhub/network-observation";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isPlainRecord, safeString } from "@/lib/payload-records";

import { companionMessages as m } from "./companion.messages";
import { formatCompanionError } from "./companion-error";
import { IntranetTunnelCard } from "./intranet-tunnel-card-lingerx";
import {
  formatCompanionBytes,
  invalidateCompanionQueries,
  refreshCompanionRelayStatus,
  shortKeyDigest,
  updateCompanionConfig,
  type CompanionStatus,
} from "./companion-queries";
import {
  CompanionCard,
  CompanionRow,
  CompanionSection,
  CompanionSwitchRow,
} from "./companion-ui";
import {
  deviceAuditQueryKey,
  evaluateLocalInactivity,
  getDeviceAuditDesktopBridge,
  type DeviceAuditResult,
  type DeviceInactivityStatus,
} from "./device-audit-lingerx/device-audit-bridge";
import { DeviceInactivityBadge } from "./device-audit-lingerx/device-inactivity-badge-lingerx";

const phonesListPollMs = 3_000;

// Keep the multi-relay chain panel code-split off the initial Companion chunk.
const LazyRelayChainCard = lazy(async () => ({
  default: (await import("./relay-chain-lingerx/relay-chain-card-lingerx"))
    .RelayChainCard,
}));

// Keep the zero-privacy paired-device behavioral audit card code-split too.
const LazyDeviceAuditCard = lazy(async () => ({
  default: (await import("./device-audit-lingerx/device-audit-card-lingerx"))
    .DeviceAuditCard,
}));

function RoutingTierCard({
  address,
  badge,
  badgeTone,
  dotTone,
  hint,
  title,
}: {
  address: string;
  badge: string;
  badgeTone: "neutral" | "success" | "warning";
  dotTone: "neutral" | "success";
  hint: string;
  title: string;
}) {
  return (
    <li className="min-w-0 rounded-xl border border-border bg-muted/40 p-3">
      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5",
            "text-xs font-medium text-foreground",
          )}
        >
          <StatusDot tone={dotTone} />
          <span className="truncate">{title}</span>
        </span>
        <span className="shrink-0">
          <StatusPill tone={badgeTone}>{badge}</StatusPill>
        </span>
      </div>
      <p className="mt-1 text-[11px] text-muted-foreground">{hint}</p>
      <p className="mt-1.5 truncate font-mono text-[11px] text-foreground">
        {address}
      </p>
    </li>
  );
}

export function CompanionRemoteSection({
  expert,
  status,
  tenantId,
}: {
  expert: boolean;
  status: CompanionStatus;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const [pairingOpen, setPairingOpen] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);
  const toggleRelayInFlightRef = useRef(false);
  const refreshRelayInFlightRef = useRef(false);
  const approvingPhoneIdsRef = useRef<Set<string>>(new Set());
  const revokingPhoneIdsRef = useRef<Set<string>>(new Set());

  const phonesQuery = useQuery({
    ...pairedPhonesQueryOptions(client),
    refetchInterval: (query) => (query.state.data ? phonesListPollMs : false),
  });
  const localClient = isLocalClient(client.api);
  const deviceAuditBridge = localClient
    ? getDeviceAuditDesktopBridge()
    : undefined;
  const deviceAuditQuery = useQuery({
    enabled: Boolean(deviceAuditBridge),
    gcTime: 0,
    queryFn: async (): Promise<DeviceAuditResult> =>
      deviceAuditBridge
        ? deviceAuditBridge.get()
        : { ok: false, reason: "hostOnly" },
    queryKey: deviceAuditQueryKey(tenantId),
    retry: false,
  });
  const relayTrafficQuery = useQuery({
    enabled: localClient,
    queryFn: ({ signal }) =>
      teamHubData(client.api.GET(activityPath, { signal })),
    queryKey: ["teamhub", tenantId, "companion", "relay-traffic"] as const,
    retry: false,
    staleTime: 5_000,
  });

  const relayTraffic = useMemo(() => {
    const events = Array.isArray(relayTrafficQuery.data?.events)
      ? relayTrafficQuery.data.events
      : [];
    let sent = 0;
    let received = 0;
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (event.source === "relay") {
        sent += event.sent;
        received += event.received;
      }
    }
    return { received, sent };
  }, [relayTrafficQuery.data?.events]);

  const toggleRelayMutation = useMutation({
    mutationFn: (nextEnabled: boolean) =>
      updateCompanionConfig(client, tenantId, { relay_enabled: nextEnabled }),
    onSuccess: () => void invalidateCompanionQueries(queryClient, tenantId),
    onSettled: () => {
      toggleRelayInFlightRef.current = false;
    },
  });

  const refreshRelayMutation = useMutation({
    mutationFn: () => refreshCompanionRelayStatus(client, tenantId),
    onSuccess: () => {
      setRelayNotice(t(m.remoteRelayRefreshed));
      void invalidateCompanionQueries(queryClient, tenantId);
    },
    onSettled: () => {
      refreshRelayInFlightRef.current = false;
    },
  });

  const approvePhoneMutation = useMutation({
    mutationFn: (phoneId: string) => approvePairedPhone(client, phoneId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() });
      void queryClient.invalidateQueries({
        queryKey: deviceAuditQueryKey(tenantId),
      });
    },
    onSettled: (_data, _error, phoneId) => {
      approvingPhoneIdsRef.current.delete(phoneId);
    },
  });

  const revokePhoneMutation = useMutation({
    mutationFn: (phoneId: string) => removePairedPhone(client, phoneId),
    onSuccess: () => {
      setConfirmRevokeId(null);
      setDeviceNotice(t(m.remoteDeviceRevoked));
      void queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() });
      void queryClient.invalidateQueries({
        queryKey: deviceAuditQueryKey(tenantId),
      });
    },
    onSettled: (_data, _error, phoneId) => {
      revokingPhoneIdsRef.current.delete(phoneId);
    },
  });

  const relay = status.relay
    ? { ...status.relay, relay_url: safeString(status.relay.relay_url) }
    : null;
  const lanAddresses = Array.isArray(relay?.lan_addresses)
    ? relay.lan_addresses.filter(
        (addr): addr is string => typeof addr === "string",
      )
    : [];
  const tailscaleAddresses = Array.isArray(relay?.tailscale_addresses)
    ? relay.tailscale_addresses.filter(
        (addr): addr is string => typeof addr === "string",
      )
    : [];
  const hasVirtualLanField =
    relay?.manual_virtual_net_hosts !== undefined ||
    relay?.vpn_addresses !== undefined;
  const vpnAddresses = Array.isArray(relay?.vpn_addresses)
    ? relay.vpn_addresses.filter(
        (addr): addr is string => typeof addr === "string",
      )
    : [];
  const manualVirtualNetHosts = Array.isArray(relay?.manual_virtual_net_hosts)
    ? relay.manual_virtual_net_hosts.filter(
        (host): host is string => typeof host === "string",
      )
    : [];
  const spkiPins = Array.isArray(relay?.spki_pins)
    ? relay.spki_pins.filter((pin): pin is string => typeof pin === "string")
    : [];
  const phones = useMemo(
    () =>
      Array.isArray(phonesQuery.data?.items)
        ? phonesQuery.data.items.filter(
            (phone): phone is NonNullable<typeof phone> =>
              isPlainRecord(phone) && Boolean(phone.id),
          )
        : [],
    [phonesQuery.data?.items],
  );

  const auditDevicesById = useMemo(() => {
    const map = new Map<string, DeviceInactivityStatus>();
    if (deviceAuditQuery.data?.ok) {
      for (const dev of deviceAuditQuery.data.snapshot.devices) {
        map.set(dev.deviceId, dev);
      }
    }
    return map;
  }, [deviceAuditQuery.data]);

  const pairedDevicesLite = useMemo(
    () =>
      phones.map((phone) => ({
        connected: Boolean(phone.connected),
        id: phone.id,
        name: safeString(phone.name),
        pending: phone.status === "pending",
      })),
    [phones],
  );

  const relaySwitchDisabled =
    status.air_gapped ||
    status.mode === "local_only" ||
    toggleRelayMutation.isPending;

  const relayEnabledEffective = Boolean(relay?.enabled) && !status.air_gapped;

  return (
    <CompanionSection
      actions={
        <Button
          disabled={!phonesQuery.data}
          onClick={() => setPairingOpen(true)}
          size="compact"
          tone="secondary"
        >
          <Icon icon={QrCodeIcon} size={14} />
          <span>{t(m.remotePairQrAction)}</span>
        </Button>
      }
      description={t(vl.remoteSectionDescription)}
      title={t(m.remoteSectionTitle)}
    >
      <IntranetTunnelCard
        key={tenantId}
        tenantId={tenantId}
        localClient={localClient}
        enabled={status.intranet_tunnel_enabled === true}
        airGapped={status.air_gapped}
      />
      <Suspense fallback={null}>
        <LazyRelayChainCard
          airGapped={status.air_gapped}
          localClient={localClient}
          pairedDevices={pairedDevicesLite}
          tenantId={tenantId}
        />
      </Suspense>
      <CompanionCard>
        <div className="space-y-2.5 px-4 py-3">
          <p className="text-xs font-medium text-muted-foreground">
            {t(m.remoteTopologyHeading)}
          </p>
          <ol
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
            data-testid="companion-routing-topology"
          >
            <RoutingTierCard
              address={lanAddresses[0] ?? t(m.remoteTierNotDetected)}
              badge={
                lanAddresses.length > 0
                  ? t(m.remoteTierActiveBadge)
                  : t(m.remoteTierStandbyBadge)
              }
              badgeTone={lanAddresses.length > 0 ? "success" : "neutral"}
              dotTone={lanAddresses.length > 0 ? "success" : "neutral"}
              hint={t(m.remoteTierLanHint)}
              title={t(vl.topologyTierLanTitle)}
            />
            <RoutingTierCard
              address={tailscaleAddresses[0] ?? t(m.remoteTierNotDetected)}
              badge={
                tailscaleAddresses.length > 0
                  ? t(m.remoteTierActiveBadge)
                  : t(m.remoteTierStandbyBadge)
              }
              badgeTone={tailscaleAddresses.length > 0 ? "success" : "neutral"}
              dotTone={tailscaleAddresses.length > 0 ? "success" : "neutral"}
              hint={t(m.remoteTierTailscaleHint)}
              title={t(vl.topologyTierTailscaleTitle)}
            />
            <RoutingTierCard
              address={vpnAddresses[0] ?? t(m.remoteTierNotDetected)}
              badge={
                vpnAddresses.length > 0
                  ? t(m.remoteTierActiveBadge)
                  : t(m.remoteTierStandbyBadge)
              }
              badgeTone={vpnAddresses.length > 0 ? "success" : "neutral"}
              dotTone={vpnAddresses.length > 0 ? "success" : "neutral"}
              hint={t(vl.topologyTierVpnHint)}
              title={t(vl.topologyTierVpnTitle)}
            />
            <RoutingTierCard
              address={relay?.relay_url || t(m.remoteTierOffBadge)}
              badge={
                status.air_gapped
                  ? t(m.remoteTierBlockedBadge)
                  : relayEnabledEffective
                    ? relay?.connected
                      ? t(m.remoteTierConnectedBadge)
                      : t(m.remoteTierStandbyBadge)
                    : t(m.remoteTierOffBadge)
              }
              badgeTone={
                status.air_gapped
                  ? "warning"
                  : relayEnabledEffective && relay?.connected
                    ? "success"
                    : "neutral"
              }
              dotTone={
                relayEnabledEffective && relay?.connected
                  ? "success"
                  : "neutral"
              }
              hint={t(m.remoteTierRelayHint)}
              title={t(vl.topologyTierRelayTitle)}
            />
          </ol>
        </div>

        {hasVirtualLanField ? (
          <div className="border-t border-border px-4 py-3">
            <VirtualLanManualHostsField
              detectedVpnAddresses={vpnAddresses}
              disabled={status.air_gapped}
              idPrefix="companion-remote"
              onSaved={() =>
                void invalidateCompanionQueries(queryClient, tenantId)
              }
              savedManualHosts={manualVirtualNetHosts}
              showDetectedAddresses={vpnAddresses.length > 0}
              testIdPrefix="companion-virtual-lan"
            />
          </div>
        ) : null}

        <CompanionSwitchRow
          checked={relayEnabledEffective}
          description={t(m.remoteRelayToggleDescription)}
          disabled={relaySwitchDisabled}
          footer={
            <>
              {relay?.static_public_key || (expert && spkiPins.length > 0) ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {relay?.static_public_key ? (
                    <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px]">
                      {t(m.remoteRelayKeyPinLabel, {
                        digest: shortKeyDigest(relay.static_public_key),
                      })}
                    </span>
                  ) : null}
                  {expert && spkiPins.length > 0 ? (
                    <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-[11px]">
                      {t(m.remoteRelaySpkiPinsLabel, {
                        count: spkiPins.length,
                      })}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {toggleRelayMutation.isError ? (
                <div className="mt-2">
                  <FormFeedback tone="danger">
                    {formatCompanionError(toggleRelayMutation.error, t)}
                  </FormFeedback>
                </div>
              ) : null}
            </>
          }
          icon={<Icon icon={Shield01Icon} size={18} />}
          label={t(m.remoteRelayToggleLabel)}
          onChange={(checked) => {
            if (
              toggleRelayInFlightRef.current ||
              toggleRelayMutation.isPending
            ) {
              return;
            }
            toggleRelayInFlightRef.current = true;
            toggleRelayMutation.mutate(checked);
          }}
        />

        <CompanionRow
          description={
            relayTraffic.sent > 0 || relayTraffic.received > 0
              ? t(m.remoteTrafficSummary, {
                  received: formatCompanionBytes(relayTraffic.received),
                  sent: formatCompanionBytes(relayTraffic.sent),
                })
              : t(m.remoteTrafficNone)
          }
          footer={
            relayNotice ? (
              <div className="mt-2">
                <FormFeedback tone="success">{relayNotice}</FormFeedback>
              </div>
            ) : refreshRelayMutation.isError ? (
              <div className="mt-2">
                <FormFeedback tone="danger">
                  {formatCompanionError(refreshRelayMutation.error, t)}
                </FormFeedback>
              </div>
            ) : null
          }
          label={t(m.remoteTrafficLabel)}
          leading={<Icon icon={Wifi01Icon} size={18} />}
        >
          <Button
            disabled={
              status.air_gapped ||
              status.mode === "local_only" ||
              !status.endpoint_url
            }
            loading={refreshRelayMutation.isPending}
            onClick={() => {
              if (
                refreshRelayInFlightRef.current ||
                refreshRelayMutation.isPending
              ) {
                return;
              }
              refreshRelayInFlightRef.current = true;
              refreshRelayMutation.mutate();
            }}
            size="compact"
            tone="ghost"
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>{t(m.remoteRelayRefreshAction)}</span>
          </Button>
        </CompanionRow>
      </CompanionCard>

      <CompanionCard>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon
              className="text-muted-foreground"
              icon={SmartPhone01Icon}
              size={16}
            />
            <h3 className="text-sm font-medium text-foreground">
              {t(m.remoteDevicesHeading)}
            </h3>
          </div>
          {deviceNotice ? (
            <FormFeedback tone="success">{deviceNotice}</FormFeedback>
          ) : null}
        </div>

        {phones.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">
            {t(m.remoteDevicesEmpty)}
          </p>
        ) : (
          <ul
            aria-label={t(m.remoteDevicesHeading)}
            className="divide-y divide-border"
          >
            {pairedPhoneRows(phones).map(({ phone, code }) => {
              const confirming = confirmRevokeId === phone.id;
              const { pairing, target } = pairedPhoneLabel(t, phone, code);
              const inactivity =
                phone.status === "pending"
                  ? null
                  : (auditDevicesById.get(phone.id) ??
                    evaluateLocalInactivity(
                      phone.id,
                      safeString(phone.name),
                      safeString(phone.last_seen_at),
                      safeString(phone.paired_at),
                      Boolean(phone.connected),
                    ));
              return (
                <li
                  aria-label={target}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  key={phone.id}
                >
                  <div className="min-w-0 flex-[1_1_9rem]">
                    <PairedPhoneName name={phone.name} pairing={pairing} />
                    <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <StatusDot
                        tone={phone.connected ? "success" : "neutral"}
                      />
                      {phone.status === "pending"
                        ? t(m.remoteDevicePending, {
                            code: phone.confirmation_code ?? "",
                          })
                        : phone.connected
                          ? t(m.remoteDeviceConnected)
                          : t(m.remoteDeviceOffline)}
                    </p>
                    <DeviceInactivityBadge status={inactivity} />
                  </div>
                  <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                    {phone.status === "pending" ? (
                      <Button
                        aria-label={t(labels.approve, { target })}
                        data-voice-risk="confirm"
                        loading={approvePhoneMutation.isPending}
                        onClick={() => {
                          if (approvingPhoneIdsRef.current.has(phone.id)) {
                            return;
                          }
                          approvingPhoneIdsRef.current.add(phone.id);
                          approvePhoneMutation.mutate(phone.id);
                        }}
                        size="compact"
                        tone="primary"
                      >
                        {t(m.remoteDeviceApproveAction)}
                      </Button>
                    ) : null}
                    <Button
                      aria-label={
                        confirming
                          ? t(labels.cancelRevoke, { target })
                          : t(labels.revoke, { target })
                      }
                      data-voice-risk={confirming ? undefined : "never"}
                      disabled={confirming && revokePhoneMutation.isPending}
                      onClick={() =>
                        setConfirmRevokeId(confirming ? null : phone.id)
                      }
                      size="compact"
                      tone="ghost"
                    >
                      {confirming ? (
                        t(commonMessages.cancel)
                      ) : (
                        <>
                          <Icon icon={Delete02Icon} size={13} />
                          <span>{t(m.remoteDeviceRevokeAction)}</span>
                        </>
                      )}
                    </Button>
                    {confirming ? (
                      <Button
                        aria-label={t(labels.confirmRevoke, { target })}
                        data-voice-risk="never"
                        loading={revokePhoneMutation.isPending}
                        onClick={() => {
                          if (revokingPhoneIdsRef.current.has(phone.id)) {
                            return;
                          }
                          revokingPhoneIdsRef.current.add(phone.id);
                          revokePhoneMutation.mutate(phone.id);
                        }}
                        size="compact"
                        tone="danger"
                      >
                        {t(m.remoteDeviceRevokeConfirm)}
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </CompanionCard>

      <Suspense fallback={null}>
        <LazyDeviceAuditCard
          airGapped={status.air_gapped}
          localClient={localClient}
          tenantId={tenantId}
        />
      </Suspense>

      {pairingOpen ? (
        <PhonePairingDialog
          knownPhoneIds={phones.map((phone) => phone.id)}
          onClose={() => setPairingOpen(false)}
          onPaired={() => {
            setPairingOpen(false);
            void queryClient.invalidateQueries({
              queryKey: pairedPhonesQueryKey(),
            });
          }}
        />
      ) : null}
    </CompanionSection>
  );
}
