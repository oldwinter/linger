import { defineMessages } from "@/i18n/messages";

export const uxStateIsolationMessages = defineMessages("uxStateIsolation", {
  teamBotPrivateLoadError: "Unable to load private 1:1 session.",
  teamBotKnowledgeLoadError: "Unable to load shared team knowledge.",
  teamBotLeakAuditLoadError: "Unable to load anti-leak audit log.",
  ssoEditProviderTitle: "Edit OIDC Provider",
  policyRemoteUpdatedNotice:
    "Organization policy changed on the server while you have unsaved edits. Save to overwrite or reload the latest policy.",
  policyReloadLatestAction: "Reload latest",
  shieldOrgLockedBadge: "Org locked",
  shieldMutationFailed: "Unable to update Privacy Airlock setting.",
  shieldPurgeFailed:
    "Unable to clear local Privacy Airlock vault. Local receipts were kept.",
  shieldDecisionFailed: "Unable to submit Privacy Airlock decision.",
  dismissSecretAction: "Hide secret",
});
