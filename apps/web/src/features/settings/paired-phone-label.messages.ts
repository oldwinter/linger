import { defineMessages } from "@/i18n/messages";

export const pairedPhoneMessages = defineMessages("pairedPhoneLabel", {
  pairing: "Pairing {code}",
  target: "{name} · {pairing}",
  approve: "Approve {target}",
  remove: "Remove {target}",
  cancelRemove: "Cancel removal of {target}",
  revoke: "Revoke {target}",
  cancelRevoke: "Cancel revocation of {target}",
  confirmRevoke: "Confirm revoke for {target}",
  unknownLastSeen: "Last seen unavailable",
});
