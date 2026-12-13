import { defineMessages } from "@/i18n/messages";

export const airgapCapsuleMessages = defineMessages("airgapCapsule", {
  capsuleLocked: "Air-Gapped",
  capsuleLockedBlocked: "Air-Gapped · {count} blocked",
  capsuleUnlocked: "Local Lock",
  capsuleAriaLabel: "Air-Gapped Mode status and controls",
  commandToggleTitle: "Toggle Air-Gapped Mode",
  commandToggleOnDetail:
    "Hard-lock LingerX to local loopback (0 bytes off-device)",
  commandToggleOffDetail:
    "Currently hard-locked · turn off to resume normal network access",
});
