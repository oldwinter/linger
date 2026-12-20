import {
  LaptopIcon,
  PlusSignIcon,
  Search01Icon,
  SparklesIcon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { SettingsPageHeading } from "@/features/settings/settings-page-heading";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentSkillBinding,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { AgentSkillsManager } from "./agent-skills-manager";
import { LocalSkillsPanel } from "./local-skills-panel";
import { SkillContentViewer } from "./skill-content-viewer";
import {
  formatLocalSkillRuntimeLabel,
  formatSkillBytes,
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

type SkillsHubTab = "library" | "agents" | "local";
type LibraryFilter = "all" | "custom" | "builtin";

interface CatalogSkillGroup {
  readonly accessScope: "platform" | "tenant" | "owner";
  readonly boundAgentCount: number;
  readonly description: string;
  readonly isDefault: boolean;
  readonly latestVersion: string;
  readonly name: string;
  readonly packageName: string;
  readonly skillId: string;
  readonly versions: readonly {
    readonly availability: "active" | "disabled";
    readonly fileCount: number;
    readonly manifestVersion: string;
    readonly packageSha256: string;
    readonly sizeBytes: number;
  }[];
}

/**
 * Settings → Skills management hub:
 * - Library: browse, search, inspect SKILL.md, edit & publish new versions, and assign across Agents.
 * - By Agent: manage one Agent's custom bindings, config JSON, defaults, and inherited local Skills.
 * - Local Computers: scan user-installed Skills across Codex, Claude Code, Pi, Antigravity, Gemini, Cursor, OpenCode, and Hermes.
 */
export function SkillsSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");

  const [activeTab, setActiveTab] = useState<SkillsHubTab>("library");
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [selectedVersionBySkill, setSelectedVersionBySkill] = useState<
    Record<string, string>
  >({});
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [uploadDialogMode, setUploadDialogMode] =
    useState<SkillUploadDialogMode | null>(null);
  const [matrixError, setMatrixError] = useState<string | null>(null);

  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const manifestsQuery = useQuery(skillManifestsQueryOptions(client, tenantId));

  const currentActorId = (
    Array.isArray(identityQuery.data?.actors) ? identityQuery.data.actors : []
  ).find((actor) => actor?.tenant_id === tenantId)?.id;

  const allAgents = useMemo(
    () =>
      Array.isArray(agentsQuery.data?.items)
        ? agentsQuery.data.items.filter((agent): agent is TeamHubTenantAgent =>
            Boolean(agent && typeof agent === "object" && agent.actor),
          )
        : [],
    [agentsQuery.data?.items],
  );
  const ownedAgents = useMemo(
    () =>
      allAgents.filter(
        (agent) =>
          !currentActorId ||
          !agent.created_by?.id ||
          agent.created_by.id === currentActorId,
      ),
    [allAgents, currentActorId],
  );

  // Fetch explicit bindings for Sponsor-owned Agents so the Library's Assigned Agents matrix is live and exact.
  const ownedBindingQueries = useQueries({
    queries: ownedAgents.map((agent) =>
      agentSkillBindingsQueryOptions(client, tenantId, agent.actor.id),
    ),
  });

  const bindingsByAgentId = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly bindingVersion: number;
        readonly items: readonly TeamHubAgentSkillBinding[];
      }
    >();
    ownedAgents.forEach((agent, index) => {
      const data = ownedBindingQueries[index]?.data;
      if (data) {
        map.set(agent.actor.id, {
          bindingVersion: data.binding_version,
          items: Array.isArray(data.items)
            ? data.items.filter(
                (binding): binding is TeamHubAgentSkillBinding =>
                  Boolean(binding && typeof binding === "object"),
              )
            : [],
        });
      }
    });
    return map;
  }, [ownedAgents, ownedBindingQueries]);

  const catalogGroups = useMemo<readonly CatalogSkillGroup[]>(() => {
    const groups = new Map<
      string,
      {
        accessScope: "platform" | "tenant" | "owner";
        boundAgentIds: Set<string>;
        description: string;
        isDefault: boolean;
        name: string;
        packageName: string;
        skillId: string;
        versions: Map<
          string,
          {
            availability: "active" | "disabled";
            createdAt: number;
            fileCount: number;
            manifestVersion: string;
            packageSha256: string;
            sizeBytes: number;
          }
        >;
      }
    >();

    const manifests = Array.isArray(manifestsQuery.data)
      ? manifestsQuery.data.filter(
          (manifest): manifest is TeamHubSkillManifest =>
            Boolean(
              manifest && typeof manifest === "object" && manifest.skill_id,
            ),
        )
      : [];
    for (const manifest of manifests) {
      let group = groups.get(manifest.skill_id);
      if (!group) {
        group = {
          accessScope: manifest.access_scope,
          boundAgentIds: new Set<string>(),
          description: manifest.description,
          isDefault: false,
          name: manifest.name,
          packageName: manifest.package_name,
          skillId: manifest.skill_id,
          versions: new Map(),
        };
        groups.set(manifest.skill_id, group);
      }
      group.versions.set(manifest.manifest_version, {
        availability: manifest.availability,
        createdAt: Date.parse(manifest.created_at) || 0,
        fileCount: manifest.file_count,
        manifestVersion: manifest.manifest_version,
        packageSha256: manifest.package_sha256,
        sizeBytes: manifest.size_bytes,
      });
    }

    // Include built-in default Skills and count active bindings from agents.
    for (const agent of allAgents) {
      const explicitList = bindingsByAgentId.get(agent.actor.id)?.items;
      if (Array.isArray(explicitList)) {
        for (const binding of explicitList) {
          const group = binding?.skill?.skill_id
            ? groups.get(binding.skill.skill_id)
            : undefined;
          if (group) group.boundAgentIds.add(agent.actor.id);
        }
      }
      for (const skill of Array.isArray(agent.skill_bindings)
        ? agent.skill_bindings
        : []) {
        if (!skill) continue;
        let group = groups.get(skill.skill_id);
        if (!group) {
          group = {
            accessScope: skill.is_default ? "platform" : "tenant",
            boundAgentIds: new Set<string>(),
            description: skill.description ?? "",
            isDefault: Boolean(skill.is_default),
            name: skill.name,
            packageName: skill.name,
            skillId: skill.skill_id,
            versions: new Map([
              [
                skill.manifest_version,
                {
                  availability: "active",
                  createdAt: 0,
                  fileCount: 1,
                  manifestVersion: skill.manifest_version,
                  packageSha256: "",
                  sizeBytes: 0,
                },
              ],
            ]),
          };
          groups.set(skill.skill_id, group);
        }
        group.boundAgentIds.add(agent.actor.id);
      }
    }

    const result: CatalogSkillGroup[] = [];
    for (const group of groups.values()) {
      const versions = [...group.versions.values()].sort(
        (left, right) =>
          right.createdAt - left.createdAt ||
          right.manifestVersion.localeCompare(left.manifestVersion),
      );
      const latest = versions[0];
      if (!latest) continue;
      const latestManifest = manifests.find(
        (item: TeamHubSkillManifest) =>
          item.skill_id === group.skillId &&
          item.manifest_version === latest.manifestVersion,
      );
      result.push({
        accessScope: group.accessScope,
        boundAgentCount: group.boundAgentIds.size,
        description: latestManifest?.description ?? group.description,
        isDefault: group.isDefault,
        latestVersion: latest.manifestVersion,
        name: group.name,
        packageName: group.packageName,
        skillId: group.skillId,
        versions: versions.map(({ createdAt: _createdAt, ...rest }) => rest),
      });
    }
    result.sort((left, right) => {
      if (left.isDefault !== right.isDefault) return left.isDefault ? 1 : -1;
      return left.name.localeCompare(right.name);
    });
    return result;
  }, [allAgents, bindingsByAgentId, manifestsQuery.data]);

  const filteredCatalog = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    return catalogGroups.filter((group) => {
      if (libraryFilter === "custom" && group.isDefault) return false;
      if (libraryFilter === "builtin" && !group.isDefault) return false;
      if (!query) return true;
      return `${group.name} ${group.packageName} ${group.skillId} ${group.description}`
        .toLocaleLowerCase()
        .includes(query);
    });
  }, [catalogGroups, libraryFilter, searchQuery]);

  const activeSkill = useMemo(() => {
    if (selectedSkillId) {
      const found = filteredCatalog.find(
        (group) => group.skillId === selectedSkillId,
      );
      if (found) return found;
    }
    return filteredCatalog[0] ?? null;
  }, [filteredCatalog, selectedSkillId]);

  const effectiveAgentId =
    selectedAgentId &&
    allAgents.some((agent) => agent.actor.id === selectedAgentId)
      ? selectedAgentId
      : (ownedAgents[0]?.actor.id ?? allAgents[0]?.actor.id ?? "");

  const editableAgentForActiveSkill = useMemo(() => {
    if (!activeSkill || activeSkill.isDefault) return undefined;
    for (const agent of ownedAgents) {
      const record = bindingsByAgentId.get(agent.actor.id);
      if (
        Array.isArray(record?.items) &&
        record.items.some(
          (item) => item?.skill?.skill_id === activeSkill.skillId,
        )
      ) {
        return agent.actor.id;
      }
    }
    return ownedAgents[0]?.actor.id;
  }, [activeSkill, bindingsByAgentId, ownedAgents]);

  const rehearsalAgent = ownedAgents.find(
    (agent) => agent.actor.id === editableAgentForActiveSkill,
  );
  const rehearsalRecord = editableAgentForActiveSkill
    ? bindingsByAgentId.get(editableAgentForActiveSkill)
    : undefined;
  const rehearsalBinding = rehearsalRecord?.items.find(
    (item) => item.skill?.skill_id === activeSkill?.skillId,
  );

  const activeVersion = useMemo(() => {
    if (!activeSkill) return null;
    const requested =
      selectedVersionBySkill[activeSkill.skillId] ??
      (activeSkill.accessScope === "owner"
        ? rehearsalBinding?.skill.manifest_version
        : undefined);
    return (
      activeSkill.versions.find(
        (version) => version.manifestVersion === requested,
      ) ??
      activeSkill.versions[0] ??
      null
    );
  }, [activeSkill, rehearsalBinding, selectedVersionBySkill]);

  const bindingInFlightRef = useRef(false);

  const agentBindingMutation = useMutation({
    mutationFn: async (input: {
      readonly action: "bind" | "toggle" | "unbind";
      readonly agent: TeamHubTenantAgent;
      readonly manifestVersion: string;
      readonly skillId: string;
    }) => {
      const current = await queryClient.fetchQuery(
        agentSkillBindingsQueryOptions(client, tenantId, input.agent.actor.id),
      );
      const currentItems = Array.isArray(current?.items) ? current.items : [];
      const existing = currentItems.find(
        (item) => item?.skill?.skill_id === input.skillId,
      );
      if (input.action === "unbind") {
        await deleteAgentSkillBinding(
          client,
          tenantId,
          input.agent.actor.id,
          input.skillId,
          current.binding_version,
        );
      } else if (input.action === "toggle" && existing) {
        await putAgentSkillBinding(
          client,
          tenantId,
          input.agent.actor.id,
          input.skillId,
          {
            config: existing.config,
            enabled: !existing.enabled,
            expected_binding_version: current.binding_version,
            manifest_version: existing.skill.manifest_version,
          },
        );
      } else {
        await putAgentSkillBinding(
          client,
          tenantId,
          input.agent.actor.id,
          input.skillId,
          {
            config: existing?.config ?? {},
            enabled: true,
            expected_binding_version: current.binding_version,
            manifest_version: input.manifestVersion,
          },
        );
      }
      await invalidateSkillQueries(queryClient, tenantId, input.agent.actor.id);
    },
    onSuccess: () => {
      setMatrixError(null);
    },
    onError: (error) => {
      setMatrixError(
        error instanceof Error ? error.message : t(m.bindingActionFailed),
      );
    },
    onSettled: () => {
      bindingInFlightRef.current = false;
    },
  });

  function handleAgentBindingMutation(input: {
    readonly action: "bind" | "toggle" | "unbind";
    readonly agent: TeamHubTenantAgent;
    readonly manifestVersion: string;
    readonly skillId: string;
  }) {
    if (bindingInFlightRef.current || agentBindingMutation.isPending) return;
    bindingInFlightRef.current = true;
    agentBindingMutation.mutate(input);
  }

  function scopeLabel(group: CatalogSkillGroup): string {
    if (group.isDefault || group.accessScope === "platform") {
      return t(m.scopePlatform);
    }
    if (group.accessScope === "owner") return t(m.scopePersonal);
    return t(m.scopeWorkspace);
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <SettingsPageHeading
          description={t(m.pageDescription)}
          title={t(m.pageTitle)}
        />
        <div className="flex shrink-0 items-center gap-2">
          <Button
            disabled={ownedAgents.length === 0}
            onClick={() => setUploadDialogMode("upload")}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Upload01Icon} size={14} />
            {t(m.uploadPackageButton)}
          </Button>
          <Button
            disabled={ownedAgents.length === 0}
            onClick={() => setUploadDialogMode("write")}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={14} />
            {t(m.newSkillButton)}
          </Button>
        </div>
      </div>

      <div
        aria-label={t(m.tabsLabel)}
        className="flex flex-wrap items-center gap-1.5 border-b border-border pb-3"
        role="tablist"
      >
        {(
          [
            ["library", m.tabLibrary, SparklesIcon],
            ["agents", m.tabByAgent, null],
            ["local", m.tabLocalComputers, LaptopIcon],
          ] as const
        ).map(([tabKey, label, TabIcon]) => (
          <button
            aria-selected={activeTab === tabKey}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
              activeTab === tabKey
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            }`}
            key={tabKey}
            onClick={() => setActiveTab(tabKey)}
            role="tab"
            type="button"
          >
            {TabIcon ? <Icon icon={TabIcon} size={13} /> : null}
            {t(label)}
          </button>
        ))}
      </div>

      {activeTab === "library" ? (
        manifestsQuery.isPending || agentsQuery.isPending ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(m.loadingSkills)}
          </p>
        ) : manifestsQuery.isError || agentsQuery.isError ? (
          <div className="flex flex-col items-start gap-2" role="alert">
            <p className="text-sm text-destructive">{t(m.loadSkillsFailed)}</p>
            <Button
              onClick={() => {
                if (manifestsQuery.isError) void manifestsQuery.refetch();
                if (agentsQuery.isError) void agentsQuery.refetch();
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.tryAgain)}
            </Button>
          </div>
        ) : (
          <div className="grid min-h-[28rem] gap-5 lg:grid-cols-[minmax(0,21rem)_minmax(0,1fr)]">
            <section className="flex flex-col gap-3">
              <div className="relative">
                <Icon
                  className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
                  icon={Search01Icon}
                  size={14}
                />
                <input
                  aria-label={t(m.searchLabel)}
                  className="w-full rounded-lg border border-border bg-background py-1.5 pr-3 pl-8 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={t(m.searchPlaceholder)}
                  type="search"
                  value={searchQuery}
                />
              </div>

              <div className="flex items-center gap-1">
                {(
                  [
                    ["all", m.filterAll],
                    ["custom", m.filterCustom],
                    ["builtin", m.filterBuiltin],
                  ] as const
                ).map(([filterKey, label]) => (
                  <button
                    aria-pressed={libraryFilter === filterKey}
                    className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                      libraryFilter === filterKey
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    }`}
                    key={filterKey}
                    onClick={() => setLibraryFilter(filterKey)}
                    type="button"
                  >
                    {t(label)}
                  </button>
                ))}
              </div>

              {filteredCatalog.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center">
                  <p className="text-sm font-medium text-foreground">
                    {t(m.emptyLibraryTitle)}
                  </p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t(m.emptyLibraryHint)}
                  </p>
                </div>
              ) : (
                <ul
                  aria-label={t(m.tabLibrary)}
                  className="workspace-scrollbar flex max-h-[42rem] flex-col gap-1.5 overflow-y-auto pr-0.5"
                >
                  {filteredCatalog.map((group) => {
                    const selected = activeSkill?.skillId === group.skillId;
                    return (
                      <li key={group.skillId}>
                        <button
                          aria-pressed={selected}
                          className={`flex w-full flex-col gap-1 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                            selected
                              ? "border-foreground/40 bg-accent/60"
                              : "border-border/80 bg-card hover:bg-muted/40"
                          }`}
                          onClick={() => setSelectedSkillId(group.skillId)}
                          type="button"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-xs font-semibold text-foreground">
                              /{group.packageName}
                            </span>
                            <span className="shrink-0 rounded-full border border-border/80 bg-background px-2 py-0 text-[10px] font-medium text-muted-foreground">
                              {scopeLabel(group)}
                            </span>
                          </div>
                          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                            {group.description}
                          </p>
                          <div className="mt-0.5 flex items-center gap-2 text-[11px] text-muted-foreground">
                            <span className="font-mono">
                              v{group.latestVersion}
                            </span>
                            <span>·</span>
                            <span>
                              {t(m.boundAgentsCount, {
                                count: group.boundAgentCount,
                              })}
                            </span>
                            {group.versions.length > 1 ? (
                              <>
                                <span>·</span>
                                <span>
                                  {t(m.versionsCount, {
                                    count: group.versions.length,
                                  })}
                                </span>
                              </>
                            ) : null}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section className="flex min-w-0 flex-col gap-5 rounded-2xl border border-border bg-card p-5">
              {activeSkill && activeVersion ? (
                <>
                  <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 pb-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="font-mono text-base font-semibold text-foreground">
                          /{activeSkill.packageName}
                        </h2>
                        <span className="rounded-full border border-border bg-muted/40 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {scopeLabel(activeSkill)}
                        </span>
                        {activeVersion.availability === "disabled" ? (
                          <span className="rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive">
                            {t(m.availabilityDisabled)}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                        {activeSkill.description}
                      </p>
                      <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                        {activeVersion.fileCount > 0 ? (
                          <span>
                            {t(m.filesCount, {
                              count: activeVersion.fileCount,
                            })}
                          </span>
                        ) : null}
                        {activeVersion.sizeBytes > 0 ? (
                          <span>
                            {formatSkillBytes(activeVersion.sizeBytes)}
                          </span>
                        ) : null}
                        {activeVersion.packageSha256 ? (
                          <span className="font-mono">
                            {t(m.packageShaLabel)}:{" "}
                            {activeVersion.packageSha256.slice(0, 12)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    {activeSkill.versions.length > 1 ? (
                      <div className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <span>{t(m.versionLabel)}</span>
                        <Select
                          aria-label={t(m.versionLabel)}
                          className="font-mono text-xs"
                          onValueChange={(nextVersion) =>
                            setSelectedVersionBySkill((current) => ({
                              ...current,
                              [activeSkill.skillId]: nextVersion,
                            }))
                          }
                          value={activeVersion.manifestVersion}
                          variant="subtle"
                        >
                          {activeSkill.versions.map((version) => (
                            <SelectItem
                              key={version.manifestVersion}
                              value={version.manifestVersion}
                            >
                              v{version.manifestVersion}
                            </SelectItem>
                          ))}
                        </Select>
                      </div>
                    ) : null}
                  </header>

                  <section className="flex flex-col gap-2.5">
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {t(m.assignedAgentsHeading)}
                      </h3>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t(
                          activeSkill.isDefault
                            ? m.builtinAlwaysEnabledHint
                            : m.assignedAgentsHint,
                        )}
                      </p>
                    </div>
                    {matrixError ? (
                      <p className="text-xs text-destructive" role="alert">
                        {matrixError}
                      </p>
                    ) : null}
                    {!activeSkill.isDefault ? (
                      ownedAgents.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {t(m.noOwnedAgents)}
                        </p>
                      ) : (
                        <ul className="divide-y divide-border/60 rounded-xl border border-border/80">
                          {ownedAgents.map((agent) => {
                            const record = bindingsByAgentId.get(
                              agent.actor.id,
                            );
                            const binding = Array.isArray(record?.items)
                              ? record.items.find(
                                  (item) =>
                                    item?.skill?.skill_id ===
                                    activeSkill.skillId,
                                )
                              : undefined;
                            const runtimeType =
                              agent.runtime?.placement?.runtime_type;
                            return (
                              <li
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                                key={agent.actor.id}
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <ActorAvatar
                                    actorId={agent.actor.id}
                                    kind="agent"
                                    name={agent.actor.display_name}
                                    size="xs"
                                  />
                                  <span className="truncate text-xs font-medium text-foreground">
                                    {agent.actor.display_name}
                                  </span>
                                  {runtimeType ? (
                                    <span className="rounded bg-muted px-1.5 py-0 text-[10px] text-muted-foreground">
                                      {formatLocalSkillRuntimeLabel(
                                        runtimeType,
                                      )}
                                    </span>
                                  ) : null}
                                  <span className="rounded-full bg-muted/60 px-2 py-0 text-[10px] text-muted-foreground">
                                    {binding
                                      ? binding.enabled
                                        ? `${t(m.statusEnabled)} · v${binding.skill.manifest_version}`
                                        : t(m.statusDisabled)
                                      : t(m.statusNotBound)}
                                  </span>
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                  {binding ? (
                                    <>
                                      <Button
                                        disabled={
                                          agentBindingMutation.isPending
                                        }
                                        onClick={() =>
                                          handleAgentBindingMutation({
                                            action: "toggle",
                                            agent,
                                            manifestVersion:
                                              activeVersion.manifestVersion,
                                            skillId: activeSkill.skillId,
                                          })
                                        }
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
                                        data-voice-risk="never"
                                        disabled={
                                          agentBindingMutation.isPending
                                        }
                                        onClick={() =>
                                          handleAgentBindingMutation({
                                            action: "unbind",
                                            agent,
                                            manifestVersion:
                                              activeVersion.manifestVersion,
                                            skillId: activeSkill.skillId,
                                          })
                                        }
                                        size="compact"
                                        tone="ghost"
                                        type="button"
                                      >
                                        {t(m.unbindAction)}
                                      </Button>
                                    </>
                                  ) : (
                                    <Button
                                      disabled={
                                        agentBindingMutation.isPending ||
                                        activeVersion.availability !== "active"
                                      }
                                      onClick={() =>
                                        handleAgentBindingMutation({
                                          action: "bind",
                                          agent,
                                          manifestVersion:
                                            activeVersion.manifestVersion,
                                          skillId: activeSkill.skillId,
                                        })
                                      }
                                      size="compact"
                                      tone="secondary"
                                      type="button"
                                    >
                                      {t(m.bindAction)}
                                    </Button>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )
                    ) : null}
                  </section>

                  <section className="border-t border-border/70 pt-4">
                    <SkillContentViewer
                      key={JSON.stringify([
                        tenantId,
                        currentActorId,
                        activeSkill.skillId,
                      ])}
                      rehearsal={
                        currentActorId &&
                        rehearsalAgent &&
                        rehearsalBinding &&
                        rehearsalRecord
                          ? {
                              actorId: currentActorId,
                              agentName: rehearsalAgent.actor.display_name,
                              binding: rehearsalBinding,
                              revision: rehearsalRecord.bindingVersion,
                              versions: activeSkill.versions
                                .filter(
                                  (v) =>
                                    v.availability === "active" &&
                                    v.fileCount === 1,
                                )
                                .map((v) => v.manifestVersion),
                            }
                          : undefined
                      }
                      editableAgentId={editableAgentForActiveSkill}
                      manifestVersion={activeVersion.manifestVersion}
                      onPublished={(binding) => {
                        setSelectedSkillId(binding.skill.skill_id);
                        setSelectedVersionBySkill((current) => ({
                          ...current,
                          [binding.skill.skill_id]:
                            binding.skill.manifest_version,
                        }));
                      }}
                      skillId={activeSkill.skillId}
                      tenantId={tenantId}
                    />
                  </section>
                </>
              ) : (
                <p className="my-auto text-center text-sm text-muted-foreground">
                  {t(m.selectSkillPrompt)}
                </p>
              )}
            </section>
          </div>
        )
      ) : null}

      {activeTab === "agents" ? (
        <div className="flex flex-col gap-5">
          {allAgents.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t(m.noOwnedAgents)}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {allAgents.map((agent) => {
                  const selected = effectiveAgentId === agent.actor.id;
                  const runtimeType = agent.runtime?.placement?.runtime_type;
                  return (
                    <button
                      aria-pressed={selected}
                      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                        selected
                          ? "border-foreground/40 bg-accent text-foreground"
                          : "border-border bg-card text-muted-foreground hover:text-foreground"
                      }`}
                      key={agent.actor.id}
                      onClick={() => setSelectedAgentId(agent.actor.id)}
                      type="button"
                    >
                      <ActorAvatar
                        actorId={agent.actor.id}
                        kind="agent"
                        name={agent.actor.display_name}
                        size="xs"
                      />
                      <span className="max-w-32 truncate">
                        {agent.actor.display_name}
                      </span>
                      {runtimeType ? (
                        <span className="rounded bg-muted px-1.5 py-0 text-[10px] text-muted-foreground">
                          {formatLocalSkillRuntimeLabel(runtimeType)}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              {effectiveAgentId ? (
                <div className="rounded-2xl border border-border bg-card p-5">
                  <AgentSkillsManager
                    agentId={effectiveAgentId}
                    showHubLink={false}
                    tenantId={tenantId}
                  />
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {activeTab === "local" ? (
        <div className="rounded-2xl border border-border bg-card p-5">
          <LocalSkillsPanel tenantId={tenantId} />
        </div>
      ) : null}

      {uploadDialogMode ? (
        <SkillUploadDialog
          agents={ownedAgents}
          initialMode={uploadDialogMode}
          onClose={() => setUploadDialogMode(null)}
          onUploaded={(binding) => {
            setActiveTab("library");
            setSelectedSkillId(binding.skill.skill_id);
            setSelectedVersionBySkill((current) => ({
              ...current,
              [binding.skill.skill_id]: binding.skill.manifest_version,
            }));
          }}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}
