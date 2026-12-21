import { InformationCircleIcon, LockKeyIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { desktopCredentialVault } from "@/features/credential-vault/desktop-bridge";
import { LocalCredentialVaultSection } from "@/features/credential-vault/local-credential-vault-section";
import { SettingsCard } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import { settingsToolsMessages as tm } from "../settings-tools.messages";
import { ToolPanelShell } from "./tool-panel-shell";

export function ToolCredentialVaultPanel() {
  const t = useT();
  const hasDesktopVault = Boolean(desktopCredentialVault());

  return (
    <ToolPanelShell
      description={t(tm.toolCredentialVaultDescription)}
      testId="tool-panel-credential-vault"
      title={t(tm.toolCredentialVault)}
    >
      {hasDesktopVault ? (
        <LocalCredentialVaultSection />
      ) : (
        <SettingsCard divided={false}>
          <div
            className="flex items-start gap-3 px-4 py-5"
            data-testid="credential-vault-web-note"
          >
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
              <Icon icon={LockKeyIcon} size={16} />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-1.5">
                <Icon
                  className="shrink-0 text-muted-foreground"
                  icon={InformationCircleIcon}
                  size={14}
                />
                <p className="text-sm font-medium text-foreground">
                  {t(tm.credentialVaultWebNoteTitle)}
                </p>
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {t(tm.credentialVaultWebNoteDescription)}
              </p>
            </div>
          </div>
        </SettingsCard>
      )}
    </ToolPanelShell>
  );
}
