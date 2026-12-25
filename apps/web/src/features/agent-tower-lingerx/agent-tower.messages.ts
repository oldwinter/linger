import { defineMessages } from "@/i18n/messages";

/**
 * LingerX 3D Agent Office & Cutaway Tower strings.
 * Everyday Mode copy stays warm, human, and free of developer jargon.
 */
export const agentTowerMessages = defineMessages("agentTower", {
  // View switcher in Live Studio header
  viewModeGroupAria: "Studio view mode",
  viewMode3d: "3D Tower",
  viewMode2d: "2D Cards",
  loading3dScene: "Preparing 3D studio scene…",

  // Top HUD controls
  towerRegionAria: "3D Agent Office and Cutaway Tower",
  scaleGroupAria: "Building layout scale",
  scaleAuto: "Auto",
  scaleLoft: "Loft",
  scaleTower: "Tower",
  themeGroupAria: "Architectural theme",
  themeLoft: "Warm Brick",
  themeOak: "Sunlit Oak",
  themeMidnight: "Midnight",
  resetCamera: "Reset view",
  resetCameraHint: "Reset camera panorama (0)",
  cameraHint: "Drag to pan · Shift-drag to orbit · Scroll to zoom",

  // Status summary & night quota cooldown
  statusAllQuiet: "Studio calm · {total} on standby",
  statusSummaryWorking: "{working} active · {total} in studio",
  statusSummaryNeedsYou: "{needsYou} waiting for you · {working} active",
  nightQuotaBanner: "Night lamp cooldown · Resumes in {countdown}",
  nightQuotaBannerSoon: "Night lamp cooldown · Resuming shortly",

  // Elevator floor strip
  elevatorNavAria: "Floor elevator selector",
  floorAll: "ALL",
  floorAllAria: "Show entire building panorama",
  floorRooftop: "RT",
  floorRooftopName: "Rooftop Garden",
  floorLobbyName: "Lobby & Meeting Table",
  floorBasement: "B1",
  floorBasementEverydayName: "Energy Room",
  floorBasementEngineeringName: "Compute Basement",
  floorOfficeName: "Work Floor {floor}",
  floorButtonAria: "Focus floor {label}",
  floorNeedsYouDotAria: "Attention needed on {label}",
  floorWorkingDotAria: "Active work on {label}",

  // Agent states (short labels for badges & cards)
  stateNeedsYou: "Needs you",
  stateWorking: "Working",
  stateError: "Needs attention",
  stateWaitingQuota: "Taking a breather",
  stateLookAround: "Checking around",
  stateDone: "Just finished",
  stateIdle: "On break",

  // Everyday jargon-free activity fallbacks
  everydayStateNeedsYou: "Waiting for your quick go-ahead before continuing.",
  everydayStateWorking: "Focused at the desk making steady progress.",
  everydayStateError: "Hit a snag and could use a quick look from you.",
  everydayStateWaitingQuota:
    "Resting under warm lamps until the next window opens.",
  everydayStateLookAround:
    "Checking recent notes and keeping an eye on updates.",
  everydayStateDone: "Wrapped up the latest task cleanly.",
  everydayStateIdle:
    "Relaxing in the studio lounge and ready whenever you are.",

  // Quick command card (agent click)
  cardClose: "Close card",
  cardAnotherMeRole: "Lead Desk · Another Me",
  cardDefaultRole: "Studio Helper",
  cardHandleNow: "Handle now",
  cardInspectDetails: "Inspect details",
  cardOpenChat: "Open chat",
  cardContextUsage: "Context {percent}%",
  cardContextUsageWithWindow: "Context {percent}% · {window}",
  cardEngineLabel: "Engine: {engine}",
  cardInMeetingBadge: "In 1F meeting",

  // 1F Conference room card
  conferenceCardTitle: "1F Meeting Table",
  conferenceCardActiveSubtitle: "Active group discussion · {room}",
  conferenceCardQuietSubtitle: "Open table ready for group chats",
  conferenceCardParticipants: "{count} at the table",
  conferenceCardQuietBody:
    "When two or more helpers collaborate in the same group chat, they gather here with open laptops.",
  conferenceCardOpenGroup: "Open group chat",

  // B1 Energy / Compute room card
  basementEverydayTitle: "B1 Energy Room",
  basementEverydayOnline: "Local brain running smoothly",
  basementEverydayStandby: "Local brain on calm standby",
  basementEverydayAutomations: "{count} automations on watch",
  basementEverydayModels: "{count} local voices and models ready",
  basementEverydayBody:
    "Everything runs privately on your computer so your helpers stay responsive day and night.",
  basementEngineeringTitle: "B1 Compute Room",
  basementEngineeringOffline: "No online local computer connected",
  basementEngineeringLoadedModels: "Loaded models",
  basementEngineeringNoModels: "None loaded",
  basementEngineeringActiveSlots: "Active slots",
  basementEngineeringDecodeSpeed: "Decode speed",
  basementEngineeringKvCache: "KV Cache",
  basementEngineeringGpuLoad: "GPU load",
  basementEngineeringMemory: "Memory",
  basementEngineeringAutomations: "Automations",
  basementEngineeringOpenMonitor: "Open System Monitor",

  // Empty state (0 agents)
  emptyGuidanceTitle: "Sample Studio Loft ready for your crew",
  emptyGuidanceBody:
    "Add your first helper in Messages to watch them take a desk, walk the floors, and join meetings here.",
  emptyGuidanceCta: "Open Messages",

  // WebGL2 unavailable fallback
  webglFallbackTitle: "3D view needs WebGL2 graphics",
  webglFallbackBody:
    "Your browser graphics context is currently unavailable for the 3D cutaway tower. Switch back to 2D Cards for the full Live Studio experience.",
  webglFallbackSwitch2d: "Switch to 2D Cards",

  // Quick zone shortcuts on mobile / compact HUD
  zoneConferenceShort: "1F Meeting",
  zoneBasementEverydayShort: "B1 Energy",
  zoneBasementEngineeringShort: "B1 Compute",
});
