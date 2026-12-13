import {
  Delete02Icon,
  QrCodeIcon,
  RefreshIcon,
  Shield01Icon,
  SmartPhone01Icon,
  Wifi01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { StatusDot } from "@/features/local-computer/computer-row";
import { PhonePairingDialog } from "@/features/settings/phone-pairing-dialog";
import {
  approvePairedPhone,
  pairedPhonesQueryKey,
  pairedPhonesQueryOptions,
  removePairedPhone,
} from "@/features/settings/phone-queries";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
} from "@/features/settings/settings-ui";
import {
  activityPath,
  isLocalClient,
} from "@/features/teamhub/network-observation";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { companionMessages as m } from "./companion.messages";
import {
  formatCompanionBytes,
  invalidateCompanionQueries,
  refreshCompanionRelayStatus,
  shortKeyDigest,
  updateCompanionConfig,
  type CompanionStatus,
} from "./companion-queries";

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

  const phonesQuery = useQuery(pairedPhonesQueryOptions(client));
  const localClient = isLocalClient(client.api);
  const relayTrafficQuery = useQuery({
    enabled: localClient,
    queryFn: ({ signal }) =>
      teamHubData(client.api.GET(activityPath, { signal })),
    queryKey: ["teamhub", tenantId, "companion", "relay-traffic"] as const,
    retry: false,
    staleTime: 5_000,
  });

  const relayTraffic = useMemo(() => {
    const events = relayTrafficQuery.data?.events ?? [];
    let sent = 0;
    let received = 0;
    for (const event of events) {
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
  });

  const refreshRelayMutation = useMutation({
    mutationFn: () => refreshCompanionRelayStatus(client, tenantId),
    onSuccess: () => {
      setRelayNotice(t(m.remoteRelayRefreshed));
      void invalidateCompanionQueries(queryClient, tenantId);
    },
  });

  const approvePhoneMutation = useMutation({
    mutationFn: (phoneId: string) => approvePairedPhone(client, phoneId),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() }),
  });

  const revokePhoneMutation = useMutation({
    mutationFn: (phoneId: string) => removePairedPhone(client, phoneId),
    onSuccess: () => {
      setConfirmRevokeId(null);
      setDeviceNotice(t(m.remoteDeviceRevoked));
      void queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() });
    },
  });

  const relay = status.relay;
  const lanAddresses = Array.isArray(relay.lan_addresses)
    ? relay.lan_addresses
    : [];
  const tailscaleAddresses = Array.isArray(relay.tailscale_addresses)
    ? relay.tailscale_addresses
    : [];
  const spkiPins = Array.isArray(relay.spki_pins) ? relay.spki_pins : [];
  const phones = Array.isArray(phonesQuery.data?.items)
    ? phonesQuery.data.items
    : [];

  const relaySwitchDisabled =
    status.air_gapped ||
    status.mode === "local_only" ||
    toggleRelayMutation.isPending;

  const relayEnabledEffective = relay.enabled && !status.air_gapped;

  return (
    <SettingsSection
      actions={
        <Button
          onClick={() => setPairingOpen(true)}
          size="compact"
          tone="secondary"
        >
          <Icon icon={QrCodeIcon} size={14} />
          <span>{t(m.remotePairQrAction)}</span>
        </Button>
      }
      description={t(m.remoteSectionDescription)}
      title={t(m.remoteSectionTitle)}
    >
      <SettingsCard>
        <div className="space-y-2.5 px-4 py-3">
          <p className="text-xs font-medium text-muted-foreground">
            {t(m.remoteTopologyHeading)}
          </p>
          <ol
            className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            data-testid="companion-routing-topology"
          >
            <li className="rounded-xl border border-border bg-muted/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <StatusDot
                    tone={lanAddresses.length > 0 ? "success" : "neutral"}
                  />
                  {t(m.remoteTierLanTitle)}
                </span>
                <StatusPill
                  tone={lanAddresses.length > 0 ? "success" : "neutral"}
                >
                  {lanAddresses.length > 0
                    ? t(m.remoteTierActiveBadge)
                    : t(m.remoteTierStandbyBadge)}
                </StatusPill>
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(m.remoteTierLanHint)}
              </p>
              <p className="mt-1.5 truncate font-mono text-[11px] text-foreground">
                {lanAddresses[0] ?? t(m.remoteTierNotDetected)}
              </p>
            </li>

            <li className="rounded-xl border border-border bg-muted/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <StatusDot
                    tone={tailscaleAddresses.length > 0 ? "success" : "neutral"}
                  />
                  {t(m.remoteTierTailscaleTitle)}
                </span>
                <StatusPill
                  tone={tailscaleAddresses.length > 0 ? "success" : "neutral"}
                >
                  {tailscaleAddresses.length > 0
                    ? t(m.remoteTierActiveBadge)
                    : t(m.remoteTierStandbyBadge)}
                </StatusPill>
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(m.remoteTierTailscaleHint)}
              </p>
              <p className="mt-1.5 truncate font-mono text-[11px] text-foreground">
                {tailscaleAddresses[0] ?? t(m.remoteTierNotDetected)}
              </p>
            </li>

            <li className="rounded-xl border border-border bg-muted/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <StatusDot
                    tone={
                      relayEnabledEffective && relay.connected
                        ? "success"
                        : "neutral"
                    }
                  />
                  {t(m.remoteTierRelayTitle)}
                </span>
                <StatusPill
                  tone={
                    status.air_gapped
                      ? "warning"
                      : relayEnabledEffective && relay.connected
                        ? "success"
                        : "neutral"
                  }
                >
                  {status.air_gapped
                    ? t(m.remoteTierBlockedBadge)
                    : relayEnabledEffective
                      ? relay.connected
                        ? t(m.remoteTierConnectedBadge)
                        : t(m.remoteTierStandbyBadge)
                      : t(m.remoteTierOffBadge)}
                </StatusPill>
              </div>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t(m.remoteTierRelayHint)}
              </p>
              <p className="mt-1.5 truncate font-mono text-[11px] text-foreground">
                {relay.relay_url || t(m.remoteTierOffBadge)}
              </p>
            </li>
          </ol>
        </div>

        <div className="px-4 py-3">
          <label
            className={cn(
              "flex min-h-8 w-full items-center justify-between gap-4",
              relaySwitchDisabled ? "cursor-default" : "cursor-pointer",
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center text-foreground/70">
                <Icon icon={Shield01Icon} size={18} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">
                  {t(m.remoteRelayToggleLabel)}
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {t(m.remoteRelayToggleDescription)}
                </span>
              </span>
            </span>
            <input
              aria-checked={relayEnabledEffective}
              aria-label={t(m.remoteRelayToggleLabel)}
              checked={relayEnabledEffective}
              className="agent-connector-switch"
              disabled={relaySwitchDisabled}
              onChange={(event) =>
                toggleRelayMutation.mutate(event.target.checked)
              }
              role="switch"
              type="checkbox"
            />
          </label>
          {relay.static_public_key || (expert && spkiPins.length > 0) ? (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {relay.static_public_key ? (
                <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px]">
                  {t(m.remoteRelayKeyPinLabel, {
                    digest: shortKeyDigest(relay.static_public_key),
                  })}
                </span>
              ) : null}
              {expert && spkiPins.length > 0 ? (
                <span className="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-[11px]">
                  {t(m.remoteRelaySpkiPinsLabel, { count: spkiPins.length })}
                </span>
              ) : null}
            </div>
          ) : null}
          {toggleRelayMutation.isError ? (
            <div className="mt-2">
              <FormFeedback tone="danger">
                {toggleRelayMutation.error.message}
              </FormFeedback>
            </div>
          ) : null}
        </div>

        <SettingRow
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
                  {refreshRelayMutation.error.message}
                </FormFeedback>
              </div>
            ) : null
          }
          label={t(m.remoteTrafficLabel)}
          leading={<Icon icon={Wifi01Icon} size={18} />}
        >
          {expert ? (
            <Button
              disabled={status.air_gapped || status.mode === "local_only"}
              loading={refreshRelayMutation.isPending}
              onClick={() => refreshRelayMutation.mutate()}
              size="compact"
              tone="ghost"
            >
              <Icon icon={RefreshIcon} size={14} />
              <span>{t(m.remoteRelayRefreshAction)}</span>
            </Button>
          ) : null}
        </SettingRow>
      </SettingsCard>

      <SettingsCard>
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
          <ul className="divide-y divide-border">
            {phones.map((phone) => {
              const confirming = confirmRevokeId === phone.id;
              return (
                <li
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                  key={phone.id}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">
                      {phone.name}
                    </p>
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
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {phone.status === "pending" ? (
                      <Button
                        loading={approvePhoneMutation.isPending}
                        onClick={() => approvePhoneMutation.mutate(phone.id)}
                        size="compact"
                        tone="primary"
                      >
                        {t(m.remoteDeviceApproveAction)}
                      </Button>
                    ) : null}
                    {confirming ? (
                      <>
                        <Button
                          disabled={revokePhoneMutation.isPending}
                          onClick={() => setConfirmRevokeId(null)}
                          size="compact"
                          tone="ghost"
                        >
                          {t(commonMessages.cancel)}
                        </Button>
                        <Button
                          data-voice-risk="never"
                          loading={revokePhoneMutation.isPending}
                          onClick={() => revokePhoneMutation.mutate(phone.id)}
                          size="compact"
                          tone="danger"
                        >
                          {t(m.remoteDeviceRevokeConfirm)}
                        </Button>
                      </>
                    ) : (
                      <Button
                        data-voice-risk="never"
                        onClick={() => setConfirmRevokeId(phone.id)}
                        size="compact"
                        tone="ghost"
                      >
                        <Icon icon={Delete02Icon} size={13} />
                        <span>{t(m.remoteDeviceRevokeAction)}</span>
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </SettingsCard>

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
    </SettingsSection>
  );
}
