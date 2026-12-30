// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.
import { defineMessages } from "@/i18n/messages";

export const intranetTunnelMessages = defineMessages("intranetTunnel", {
  title: "Intranet web access",
  off: "Off by default",
  on: "On for your devices only",
  description:
    "Use your paired phone to open pages on your home or office network over an encrypted connection, including your router, NAS and development previews. Only this computer can change these settings. Services on this computer and high-risk ports such as SSH and databases are always blocked. Every connection appears in Network Activity.",
  hostOnly:
    "For your security, use the computer to change this switch or the list of allowed addresses.",
  ports: "Standard web ports",
  extra: "Additional addresses",
  placeholder: "e.g. nas.local:8443",
  add: "Add",
  remove: "Remove",
  invalid: "Enter a device name or address and port, such as nas.local:8443.",
  privateOnly:
    "Choose another device on your private network. This computer and public addresses are blocked.",
  unsafePort:
    "This port is used for remote login or other high-risk services and cannot be allowed.",
  duplicate: "This address is already on the list.",
  full: "Remove an address before adding more. The limit is 32.",
  unavailable:
    "Could not confirm these settings. Check the local service and try again.",
  airgap: "Offline mode is blocking all connections.",
  loading: "Checking settings...",
});
