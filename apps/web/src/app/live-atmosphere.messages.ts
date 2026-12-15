import { defineMessages } from "@/i18n/messages";

export const liveAtmosphereMessages = defineMessages("liveAtmosphere", {
  title: "Live atmosphere",
  hint: "Subtle low-saturation sky glow computed offline from local time or an optional city. Pure Black theme stays flat.",
  offlineNotice:
    "100% offline solar calculation · zero location or network calls.",
  toggleLabel: "Ambient sky glow",
  statusOn: "On",
  statusOff: "Off",
  suppressedByBlack: "Paused on Pure Black theme",
  phaseLabel: "Sky phase",
  phaseAuto: "Auto",
  phaseDawn: "Dawn",
  phaseNoon: "Noon",
  phaseDusk: "Dusk",
  phaseNight: "Night",
  locationLabel: "Solar reference",
  localClockOption: "Local time (offline)",
  syncWorldRadioLabel: "Sync with World Radio",
  syncWorldRadioHint:
    "Gently shift the sky glow to match the tuned World Radio city while playing.",
  worldRadioSyncPill: "Sky sync · {phase}",
  worldRadioSyncOffPill: "Sky sync off",
  sourceLocal: "Local time",
  sourceManual: "Pinned",
  sourceWorldRadio: "World Radio · {city}",
  menuToggleOn: "Live atmosphere: On ({phase})",
  menuToggleOff: "Live atmosphere: Off",
});
