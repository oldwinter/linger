import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useEffect, useState, type ReactNode } from "react";

import { normalizeTrimmedString } from "../channel-payload-guards";
import type { ChannelSetupStep } from "../channel-setup-guide";
import {
  dingtalkBindingErrorHint,
  dingtalkErrorMessage,
} from "../channel-status";
import {
  TokenPairingChannelCard,
  type TokenPairingCardCopy,
} from "../token-pairing-channel-card";
import { useT } from "@/i18n/use-translation";
import { dingtalkChannelMessages as sm } from "./dingtalk.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

export function DingTalkChannelCard({
  available,
  binding,
  defaultOpen = false,
  headerAction,
  loading,
}: {
  readonly available: boolean;
  readonly binding: IMChannelBinding | undefined;
  readonly defaultOpen?: boolean;
  readonly headerAction?: ReactNode;
  readonly loading: boolean;
}) {
  const t = useT();
  const [clientId, setClientId] = useState("");
  const [cardTemplateId, setCardTemplateId] = useState("");
  useEffect(() => {
    if (binding?.id) {
      // The public binding exposes the safe bot identifier, while the secret
      // remains write-only. Keep the optional card template in local state so
      // entering edit mode with a blank secret cannot clear it on save.
      setClientId(normalizeTrimmedString(binding.bot_username));
    }
  }, [binding?.bot_username, binding?.id]);
  const copy: TokenPairingCardCopy = {
    name: t(sm.name),
    switchLabel: t(sm.useDingTalk),
    unconfiguredSubtitle: t(sm.unconfiguredSubtitle),
    guideTitle: t(sm.guideTitle),
    guideDuration: t(sm.guideDuration),
    tokenLabel: t(sm.clientSecretLabel),
    tokenPlaceholder: t(sm.clientSecretPlaceholder),
    tokenPrivacyHint: t(sm.tokenPrivacyHint),
    showTokenLabel: t(sm.showToken),
    hideTokenLabel: t(sm.hideToken),
    testConnection: t(sm.testConnection),
    testingConnection: t(sm.testingConnection),
    formatTestSuccess: (res) =>
      t(sm.testSuccess, {
        label: normalizeTrimmedString(res?.display_label) || t(sm.name),
      }),
    saveAndGenerateCode: t(sm.saveAndGenerateCode),
    savingConfig: t(sm.savingConfig),
    cancelUpdateToken: t(sm.cancelUpdateToken),
    pairingCodeHeading: t(sm.pairingCodeHeading),
    formatPairingInstructions: () => t(sm.pairingCodeInstructions),
    copyCode: t(sm.copyCode),
    copied: t(sm.copied),
    formatExpiresIn: (min, sec) => t(sm.expiresIn, { min, sec }),
    codeExpired: t(sm.codeExpired),
    codeActiveHidden: t(sm.codeActiveHidden),
    codeNeeded: t(sm.codeNeeded),
    codeLocked: t(sm.codeLocked),
    formatAttemptsRemaining: (count) =>
      t(sm.attemptsRemaining, { count: String(count) }),
    generateNewCode: t(sm.generateNewCode),
    generatingCode: t(sm.generatingCode),
    botAccountLabel: t(sm.botAccountLabel),
    ownerAccountLabel: t(sm.ownerAccountLabel),
    copyOwnerId: t(sm.copyOwnerId),
    repairTitle: t(sm.repairTitle),
    repairDescription: t(sm.repairDescription),
    repairAction: t(sm.repairAction),
    updateTokenTitle: t(sm.updateTokenTitle),
    updateTokenDescription: t(sm.updateTokenDescription),
    updateTokenAction: t(sm.updateTokenAction),
    disconnectTitle: t(sm.disconnectTitle),
    disconnectDescription: t(sm.disconnectDescription),
    disconnectAction: t(sm.disconnectAction),
    disconnecting: t(sm.disconnecting),
    errorAirgapBlocked: t(sm.errorAirgapBlocked),
    actionFailed: t(sm.actionFailed),
  };
  const setupSteps: readonly ChannelSetupStep[] = [
    {
      title: t(sm.guideStep1Title),
      description: t(sm.guideStep1Description),
      linkHref: "https://open.dingtalk.com/document/orgapp/stream-mode",
      linkLabel: t(sm.guideStep1Link),
    },
    {
      title: t(sm.guideStep2Title),
      description: t(sm.guideStep2Description),
      highlight: true,
      highlightBadge: "Client ID + Secret",
    },
    { title: t(sm.guideStep3Title), description: t(sm.guideStep3Description) },
  ];
  return (
    <TokenPairingChannelCard
      available={available}
      binding={binding}
      bindingErrorHint={(current, airgap) =>
        dingtalkBindingErrorHint(current, t, airgap)
      }
      config={cardTemplateId ? { card_template_id: cardTemplateId } : {}}
      configFields={
        <>
          <div className="flex flex-col gap-1.5">
            <label
              className="text-sm font-medium text-foreground"
              htmlFor="dingtalk-client-id"
            >
              {t(sm.clientIdLabel)}
            </label>
            <input
              autoComplete="off"
              className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id="dingtalk-client-id"
              onChange={(event) => setClientId(event.target.value)}
              placeholder={t(sm.clientIdPlaceholder)}
              spellCheck={false}
              type="text"
              value={clientId}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label
              className="text-sm font-medium text-foreground"
              htmlFor="dingtalk-card-template-id"
            >
              {t(sm.cardTemplateIdLabel)}
            </label>
            <input
              autoComplete="off"
              className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id="dingtalk-card-template-id"
              onChange={(event) => setCardTemplateId(event.target.value)}
              placeholder={t(sm.cardTemplateIdPlaceholder)}
              spellCheck={false}
              type="text"
              value={cardTemplateId}
            />
          </div>
        </>
      }
      credentials={{ client_id: clientId }}
      credentialKey="client_secret"
      copy={copy}
      defaultOpen={defaultOpen}
      headerAction={headerAction}
      externalBotLink={{
        href: "https://open.dingtalk.com/document/orgapp/stream-mode",
        label: t(sm.openPortalLink),
      }}
      loading={loading}
      mapErrorCode={(code) => dingtalkErrorMessage(code, t)}
      provider="dingtalk"
      setupSteps={setupSteps}
      allowEmptyCredentialOnEdit
    />
  );
}
