import { Clock01Icon, FolderOpenIcon } from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type {
  TeamHubAgentSkillBinding,
  TeamHubSkillManifest,
  TeamHubSkillManifestContent,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { AssetEditor } from "./asset-editor";
import { assetMessages as m } from "./assets.messages";
import { HistoryDrawer } from "./history-drawer";
import type { Files } from "./package-files";

export function AssetsPanel({
  content,
  tenantId,
  agentId,
  editable,
  pending,
  managing,
  setManaging,
  save,
  restored,
  error,
}: {
  content: TeamHubSkillManifestContent;
  tenantId: string;
  agentId?: string;
  editable: boolean;
  pending: boolean;
  managing: boolean;
  setManaging: (open: boolean) => void;
  save: (files: Files) => void;
  restored: (
    manifest: TeamHubSkillManifest,
    binding?: TeamHubAgentSkillBinding,
  ) => void;
  error: string | null;
}) {
  const t = useT();
  const [history, setHistory] = useState(false);
  const count =
    content.files?.filter((file) => file?.path?.startsWith("assets/")).length ??
    0;
  const canEdit =
    editable &&
    content.access_scope === "owner" &&
    content.availability === "active";
  return (
    <section className="space-y-3 rounded-xl border border-app-border bg-app-surface p-3 text-xs text-app-body">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex items-center gap-2">
          <Icon icon={FolderOpenIcon} size={16} className="text-app-muted" />
          <h4 className="font-medium text-app-ink">{t(m.assets)}</h4>
          <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-app-muted">
            {t(m.folder)}
          </span>
        </div>
        {!managing && (
          <>
            {content.access_scope === "owner" && (
              <Button
                tone="ghost"
                size="compact"
                onClick={() => setHistory(true)}
              >
                <Icon icon={Clock01Icon} size={14} />
                {t(m.history)}
              </Button>
            )}
            {(canEdit || count > 0) && (
              <Button
                tone="secondary"
                size="compact"
                onClick={() => setManaging(true)}
              >
                {t(canEdit ? m.manage : m.view)}
              </Button>
            )}
          </>
        )}
      </div>
      {!count && !managing && (
        <p className="text-app-muted">
          {t(canEdit ? m.empty : m.emptyReadOnly)}
        </p>
      )}
      {managing && (
        <AssetEditor
          content={content}
          tenantId={tenantId}
          canEdit={canEdit}
          pending={pending}
          save={save}
          close={() => setManaging(false)}
        />
      )}
      {error && (
        <p role="alert" className="text-app-danger">
          {error}
        </p>
      )}
      {history && (
        <HistoryDrawer
          tenantId={tenantId}
          skillId={content.skill_id}
          version={content.manifest_version}
          agentId={agentId}
          canEdit={canEdit}
          close={() => setHistory(false)}
          restored={(manifest, binding) => {
            setHistory(false);
            restored(manifest, binding);
          }}
        />
      )}
    </section>
  );
}
