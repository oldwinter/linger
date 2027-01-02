import type { components } from "@linger/wire-contracts/teamhub-public/types";
import type { ReactNode } from "react";

import { useT } from "@/i18n/use-translation";

import { normalizeTrimmedString } from "../channel-payload-guards";
import type { ChannelSetupStep } from "../channel-setup-guide";
import {
  discordBindingErrorHint,
  discordErrorMessage,
} from "../channel-status";
import {
  TokenPairingChannelCard,
  type TokenPairingCardCopy,
} from "../token-pairing-channel-card";
import { discordChannelMessages as dm } from "./discord.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

const DISCORD_DEVELOPER_PORTAL_URL =
  "https://discord.com/developers/applications";

/**
 * Settings › Channels › Discord card:
 * 30-second beginner Developer Portal guide (with highlighted Message Content Intent step),
 * connectivity test, encrypted Bot Token save, one-time 6-char owner pairing code with
 * countdown, Air-Gapped Mode pause state, and 4014 diagnostic guidance.
 */
export function DiscordChannelCard({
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

  const setupSteps: readonly ChannelSetupStep[] = [
    {
      title: t(dm.guideStep1Title),
      description: t(dm.guideStep1Description),
      linkHref: DISCORD_DEVELOPER_PORTAL_URL,
      linkLabel: t(dm.guideStep1Link),
    },
    {
      title: t(dm.guideStep2Title),
      description: t(dm.guideStep2Description),
      highlight: true,
      highlightBadge: t(dm.guideStep2Badge),
    },
    {
      title: t(dm.guideStep3Title),
      description: t(dm.guideStep3Description),
    },
  ];

  const copy: TokenPairingCardCopy = {
    name: t(dm.name),
    switchLabel: t(dm.useDiscord),
    unconfiguredSubtitle: t(dm.unconfiguredSubtitle),
    guideTitle: t(dm.guideTitle),
    guideDuration: t(dm.guideDuration),
    tokenLabel: t(dm.tokenLabel),
    tokenPlaceholder: t(dm.tokenPlaceholder),
    tokenPrivacyHint: t(dm.tokenPrivacyHint),
    showTokenLabel: t(dm.showToken),
    hideTokenLabel: t(dm.hideToken),
    testConnection: t(dm.testConnection),
    testingConnection: t(dm.testingConnection),
    formatTestSuccess: (res) => {
      const username = normalizeTrimmedString(res?.bot_username);
      if (username) return t(dm.testSuccess, { username });
      return t(dm.testSuccessNoUsername, {
        label: normalizeTrimmedString(res?.display_label) || t(dm.name),
      });
    },
    saveAndGenerateCode: t(dm.saveAndGenerateCode),
    savingConfig: t(dm.savingConfig),
    cancelUpdateToken: t(dm.cancelUpdateToken),
    pairingCodeHeading: t(dm.pairingCodeHeading),
    formatPairingInstructions: (username) => {
      const cleanUsername = normalizeTrimmedString(username);
      return cleanUsername
        ? t(dm.pairingCodeInstructions, { username: cleanUsername })
        : t(dm.pairingCodeInstructionsGeneric);
    },
    copyCode: t(dm.copyCode),
    copied: t(dm.copied),
    formatExpiresIn: (min, sec) => t(dm.expiresIn, { min, sec }),
    codeExpired: t(dm.codeExpired),
    codeActiveHidden: t(dm.codeActiveHidden),
    codeNeeded: t(dm.codeNeeded),
    codeLocked: t(dm.codeLocked),
    formatAttemptsRemaining: (count) =>
      t(dm.attemptsRemaining, { count: String(count) }),
    generateNewCode: t(dm.generateNewCode),
    generatingCode: t(dm.generatingCode),
    botAccountLabel: t(dm.botAccountLabel),
    ownerAccountLabel: t(dm.ownerAccountLabel),
    copyOwnerId: t(dm.copyOwnerId),
    repairTitle: t(dm.repairTitle),
    repairDescription: t(dm.repairDescription),
    repairAction: t(dm.repairAction),
    updateTokenTitle: t(dm.updateTokenTitle),
    updateTokenDescription: t(dm.updateTokenDescription),
    updateTokenAction: t(dm.updateTokenAction),
    disconnectTitle: t(dm.disconnectTitle),
    disconnectDescription: t(dm.disconnectDescription),
    disconnectAction: t(dm.disconnectAction),
    disconnecting: t(dm.disconnecting),
    errorAirgapBlocked: t(dm.errorAirgapBlocked),
    actionFailed: t(dm.actionFailed),
  };

  return (
    <TokenPairingChannelCard
      available={available}
      binding={binding}
      bindingErrorHint={(b, airgap) => discordBindingErrorHint(b, t, airgap)}
      copy={copy}
      defaultOpen={defaultOpen}
      headerAction={headerAction}
      externalBotLink={{
        href: DISCORD_DEVELOPER_PORTAL_URL,
        label: t(dm.openPortalLink),
      }}
      loading={loading}
      mapErrorCode={(code) => discordErrorMessage(code, t)}
      provider="discord"
      setupSteps={setupSteps}
    />
  );
}
