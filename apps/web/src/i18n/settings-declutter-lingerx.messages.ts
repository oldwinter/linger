import { defineMessages } from "@/i18n/messages";

export const settingsDeclutterMessages = defineMessages(
  "settingsDeclutterLingerx",
  {
    airgapTechDetailsSummary: "View technical details",
    airgapDegradedProcessesBadge: {
      one: "{count} process not locked",
      other: "{count} processes not locked",
    },
    privacyCoverageSummary: "Protected scope & technical notes",
    privacyAdvancedToolsSummary: "Advanced redaction tester & auto-review",
    savingsSelectFallback: "Select reference model",
    aboutExploreHeading: "Explore",
    aboutDiagnosticsDisclosure: "Troubleshooting & diagnostics",
    aboutDirectoriesDisclosure: "Local folders & data",
    aboutLinksAndLicenseDisclosure: "Project links & open-source notices",
    channelsMoreSummary: "More channels ({count})",
    shortcutsPointChatLinkTitle: "Point & Chat",
    shortcutsPointChatLinkDescription:
      "Manage screen selection and global shortcut in Point & Chat settings.",
    shortcutsPointChatOpen: "Open settings",
    computersTabsLabel: "Computers sections",
    computersTabDevices: "Devices",
    modelsHubEngineeringRoutingNotice:
      "Background models routing is an Engineering Mode view.",
    modelsHubEngineeringGatewayNotice:
      "Unified Gateway is an Engineering Mode view.",
    everydayConnectorsSetupTitle: "External connectors need one-time setup",
    everydayConnectorsSetupDescriptionAdmin:
      "Third-party app connectors are configured in Engineering Mode. Switch to Engineering Mode to finish setup.",
    everydayConnectorsSetupDescriptionReadOnly:
      "Third-party app connectors are not configured for this workspace yet. Ask a workspace administrator to finish setup.",
  },
);
