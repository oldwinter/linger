import { defineMessages } from "@/i18n/messages";

export const desktopRollbackMessages = defineMessages("desktopRollback", {
  action: "Roll back to {version}",
  activeOpsVersion:
    "Wait for running tasks and voice sessions to finish before rolling back to {version}.",
  candidate: "Local rollback candidate",
  changes: "Updates from {from} to {to}",
  denylisted:
    "The version saved for rollback on this computer failed a startup check.",
  denylistedVersion: "Version {version} failed a startup check.",
  different:
    "The version kept on this computer differs from the one you upgraded from.",
  empty: "None",
  integrity:
    "The local copy failed verification. Download the version you need from the official release page.",
  integrityVersion:
    "The local copy of {version} failed verification. Download the version you need from the official release page.",
  invalidRequest: "Only the local rollback candidate can be selected.",
  noCandidate: "No rollback candidate was found on this computer.",
  restoreFailed: "The version saved for rollback could not be restored.",
  schema:
    "The local database is incompatible with the version saved for rollback on this computer. Automatic rollback is disabled to protect your data.",
  schemaVersion:
    "The local database is incompatible with {version}. Automatic rollback is disabled to protect your data.",
  shell:
    "The version saved for rollback on this computer is incompatible with the installed LingerX desktop app. Download the matching installer from the official release page.",
  shellVersion:
    "Version {version} is incompatible with the installed LingerX desktop app. Download the matching installer from the official release page.",
  unavailableVersion: "Cannot roll back to {version} right now.",
  unknownFailure: "Could not complete the rollback.",
  unsafeVersion:
    "Automatic rollback to {version} is disabled because LingerX can’t confirm it’s safe. Keep the current version or restore from an external backup.",
  updateBusyVersion:
    "Wait until the active update completes or is canceled before rolling back to {version}.",
});
