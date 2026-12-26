import { defineMessages } from "@/i18n/messages";

export const virtualLanDirectLingerxMessages = defineMessages(
  "virtualLanDirectLingerx",
  {
    routeTierLan: "Direct LAN",
    routeTierTailscale: "Tailscale Direct",
    routeTierVpn: "Virtual LAN Direct",
    routeTierRelay: "Relay Route",
    routePrefAuto: "Auto",
    routePrefVirtualLanOnly: "Tailscale / Virtual LAN only",
    routePrefSkipVirtualLan: "Skip Tailscale / Virtual LAN",
    routePrefRelayOnly: "Relay",
    routePrefLanOnly: "LAN",
    routePrefAutoHint:
      "Tries LAN, Tailscale, Virtual LAN (EasyTier / ZeroTier / WireGuard), then encrypted Relay automatically.",
    routePrefVirtualLanOnlyHint:
      "Connects only over Tailscale or virtual LAN direct addresses without falling back to Relay.",
    routePrefSkipVirtualLanHint:
      "Skips Tailscale and virtual LAN addresses, using local Wi-Fi or encrypted Relay.",
    routePrefRelayOnlyHint:
      "Routes all traffic through the encrypted Relay server.",
    routePrefLanOnlyHint:
      "Connects only over your local network or direct Wi-Fi.",
    previewVpn: {
      one: "{count} virtual LAN endpoint",
      other: "{count} virtual LAN endpoints",
    },
    virtualLanTitle: "Virtual LAN Direct",
    virtualLanDetected: "Detected (EasyTier / ZeroTier / WireGuard)",
    virtualLanNotDetected:
      "Not detected yet — auto-discovers EasyTier, ZeroTier, WireGuard, NetBird, or Nebula",
    virtualLanDetectedAddressesLabel: "Discovered virtual LAN addresses",
    virtualLanManualLabel: "Manual virtual LAN addresses",
    virtualLanManualPlaceholder: "e.g. 10.126.126.2, studio.easytier.local",
    virtualLanManualHint:
      "Optional. Separate up to 8 IPv4 addresses or hostnames with commas or spaces (no ports, paths, or wildcards). Tailscale addresses sort into Tailscale automatically.",
    virtualLanManualSave: "Save addresses",
    virtualLanManualSaved:
      "Virtual LAN addresses saved. New pairing links will include them.",
    virtualLanManualClear: "Clear",
    virtualLanManualInvalidHost:
      'Invalid address "{value}". Enter only an IPv4 address or hostname without scheme, port, path, or wildcard.',
    virtualLanManualTooMany: "Enter at most 8 manual virtual LAN addresses.",
    virtualLanManualPhoneForbidden:
      "Manual virtual LAN addresses can only be changed on this computer.",
    virtualLanManualSaveFailed:
      "Could not save manual virtual LAN addresses. Check the addresses and try again.",
    topologyTierLanTitle: "1. LAN Direct",
    topologyTierTailscaleTitle: "2. Tailscale Direct",
    topologyTierVpnTitle: "3. Virtual LAN Direct",
    topologyTierVpnHint:
      "Direct encrypted link over EasyTier, ZeroTier, WireGuard, NetBird, or Nebula.",
    topologyTierRelayTitle: "4. E2EE Relay",
    remoteSectionDescription:
      "Transparent 4-tier routing order: LAN Direct first, then Tailscale and Virtual LAN Direct, falling back to E2EE Relay only when enabled.",
    noRelayVirtualLanReady:
      "Relay is off, so phones will connect over LAN or Virtual LAN direct links (EasyTier / ZeroTier / WireGuard).",
    meshEndpointVpn: "Virtual LAN",
    meshStatusVpnReady: "Virtual LAN: {ip}",
  },
);
