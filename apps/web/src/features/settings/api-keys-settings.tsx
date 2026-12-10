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

/** Composio serves its own mark the same way it serves connector logos. */
const composioLogoUrl = "https://logos.composio.dev/api/composio";

/** The connector provider key embedded in Connectors (and legacy Services); voice providers are managed in Voice settings. */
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
      <div
        className={
          embedded
            ? "divide-y divide-border/50 overflow-hidden rounded-xl border border-border bg-card"
            : "divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs"
        }
      >
        <ComposioKeyRow embedded={embedded} onOpen={open} />
      </div>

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

/** Where a server key comes from: its environment, a saved key, or nowhere. */
function KeySourcePill({
  source,
}: {
  source: "environment" | "stored" | "none";
}) {
  const t = useT();
  return source === "environment" ? (
    <StatusPill>{t(accountSettingsMessages.keySetByServer)}</StatusPill>
  ) : source === "stored" ? (
    <StatusPill tone="success">
      {t(accountSettingsMessages.keyActive)}
    </StatusPill>
  ) : (
    <StatusPill>{t(accountSettingsMessages.keyNotSet)}</StatusPill>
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
    <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:px-6 sm:py-4">
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
        <AppLogoTile name="Composio" url={composioLogoUrl} />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            Composio
            {key ? <KeySourcePill source={key.source} /> : null}
          </p>
          <p className="mt-0.5 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {detail}
          </p>
          {catalog.isError ? (
            <p
              className="mt-1 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {t(accountSettingsMessages.composioStatusLoadFailed)}
            </p>
          ) : null}
        </div>
      </div>
      {catalog.isError ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <Button
            loading={catalog.isFetching}
            onClick={() => void catalog.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : key?.can_save ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <Button
            onClick={onOpen}
            size={embedded ? "compact" : undefined}
            tone={embedded && key.source === "stored" ? "secondary" : undefined}
          >
            {key.source === "stored"
              ? t(accountSettingsMessages.replaceKey)
              : t(accountSettingsMessages.addKey)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
