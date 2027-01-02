import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { DialogCloseButton, ModalDialog } from "@/components/ui/modal-dialog";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
} from "@/features/teamhub/teamhub-types";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { AppLogoTile } from "./app-logo";
import { externalAppsQueryOptions } from "./connected-apps-queries";
import { connectorMessages as m } from "./connectors.messages";
import {
  FeishuConnectGuide,
  isFeishuConnectError,
} from "./feishu-connect-guide";
import { openOAuthUrl } from "./oauth-popup";
import { useComposioKeyForm } from "./provider-key-form";
import {
  isComposioKeyRejected,
  useCreateExternalConnection,
} from "./use-create-external-connection";

export type ConnectAppFlow = ReturnType<typeof useConnectAppFlow>;

/** Variable and file names inside a sentence. */
const CODE_TAGS = {
  code: (text: string) => <code className="font-mono">{text}</code>,
};

/**
 * The one way to connect an app. With a connection provider it creates the
 * connection and opens OAuth; without one, or when Composio rejects the key,
 * Connect asks for the Composio key (render `ConnectAppStatus` to show that
 * dialog).
 */
export function useConnectAppFlow() {
  const { client } = useTeamHubRuntime();
  const mode = useInterfaceMode();
  const isEverydayMode = Boolean(mode?.simple);
  const catalog = useQuery(externalAppsQueryOptions(client));
  const [setupApp, setSetupApp] = useState<TeamHubExternalApp | null>(null);
  const [everydaySetupNotice, setEverydaySetupNotice] = useState(false);
  const [keyRejected, setKeyRejected] = useState(false);
  const connection = useCreateExternalConnection({
    onKeyRejected: (appKey) => {
      if (isEverydayMode) {
        setKeyRejected(true);
        setEverydaySetupNotice(true);
        return;
      }
      const catalogApps = Array.isArray(catalog.data?.apps)
        ? catalog.data.apps
        : [];
      const app = catalogApps.find((item) => item.key === appKey);
      if (!app) return;
      setKeyRejected(true);
      setSetupApp(app);
    },
  });
  const configured = catalog.data?.provider_configured === true;

  return {
    canSaveKey: catalog.data?.provider_key?.can_save === true,
    canSwitchToEngineering: Boolean(mode),
    configured,
    connection,
    everydaySetupNotice:
      everydaySetupNotice && isEverydayMode && (!configured || keyRejected),
    isEverydayMode,
    /** Composio refused the current key; the dialog asks for a new one. */
    keyRejected,
    setupApp: isEverydayMode ? null : setupApp,
    /** Whether Connect is offered: always while the key is missing. */
    canStart(app: TeamHubExternalApp) {
      return (
        Boolean(catalog.data) &&
        (!configured || app.availability === "available")
      );
    },
    closeSetup() {
      setSetupApp(null);
      setEverydaySetupNotice(false);
      setKeyRejected(false);
    },
    keySaved() {
      setKeyRejected(false);
    },
    start(app: TeamHubExternalApp, pending?: TeamHubExternalConnection) {
      if (!configured) {
        if (isEverydayMode) {
          setEverydaySetupNotice(true);
          return;
        }
        setSetupApp(app);
        return;
      }
      void connection.connectOrResume(app.key, pending);
    },
    switchToEngineering() {
      setEverydaySetupNotice(false);
      mode?.choose("expert");
    },
    reconnect(existing: TeamHubExternalConnection) {
      connection.reconnect(existing);
    },
  };
}

/** The flow's error, blocked-popup fallback, and key setup dialog. */
export function ConnectAppStatus({
  className,
  flow,
}: {
  className?: string;
  flow: ConnectAppFlow;
}) {
  const { connection, everydaySetupNotice, setupApp } = flow;
  const t = useT();
  return (
    <>
      {everydaySetupNotice ? (
        <div
          className={cn(
            "flex flex-col items-start gap-2 rounded-lg border border-border/80 bg-app-surface-soft px-3 py-2.5 text-xs leading-relaxed text-foreground",
            className,
          )}
          data-testid="everyday-connector-setup-guidance"
          role="status"
        >
          <p className="text-muted-foreground">
            {t(
              flow.canSaveKey
                ? dm.everydayConnectorsSetupDescriptionAdmin
                : dm.everydayConnectorsSetupDescriptionReadOnly,
            )}
          </p>
          {flow.canSaveKey && flow.canSwitchToEngineering ? (
            <Button
              data-testid="everyday-connector-switch-engineering"
              onClick={flow.switchToEngineering}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(lm.engineeringRouteCta)}
            </Button>
          ) : null}
        </div>
      ) : null}
      {isFeishuConnectError(connection.error) ? (
        <FeishuConnectGuide className={className} error={connection.error} />
      ) : connection.error && !isComposioKeyRejected(connection.error) ? (
        <p className={cn("text-xs text-app-danger", className)} role="alert">
          {formatSafeUiError(connection.error, t(m.connectionNotStarted))}
        </p>
      ) : null}
      {connection.blockedConnectUrl ? (
        <div className={cn("text-xs", className)} role="status">
          <p className="text-foreground">{t(m.popupBlocked)}</p>
          <Button
            className="mt-1.5"
            onClick={() => {
              if (openOAuthUrl(connection.blockedConnectUrl)) {
                connection.clearBlockedConnectUrl();
              }
            }}
            size="compact"
            tone="primary"
          >
            {t(m.openAuthorizationWindow)}
          </Button>
        </div>
      ) : null}
      {setupApp ? (
        <ConnectAppSetupDialog flow={flow} setupApp={setupApp} />
      ) : null}
    </>
  );
}

function ConnectAppSetupDialog({
  flow,
  setupApp,
}: {
  flow: ConnectAppFlow;
  setupApp: TeamHubExternalApp;
}) {
  const t = useT();
  const appKey = typeof setupApp.key === "string" ? setupApp.key : undefined;
  const appDisplayName =
    typeof setupApp.display_name === "string" && setupApp.display_name.trim()
      ? setupApp.display_name
      : (appKey ?? "");
  const appLogoUrl =
    typeof setupApp.logo_url === "string" ? setupApp.logo_url : undefined;
  const appTitle = t(m.connectApp, { app: appDisplayName });
  const keyForm = useComposioKeyForm({
    onCancel: flow.closeSetup,
    onSaved: flow.keySaved,
  });

  // Both states render the same ModalDialog, so a saved key turns the dialog
  // into the Connect confirmation in place instead of reopening it.
  if (flow.configured && !flow.keyRejected) {
    return (
      <ModalDialog
        ariaLabel={appTitle}
        className="p-0"
        closeOnBackdrop
        onClose={flow.closeSetup}
        size="md"
      >
        <div className="flex items-center justify-between gap-4 px-5 py-4">
          <span className="flex min-w-0 items-center gap-2.5">
            <AppLogoTile
              appKey={appKey}
              name={appDisplayName}
              small
              url={appLogoUrl}
            />
            <h2 className="truncate text-base font-semibold text-foreground">
              {appTitle}
            </h2>
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              // eslint-disable-next-line jsx-a11y/no-autofocus -- the Connect button is focused on purpose after the key form transitions in place
              autoFocus
              onClick={() => {
                flow.closeSetup();
                if (appKey) {
                  flow.connection.connect(appKey);
                }
              }}
              tone="primary"
            >
              {appTitle}
            </Button>
            <DialogCloseButton onClick={flow.closeSetup} />
          </div>
        </div>
      </ModalDialog>
    );
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={
        flow.keyRejected
          ? t(flow.canSaveKey ? m.keyNoLongerAccepted : m.keyRejected)
          : undefined
      }
      footer={flow.canSaveKey ? keyForm.actions : undefined}
      onClose={flow.closeSetup}
      size="sm"
      title={
        <span className="flex items-center gap-2.5">
          <AppLogoTile
            appKey={appKey}
            name={appDisplayName}
            small
            url={appLogoUrl}
          />
          {appTitle}
        </span>
      }
    >
      <div className="px-5 py-4 text-sm text-app-body">
        {flow.canSaveKey ? (
          keyForm.fields
        ) : flow.keyRejected ? (
          <p className="text-app-muted">
            <RichMessage message={m.updateServerKey} tags={CODE_TAGS} />
          </p>
        ) : (
          <ConnectorsNotConfiguredMessage />
        )}
      </div>
    </ModalDialog>
  );
}

export function ConnectorsNotConfiguredMessage() {
  return (
    <p className="text-app-muted">
      <RichMessage message={m.notConfigured} tags={CODE_TAGS} />
    </p>
  );
}
