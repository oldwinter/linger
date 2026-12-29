import type { ReactNode } from "react";

import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import { RichMessage, useT } from "@/i18n/use-translation";

import { appNames } from "./computer-readiness";
import { computerSetupMessages } from "./computer-setup.messages";
import { useDesktopComputer } from "./desktop-computer";
import { type SignInComputer, signInCommand } from "./local-runtime-commands";

export function LocalRuntimeAuthenticationGuidance({
  appName,
  runtimeType,
  computerName,
  computer,
  pluginsLink,
}: {
  appName?: string;
  runtimeType: TeamHubLocalRuntimeType;
  computerName: string;
  computer?: SignInComputer;
  pluginsLink?: (text: string) => ReactNode;
}) {
  const t = useT();
  const desktop = useDesktopComputer();
  const app = appName || appNames[runtimeType];
  if (runtimeType === "acp") {
    return (
      <>
        <p className="font-medium">
          {t(computerSetupMessages.acpApiKeyRequired, { app })}
        </p>
        <p className="mt-1 text-muted-foreground">
          <RichMessage
            message={computerSetupMessages.acpConfigureInPlugins}
            tags={{ link: pluginsLink ?? ((text) => text) }}
            values={{ app, computer: computerName }}
          />
        </p>
      </>
    );
  }
  return (
    <>
      <p className="font-medium">
        {t(computerSetupMessages.signInRequired, { app })}
      </p>
      <p className="mt-1 text-muted-foreground">
        <RichMessage
          message={computerSetupMessages.signInGuidance}
          tags={{
            code: (text) => (
              <code className="font-mono [overflow-wrap:anywhere]">{text}</code>
            ),
          }}
          values={{
            command: signInCommand(runtimeType, computer, desktop),
            computer: computerName,
          }}
        />
      </p>
      {(runtimeType === "antigravity" || runtimeType === "gemini") && (
        <p className="mt-1 text-muted-foreground">
          {t(computerSetupMessages.antigravitySignIn)}
        </p>
      )}
      {runtimeType === "cursor" && (
        <p className="mt-1 text-muted-foreground">
          {t(computerSetupMessages.cursorSignIn)}
        </p>
      )}
    </>
  );
}

export function LocalRuntimeAuthSection(props: {
  runtimeType: TeamHubLocalRuntimeType;
  computerName: string;
  computer?: SignInComputer;
}) {
  return (
    <div className="text-xs text-app-muted" role="status">
      <LocalRuntimeAuthenticationGuidance {...props} />
    </div>
  );
}
