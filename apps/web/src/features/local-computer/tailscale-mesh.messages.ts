import { defineMessages } from "@linger/service-kit/messages";

export const tailscaleMeshMessages = defineMessages("tailscaleMesh", {
  title: "Multi-Device Network",
  description:
    "Connect multiple LingerX devices over your local network (LAN) or Tailscale so Agents on each machine share one live workspace and can @mention each other.",
  modeLocalHub: "Local Hub",
  modeRemoteSpoke: "Connected to Hub",
  modeUnconfigured: "Not Configured",
  statusHubActive: "Hub Live",
  statusHubOff: "Hub Off",
  statusLanReady: "LAN {ip}",
  statusLanUnavailable: "No LAN IP",
  statusTailscaleOnline: "Tailscale Online",
  statusTailscaleOffline: "Tailscale Not Detected",
  refresh: "Refresh",
  hubSectionTitle: "Host This Device as Hub",
  hubSectionHint:
    "Accepts connections only from peers on your Tailscale Tailnet. Keep this machine awake so connected devices stay synced.",
  hubSectionHintLan:
    "Accepts connections from devices on your local network (LAN) or Tailscale Tailnet. Keep this machine awake so connected devices stay synced.",
  allowLanLabel: "Allow local network (LAN) devices",
  allowLanHint:
    "Accept connections from devices on the same Wi-Fi or wired LAN (192.168.x.x, 10.x.x.x, 172.16-31.x.x) without requiring Tailscale.",
  enableHub: "Enable Multi-Device Hub",
  disableHub: "Stop Hub",
  portLabel: "Hub Port",
  customHostLabel: "Custom Host (optional)",
  customHostPlaceholder: "e.g. mac-mini.local or mac-mini.tail1234.ts.net",
  saveSettings: "Save",
  hubAddressLabel: "Hub Address",
  endpointSelectHint:
    "Select an address below to choose which one is embedded in the join invite:",
  endpointLan: "LAN",
  endpointTailscale: "Tailscale",
  endpointCustom: "Custom",
  noAddressesHint:
    "No reachable LAN or Tailscale address was detected. Connect to a network, enable LAN access, or enter a custom host.",
  copyUrl: "Copy URL",
  copied: "Copied",
  inviteTitle: "One-Time Join Invite",
  inviteHint:
    "Paste this single-use invite token on another device running LingerX Desktop to sign in and connect automatically.",
  inviteForAddress: "Target address: {url}",
  createInvite: "Generate Join Invite",
  revokeInvite: "Revoke Invite",
  copyInvite: "Copy Invite Token",
  inviteExpiresIn: "Expires in {seconds}s",
  inviteExpired: "Invite expired",
  activeConnections: {
    one: "{count} active peer connection",
    other: "{count} active peer connections",
  },
  joinSectionTitle: "Join Another Device's Hub",
  joinSectionHint:
    "Paste a join invite token (linger-mesh-v1…) or enter another device's LAN / Tailscale Hub URL. Your local installation is preserved.",
  joinInputLabel: "Invite Token or Hub URL",
  joinInputPlaceholder: "linger-mesh-v1… or http://192.168.x.y:48220",
  joinButton: "Join Hub",
  joiningButton: "Connecting…",
  peersHeading: "Online Tailnet Peers",
  peerUseAddress: "Use {host}",
  remoteConnectedHeading: "Connected to Remote Hub",
  remoteConnectedAddress: "Active Hub: {url}",
  remoteConnectedHint:
    "All Rooms, Documents, Wiki pages, and Agent memory stay live-synced with this Hub, while Agents placed on this computer run locally.",
  switchToLocal: "Switch Back to Local Server",
  switchingToLocal: "Switching…",
  invalidPort: "Port must be an integer between 1024 and 65535.",
  joinTargetRequired: "Enter a join invite token or a LAN / Tailscale Hub URL.",
  actionFailed: "Multi-device network action failed.",
  loadFailed: "Could not load multi-device network status.",
  retryLoad: "Retry",

  // Guided Connect Computer dialog (Settings › Computers › Connect).
  connectDialogTitle: "Connect another computer",
  connectDialogDescription:
    "Add LAN or Tailscale devices to this computer as execution computers, or join another computer's Hub.",
  tabAddDevice: "Add a device here",
  tabJoinHub: "Join another Hub",
  stepEnableHubTitle: "1. Enable Hub on this computer",
  stepEnableHubBody:
    "Allow other computers on your LAN or Tailscale network to connect to this workspace.",
  stepShareInviteTitle: "2. Generate a one-time invite for each device",
  stepShareInviteBody:
    "On each LAN device, open LingerX Desktop → Settings › Computers → Connect → Join another Hub, then paste the invite token.",
  waitingForDeviceTitle: "Waiting for a new computer to connect…",
  waitingForDeviceHint:
    "Each invite connects one device. After one device connects, generate another invite to add the next device.",
  deviceConnectedTitle: "New computer connected",
  deviceConnectedHint:
    "You can now assign Agents to it, or generate another invite to add more LAN devices.",
  addAnotherDevice: "Add another device",
  hubModeRequiredForAdd:
    "This computer is currently connected to a remote Hub. Generate an invite on the Hub computer to add more devices, or switch back to your local server first.",
});
