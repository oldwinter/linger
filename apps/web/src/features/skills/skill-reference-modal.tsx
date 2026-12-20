import { AlertCircleIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { MessageSkillReference } from "@/features/rooms/chat/message-markdown";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { SkillContentViewer } from "./skill-content-viewer";
import { skillManifestContentQueryOptions } from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

export interface SkillReferenceModalProps {
  readonly onClose: () => void;
  readonly onOpenAgentSkills?: (targetActorId?: string) => void;
  readonly skill: MessageSkillReference;
  readonly tenantId: string;
}

/**
 * Lazy-loaded read-only Skill detail modal opened when clicking a `/skill` chip
 * in chat messages. Reuses SkillContentViewer's Markdown preview / source toggle
 * and gently guides users to the Agent Skills drawer when content isn't loaded
 * in the current workspace context.
 */
export function SkillReferenceModal({
  onClose,
  onOpenAgentSkills,
  skill,
  tenantId,
}: SkillReferenceModalProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const canFetchContent = Boolean(
    skill.skillId &&
    skill.manifestVersion &&
    !skill.skillId.startsWith("local:"),
  );

  const contentQuery = useQuery({
    ...skillManifestContentQueryOptions(
      client,
      tenantId,
      skill.skillId,
      skill.manifestVersion,
    ),
    enabled: canFetchContent,
    retry: false,
  });

  const unavailable = !canFetchContent || contentQuery.isError;
  const description = skill.manifestVersion
    ? t(m.modalReadOnlyVersionDescription, { version: skill.manifestVersion })
    : t(m.modalReadOnlyDescription);

  const handleOpenDrawer = onOpenAgentSkills
    ? () => {
        onClose();
        onOpenAgentSkills(skill.target);
      }
    : undefined;

  return (
    <ModalDialog
      closeOnBackdrop
      description={description}
      footer={
        handleOpenDrawer && !unavailable ? (
          <Button
            onClick={handleOpenDrawer}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.modalOpenAgentDrawerAction)}
          </Button>
        ) : undefined
      }
      onClose={onClose}
      size={unavailable ? "md" : "xl"}
      title={skill.label}
    >
      <div className="px-5 py-4">
        {unavailable ? (
          <div className="flex flex-col gap-4 rounded-xl border border-app-border bg-app-surface-soft p-4">
            <div className="flex items-start gap-2.5">
              <Icon
                className="mt-0.5 shrink-0 text-app-muted"
                icon={AlertCircleIcon}
                size={16}
              />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-app-ink">
                  {t(m.modalUnavailableTitle)}
                </p>
                <p className="mt-1 text-xs leading-5 text-app-muted">
                  {t(m.modalUnavailableDescription)}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {handleOpenDrawer ? (
                <Button
                  onClick={handleOpenDrawer}
                  size="compact"
                  tone="primary"
                  type="button"
                >
                  {t(m.modalOpenAgentDrawerAction)}
                </Button>
              ) : null}
              {canFetchContent && contentQuery.isError ? (
                <Button
                  onClick={() => void contentQuery.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(commonMessages.tryAgain)}
                </Button>
              ) : null}
            </div>
          </div>
        ) : contentQuery.isPending ? (
          <p className="text-xs text-app-muted" role="status">
            {t(m.loadingContent)}
          </p>
        ) : (
          <SkillContentViewer
            manifestVersion={skill.manifestVersion}
            skillId={skill.skillId}
            tenantId={tenantId}
          />
        )}
      </div>
    </ModalDialog>
  );
}

export default SkillReferenceModal;
