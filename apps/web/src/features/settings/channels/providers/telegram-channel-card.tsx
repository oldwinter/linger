import type { components } from "@linger/wire-contracts/teamhub-public/types";
import type { ReactNode } from "react";

import { useT } from "@/i18n/use-translation";

import type { ChannelSetupStep } from "../channel-setup-guide";
import {
  telegramBindingErrorHint,
  telegramErrorMessage,
} from "../channel-status";
import {
  TokenPairingChannelCard,
  type TokenPairingCardCopy,
} from "../token-pairing-channel-card";
import { telegramChannelMessages as tm } from "./telegram.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

const BOTFATHER_URL = "https://t.me/BotFather";

function telegramLinkForUsername(username: unknown): string | undefined {
  if (typeof username !== "string") return undefined;
  const clean = username.replace(/^@+/, "").trim();
  if (!clean || !/^[A-Za-z0-9_]{3,64}$/.test(clean)) return undefined;
  return `https://t.me/${clean}`;
}

/**
 * Settings › Channels › Telegram card:
 * 30-second beginner BotFather guide, connectivity test, encrypted token save,
 * one-time 6-character owner pairing code with countdown, and pause/re-pair/disconnect.
 */
export function TelegramChannelCard({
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
  const safeBotUsername =
    typeof binding?.bot_username === "string" && binding.bot_username.trim()
      ? binding.bot_username
      : undefined;
  const botLink = telegramLinkForUsername(safeBotUsername);

  const setupSteps: readonly ChannelSetupStep[] = [
    {
      title: t(tm.guideStep1Title),
      description: t(tm.guideStep1Description),
      linkHref: BOTFATHER_URL,
      linkLabel: t(tm.guideStep1Link),
    },
    {
      title: t(tm.guideStep2Title),
      description: t(tm.guideStep2Description),
    },
    {
      title: t(tm.guideStep3Title),
      description: t(tm.guideStep3Description),
    },
  ];

  const copy: TokenPairingCardCopy = {
    name: t(tm.name),
    switchLabel: t(tm.useTelegram),
    unconfiguredSubtitle: t(tm.unconfiguredSubtitle),
    guideTitle: t(tm.guideTitle),
    guideDuration: t(tm.guideDuration),
    tokenLabel: t(tm.tokenLabel),
    tokenPlaceholder: t(tm.tokenPlaceholder),
    tokenPrivacyHint: t(tm.tokenPrivacyHint),
    showTokenLabel: t(tm.showToken),
    hideTokenLabel: t(tm.hideToken),
    testConnection: t(tm.testConnection),
    testingConnection: t(tm.testingConnection),
    formatTestSuccess: (res) =>
      typeof res?.bot_username === "string" && res.bot_username.trim()
        ? t(tm.testSuccess, { username: res.bot_username })
        : t(tm.testSuccessNoUsername, {
            label:
              typeof res?.display_label === "string" && res.display_label.trim()
                ? res.display_label
                : t(tm.name),
          }),
    saveAndGenerateCode: t(tm.saveAndGenerateCode),
    savingConfig: t(tm.savingConfig),
    cancelUpdateToken: t(tm.cancelUpdateToken),
    pairingCodeHeading: t(tm.pairingCodeHeading),
    formatPairingInstructions: (username) =>
      typeof username === "string" && username.trim()
        ? t(tm.pairingCodeInstructions, { username })
        : t(tm.pairingCodeInstructionsGeneric),
    copyCode: t(tm.copyCode),
    copied: t(tm.copied),
    formatExpiresIn: (min, sec) => t(tm.expiresIn, { min, sec }),
    codeExpired: t(tm.codeExpired),
    codeActiveHidden: t(tm.codeActiveHidden),
    codeNeeded: t(tm.codeNeeded),
    codeLocked: t(tm.codeLocked),
    formatAttemptsRemaining: (count) =>
      t(tm.attemptsRemaining, { count: String(count) }),
    generateNewCode: t(tm.generateNewCode),
    generatingCode: t(tm.generatingCode),
    botAccountLabel: t(tm.botAccountLabel),
    ownerAccountLabel: t(tm.ownerAccountLabel),
    copyOwnerId: t(tm.copyOwnerId),
    repairTitle: t(tm.repairTitle),
    repairDescription: t(tm.repairDescription),
    repairAction: t(tm.repairAction),
    updateTokenTitle: t(tm.updateTokenTitle),
    updateTokenDescription: t(tm.updateTokenDescription),
    updateTokenAction: t(tm.updateTokenAction),
    disconnectTitle: t(tm.disconnectTitle),
    disconnectDescription: t(tm.disconnectDescription),
    disconnectAction: t(tm.disconnectAction),
    disconnecting: t(tm.disconnecting),
    errorAirgapBlocked: t(tm.errorAirgapBlocked),
    actionFailed: t(tm.actionFailed),
  };

  return (
    <TokenPairingChannelCard
      available={available}
      binding={binding}
      bindingErrorHint={(b, airgap) => telegramBindingErrorHint(b, t, airgap)}
      copy={copy}
      defaultOpen={defaultOpen}
      headerAction={headerAction}
      externalBotLink={
        botLink && safeBotUsername
          ? {
              href: botLink,
              label: t(tm.openBotInTelegram, {
                username: safeBotUsername,
              }),
            }
          : undefined
      }
      loading={loading}
      mapErrorCode={(code) => telegramErrorMessage(code, t)}
      provider="telegram"
      setupSteps={setupSteps}
    />
  );
}
