import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useEffect, useState, type ReactNode } from "react";

import { useT } from "@/i18n/use-translation";
import { Select, SelectItem } from "@/components/ui/select";

import { normalizeTrimmedString } from "../channel-payload-guards";
import type { ChannelSetupStep } from "../channel-setup-guide";
import { feishuBindingErrorHint, feishuErrorMessage } from "../channel-status";
import {
  TokenPairingChannelCard,
  type TokenPairingCardCopy,
} from "../token-pairing-channel-card";
import { feishuChannelMessages as fm } from "./feishu.messages";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type Region = "feishu" | "lark";

const OPEN_PLATFORM: Record<Region, string> = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
};

export function feishuRegionFromBinding(
  binding: IMChannelBinding | undefined,
): Region {
  return binding?.region === "lark" ? "lark" : "feishu";
}

export function feishuPortalForRegion(region: Region): string {
  return OPEN_PLATFORM[region];
}

export function FeishuChannelCard({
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
  const savedRegion = feishuRegionFromBinding(binding);
  const [region, setRegion] = useState<Region>(savedRegion);
  useEffect(() => {
    setRegion(savedRegion);
  }, [binding?.id, savedRegion]);
  const [appId, setAppId] = useState("");
  const portal = feishuPortalForRegion(region);
  const setupSteps: readonly ChannelSetupStep[] = [
    {
      title: t(fm.guideStep1Title),
      description: t(fm.guideStep1Description),
      linkHref: portal,
      linkLabel: t(fm.guideStep1Link),
    },
    { title: t(fm.guideStep2Title), description: t(fm.guideStep2Description) },
    {
      title: t(fm.guideStep3Title),
      description: t(fm.guideStep3Description),
      highlight: true,
      highlightBadge: t(fm.guideStep3Badge),
    },
    { title: t(fm.guideStep4Title), description: t(fm.guideStep4Description) },
  ];
  const copy: TokenPairingCardCopy = {
    name: t(fm.name),
    switchLabel: t(fm.useFeishu),
    unconfiguredSubtitle: t(fm.unconfiguredSubtitle),
    guideTitle: t(fm.guideTitle),
    guideDuration: t(fm.guideDuration),
    tokenLabel: t(fm.appSecretLabel),
    tokenPlaceholder: t(fm.appSecretPlaceholder),
    tokenPrivacyHint: t(fm.tokenPrivacyHint),
    showTokenLabel: t(fm.showToken),
    hideTokenLabel: t(fm.hideToken),
    testConnection: t(fm.testConnection),
    testingConnection: t(fm.testingConnection),
    formatTestSuccess: (res) =>
      t(fm.testSuccess, {
        label: normalizeTrimmedString(res?.display_label) || t(fm.name),
        region: region === "lark" ? "larksuite.com" : "feishu.cn",
      }),
    saveAndGenerateCode: t(fm.saveAndGenerateCode),
    savingConfig: t(fm.savingConfig),
    cancelUpdateToken: t(fm.cancelUpdateToken),
    pairingCodeHeading: t(fm.pairingCodeHeading),
    formatPairingInstructions: () => t(fm.pairingCodeInstructions),
    copyCode: t(fm.copyCode),
    copied: t(fm.copied),
    formatExpiresIn: (min, sec) => t(fm.expiresIn, { min, sec }),
    codeExpired: t(fm.codeExpired),
    codeActiveHidden: t(fm.codeActiveHidden),
    codeNeeded: t(fm.codeNeeded),
    codeLocked: t(fm.codeLocked),
    formatAttemptsRemaining: (count) =>
      t(fm.attemptsRemaining, { count: String(count) }),
    generateNewCode: t(fm.generateNewCode),
    generatingCode: t(fm.generatingCode),
    botAccountLabel: t(fm.botAccountLabel),
    ownerAccountLabel: t(fm.ownerAccountLabel),
    copyOwnerId: t(fm.copyOwnerId),
    repairTitle: t(fm.repairTitle),
    repairDescription: t(fm.repairDescription),
    repairAction: t(fm.repairAction),
    updateTokenTitle: t(fm.updateTokenTitle),
    updateTokenDescription: t(fm.updateTokenDescription),
    updateTokenAction: t(fm.updateTokenAction),
    disconnectTitle: t(fm.disconnectTitle),
    disconnectDescription: t(fm.disconnectDescription),
    disconnectAction: t(fm.disconnectAction),
    disconnecting: t(fm.disconnecting),
    errorAirgapBlocked: t(fm.errorAirgapBlocked),
    actionFailed: t(fm.actionFailed),
  };
  return (
    <TokenPairingChannelCard
      available={available}
      binding={binding}
      bindingErrorHint={(current, airgap) =>
        feishuBindingErrorHint(current, t, airgap)
      }
      config={{ region }}
      configFields={
        <>
          <div className="flex flex-col gap-1.5">
            <label
              className="text-sm font-medium text-foreground"
              htmlFor="feishu-region"
            >
              {t(fm.regionLabel)}
            </label>
            <Select
              aria-label={t(fm.regionLabel)}
              className="w-full"
              id="feishu-region"
              onValueChange={(value) => setRegion(value as Region)}
              value={region}
            >
              <SelectItem value="feishu">{t(fm.regionFeishu)}</SelectItem>
              <SelectItem value="lark">{t(fm.regionLark)}</SelectItem>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <label
              className="text-sm font-medium text-foreground"
              htmlFor="feishu-app-id"
            >
              {t(fm.appIdLabel)}
            </label>
            <input
              autoComplete="off"
              className="h-9 rounded-lg border border-border bg-background px-3 font-mono text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id="feishu-app-id"
              onChange={(event) => setAppId(event.target.value)}
              placeholder={t(fm.appIdPlaceholder)}
              spellCheck={false}
              value={appId}
            />
          </div>
        </>
      }
      credentials={{ app_id: appId }}
      credentialKey="app_secret"
      copy={copy}
      defaultOpen={defaultOpen}
      headerAction={headerAction}
      externalBotLink={{ href: portal, label: t(fm.openPortalLink) }}
      loading={loading}
      mapErrorCode={(code) => feishuErrorMessage(code, t)}
      provider="feishu"
      setupSteps={setupSteps}
    />
  );
}
