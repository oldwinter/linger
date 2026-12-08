import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { connectorMessages as m } from "./connectors.messages";

export const OAUTH_COMPLETE_PATH = "/oauth/composio-complete";

// The window waits at most this long for TeamHub to take the completion.
const COMPLETE_WAIT_MS = 3000;
// Give the user a brief visual confirmation beat before auto-closing on success.
const COMPLETE_CLOSE_DELAY_MS = 650;

type CompletionPhase = "pending" | "complete" | "failed" | "timeout";

export function OAuthCompletePage() {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [phase, setPhase] = useState<CompletionPhase>("pending");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // TeamHub checks the account with Composio; returning here is never
    // evidence that authorization succeeded.
    const connectedAccountId =
      new URLSearchParams(window.location.search).get("connected_account_id") ??
      undefined;
    let active = true;
    const timer = setTimeout(() => {
      if (!active) return;
      active = false;
      setPhase("timeout");
    }, COMPLETE_WAIT_MS);

    void client
      .completeExternalConnectionAuthorization(connectedAccountId)
      .then(
        () => {
          if (!active) return;
          active = false;
          clearTimeout(timer);
          setPhase("complete");
        },
        () => {
          if (!active) return;
          active = false;
          clearTimeout(timer);
          setPhase("failed");
        },
      );

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [attempt, client]);

  useEffect(() => {
    if (phase !== "complete") return;
    const timer = setTimeout(() => {
      window.close();
    }, COMPLETE_CLOSE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  function handleRetry() {
    setPhase("pending");
    setAttempt((current) => current + 1);
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-6 text-center text-foreground">
      <div className="max-w-md">
        {phase === "pending" ? (
          <>
            <h1 className="flex items-center justify-center gap-2 text-lg">
              <Spinner size={16} />
              {t(m.finishingAuthorization)}
            </h1>
            <p className="mt-2 text-sm text-muted-foreground" role="status">
              {t(m.confirmingConnection)}
            </p>
          </>
        ) : phase === "complete" ? (
          <>
            <h1 className="text-lg">{t(m.authorizationComplete)}</h1>
            <p className="mt-2 text-sm text-muted-foreground" role="status">
              {t(m.canCloseWindow)}
            </p>
            <div className="mt-4 flex justify-center">
              <Button
                data-voice-close
                onClick={() => window.close()}
                size="compact"
                tone="secondary"
              >
                {t(m.closeWindow)}
              </Button>
            </div>
          </>
        ) : phase === "timeout" ? (
          <>
            <h1 className="text-lg">{t(m.stillVerifyingAuthorization)}</h1>
            <p className="mt-2 text-sm text-muted-foreground" role="status">
              {t(m.returnToCheckConnection)}
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Button onClick={handleRetry} size="compact" tone="primary">
                {t(commonMessages.retry)}
              </Button>
              <Button
                data-voice-close
                onClick={() => window.close()}
                size="compact"
                tone="secondary"
              >
                {t(m.closeWindow)}
              </Button>
            </div>
          </>
        ) : (
          <div role="alert">
            <h1 className="text-lg text-app-danger">
              {t(m.authorizationCouldNotBeConfirmed)}
            </h1>
            <p className="mt-2 text-sm text-muted-foreground">
              {t(m.returnAndTryConnectingAgain)}
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Button onClick={handleRetry} size="compact" tone="primary">
                {t(commonMessages.retry)}
              </Button>
              <Button
                data-voice-close
                onClick={() => window.close()}
                size="compact"
                tone="secondary"
              >
                {t(m.closeWindow)}
              </Button>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
