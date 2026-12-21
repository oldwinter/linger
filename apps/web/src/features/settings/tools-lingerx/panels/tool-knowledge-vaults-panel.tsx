import { InformationCircleIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { LocalVaultsSettingsPage } from "@/features/local-vaults/local-vaults-settings-page";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useT } from "@/i18n/use-translation";

import { settingsToolsMessages as tm } from "../settings-tools.messages";

/**
 * Tool -> Knowledge Vaults: mounts the full `LocalVaultsSettingsPage` (which
 * owns its single `<h1>` and never nests `<main>`) and appends a concise,
 * read-only summary of LingerX's built-in automatic document extraction pipeline.
 */
export function ToolKnowledgeVaultsPanel() {
  const t = useT();
  return (
    <div
      className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-10"
      data-testid="tool-panel-knowledge-vaults"
    >
      <LocalVaultsSettingsPage />

      <SettingsSection title={t(tm.knowledgeDocFormatsTitle)}>
        <SettingsCard divided={false}>
          <div
            className="flex items-start gap-3 px-4 py-3.5 text-xs leading-5 text-muted-foreground"
            data-testid="knowledge-doc-formats-card"
          >
            <Icon
              className="mt-0.5 shrink-0 text-foreground/75"
              icon={InformationCircleIcon}
              size={15}
            />
            <span>{t(tm.knowledgeDocFormatsDescription)}</span>
          </div>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
