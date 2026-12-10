import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { AppLogoTile } from "@/features/apps/app-logo";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { ComposioKeyDialog } from "@/features/apps/provider-key-form";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages } from "./account-settings.messages";
import { SettingsCard } from "./settings-ui";

/** Composio serves its own mark the same way it serves connector logos. */
const composioLogoUrl = "https://logos.composio.dev/api/composio";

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
              <AppLogoTile name="Composio" small url={composioLogoUrl} />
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

/** Where a server key comes from; a missing key needs no label beside Add key. */
export function KeySourcePill({
  source,
}: {
  source: "environment" | "stored";
}) {
  const t = useT();
  return (
    <StatusPill>
      {t(
        source === "environment"
          ? accountSettingsMessages.keySetByServer
          : accountSettingsMessages.keyActive,
      )}
    </StatusPill>
  );
}

/** Shared provider API key row used across Settings › Connectors / Third party and Settings › Voice. */
export function ProviderKeySettingRow({
  actionTone = "subtle",
  canSave,
  dataProvider,
  detail,
  errorMessage,
  logoUrl,
  name,
  onOpen,
  onRetry,
  retrying = false,
  source,
}: {
  actionTone?: "secondary" | "subtle";
  canSave: boolean;
  dataProvider?: string;
  detail: string;
  errorMessage?: string;
  logoUrl?: string;
  name: string;
  onOpen: () => void;
  onRetry?: () => void;
  retrying?: boolean;
  source?: "environment" | "stored" | "none";
}) {
  const t = useT();
  return (
    <div
      className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:px-6 sm:py-4"
      data-voice-provider-key={dataProvider}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
        <AppLogoTile name={name} url={logoUrl} />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            {name}
            {source && source !== "none" ? (
              <KeySourcePill source={source} />
            ) : null}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {detail}
          </p>
          {errorMessage ? (
            <p
              className="mt-1 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {errorMessage}
            </p>
          ) : null}
        </div>
      </div>
      {errorMessage && onRetry ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <Button
            loading={retrying}
            onClick={onRetry}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : canSave ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <Button onClick={onOpen} size="compact" tone={actionTone}>
            {source === "stored"
              ? t(accountSettingsMessages.replaceKey)
              : t(accountSettingsMessages.addKey)}
          </Button>
        </div>
      ) : null}
    </div>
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
      canSave={Boolean(key?.can_save)}
      detail={detail}
      errorMessage={
        catalog.isError
          ? t(accountSettingsMessages.composioStatusLoadFailed)
          : undefined
      }
      logoUrl={composioLogoUrl}
      name="Composio"
      onOpen={onOpen}
      onRetry={() => void catalog.refetch()}
      retrying={catalog.isFetching}
      source={key?.source}
    />
  );
}
