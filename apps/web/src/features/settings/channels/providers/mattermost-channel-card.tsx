import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useState, type ReactNode } from "react";

import { normalizeTrimmedString } from "../channel-payload-guards";
import type { ChannelSetupStep } from "../channel-setup-guide";
import {
  mattermostBindingErrorHint,
  mattermostErrorMessage,
} from "../channel-status";
import {
  TokenPairingChannelCard,
  type TokenPairingCardCopy,
} from "../token-pairing-channel-card";
import { mattermostChannelMessages as mm } from "./mattermost.messages";
import { useT } from "@/i18n/use-translation";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

export function MattermostChannelCard({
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
  const [serverUrl, setServerUrl] = useState("");
  const [allowPrivate, setAllowPrivate] = useState(false);
  const [allowPrivateTouched, setAllowPrivateTouched] = useState(false);
  const steps: readonly ChannelSetupStep[] = [
    { title: t(mm.guideStep1Title), description: t(mm.guideStep1Description) },
    { title: t(mm.guideStep2Title), description: t(mm.guideStep2Description) },
    { title: t(mm.guideStep3Title), description: t(mm.guideStep3Description) },
  ];
  const copy: TokenPairingCardCopy = {
    name: t(mm.name),
    switchLabel: t(mm.useMattermost),
    unconfiguredSubtitle: t(mm.unconfiguredSubtitle),
    guideTitle: t(mm.guideTitle),
    guideDuration: t(mm.guideDuration),
    tokenLabel: t(mm.tokenLabel),
    tokenPlaceholder: t(mm.tokenPlaceholder),
    tokenPrivacyHint: t(mm.tokenPrivacyHint),
    showTokenLabel: t(mm.showToken),
    hideTokenLabel: t(mm.hideToken),
    testConnection: t(mm.testConnection),
    testingConnection: t(mm.testingConnection),
    formatTestSuccess: (res) =>
      t(mm.testSuccess, {
        label: normalizeTrimmedString(res?.display_label) || t(mm.name),
      }),
    saveAndGenerateCode: t(mm.saveAndGenerateCode),
    savingConfig: t(mm.savingConfig),
    cancelUpdateToken: t(mm.cancelUpdateToken),
    pairingCodeHeading: t(mm.pairingCodeHeading),
    formatPairingInstructions: () => t(mm.pairingCodeInstructions),
    copyCode: t(mm.copyCode),
    copied: t(mm.copied),
    formatExpiresIn: (min, sec) => t(mm.expiresIn, { min, sec }),
    codeExpired: t(mm.codeExpired),
    codeActiveHidden: t(mm.codeActiveHidden),
    codeNeeded: t(mm.codeNeeded),
    codeLocked: t(mm.codeLocked),
    formatAttemptsRemaining: (count) =>
      t(mm.attemptsRemaining, { count: String(count) }),
    generateNewCode: t(mm.generateNewCode),
    generatingCode: t(mm.generatingCode),
    botAccountLabel: t(mm.botAccountLabel),
    ownerAccountLabel: t(mm.ownerAccountLabel),
    copyOwnerId: t(mm.copyOwnerId),
    repairTitle: t(mm.repairTitle),
    repairDescription: t(mm.repairDescription),
    repairAction: t(mm.repairAction),
    updateTokenTitle: t(mm.updateTokenTitle),
    updateTokenDescription: t(mm.updateTokenDescription),
    updateTokenAction: t(mm.updateTokenAction),
    disconnectTitle: t(mm.disconnectTitle),
    disconnectDescription: t(mm.disconnectDescription),
    disconnectAction: t(mm.disconnectAction),
    disconnecting: t(mm.disconnecting),
    errorAirgapBlocked: t(mm.errorAirgapBlocked),
    actionFailed: t(mm.actionFailed),
  };
  return (
    <TokenPairingChannelCard
      available={available}
      binding={binding}
      bindingErrorHint={(current, airgap) =>
        mattermostBindingErrorHint(current, t, airgap)
      }
      config={
        binding && !allowPrivateTouched
          ? {}
          : { allow_private_network: allowPrivate }
      }
      configFields={
        <div className="flex flex-col gap-3">
          <label
            className="flex flex-col gap-1.5 text-sm font-medium text-foreground"
            htmlFor="mattermost-server-url"
          >
            {t(mm.serverUrlLabel)}
            <input
              autoComplete="url"
              className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-sm"
              id="mattermost-server-url"
              onChange={(event) => setServerUrl(event.target.value)}
              placeholder={t(mm.serverUrlPlaceholder)}
              value={serverUrl}
            />
          </label>
          <label className="flex items-start gap-2 text-xs text-muted-foreground">
            <input
              checked={allowPrivate}
              onChange={(event) => {
                setAllowPrivateTouched(true);
                setAllowPrivate(event.target.checked);
              }}
              type="checkbox"
            />{" "}
            <span>
              {t(mm.allowPrivateLabel)}
              <br />
              <span className="text-app-warning">{t(mm.privateWarning)}</span>
            </span>
          </label>
        </div>
      }
      credentials={{ server_url: serverUrl }}
      credentialKey="access_token"
      copy={copy}
      defaultOpen={defaultOpen}
      headerAction={headerAction}
      loading={loading}
      mapErrorCode={(code) => mattermostErrorMessage(code, t)}
      provider="mattermost"
      setupSteps={steps}
      allowEmptyConfiguredToken
    />
  );
}
