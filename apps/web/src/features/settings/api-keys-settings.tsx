import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { COMPOSIO_LOGO_URL } from "@/features/apps/app-icon-registry";
import { AppLogo, AppLogoTile } from "@/features/apps/app-logo";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { ComposioKeyDialog } from "@/features/apps/provider-key-form";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { uxHubs2165Messages as hubs } from "@/i18n/ux-hubs-2165.messages";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages } from "./account-settings.messages";
import { SettingRow, SettingsCard } from "./settings-ui";

/** Composio serves its own mark the same way it serves connector logos. */

/** The connector provider key embedded in Connectors (and legacy Services / Third party); voice providers are managed in Voice settings. */
export function ApiKeysSettings({
  embedded = false,
}: { embedded?: boolean } = {}) {
  const t = useT();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  function open() {
    setKeySaved(false);
    setDialogOpen(true);
  }

  const content = (
    <>
      {embedded ? (
        <div className="divide-y divide-border/50 overflow-hidden rounded-xl border border-border bg-card">
          <ComposioKeyRow embedded={embedded} onOpen={open} />
        </div>
      ) : (
        <SettingsCard>
          <ComposioKeyRow embedded={embedded} onOpen={open} />
        </SettingsCard>
      )}

      {keySaved ? (
        <p
          className="flex items-center gap-2 text-sm text-app-success"
          role="status"
        >
          <Icon icon={Tick02Icon} size={16} />
          {t(accountSettingsMessages.providerKeySaved, {
            provider: "Composio",
          })}
        </p>
      ) : null}

      {dialogOpen ? (
        <ComposioKeyDialog
          onClose={() => setDialogOpen(false)}
          onSaved={() => {
            setKeySaved(true);
            setDialogOpen(false);
          }}
          title={
            <span className="flex items-center gap-2.5">
              <AppLogoTile
                appKey="composio"
                name="Composio"
                small
                url={COMPOSIO_LOGO_URL}
              />
              {t(accountSettingsMessages.providerKey, { provider: "Composio" })}
            </span>
          }
        />
      ) : null}
    </>
  );

  if (embedded) {
    return <div className="flex flex-col gap-3">{content}</div>;
  }

  return (
    // The Services page heading names the list, so it carries no heading.
    <section
      aria-label={t(accountSettingsMessages.apiKeys)}
      className="flex flex-col gap-3"
    >
      {content}
    </section>
  );
}

/** Shared provider API key row used across Settings › Connectors / Third party and Settings › Voice. */
export function ProviderKeySettingRow({
  actionTone = "subtle",
  appKey,
  canSave,
  dataProvider,
  detail,
  errorMessage,
  footer,
  label,
  logoUrl,
  name,
  onOpen,
  onRetry,
  retrying = false,
  selector,
  source,
}: {
  actionTone?: "secondary" | "subtle";
  appKey?: string;
  canSave: boolean;
  dataProvider?: string;
  detail: string;
  errorMessage?: string;
  footer?: ReactNode;
  label?: ReactNode;
  logoUrl?: string;
  name: string;
  onOpen: () => void;
  onRetry?: () => void;
  retrying?: boolean;
  selector?: ReactNode;
  source?: "environment" | "stored" | "none";
}) {
  const t = useT();
  return (
    <SettingRow
      className={selector ? "relative" : undefined}
      data-voice-provider-key={dataProvider}
      description={detail}
      footer={
        errorMessage ? (
          <p
            className="mt-1 text-xs text-(--app-status-danger-text)"
            role="alert"
          >
            {errorMessage}
          </p>
        ) : (
          footer
        )
      }
      label={label ?? name}
      leading={<AppLogo appKey={appKey} name={name} url={logoUrl} />}
      selector={selector}
    >
      {errorMessage && onRetry ? (
        <Button
          className={selector ? "z-10" : undefined}
          loading={retrying}
          onClick={onRetry}
          size="compact"
          tone="secondary"
        >
          {t(commonMessages.retry)}
        </Button>
      ) : canSave ? (
        <Button
          aria-label={
            source === "stored"
              ? t(hubs.replaceProviderKeyAria, { provider: name })
              : t(hubs.addProviderKeyAria, { provider: name })
          }
          className={selector ? "z-10" : undefined}
          onClick={onOpen}
          size="compact"
          tone={actionTone}
        >
          {source === "stored"
            ? t(accountSettingsMessages.replaceKey)
            : t(accountSettingsMessages.addKey)}
        </Button>
      ) : null}
    </SettingRow>
  );
}

function ComposioKeyRow({
  embedded,
  onOpen,
}: {
  embedded: boolean;
  onOpen: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const catalog = useQuery(externalAppsQueryOptions(client));
  const key = catalog.data?.provider_key;
  const detail = t(
    key?.source === "environment"
      ? accountSettingsMessages.composioDetailFromEnvironment
      : key?.can_save === false
        ? accountSettingsMessages.composioDetailCannotSave
        : accountSettingsMessages.composioDetail,
  );
  return (
    <ProviderKeySettingRow
      actionTone={embedded && key?.source === "stored" ? "secondary" : "subtle"}
      appKey="composio"
      canSave={Boolean(key?.can_save)}
      detail={detail}
      errorMessage={
        catalog.isError
          ? t(accountSettingsMessages.composioStatusLoadFailed)
          : undefined
      }
      logoUrl={COMPOSIO_LOGO_URL}
      name="Composio"
      onOpen={onOpen}
      onRetry={() => void catalog.refetch()}
      retrying={catalog.isFetching}
      source={key?.source}
    />
  );
}
