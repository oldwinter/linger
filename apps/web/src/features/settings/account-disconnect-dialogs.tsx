import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { accountIdentityText } from "@/features/apps/connection-state";
import { externalConnectionsQueryKey } from "@/features/apps/connected-apps-queries";
import { connectorMessages } from "@/features/apps/connectors.messages";
import { type TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubExternalConnection } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { accountSettingsMessages } from "./account-settings.messages";

export function DisconnectAccountDialog({
  client,
  connection,
  onClose,
}: {
  client: TeamHubClient;
  connection: TeamHubExternalConnection;
  onClose: () => void;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const disconnectInFlightRef = useRef(false);
  const disconnect = useMutation({
    mutationFn: () =>
      client.disconnectExternalConnection(connection.id, {
        expected_revision: connection.revision,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: externalConnectionsQueryKey(),
      });
      onClose();
    },
    onSettled: () => {
      disconnectInFlightRef.current = false;
    },
  });

  function requestClose() {
    if (!disconnect.isPending && !disconnectInFlightRef.current) onClose();
  }

  function handleDisconnect() {
    if (disconnect.isPending || disconnectInFlightRef.current) return;
    disconnectInFlightRef.current = true;
    disconnect.mutate();
  }

  return (
    <ModalDialog
      closeDisabled={disconnect.isPending}
      closeOnBackdrop
      description={t(accountSettingsMessages.disconnectDescription, {
        account:
          accountIdentityText(connection.provider, connection.identity_label) ??
          connection.provider,
      })}
      onClose={requestClose}
      size="sm"
      title={t(accountSettingsMessages.disconnectTitle)}
      footer={
        <>
          <Button
            disabled={disconnect.isPending}
            onClick={requestClose}
            size="compact"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            loading={disconnect.isPending}
            onClick={handleDisconnect}
            size="compact"
            tone="danger"
          >
            {t(accountSettingsMessages.disconnect)}
          </Button>
        </>
      }
    >
      {disconnect.error ? (
        <p
          className="px-5 py-4 text-sm text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {formatSafeUiError(
            disconnect.error,
            t(connectorMessages.accountNotDisconnected),
          )}
        </p>
      ) : null}
    </ModalDialog>
  );
}
