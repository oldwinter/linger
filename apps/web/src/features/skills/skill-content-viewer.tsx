import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  FileCodeIcon,
  PencilEdit02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubAgentSkillBinding } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import type { Target } from "./rehearsal/cases";
import { rehearsalMessages as r } from "./rehearsal/rehearsal.messages";
import {
  formatSkillBytes,
  parseSkillFrontmatterPreview,
} from "./skill-frontmatter";
import {
  invalidateSkillQueries,
  skillManifestContentQueryOptions,
  uploadAgentSkillPackage,
} from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

const SkillRehearsal = lazy(() => import("./rehearsal/skill-rehearsal"));

/**
 * Displays verified `SKILL.md` content and immutable package file index for a Skill Manifest.
 * When `editableAgentId` is provided (and the Skill is not a built-in platform default),
 * power users can edit `SKILL.md` inline and publish a new immutable SemVer version.
 */
export function SkillContentViewer({
  editableAgentId,
  rehearsal,
  manifestVersion,
  onPublished,
  skillId,
  tenantId,
}: {
  readonly editableAgentId?: string;
  readonly rehearsal?: Target;
  readonly manifestVersion: string;
  readonly onPublished?: (binding: TeamHubAgentSkillBinding) => void;
  readonly skillId: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [rehearsing, setRehearsing] = useState(false);
  const [appliedVersion, setAppliedVersion] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [publishedVersion, setPublishedVersion] = useState<string | null>(null);

  const contentQuery = useQuery(
    skillManifestContentQueryOptions(
      client,
      tenantId,
      skillId,
      manifestVersion,
    ),
  );

  const publishMutation = useMutation({
    mutationFn: async (nextMarkdown: string) => {
      if (!editableAgentId) {
        throw new Error(t(m.readOnlyAgentHint));
      }
      const preview = parseSkillFrontmatterPreview(nextMarkdown);
      if (!preview.hasFrontmatter || !preview.name || !preview.description) {
        throw new Error(t(m.editFrontmatterMissing));
      }
      const expectedName = contentQuery.data?.package_name;
      if (expectedName && preview.name !== expectedName) {
        throw new Error(t(m.editNameMismatch, { expected: expectedName }));
      }
      const file = new File([nextMarkdown], "SKILL.md", {
        type: "text/markdown",
      });
      const binding = await uploadAgentSkillPackage(
        client,
        tenantId,
        editableAgentId,
        file,
      );
      await invalidateSkillQueries(queryClient, tenantId);
      return binding;
    },
    onSuccess: (binding) => {
      setEditing(false);
      setEditError(null);
      setPublishedVersion(binding.skill.manifest_version);
      onPublished?.(binding);
    },
    onError: (error) => {
      setEditError(
        error instanceof Error ? error.message : t(m.bindingActionFailed),
      );
    },
  });

  async function handleCopy() {
    const text = contentQuery.data?.skill_md;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
  }

  if (contentQuery.isPending) {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {t(m.loadingContent)}
      </p>
    );
  }

  if (contentQuery.isError || !contentQuery.data) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
        <span>{t(m.loadContentFailed)}</span>
        <Button
          onClick={() => void contentQuery.refetch()}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.tryAgain)}
        </Button>
      </div>
    );
  }

  const content = contentQuery.data;
  const skillMd = typeof content.skill_md === "string" ? content.skill_md : "";
  const files = Array.isArray(content.files)
    ? content.files.filter((file): file is NonNullable<typeof file> =>
        Boolean(file && typeof file.path === "string"),
      )
    : [];
  const canEdit = Boolean(editableAgentId) && !content.is_default;

  const target =
    canEdit &&
    content.access_scope === "owner" &&
    content.file_count === 1 &&
    content.availability === "active" &&
    rehearsal?.binding.tenant_id === tenantId &&
    rehearsal.binding.agent_actor_id === editableAgentId &&
    rehearsal.binding.skill.skill_id === skillId &&
    rehearsal.binding.skill.manifest_version === manifestVersion
      ? rehearsal
      : undefined;
  if (rehearsing && target) {
    return (
      <Suspense fallback={<p role="status">{t(r.loading)}</p>}>
        <SkillRehearsal
          key={JSON.stringify([
            target.actorId,
            target.binding.id,
            target.revision,
            manifestVersion,
          ])}
          target={target}
          original={skillMd}
          initial={editing ? draft : skillMd}
          close={() => {
            setRehearsing(false);
            setEditing(false);
            setDraft("");
          }}
          onPublished={(binding) => {
            setRehearsing(false);
            setEditing(false);
            setDraft("");
            setPublishedVersion(null);
            setAppliedVersion(binding.skill.manifest_version);
            onPublished?.(binding);
          }}
        />
      </Suspense>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Icon icon={FileCodeIcon} size={14} />
          <span>SKILL.md</span>
          <span className="font-mono text-[11px] font-normal text-muted-foreground">
            v{content.manifest_version}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {target ? (
            <Button
              size="compact"
              tone="secondary"
              disabled={publishMutation.isPending}
              onClick={() => setRehearsing(true)}
            >
              {t(r.open)}
            </Button>
          ) : null}
          {!editing ? (
            <>
              <Button
                onClick={() => void handleCopy()}
                size="compact"
                tone="ghost"
                type="button"
              >
                <Icon
                  icon={copied ? CheckmarkCircle02Icon : Copy01Icon}
                  size={13}
                />
                {copied ? t(m.copied) : t(m.copySkillMd)}
              </Button>
              {canEdit ? (
                <Button
                  onClick={() => {
                    setDraft(skillMd);
                    setEditError(null);
                    setPublishedVersion(null);
                    setEditing(true);
                  }}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={PencilEdit02Icon} size={13} />
                  {t(m.editSkillMd)}
                </Button>
              ) : null}
            </>
          ) : (
            <>
              <Button
                disabled={publishMutation.isPending}
                onClick={() => {
                  setEditing(false);
                  setEditError(null);
                }}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.cancelEdit)}
              </Button>
              <Button
                disabled={publishMutation.isPending}
                onClick={() => {
                  setEditError(null);
                  publishMutation.mutate(draft);
                }}
                size="compact"
                tone="primary"
                type="button"
              >
                {publishMutation.isPending
                  ? t(m.publishing)
                  : t(m.publishNewVersion)}
              </Button>
            </>
          )}
        </div>
      </div>

      {appliedVersion && appliedVersion === manifestVersion && target ? (
        <p role="status" className="text-xs text-foreground">
          {t(r.applied, { version: appliedVersion, agent: target.agentName })}
        </p>
      ) : null}
      {publishedVersion ? (
        <p className="text-xs text-foreground" role="status">
          {t(m.saveSucceeded, { version: publishedVersion })}
        </p>
      ) : null}

      {editing ? (
        <div className="flex flex-col gap-2">
          <p className="text-[11px] text-muted-foreground">
            {t(m.editingSkillMdHint)}
          </p>
          <textarea
            aria-label="SKILL.md"
            className="min-h-64 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={(event) => setDraft(event.target.value)}
            rows={14}
            value={draft}
          />
          {editError ? (
            <p className="text-xs text-destructive" role="alert">
              {editError}
            </p>
          ) : null}
        </div>
      ) : (
        <pre className="workspace-scrollbar max-h-80 overflow-auto rounded-lg border border-border/80 bg-muted/30 p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-foreground">
          {skillMd}
        </pre>
      )}

      {files.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t(m.packageFilesHeading)} ({files.length})
          </h4>
          <ul className="divide-y divide-border/60 rounded-lg border border-border/70 bg-card text-xs">
            {files.map((file) => (
              <li
                className="flex items-center justify-between gap-2 px-3 py-1.5"
                key={file.path}
              >
                <span className="min-w-0 truncate font-mono text-foreground">
                  {file.path}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {formatSkillBytes(file.size_bytes ?? 0)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
