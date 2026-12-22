import { defineMessages } from "@/i18n/messages";

/**
 * Fork-owned Live Center 7-day failure distribution labels and accessible
 * summary templates (backed by `lingerx/live-center-failure-codes.zh-CN.json`).
 */
export const liveCenterFailureCodesMessages = defineMessages(
  "liveCenterFailureCodesLingerx",
  {
    failureCodeAirgapCloudModelBlocked: "Cloud model blocked",
    failureCodeByokAuthenticationFailed: "BYOK auth failed",
    failureCodeCleanupUnconfirmed: "Cleanup unconfirmed",
    failureCodeComputerUnavailable: "Computer unavailable",
    failureCodeExecutionOutcomeUnknown: "Outcome unknown",
    failureCodeLocalModelUnavailable: "Local model unavailable",
    failureCodeModelGatewayUnavailable: "Model gateway unavailable",
    failureCodeModelServiceError: "Model service error",
    failureCodeProtocolIncompatible: "Protocol incompatible",
    failureCodeProviderError: "Provider error",
    failureCodeReplyNotSent: "Reply not sent",
    failureCodeReplyUndelivered: "Reply undelivered",
    failureCodeResponseTooLarge: "Response too large",
    failureCodeSessionNotFound: "Session not found",
    failureDistributionAriaItem: "{label} {count}",
    failureDistributionAriaSeparator: ", ",
    failureDistributionAriaSummary:
      "7-day failed runs grouped by error code: {summary}",
    failureDistributionSegmentTitle: "{label}: {count} ({code})",
  },
);
