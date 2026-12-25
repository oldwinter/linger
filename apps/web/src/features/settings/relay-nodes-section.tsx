import "@/app/library-surface.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Skeleton } from "@/components/ui/skeleton";
import { useAirgap } from "@/features/airgap/airgap-context";
import { StatusDot } from "@/features/local-computer/computer-row";
import { virtualLanDirectLingerxMessages as vl } from "@/features/remote-relay/virtual-lan-direct-lingerx.messages";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  relayNodesQueryKey,
  relayNodesQueryOptions,
  setRelaysEnabled,
} from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";
import { SettingsSection, settingsCardClassName } from "./settings-ui";
import { VirtualLanManualHostsField } from "./virtual-lan-manual-hosts-field";

/**
 * Away-from-Wi-Fi routes (Relay and Tailscale) shown as peer single-layer rows.
 * Relay persists the deployment-wide master switch atomically via
 * `PATCH /v0/mobile/relays` without exposing individual relay nodes.
 */
export function AwayFromWifiSection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const nodes = useQuery(relayNodesQueryOptions(client));
  const paused = useAirgap().enforcement.teamhub === "active";
  const [guideOpen, setGuideOpen] = useState(false);
  const toggleInFlightRef = useRef(false);

  const toggle = useMutation({
    mutationFn: (nextEnabled: boolean) => setRelaysEnabled(client, nextEnabled),
    onSuccess: (updated) => {
      queryClient.setQueryData(relayNodesQueryKey(), updated);
    },
    onSettled: async () => {
      try {
        await queryClient.invalidateQueries({ queryKey: relayNodesQueryKey() });
      } finally {
        toggleInFlightRef.current = false;
      }
    },
  });

  const relayItems = Array.isArray(nodes.data?.items)
    ? nodes.data.items.filter((node): node is NonNullable<typeof node> =>
        Boolean(node && typeof node === "object"),
      )
    : [];
  // Companion is configured separately. Custom-node flags do not represent
  // the deployment switch, and an empty list provides no connection evidence.
  const unavailable = Boolean(nodes.data?.links_off);
  const hasEnabledNode = relayItems.some((node) => node.enabled);
  const enabled = Boolean(
    nodes.data && !unavailable && (nodes.data.enabled ?? hasEnabledNode),
  );
  const connected =
    enabled &&
    !paused &&
    relayItems.some((node) => node.enabled && node.connected);
  const relayStatus = unavailable
    ? m.relayUnavailable
    : !enabled
      ? m.relayOff
      : paused
        ? m.relayPaused
        : connected
          ? m.relayConnected
          : hasEnabledNode
            ? m.relayDisconnected
            : m.companionToggleOn;

  const switchDisabled = unavailable || toggle.isPending;
  const hasTailscaleField = nodes.data?.tailscale_addresses !== undefined;
  const tailscaleReady = (nodes.data?.tailscale_addresses?.length ?? 0) > 0;
  const hasVirtualLanField =
    nodes.data?.vpn_addresses !== undefined ||
    nodes.data?.manual_virtual_net_hosts !== undefined;
  const vpnAddresses = Array.isArray(nodes.data?.vpn_addresses)
    ? nodes.data.vpn_addresses.filter(
        (addr): addr is string => typeof addr === "string",
      )
    : [];
  const manualVirtualNetHosts = Array.isArray(
    nodes.data?.manual_virtual_net_hosts,
  )
    ? nodes.data.manual_virtual_net_hosts.filter(
        (host): host is string => typeof host === "string",
      )
    : [];
  const virtualLanReady = vpnAddresses.length > 0;

  return (
    <SettingsSection title={t(m.awayFromWifiTitle)}>
      {nodes.isPending ? (
        <Skeleton className="h-28 w-full rounded-2xl" />
      ) : nodes.isError ? (
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">{nodes.error.message}</FormFeedback>
          <Button onClick={() => void nodes.refetch()}>
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <>
          <ul
            aria-label={t(m.awayFromWifiTitle)}
            className={settingsCardClassName}
          >
            <li>
              <label
                className={cn(
                  "flex min-h-14 w-full items-center gap-4 px-4 py-3 transition-colors duration-150 motion-reduce:transition-none",
                  hasTailscaleField || hasVirtualLanField
                    ? "rounded-t-2xl"
                    : "rounded-2xl",
                  switchDisabled
                    ? "cursor-default"
                    : "cursor-pointer hover:bg-muted/45",
                )}
              >
                <span className="min-w-0 flex-1 text-left">
                  <span className="block text-sm font-medium text-foreground">
                    {t(m.relayLabel)}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <StatusDot tone={connected ? "success" : "neutral"} />
                    {t(relayStatus)}
                  </span>
                </span>
                <input
                  aria-checked={enabled}
                  aria-label={t(m.relayToggle)}
                  checked={enabled}
                  className="agent-connector-switch"
                  disabled={switchDisabled}
                  onChange={(event) => {
                    if (toggleInFlightRef.current || toggle.isPending) return;
                    toggleInFlightRef.current = true;
                    toggle.reset();
                    toggle.mutate(event.target.checked);
                  }}
                  role="switch"
                  type="checkbox"
                />
              </label>
            </li>

            {hasTailscaleField ? (
              <li className="flex flex-col gap-3 px-4 py-3">
                <div className="flex min-h-8 items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-foreground">
                      {t(m.tailscaleTitle)}
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <StatusDot
                        tone={tailscaleReady ? "success" : "neutral"}
                      />
                      {tailscaleReady
                        ? t(m.tailscaleDetected)
                        : t(m.tailscaleNotDetected)}
                    </p>
                  </div>
                  {!tailscaleReady ? (
                    <Button
                      aria-expanded={guideOpen}
                      onClick={() => setGuideOpen((open) => !open)}
                      size="compact"
                      tone="ghost"
                    >
                      {t(
                        guideOpen
                          ? m.tailscaleHideGuide
                          : m.tailscaleSetupGuide,
                      )}
                    </Button>
                  ) : null}
                </div>

                {!tailscaleReady && guideOpen ? (
                  <ol className="flex flex-col gap-1.5 rounded-xl bg-muted/50 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                    <li>{t(m.tailscaleStep1)}</li>
                    <li>{t(m.tailscaleStep2)}</li>
                    <li>{t(m.tailscaleStep3)}</li>
                  </ol>
                ) : null}
              </li>
            ) : null}

            {hasVirtualLanField ? (
              <li
                className="flex flex-col gap-3 px-4 py-3"
                data-testid="phones-virtual-lan-row"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    {t(vl.virtualLanTitle)}
                  </p>
                  <p className="mt-0.5 flex items-start gap-1.5 text-xs text-muted-foreground">
                    <span className="mt-[5px] inline-flex shrink-0">
                      <StatusDot
                        tone={virtualLanReady ? "success" : "neutral"}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      {virtualLanReady
                        ? t(vl.virtualLanDetected)
                        : t(vl.virtualLanNotDetected)}
                    </span>
                  </p>
                </div>
                <VirtualLanManualHostsField
                  detectedVpnAddresses={vpnAddresses}
                  idPrefix="phones-settings"
                  savedManualHosts={manualVirtualNetHosts}
                  testIdPrefix="phones-virtual-lan"
                />
              </li>
            ) : null}
          </ul>
          {toggle.isError ? (
            <FormFeedback tone="danger">{toggle.error.message}</FormFeedback>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
