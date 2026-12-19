import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  FileCodeIcon,
  PlusSignIcon,
  SparklesIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubSkillManifest } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { LocalSkillsPanel } from "./local-skills-panel";
import { SkillContentViewer } from "./skill-content-viewer";
import {
  isLocalSkillRuntime,
  formatLocalSkillRuntimeLabel,
} from "./skill-frontmatter";
import {
  SkillUploadDialog,
  type SkillUploadDialogMode,
} from "./skill-upload-dialog";
import {
  agentSkillBindingsQueryOptions,
  deleteAgentSkillBinding,
  invalidateSkillQueries,
  putAgentSkillBinding,
  skillManifestsQueryOptions,
} from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

function hasConfigSchemaProperties(
  schema: Record<string, unknown> | undefined,
): boolean {
  if (!schema || typeof schema !== "object") return false;
  const props = schema.properties;
  return Boolean(
    props && typeof props === "object" && Object.keys(props).length > 0,
  );
}

/**
 * Full power-user Skills manager for one Agent: upload/create, bind from Library,
 * toggle on/off, inspect & edit SKILL.md, edit JSON config, unbind, view built-in
 * defaults, and inspect inherited local Computer Skills.
 */
export function AgentSkillsManager({
  agentId,
  compact = false,
  showHubLink = true,
  tenantId,
}: {
  readonly agentId: string;
  readonly compact?: boolean;
  readonly showHubLink?: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const bindingsQuery = useQuery(
    agentSkillBindingsQueryOptions(client, tenantId, agentId),
  );
  const manifestsQuery = useQuery(skillManifestsQueryOptions(client, tenantId));

  const [uploadDialogMode, setUploadDialogMode] =
    useState<SkillUploadDialogMode | null>(null);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [inspectedSkillKey, setInspectedSkillKey] = useState<string | null>(
    null,
  );
  const [editingConfigSkillId, setEditingConfigSkillId] = useState<
    string | null
  >(null);
  const [configDraft, setConfigDraft] = useState("{}");
  const [configError, setConfigError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [showLocalSection, setShowLocalSection] = useState(false);

  const currentActorId = Array.isArray(identityQuery.data?.actors)
    ? identityQuery.data.actors.find((actor) => actor?.tenant_id === tenantId)
        ?.id
    : undefined;
  const agents = Array.isArray(agentsQuery.data?.items)
    ? agentsQuery.data.items.filter((item): item is NonNullable<typeof item> =>
        Boolean(item && typeof item === "object" && item.actor),
      )
    : [];
  const agent = agents.find((item) => item.actor.id === agentId);
  const canEdit = Boolean(
    !agent?.created_by?.id ||
    !currentActorId ||
    agent.created_by.id === currentActorId,
  );

  const allAgentSkills = useMemo(
    () =>
      Array.isArray(agent?.skill_bindings)
        ? agent.skill_bindings.filter(
            (skill): skill is NonNullable<typeof skill> =>
              Boolean(skill && typeof skill === "object"),
          )
        : [],
    [agent?.skill_bindings],
  );
  const explicitBindings = useMemo(
    () =>
      Array.isArray(bindingsQuery.data?.items)
        ? bindingsQuery.data.items.filter(
            (item): item is NonNullable<typeof item> =>
              Boolean(item && typeof item === "object" && item.skill?.skill_id),
          )
        : [],
    [bindingsQuery.data?.items],
  );
  const explicitIds = useMemo(
    () => new Set(explicitBindings.map((item) => item.skill.skill_id)),
    [explicitBindings],
  );
  const defaultSkills = useMemo(
    () =>
      allAgentSkills.filter(
        (skill) => skill.is_default && !explicitIds.has(skill.skill_id),
      ),
    [allAgentSkills, explicitIds],
  );

  const manifests = useMemo(
    () =>
      Array.isArray(manifestsQuery.data)
        ? manifestsQuery.data.filter(
            (manifest): manifest is TeamHubSkillManifest =>
              Boolean(manifest && typeof manifest === "object"),
          )
        : [],
    [manifestsQuery.data],
  );
  const manifestsBySkillVersion = useMemo(
    () =>
      new Map(
        manifests.map((manifest) => [
          `${manifest.skill_id}\u0000${manifest.manifest_version}`,
          manifest,
        ]),
      ),
    [manifests],
  );
  const latestManifestBySkillId = useMemo(() => {
    const map = new Map<string, TeamHubSkillManifest>();
    for (const manifest of manifests) {
      if (manifest.availability !== "active") continue;
      const existing = map.get(manifest.skill_id);
      if (
        !existing ||
        Date.parse(manifest.created_at) >= Date.parse(existing.created_at)
      ) {
        map.set(manifest.skill_id, manifest);
      }
    }
    return map;
  }, [manifests]);

  const namesBySkillId = useMemo(() => {
    const map = new Map<string, string>();
    for (const skill of allAgentSkills) {
      map.set(skill.skill_id, skill.name);
    }
    for (const manifest of manifests) {
      if (!map.has(manifest.skill_id)) {
        map.set(manifest.skill_id, manifest.name);
      }
    }
    return map;
  }, [allAgentSkills, manifests]);

  const bindableLibrarySkills = useMemo(
    () =>
      [...latestManifestBySkillId.values()]
        .filter((manifest) => !explicitIds.has(manifest.skill_id))
        .sort((left, right) => left.name.localeCompare(right.name)),
    [explicitIds, latestManifestBySkillId],
  );

  const mutationInFlightRef = useRef(false);
  const releaseMutationLock = () => {
    mutationInFlightRef.current = false;
  };

  const toggleMutation = useMutation({
    mutationFn: async (skillId: string) => {
      const current = bindingsQuery.data;
      const binding = current?.items.find(
        (item) => item.skill.skill_id === skillId,
      );
      if (!current || !binding) throw new Error(t(m.loadSkillsFailed));
      return putAgentSkillBinding(client, tenantId, agentId, skillId, {
        config: binding.config,
        enabled: !binding.enabled,
        expected_binding_version: current.binding_version,
        manifest_version: binding.skill.manifest_version,
      });
    },
    onSuccess: async () => {
      setActionError(null);
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      setActionError(
        error instanceof Error ? error.message : t(m.bindingActionFailed),
      );
    },
    onSettled: releaseMutationLock,
  });

  const bindFromLibraryMutation = useMutation({
    mutationFn: async (manifest: TeamHubSkillManifest) => {
      const current = bindingsQuery.data;
      if (!current) throw new Error(t(m.loadSkillsFailed));
      return putAgentSkillBinding(
        client,
        tenantId,
        agentId,
        manifest.skill_id,
        {
          config: {},
          enabled: true,
          expected_binding_version: current.binding_version,
          manifest_version: manifest.manifest_version,
        },
      );
    },
    onSuccess: async () => {
      setActionError(null);
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      setActionError(
        error instanceof Error ? error.message : t(m.bindingActionFailed),
      );
    },
    onSettled: releaseMutationLock,
  });

  const unbindMutation = useMutation({
    mutationFn: async (skillId: string) => {
      const current = bindingsQuery.data;
      if (!current) throw new Error(t(m.loadSkillsFailed));
      return deleteAgentSkillBinding(
        client,
        tenantId,
        agentId,
        skillId,
        current.binding_version,
      );
    },
    onSuccess: async () => {
      setActionError(null);
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      setActionError(
        error instanceof Error ? error.message : t(m.bindingActionFailed),
      );
    },
    onSettled: releaseMutationLock,
  });

  const saveConfigMutation = useMutation({
    mutationFn: async ({
      config,
      skillId,
    }: {
      readonly config: Record<string, unknown>;
      readonly skillId: string;
    }) => {
      const current = bindingsQuery.data;
      const binding = current?.items.find(
        (item) => item.skill.skill_id === skillId,
      );
      if (!current || !binding) throw new Error(t(m.loadSkillsFailed));
      return putAgentSkillBinding(client, tenantId, agentId, skillId, {
        config,
        enabled: binding.enabled,
        expected_binding_version: current.binding_version,
        manifest_version: binding.skill.manifest_version,
      });
    },
    onSuccess: async () => {
      setConfigError(null);
      setEditingConfigSkillId(null);
      setActionStatus(t(m.configSaved));
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      setConfigError(
        error instanceof Error ? error.message : t(m.bindingActionFailed),
      );
    },
    onSettled: releaseMutationLock,
  });

  const isBusy =
    toggleMutation.isPending ||
    bindFromLibraryMutation.isPending ||
    unbindMutation.isPending ||
    saveConfigMutation.isPending;

  function acquireMutationLock(): boolean {
    if (isBusy || mutationInFlightRef.current) return false;
    mutationInFlightRef.current = true;
    return true;
  }

  const placement = agent?.runtime?.placement;
  const localPlacement =
    placement?.type === "local" &&
    placement.computer_id &&
    placement.runtime_type &&
    isLocalSkillRuntime(placement.runtime_type)
      ? {
          computerId: placement.computer_id,
          runtimeType: placement.runtime_type,
        }
      : null;

  if (bindingsQuery.isPending || agentsQuery.isPending) {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {t(m.loadingSkills)}
      </p>
    );
  }

  if (bindingsQuery.isError || agentsQuery.isError) {
    return (
      <div className="flex flex-col items-start gap-2" role="alert">
        <p className="text-xs text-destructive">{t(m.loadSkillsFailed)}</p>
        <Button
          onClick={() => {
            if (bindingsQuery.isError) void bindingsQuery.refetch();
            if (agentsQuery.isError) void agentsQuery.refetch();
          }}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.tryAgain)}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              onClick={() => setUploadDialogMode("write")}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={PlusSignIcon} size={13} />
              {t(m.newSkillButton)}
            </Button>
            <Button
              onClick={() => setUploadDialogMode("upload")}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={Upload01Icon} size={13} />
              {t(m.uploadPackageButton)}
            </Button>
            <Button
              onClick={() => setLibraryPickerOpen((open) => !open)}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={SparklesIcon} size={13} />
              {t(
                libraryPickerOpen
                  ? m.closeLibraryPicker
                  : m.addFromLibraryButton,
              )}
            </Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {t(m.readOnlyAgentHint)}
          </p>
        )}
        {showHubLink ? (
          <Link
            className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            to={`/t/${encodeURIComponent(tenantId)}/settings/skills`}
          >
            {t(m.openFullSkillsHub)}
          </Link>
        ) : null}
      </div>

      {libraryPickerOpen && canEdit ? (
        <section className="rounded-xl border border-border bg-muted/25 p-3">
          <h3 className="text-xs font-semibold text-foreground">
            {t(m.addFromLibraryButton)}
          </h3>
          {bindableLibrarySkills.length === 0 ? (
            <p className="mt-2 text-xs text-muted-foreground">
              {t(m.noBindableLibrarySkills)}
            </p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1.5">
              {bindableLibrarySkills.map((manifest) => (
                <li
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-3 py-2"
                  key={`${manifest.skill_id}@${manifest.manifest_version}`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-xs font-semibold text-foreground">
                        /{manifest.package_name}
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        v{manifest.manifest_version}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {manifest.description}
                    </p>
                  </div>
                  <Button
                    disabled={isBusy}
                    onClick={() => {
                      if (!acquireMutationLock()) return;
                      bindFromLibraryMutation.mutate(manifest);
                    }}
                    size="compact"
                    tone="secondary"
                    type="button"
                  >
                    {t(m.bindAction)}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {actionError ? (
        <p className="text-xs text-destructive" role="alert">
          {actionError}
        </p>
      ) : null}
      {actionStatus ? (
        <p className="text-xs text-foreground" role="status">
          {actionStatus}
        </p>
      ) : null}

      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t(m.customSkillsHeading)} ({explicitBindings.length})
        </h3>
        {explicitBindings.length > 0 ? (
          <ul
            aria-label={t(m.customSkillsHeading)}
            className="flex flex-col gap-2"
          >
            {explicitBindings.map((binding) => {
              const skillId = binding.skill.skill_id;
              const version = binding.skill.manifest_version;
              const manifest = manifestsBySkillVersion.get(
                `${skillId}\u0000${version}`,
              );
              const skillName =
                manifest?.name ?? namesBySkillId.get(skillId) ?? skillId;
              const inspectKey = `${skillId}@${version}`;
              const isInspecting = inspectedSkillKey === inspectKey;
              const isEditingConfig = editingConfigSkillId === skillId;
              const configurableSchema = hasConfigSchemaProperties(
                manifest?.config_schema,
              );

              return (
                <li
                  className="flex flex-col gap-3 rounded-xl border border-border bg-card px-3.5 py-3"
                  key={skillId}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-xs font-semibold text-foreground">
                          /{manifest?.package_name ?? skillName}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          v{version}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0 text-[10px] font-medium ${
                            binding.enabled
                              ? "bg-accent text-foreground"
                              : "bg-muted text-muted-foreground"
                          }`}
                        >
                          {t(
                            binding.enabled
                              ? m.statusEnabled
                              : m.statusDisabled,
                          )}
                        </span>
                      </div>
                      {manifest?.description ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {manifest.description}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      <Button
                        data-voice-close={isInspecting ? "true" : undefined}
                        onClick={() =>
                          setInspectedSkillKey(isInspecting ? null : inspectKey)
                        }
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={FileCodeIcon} size={13} />
                        {t(
                          isInspecting ? m.hideInspectButton : m.inspectButton,
                        )}
                      </Button>
                      {canEdit && configurableSchema ? (
                        <Button
                          onClick={() => {
                            if (isEditingConfig) {
                              setEditingConfigSkillId(null);
                              setConfigError(null);
                            } else {
                              setConfigDraft(
                                JSON.stringify(binding.config ?? {}, null, 2),
                              );
                              setConfigError(null);
                              setEditingConfigSkillId(skillId);
                            }
                          }}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          {t(m.configButton)}
                        </Button>
                      ) : null}
                      {canEdit ? (
                        <>
                          <Button
                            disabled={isBusy}
                            onClick={() => {
                              if (!acquireMutationLock()) return;
                              toggleMutation.mutate(skillId);
                            }}
                            size="compact"
                            tone="secondary"
                            type="button"
                          >
                            {t(
                              binding.enabled
                                ? m.disableAction
                                : m.enableAction,
                            )}
                          </Button>
                          <Button
                            aria-label={`${t(m.unbindAction)} ${skillName}`}
                            data-voice-risk="never"
                            disabled={isBusy}
                            onClick={() => {
                              if (!acquireMutationLock()) return;
                              unbindMutation.mutate(skillId);
                            }}
                            size="compactIcon"
                            tone="ghost"
                            type="button"
                          >
                            <Icon icon={Delete02Icon} size={14} />
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>

                  {isEditingConfig && canEdit ? (
                    <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
                      <label className="text-[11px] font-medium text-foreground">
                        {t(m.configEditorLabel)}
                      </label>
                      <textarea
                        className="min-h-24 w-full rounded-lg border border-border bg-background p-2 font-mono text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onChange={(event) => setConfigDraft(event.target.value)}
                        rows={4}
                        value={configDraft}
                      />
                      {configError ? (
                        <p className="text-xs text-destructive" role="alert">
                          {configError}
                        </p>
                      ) : null}
                      <div className="flex justify-end gap-1.5">
                        <Button
                          onClick={() => {
                            setEditingConfigSkillId(null);
                            setConfigError(null);
                          }}
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          {t(m.cancelEdit)}
                        </Button>
                        <Button
                          disabled={isBusy}
                          onClick={() => {
                            if (isBusy || mutationInFlightRef.current) return;
                            try {
                              const parsed: unknown = JSON.parse(configDraft);
                              if (
                                !parsed ||
                                typeof parsed !== "object" ||
                                Array.isArray(parsed)
                              ) {
                                setConfigError(t(m.invalidJsonConfig));
                                return;
                              }
                              setConfigError(null);
                              if (!acquireMutationLock()) return;
                              saveConfigMutation.mutate({
                                config: parsed as Record<string, unknown>,
                                skillId,
                              });
                            } catch {
                              setConfigError(t(m.invalidJsonConfig));
                            }
                          }}
                          size="compact"
                          tone="primary"
                          type="button"
                        >
                          {t(m.saveConfigButton)}
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {isInspecting ? (
                    <div className="border-t border-border/60 pt-3">
                      <SkillContentViewer
                        rehearsal={
                          currentActorId &&
                          agent &&
                          canEdit &&
                          bindingsQuery.data
                            ? {
                                actorId: currentActorId,
                                agentName: agent.actor.display_name,
                                binding,
                                revision: bindingsQuery.data.binding_version,
                                versions: manifests
                                  .filter(
                                    (v) =>
                                      v.skill_id === skillId &&
                                      v.file_count === 1 &&
                                      v.availability === "active",
                                  )
                                  .map((v) => v.manifest_version),
                              }
                            : undefined
                        }
                        editableAgentId={canEdit ? agentId : undefined}
                        manifestVersion={version}
                        onPublished={(nextBinding) => {
                          setInspectedSkillKey(
                            `${nextBinding.skill.skill_id}@${nextBinding.skill.manifest_version}`,
                          );
                        }}
                        skillId={skillId}
                        tenantId={tenantId}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground" role="status">
            {t(m.noCustomSkillsBound)}
          </p>
        )}
      </section>

      {localPlacement ? (
        <section className="flex flex-col gap-2">
          <button
            aria-expanded={showLocalSection}
            className="flex items-center justify-between gap-2 rounded-lg px-1 py-1 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground"
            onClick={() => setShowLocalSection((value) => !value)}
            type="button"
          >
            <span>
              {t(m.localSkillsHeading)} ·{" "}
              {formatLocalSkillRuntimeLabel(localPlacement.runtimeType)}
            </span>
            <Icon
              icon={showLocalSection ? ArrowDown01Icon : ArrowRight01Icon}
              size={14}
            />
          </button>
          {showLocalSection ? (
            <LocalSkillsPanel
              compact
              fixedComputerId={localPlacement.computerId}
              fixedRuntimeType={localPlacement.runtimeType}
              tenantId={tenantId}
            />
          ) : null}
        </section>
      ) : null}

      {defaultSkills.length > 0 ? (
        <section className="flex flex-col gap-2">
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t(m.builtinSkillsHeading)} ({defaultSkills.length})
            </h3>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {t(m.builtinSkillsSummary, { count: defaultSkills.length })}
            </p>
          </div>
          <ul
            aria-label={t(m.builtinSkillsHeading)}
            className="flex flex-col gap-1.5"
          >
            {defaultSkills.map((skill) => {
              const inspectKey = `${skill.skill_id}@${skill.manifest_version}`;
              const isInspecting = inspectedSkillKey === inspectKey;
              return (
                <li
                  className="flex flex-col gap-2.5 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2.5"
                  key={skill.skill_id}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-xs font-medium text-foreground">
                          /{skill.name}
                        </span>
                        <span className="shrink-0 rounded-full border border-border bg-card px-2 py-0 text-[10px] text-muted-foreground">
                          {t(m.alwaysOnBadge)}
                        </span>
                      </div>
                      {!compact && skill.description ? (
                        <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                          {skill.description}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      data-voice-close={isInspecting ? "true" : undefined}
                      onClick={() =>
                        setInspectedSkillKey(isInspecting ? null : inspectKey)
                      }
                      size="compact"
                      tone="ghost"
                      type="button"
                    >
                      <Icon icon={FileCodeIcon} size={13} />
                      {t(isInspecting ? m.hideInspectButton : m.inspectButton)}
                    </Button>
                  </div>
                  {isInspecting ? (
                    <div className="border-t border-border/60 pt-2.5">
                      <SkillContentViewer
                        manifestVersion={skill.manifest_version}
                        skillId={skill.skill_id}
                        tenantId={tenantId}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {uploadDialogMode ? (
        <SkillUploadDialog
          agents={agents}
          fixedAgentId={agentId}
          initialMode={uploadDialogMode}
          onClose={() => setUploadDialogMode(null)}
          onUploaded={(binding) => {
            setActionStatus(
              t(m.uploadSuccess, { name: binding.skill.skill_id }),
            );
            setInspectedSkillKey(
              `${binding.skill.skill_id}@${binding.skill.manifest_version}`,
            );
          }}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}
