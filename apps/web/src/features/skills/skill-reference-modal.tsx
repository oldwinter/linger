import { AlertCircleIcon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { MessageSkillReference } from "@/features/rooms/chat/message-markdown";
import { tenantAgentsQueryKey } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { SkillContentViewer } from "./skill-content-viewer";
import {
  skillManifestContentQueryOptions,
  skillManifestsQueryOptions,
} from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

export interface SkillReferenceModalProps {
  readonly onClose: () => void;
  readonly onOpenAgentSkills?: (targetActorId?: string) => void;
  readonly skill: MessageSkillReference;
  readonly tenantId: string;
}

const SCOPE_RANK: Readonly<Record<string, number>> = {
  owner: 0,
  tenant: 1,
  platform: 2,
};

function resolveFallbackManifestBySlug(
  manifests: readonly TeamHubSkillManifest[] | undefined,
  agents: readonly TeamHubTenantAgent[] | undefined,
  slug: string,
): { readonly manifestVersion: string; readonly skillId: string } | null {
  if (!slug) return null;
  const matchedManifests = (Array.isArray(manifests) ? manifests : []).filter(
    (item) => {
      if (!item || item.availability !== "active") return false;
      const pkgName = (item.package_name ?? "").trim().toLocaleLowerCase();
      const name = (item.name ?? "").trim().toLocaleLowerCase();
      return pkgName === slug || name === slug;
    },
  );
  if (matchedManifests.length > 0) {
    const sorted = [...matchedManifests].sort((left, right) => {
      const scopeDiff =
        (SCOPE_RANK[left.access_scope] ?? 9) -
        (SCOPE_RANK[right.access_scope] ?? 9);
      if (scopeDiff !== 0) return scopeDiff;
      return (
        (Date.parse(right.created_at) || 0) -
          (Date.parse(left.created_at) || 0) ||
        right.manifest_version.localeCompare(left.manifest_version)
      );
    });
    const best = sorted[0];
    if (best) {
      return {
        manifestVersion: best.manifest_version,
        skillId: best.skill_id,
      };
    }
  }
  for (const agent of Array.isArray(agents) ? agents : []) {
    for (const binding of Array.isArray(agent?.skill_bindings)
      ? agent.skill_bindings
      : []) {
      if (
        binding &&
        binding.skill_id &&
        binding.manifest_version &&
        binding.name.trim().toLocaleLowerCase() === slug
      ) {
        return {
          manifestVersion: binding.manifest_version,
          skillId: binding.skill_id,
        };
      }
    }
  }
  return null;
}

/**
 * Lazy-loaded read-only Skill detail modal opened when clicking a `/skill` chip
 * in chat messages. Reuses SkillContentViewer's Markdown preview / source toggle
 * and falls back to matching by slug in the tenant Skill Library cache when the
 * message's original binding identity is absent, local-only, or stale.
 */
export function SkillReferenceModal({
  onClose,
  onOpenAgentSkills,
  skill,
  tenantId,
}: SkillReferenceModalProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const normalizedSlug = useMemo(
    () => skill.label.replace(/^\/+/, "").trim().toLocaleLowerCase(),
    [skill.label],
  );

  const canFetchDirect = Boolean(
    skill.skillId &&
    skill.manifestVersion &&
    !skill.skillId.startsWith("local:"),
  );

  const directContentQuery = useQuery({
    ...skillManifestContentQueryOptions(
      client,
      tenantId,
      skill.skillId,
      skill.manifestVersion,
    ),
    enabled: canFetchDirect,
    retry: false,
  });

  const needsSlugFallback =
    Boolean(normalizedSlug) && (!canFetchDirect || directContentQuery.isError);

  const manifestsFallbackQuery = useQuery({
    ...skillManifestsQueryOptions(client, tenantId),
    enabled: needsSlugFallback,
    retry: false,
  });

  const cachedAgents = queryClient.getQueryData<{
    readonly items?: readonly TeamHubTenantAgent[];
  }>(tenantAgentsQueryKey(tenantId))?.items;

  const fallbackTarget = useMemo(() => {
    if (!needsSlugFallback) return null;
    const resolved = resolveFallbackManifestBySlug(
      manifestsFallbackQuery.data,
      cachedAgents,
      normalizedSlug,
    );
    if (
      resolved &&
      canFetchDirect &&
      resolved.skillId === skill.skillId &&
      resolved.manifestVersion === skill.manifestVersion
    ) {
      return null;
    }
    return resolved;
  }, [
    cachedAgents,
    canFetchDirect,
    manifestsFallbackQuery.data,
    needsSlugFallback,
    normalizedSlug,
    skill.manifestVersion,
    skill.skillId,
  ]);

  const fallbackContentQuery = useQuery({
    ...skillManifestContentQueryOptions(
      client,
      tenantId,
      fallbackTarget?.skillId ?? "",
      fallbackTarget?.manifestVersion ?? "",
    ),
    enabled: Boolean(fallbackTarget),
    retry: false,
  });

  const usingFallback = Boolean(
    fallbackTarget && !fallbackContentQuery.isError,
  );
  const resolvedSkillId = usingFallback
    ? fallbackTarget!.skillId
    : skill.skillId;
  const resolvedManifestVersion = usingFallback
    ? fallbackTarget!.manifestVersion
    : skill.manifestVersion;

  const isLoading =
    (canFetchDirect && directContentQuery.isPending) ||
    (needsSlugFallback && manifestsFallbackQuery.isPending) ||
    (Boolean(fallbackTarget) && fallbackContentQuery.isPending);

  const hasContent =
    (canFetchDirect && directContentQuery.isSuccess) ||
    (Boolean(fallbackTarget) && fallbackContentQuery.isSuccess);

  const unavailable = !isLoading && !hasContent;

  const description = resolvedManifestVersion
    ? t(m.modalReadOnlyVersionDescription, {
        version: resolvedManifestVersion,
      })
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
        {isLoading ? (
          <p className="text-xs text-app-muted" role="status">
            {t(m.loadingContent)}
          </p>
        ) : unavailable ? (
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
              {canFetchDirect && directContentQuery.isError ? (
                <Button
                  onClick={() => void directContentQuery.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(commonMessages.tryAgain)}
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <SkillContentViewer
            manifestVersion={resolvedManifestVersion}
            skillId={resolvedSkillId}
            tenantId={tenantId}
          />
        )}
      </div>
    </ModalDialog>
  );
}

export default SkillReferenceModal;
