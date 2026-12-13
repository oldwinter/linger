import { defineMessages } from "@/i18n/messages";

export const airgapMessages = defineMessages("airgap", {
  modeName: "Air-Gapped Mode",
  statusLockedTitle: "Locked to local loopback",
  statusUnlockedTitle: "Standard network access",
  statusLockedSubtitle:
    "All app-layer outbound traffic is hard-stopped before dialing (0 bytes off-device).",
  statusUnlockedSubtitle:
    "Cloud models, web search, updates, and connectors can connect when needed.",
  toggleEnable: "Enable Air-Gapped Mode",
  toggleDisable: "Disable Air-Gapped Mode",
  toggleBusy: "Syncing processes…",
  blockedCounter: {
    one: "{count} outbound attempt blocked",
    other: "{count} outbound attempts blocked",
  },
  blockedCounterZero: "0 outbound attempts blocked",
  enforcementHeading: "Runtime enforcement",
  processDesktop: "Desktop Shell",
  processDaemon: "Local Daemon",
  processTeamHub: "TeamHub",
  processNodeServices: "Node Services",
  enforcementActive: "Locked",
  enforcementInactive: "Normal",
  enforcementUnreachable: "Unreachable",
  unreachableWarning:
    "One or more local processes did not confirm the switch. Verify Network Activity before relying on full app-layer isolation.",
  suspendedCompanionNotice:
    "Mobile Companion & Tailscale Mesh are temporarily paused while Air-Gapped Mode is on. Pairings and settings are preserved and resume automatically when turned off.",
  boundaryHeading: "Honest enforcement boundary",
  boundaryEnforcedLabel: "Hard-blocked in app layers",
  boundaryEnforcedBody:
    "Electron sessions, updaters, cloud models & Magpie proxy, remote BYOK, web search, remote MCP relay, URL previews, voice cloud ASR/Live, and IM connectors.",
  boundaryOutsideLabel: "Not an OS kernel firewall",
  boundaryOutsideBody:
    "External commands you run directly inside a terminal (such as curl or git push) are outside LingerX's process boundary. LingerX sets LINGER_AIRGAP_MODE=1 and strips proxy env vars for managed harnesses.",
  openNetworkActivity: "Inspect Network Activity",
  networkStripTitle: "Pure Local Air-Gapped Mode",
  networkStripOnSummary:
    "Hard-locked to 127.0.0.1 / ::1 · {count} blocked attempts (0 B sent)",
  networkStripOffSummary:
    "Switch on to hard-lock LingerX to loopback-only without restarting.",
  reasonBlockedByAirgap: "Stopped by Air-Gapped Mode · 0 B",
  cloudBlockedTitle: "Cloud model blocked by Air-Gapped Mode",
  cloudBlockedDescription:
    "Air-Gapped Mode prevents sending prompts to cloud providers or cloud-forwarding proxies. Switch to a local model on this machine, or disable Air-Gapped Mode if you intentionally want cloud access.",
  cloudBlockedSwitchLocal: "Switch to Local Model",
  cloudBlockedOpenModels: "Manage Local Models",
  cloudBlockedInspectNetwork: "View Network Activity",
  commandToggleOffDetail:
    "Currently hard-locked · turn off to resume normal network access",
  orgPolicyLockedBadge: "Locked by organization",
  orgPolicyLockedNotice:
    "Strict airgap is locked by organization security policy. Members cannot disable Air-Gapped Mode.",
});
