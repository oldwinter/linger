import { defineMessages } from "@/i18n/messages";

export const desktopRollbackMessages = defineMessages("desktopRollback", {
  action: "Roll back to {version}",
  blocked: "Cannot roll back to {version}. {reason}",
  candidate: "Local rollback candidate",
  changes: "Updates from {from} to {to}",
  denylisted: "This version failed a startup check.",
  different:
    "The version kept on this computer differs from the one you upgraded from.",
  empty: "None listed",
  failed:
    "The requested version could not be restored. Local data and conversation history remain unchanged.",
  integrity:
    "The local copy failed verification. Download the version you need from the official release page.",
  invalidRequest: "Only the local rollback candidate can be selected.",
  noCandidate: "No rollback candidate was found on this computer.",
  schema:
    "The local database is incompatible with {version}. Automatic rollback is disabled to protect your data.",
  shell:
    "This version is incompatible with the installed LingerX desktop app. Download the matching installer from the official release page.",
  thisVersion: "this version",
});
