import { defineMessages } from "@/i18n/messages";

export const aboutDiagnosticsI18nMessages = defineMessages(
  "aboutDiagnosticsI18n",
  {
    daemonRuntimeStopped: "Stopped",
    daemonRuntimeStarting: "Starting",
    daemonRuntimeReady: "Ready",
    daemonRuntimeDraining: "Draining",
    daemonRuntimeCrashed: "Crashed",
    daemonBridgeOnline: "Online",
    daemonBridgeOffline: "Offline",
    daemonBridgeConnecting: "Connecting",
    daemonBridgeReconnecting: "Reconnecting",
    daemonBridgeDisconnected: "Disconnected",
    daemonBridgeDisabled: "Disabled",
    lastErrorNetwork: "Network",
    lastErrorHttp: "HTTP",
    lastErrorVerification: "Verification",
    lastErrorUnknown: "Unknown",
  },
);
