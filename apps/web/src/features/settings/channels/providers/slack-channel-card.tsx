import { Copy01Icon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { normalizeTrimmedString } from "../channel-payload-guards";
import type { ChannelSetupStep } from "../channel-setup-guide";
import { slackBindingErrorHint, slackErrorMessage } from "../channel-status";
import {
  TokenPairingChannelCard,
  type TokenPairingCardCopy,
} from "../token-pairing-channel-card";
import { slackChannelMessages as sm } from "./slack.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];

export const SLACK_APP_MANIFEST = JSON.stringify(
  {
    display_information: { name: "LingerX" },
    features: { bot_user: { display_name: "LingerX", always_online: false } },
    oauth_config: {
      scopes: {
        bot: [
          "im:history",
          "im:read",
          "im:write",
          "chat:write",
          "files:read",
          "files:write",
        ],
      },
    },
    settings: {
      event_subscriptions: { bot_events: ["message.im"] },
      interactivity: { is_enabled: true },
      socket_mode_enabled: true,
    },
  },
  null,
  2,
);

export function SlackChannelCard({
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
  const [appToken, setAppToken] = useState("");
  const [manifestCopied, setManifestCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const bindingId = binding?.id;
  useEffect(() => {
    if (bindingId) setAppToken("");
  }, [bindingId]);
  const setupSteps: readonly ChannelSetupStep[] = [
    {
      title: t(sm.guideStep1Title),
      description: t(sm.guideStep1Description),
      linkHref: "https://api.slack.com/apps",
      linkLabel: t(sm.guideStep1Link),
    },
    {
      title: t(sm.guideStep2Title),
      description: t(sm.guideStep2Description),
      highlight: true,
      highlightBadge: "xapp- + xoxb-",
    },
    { title: t(sm.guideStep3Title), description: t(sm.guideStep3Description) },
  ];
  const copy: TokenPairingCardCopy = {
    name: t(sm.name),
    switchLabel: t(sm.useSlack),
    unconfiguredSubtitle: t(sm.unconfiguredSubtitle),
    guideTitle: t(sm.guideTitle),
    guideDuration: t(sm.guideDuration),
    tokenLabel: t(sm.botTokenLabel),
    tokenPlaceholder: t(sm.botTokenPlaceholder),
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
  function copyManifest() {
    void writeClipboardText(SLACK_APP_MANIFEST)
      .then(() => {
        setManifestCopied(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(
          () => setManifestCopied(false),
          1500,
        );
      })
      .catch(() => undefined);
  }
  return (
    <TokenPairingChannelCard
      available={available}
      binding={binding}
      bindingErrorHint={(current, airgap) =>
        slackBindingErrorHint(current, t, airgap)
      }
      config={{}}
      configFields={
        <>
          <div className="flex flex-col gap-1.5">
            <label
              className="text-sm font-medium text-foreground"
              htmlFor="slack-app-token"
            >
              {t(sm.appTokenLabel)}
            </label>
            <input
              autoComplete="off"
              className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id="slack-app-token"
              onChange={(event) => setAppToken(event.target.value)}
              placeholder={t(sm.appTokenPlaceholder)}
              spellCheck={false}
              type="password"
              value={appToken}
            />
          </div>
          <Button
            onClick={copyManifest}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Copy01Icon} size={14} />
            {manifestCopied ? t(sm.manifestCopied) : t(sm.manifestButton)}
          </Button>
        </>
      }
      credentials={{ app_token: appToken }}
      credentialKey="bot_token"
      copy={copy}
      defaultOpen={defaultOpen}
      headerAction={headerAction}
      externalBotLink={{
        href: "https://api.slack.com/apps",
        label: t(sm.openPortalLink),
      }}
      loading={loading}
      mapErrorCode={(code) => slackErrorMessage(code, t)}
      provider="slack"
      setupSteps={setupSteps}
    />
  );
}
