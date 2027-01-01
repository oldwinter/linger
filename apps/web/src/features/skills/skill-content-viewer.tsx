import {
  AlertCircleIcon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  EyeIcon,
  FileCodeIcon,
  PencilEdit02Icon,
  SourceCodeIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentSkillBinding,
  TeamHubSkillManifest,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { AssetsPanel } from "./assets-rollback-lingerx/assets-panel";
import { assetMessages } from "./assets-rollback-lingerx/assets.messages";
import {
  packageFiles,
  packSkill,
  rememberVersion,
  SkillArchiveTooLargeError,
  type Files,
} from "./assets-rollback-lingerx/package-files";
import type { Target } from "./rehearsal/cases";
import { rehearsalMessages as r } from "./rehearsal/rehearsal.messages";
import {
  formatSkillBytes,
  parseSkillFrontmatterPreview,
} from "./skill-frontmatter";
import { SkillMarkdownPreview } from "./skill-markdown-preview";
import {
  invalidateSkillQueries,
  publishSkillManifest,
  skillManifestContentQueryOptions,
  uploadAgentSkillPackage,
} from "./skills-queries";
import {
  isPlainObject,
  nonEmptyString,
  safeSkillError,
} from "./skills-settings-resilience";
import { skillsMessages as m } from "./skills.messages";

const SkillRehearsal = lazy(() => import("./rehearsal/skill-rehearsal"));

type ContentViewMode = "preview" | "source";

interface SkillContentViewerProps {
  readonly allowStandalonePublish?: boolean;
  readonly editDisabledReason?: string;
  readonly editRequestNonce?: number;
  readonly editTargetAgentName?: string;
  readonly editableAgentId?: string;
  readonly initialEditing?: boolean;
  readonly initialRehearsing?: boolean;
  readonly rehearsal?: Target;
  readonly manifestVersion: string;
  readonly onCancelEdit?: () => void;
  readonly onManifestPublished?: (manifest: TeamHubSkillManifest) => void;
  readonly onPublished?: (binding: TeamHubAgentSkillBinding) => void;
  readonly onRequestEditTarget?: () => void;
  readonly skillId: string;
  readonly tenantId: string;
}

/**
 * Displays verified `SKILL.md` content (rendered Markdown preview or raw source)
 * and immutable package file index for a Skill Manifest. When `editableAgentId`
 * is provided (and the Skill is not a built-in platform default), users can edit
 * `SKILL.md` inline and publish a new immutable SemVer version.
 */
interface SkillBanner {
  readonly kind: "applied" | "published" | "restored";
  readonly version: string;
}

export function SkillContentViewer(props: SkillContentViewerProps) {
  return (
    <SkillScopedBannerHost
      key={JSON.stringify([
        props.tenantId,
        props.editableAgentId,
        props.skillId,
      ])}
      {...props}
    />
  );
}

function SkillScopedBannerHost(props: SkillContentViewerProps) {
  const [banner, setBanner] = useState<SkillBanner | null>(null);
  return (
    <ScopedSkillContentViewer
      key={props.manifestVersion}
      banner={banner}
      setBanner={setBanner}
      {...props}
    />
  );
}

interface PublishRequest {
  readonly assets?: Files;
  readonly attemptId: number;
  readonly draftGen: number;
  readonly idempotencyKey: string;
  readonly nextMarkdown: string;
}

interface PublishKeyState {
  readonly assets?: Files;
  readonly key: string;
  readonly target: string;
}

function cloneAssetFiles(assets: Files | undefined): Files | undefined {
  if (!assets) return undefined;
  const copy = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [path, bytes] of assets) {
    const cloned = new Uint8Array(bytes.byteLength);
    cloned.set(bytes);
    copy.set(path, cloned);
  }
  return copy;
}

function sameAssetFiles(
  left: Files | undefined,
  right: Files | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const [path, leftBytes] of left) {
    const rightBytes = right.get(path);
    if (!rightBytes || leftBytes.length !== rightBytes.length) return false;
    for (let i = 0; i < leftBytes.length; i += 1) {
      if (leftBytes[i] !== rightBytes[i]) return false;
    }
  }
  return true;
}

function ScopedSkillContentViewer({
  allowStandalonePublish = false,
  banner,
  editDisabledReason,
  editRequestNonce,
  editTargetAgentName,
  editableAgentId,
  initialEditing = false,
  initialRehearsing = false,
  rehearsal,
  manifestVersion,
  onCancelEdit,
  onManifestPublished,
  onPublished,
  onRequestEditTarget,
  setBanner,
  skillId,
  tenantId,
}: SkillContentViewerProps & {
  readonly banner: SkillBanner | null;
  readonly setBanner: (next: SkillBanner | null) => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [viewMode, setViewMode] = useState<ContentViewMode>("preview");
  const [rehearsing, setRehearsing] = useState(initialRehearsing);
  const [managing, setManaging] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const initialEditAppliedRef = useRef(false);
  const lastEditRequestNonceRef = useRef(editRequestNonce ?? 0);
  const mountedRef = useRef(false);
  const attemptSeqRef = useRef(0);
  const draftGenRef = useRef(0);
  const activeAttemptRef = useRef<number | null>(null);
  const publishKeyRef = useRef<PublishKeyState | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    // Invalidate in-flight publish attempts across skill/version switches or unmount.
    attemptSeqRef.current += 1;
    activeAttemptRef.current = null;
    publishKeyRef.current = null;
    return () => {
      mountedRef.current = false;
      attemptSeqRef.current += 1;
      activeAttemptRef.current = null;
      publishKeyRef.current = null;
    };
  }, [tenantId, editableAgentId, skillId, manifestVersion]);

  const contentQuery = useQuery(
    skillManifestContentQueryOptions(
      client,
      tenantId,
      skillId,
      manifestVersion,
    ),
  );

  const loadedSkillMd =
    typeof contentQuery.data?.skill_md === "string"
      ? contentQuery.data.skill_md
      : "";
  const loadedCanEdit =
    (Boolean(editableAgentId) || allowStandalonePublish) &&
    Boolean(contentQuery.data && !contentQuery.data.is_default);

  useEffect(() => {
    if (
      initialEditing &&
      !initialEditAppliedRef.current &&
      contentQuery.data &&
      loadedCanEdit
    ) {
      initialEditAppliedRef.current = true;
      setDraft(loadedSkillMd);
      setEditing(true);
    }
  }, [contentQuery.data, initialEditing, loadedCanEdit, loadedSkillMd]);

  useEffect(() => {
    if (
      editRequestNonce !== undefined &&
      editRequestNonce !== lastEditRequestNonceRef.current &&
      contentQuery.data &&
      loadedCanEdit
    ) {
      lastEditRequestNonceRef.current = editRequestNonce;
      setDraft(loadedSkillMd);
      setEditError(null);
      setBanner(null);
      setEditing(true);
    }
  }, [
    contentQuery.data,
    editRequestNonce,
    loadedCanEdit,
    loadedSkillMd,
    setBanner,
  ]);

  const publishMutation = useMutation({
    mutationFn: async ({
      assets,
      idempotencyKey,
      nextMarkdown,
    }: PublishRequest) => {
      if (!editableAgentId && !allowStandalonePublish) {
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
      const source = contentQuery.data;
      if (!source) throw new Error(t(assetMessages.unavailable));
      const needsPackage =
        Boolean(assets) ||
        !source.files?.length ||
        source.files.some((file) => file?.path !== "SKILL.md");
      let file: File;
      if (needsPackage) {
        try {
          const original = await queryClient.fetchQuery(
            packageFiles(client, tenantId, source),
          );
          rememberVersion(queryClient, tenantId, source, original);
          file = await packSkill(nextMarkdown, assets ?? original);
        } catch (error) {
          const message =
            error instanceof SkillArchiveTooLargeError
              ? assetMessages.archiveTooLarge
              : assetMessages.unavailable;
          throw new Error(t(message), { cause: error });
        }
      } else {
        rememberVersion(queryClient, tenantId, source, new Map());
        file = new File([nextMarkdown], "SKILL.md", { type: "text/markdown" });
      }
      if (editableAgentId) {
        const binding = await uploadAgentSkillPackage(
          client,
          tenantId,
          editableAgentId,
          file,
          idempotencyKey,
        );
        const version =
          isPlainObject(binding) && isPlainObject(binding.skill)
            ? nonEmptyString(binding.skill.manifest_version)
            : undefined;
        if (!version) {
          throw new Error(t(m.bindingActionFailed));
        }
        await invalidateSkillQueries(queryClient, tenantId);
        return {
          binding,
          manifest: undefined as TeamHubSkillManifest | undefined,
          version,
        };
      }
      const manifest = await publishSkillManifest(client, tenantId, file, {
        idempotencyKey,
        skillId,
      });
      const version = isPlainObject(manifest)
        ? nonEmptyString(manifest.manifest_version)
        : undefined;
      if (!version) {
        throw new Error(t(m.bindingActionFailed));
      }
      await invalidateSkillQueries(queryClient, tenantId);
      return {
        binding: undefined as TeamHubAgentSkillBinding | undefined,
        manifest,
        version,
      };
    },
    onSuccess: ({ binding, manifest, version }, variables) => {
      if (publishKeyRef.current?.key === variables.idempotencyKey) {
        publishKeyRef.current = null;
      }
      if (
        !mountedRef.current ||
        attemptSeqRef.current !== variables.attemptId ||
        draftGenRef.current !== variables.draftGen
      ) {
        return;
      }
      setEditing(false);
      setEditError(null);
      setManaging(false);
      setBanner({ kind: "published", version });
      if (binding) onPublished?.(binding);
      if (manifest) onManifestPublished?.(manifest);
    },
    onError: (error, variables) => {
      if (
        !mountedRef.current ||
        attemptSeqRef.current !== variables.attemptId ||
        draftGenRef.current !== variables.draftGen
      ) {
        return;
      }
      setEditError(safeSkillError(error, t(m.bindingActionFailed)));
    },
    onSettled: (_data, _error, variables) => {
      if (activeAttemptRef.current === variables.attemptId) {
        activeAttemptRef.current = null;
      }
    },
  });

  function handlePublish(input: {
    readonly assets?: Files;
    readonly nextMarkdown: string;
  }) {
    if (activeAttemptRef.current !== null || publishMutation.isPending) {
      return;
    }
    setEditError(null);
    const clonedAssets = cloneAssetFiles(input.assets);
    const target = JSON.stringify([
      tenantId,
      editableAgentId ?? "",
      skillId,
      manifestVersion,
      input.nextMarkdown,
    ]);
    const idempotencyKey =
      publishKeyRef.current?.target === target &&
      sameAssetFiles(publishKeyRef.current.assets, clonedAssets)
        ? publishKeyRef.current.key
        : createTeamHubIdempotencyKey();
    publishKeyRef.current = {
      assets: cloneAssetFiles(clonedAssets),
      key: idempotencyKey,
      target,
    };
    const attemptId = ++attemptSeqRef.current;
    const draftGen = draftGenRef.current;
    activeAttemptRef.current = attemptId;
    try {
      publishMutation.mutate({
        assets: clonedAssets,
        attemptId,
        draftGen,
        idempotencyKey,
        nextMarkdown: input.nextMarkdown,
      });
    } catch (error) {
      if (activeAttemptRef.current === attemptId) {
        activeAttemptRef.current = null;
      }
      throw error;
    }
  }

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
      <p className="text-xs text-app-muted" role="status">
        {t(m.loadingContent)}
      </p>
    );
  }

  if (contentQuery.isError || !isPlainObject(contentQuery.data)) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-app-danger-border bg-app-status-danger-surface px-3 py-2 text-xs text-app-danger">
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
  const shownManifestVersion =
    nonEmptyString(content.manifest_version) ?? manifestVersion;
  const skillMd = typeof content.skill_md === "string" ? content.skill_md : "";
  const files = Array.isArray(content.files)
    ? content.files.filter((file): file is NonNullable<typeof file> =>
        Boolean(file && typeof file.path === "string"),
      )
    : [];
  const canEdit =
    (Boolean(editableAgentId) || allowStandalonePublish) && !content.is_default;
  const isStandaloneEdit = canEdit && !editableAgentId;
  const editsSharedOriginal =
    canEdit &&
    Boolean(content.access_scope) &&
    content.access_scope !== "owner";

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
            setBanner({
              kind: "applied",
              version: binding.skill.manifest_version,
            });
            onPublished?.(binding);
          }}
        />
      </Suspense>
    );
  }

  const viewTabs: readonly SegmentedTab<ContentViewMode>[] = [
    {
      id: "preview",
      label: (
        <>
          <Icon icon={EyeIcon} size={13} />
          <span>{t(m.viewModePreview)}</span>
        </>
      ),
    },
    {
      id: "source",
      label: (
        <>
          <Icon icon={SourceCodeIcon} size={13} />
          <span>{t(m.viewModeSource)}</span>
        </>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-app-ink">
            <Icon className="text-app-muted" icon={FileCodeIcon} size={14} />
            <span>SKILL.md</span>
            <span className="font-mono text-[11px] font-normal tabular-nums text-app-muted">
              v{shownManifestVersion}
            </span>
          </div>
          {!editing ? (
            <SegmentedTabs
              items={viewTabs}
              label={t(m.viewModeLabel)}
              onChange={setViewMode}
              value={viewMode}
            />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {managing ? null : target ? (
            <Button
              size="compact"
              tone="secondary"
              disabled={publishMutation.isPending}
              onClick={() => setRehearsing(true)}
            >
              {t(r.open)}
            </Button>
          ) : null}
          {managing ? null : !editing ? (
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
                    draftGenRef.current += 1;
                    setDraft(skillMd);
                    setEditError(null);
                    setBanner(null);
                    setEditing(true);
                  }}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={PencilEdit02Icon} size={13} />
                  {t(m.editSkillMd)}
                </Button>
              ) : !content.is_default && onRequestEditTarget ? (
                <Button
                  onClick={onRequestEditTarget}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={PencilEdit02Icon} size={13} />
                  {t(m.editSkillMd)}
                </Button>
              ) : !content.is_default && editDisabledReason ? (
                <Button
                  disabled
                  size="compact"
                  title={editDisabledReason}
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
                  publishKeyRef.current = null;
                  draftGenRef.current += 1;
                  setEditing(false);
                  setEditError(null);
                  onCancelEdit?.();
                }}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(m.cancelEdit)}
              </Button>
              <Button
                disabled={publishMutation.isPending}
                onClick={() => handlePublish({ nextMarkdown: draft })}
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

      {banner?.kind === "applied" &&
      banner.version === manifestVersion &&
      target ? (
        <p role="status" className="text-xs text-app-ink">
          {t(r.applied, { version: banner.version, agent: target.agentName })}
        </p>
      ) : null}
      {banner?.kind === "published" ? (
        <p className="text-xs text-app-ink" role="status">
          {t(m.saveSucceeded, { version: banner.version })}
        </p>
      ) : null}

      {!editing && !canEdit && !content.is_default && editDisabledReason ? (
        <p className="text-xs text-app-muted">{editDisabledReason}</p>
      ) : null}

      {editing ? (
        <div className="flex flex-col gap-2">
          {editTargetAgentName ? (
            <div
              className="flex items-start gap-2 rounded-lg border border-app-border bg-muted/40 px-3 py-2 text-xs text-app-body"
              role="note"
            >
              <Icon
                className="mt-0.5 shrink-0 text-app-muted"
                icon={AlertCircleIcon}
                size={14}
              />
              <span>
                {t(m.editingBindTargetNotice, { agent: editTargetAgentName })}
              </span>
            </div>
          ) : null}
          {editsSharedOriginal ? (
            <div
              className="flex items-start gap-2 rounded-lg border border-app-border bg-muted/50 px-3 py-2 text-xs text-app-body"
              role="note"
            >
              <Icon
                className="mt-0.5 shrink-0 text-app-warning"
                icon={AlertCircleIcon}
                size={14}
              />
              <span>
                {t(
                  isStandaloneEdit
                    ? m.editingSharedSkillForkStandaloneNotice
                    : m.editingSharedSkillForkNotice,
                )}
              </span>
            </div>
          ) : null}
          <p className="text-xs text-app-muted">
            {t(
              isStandaloneEdit
                ? m.editingStandaloneSkillHint
                : m.editingSkillMdHint,
            )}
          </p>
          <textarea
            aria-label="SKILL.md"
            className="min-h-72 w-full resize-y rounded-lg border border-app-border bg-background p-3 font-mono text-xs leading-5 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
            disabled={publishMutation.isPending}
            onChange={(event) => {
              draftGenRef.current += 1;
              setDraft(event.target.value);
            }}
            rows={16}
            value={draft}
          />
          {editError ? (
            <p className="text-xs text-app-danger" role="alert">
              {editError}
            </p>
          ) : null}
        </div>
      ) : viewMode === "preview" ? (
        <SkillMarkdownPreview
          emptyLabel={t(m.emptyPreviewNotice)}
          markdown={skillMd}
        />
      ) : (
        <pre className="workspace-scrollbar max-h-[52vh] overflow-auto rounded-xl border border-app-border bg-muted/30 p-3.5 font-mono text-xs leading-5 whitespace-pre-wrap text-app-ink">
          {skillMd}
        </pre>
      )}

      {banner?.kind === "restored" && banner.version === manifestVersion && (
        <p role="status" className="text-xs text-app-ink">
          {t(assetMessages.restored, { version: banner.version })}
        </p>
      )}
      {!editing &&
        (!content.is_default ||
          files.some((file) => file.path.startsWith("assets/"))) && (
          <AssetsPanel
            key={`${skillId}@${manifestVersion}`}
            content={content}
            tenantId={tenantId}
            agentId={editableAgentId}
            editable={canEdit}
            pending={publishMutation.isPending}
            managing={managing}
            setManaging={(value) => {
              if (!value) {
                publishKeyRef.current = null;
                draftGenRef.current += 1;
              }
              setManaging(value);
              setEditError(null);
              setBanner(null);
            }}
            save={(assets) => handlePublish({ assets, nextMarkdown: skillMd })}
            error={editError}
            restored={(manifest, binding) => {
              const version = isPlainObject(manifest)
                ? nonEmptyString(manifest.manifest_version)
                : undefined;
              if (version) {
                setBanner({
                  kind: "restored",
                  version,
                });
              }
              if (binding) onPublished?.(binding);
              else if (isPlainObject(manifest)) onManifestPublished?.(manifest);
            }}
          />
        )}

      {!managing && files.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <h4 className="text-xs font-medium text-app-muted">
              {t(m.packageFilesHeading)}
            </h4>
            <span className="text-xs tabular-nums text-app-muted">
              ({files.length})
            </span>
          </div>
          <ul className="divide-y divide-app-border/70 rounded-xl border border-app-border bg-app-surface text-xs">
            {files.map((file) => (
              <li
                className="flex items-center justify-between gap-2 px-3 py-2"
                key={file.path}
              >
                <span className="min-w-0 truncate font-mono text-app-ink">
                  {file.path}
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-app-muted">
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
