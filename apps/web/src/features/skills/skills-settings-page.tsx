import "@/app/library-surface.css";
import {
  Cancel01Icon,
  Delete02Icon,
  PlusSignIcon,
  Search01Icon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { SettingsPageHeading } from "@/features/settings/settings-page-heading";
import { DshExtensionsSkillsSection } from "@/features/settings/tools-lingerx/dsh-extensions-skills-section";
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
  deleteSkillManifest,
  invalidateSkillQueries,
  putAgentSkillBinding,
  skillManifestsQueryOptions,
} from "./skills-queries";
import { skillsMessages as m } from "./skills.messages";

type SkillsHubTab = "library" | "agents" | "local";
type LibraryCategory = "custom" | "platform" | "builtin";
type LibraryFilter = "all" | LibraryCategory;

interface CatalogSkillGroup {
  readonly accessScope: "platform" | "tenant" | "owner";
  readonly boundAgentCount: number;
  readonly createdByActorId?: string;
  readonly description: string;
  readonly isDefault: boolean;
  readonly latestVersion: string;
  readonly name: string;
  readonly ownerActorId?: string;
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

interface PendingAgentUnbind {
  readonly agent: TeamHubTenantAgent;
  readonly manifestVersion: string;
  readonly skillId: string;
  readonly skillName: string;
}

interface PendingSkillDelete {
  readonly boundAgentCount: number;
  readonly packageName: string;
  readonly skillId: string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const nonEmpty = (v: unknown) =>
  typeof v === "string" && v.trim() ? v : undefined;
const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

function parseSkillsHubTab(value: string | null): SkillsHubTab {
  if (value === "agents" || value === "local") return value;
  return "library";
}

function catalogGroupCategory(group: CatalogSkillGroup): LibraryCategory {
  if (group.isDefault) return "builtin";
  if (group.accessScope === "platform") return "platform";
  return "custom";
}

const CATEGORY_SORT_RANK: Readonly<Record<LibraryCategory, number>> = {
  custom: 0,
  platform: 1,
  builtin: 2,
};

/**
 * Settings → Skills management hub:
 * - Library: browse, filter across Custom / Platform library / Default built-in,
 *   inspect SKILL.md, edit & publish new versions, and assign across Agents.
 * - By Agent: manage one Agent's custom bindings, config JSON, defaults, and inherited local Skills.
 * - Local Computers: scan user-installed Skills across Codex, Claude Code, Pi,
 *   Antigravity, Gemini, Cursor, OpenCode, and Hermes.
 */
export function SkillsSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();

  const activeTab = parseSkillsHubTab(searchParams.get("tab"));
  const selectedAgentParam = searchParams.get("agent")?.trim() ?? "";
  const selectedSkillParam = searchParams.get("skill")?.trim() ?? "";

  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedVersionBySkill, setSelectedVersionBySkill] = useState<
    Record<string, string>
  >({});
  const [uploadDialogMode, setUploadDialogMode] =
    useState<SkillUploadDialogMode | null>(null);
  const [matrixError, setMatrixError] = useState<string | null>(null);
  const [hubStatus, setHubStatus] = useState<string | null>(null);
  const [pendingUnbind, setPendingUnbind] = useState<PendingAgentUnbind | null>(
    null,
  );
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const [pendingSkillDelete, setPendingSkillDelete] =
    useState<PendingSkillDelete | null>(null);
  const [deleteSkillError, setDeleteSkillError] = useState<string | null>(null);

  function updateHubSearchParams(patch: {
    readonly agent?: string | null;
    readonly skill?: string | null;
    readonly tab?: SkillsHubTab;
  }) {
    const next = new URLSearchParams(searchParams);
    if (patch.tab !== undefined) {
      next.set("tab", patch.tab);
    }
    if (patch.agent !== undefined) {
      if (patch.agent) next.set("agent", patch.agent);
      else next.delete("agent");
    }
    if (patch.skill !== undefined) {
      if (patch.skill) next.set("skill", patch.skill);
      else next.delete("skill");
    }
    setSearchParams(next, { replace: true });
  }

  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const manifestsQuery = useQuery(skillManifestsQueryOptions(client, tenantId));

  const currentActorId = (
    Array.isArray(identityQuery.data?.actors) ? identityQuery.data.actors : []
  ).find((actor) => actor?.tenant_id === tenantId)?.id;

  const allAgents = useMemo(
    () =>
      Array.isArray(agentsQuery.data?.items)
        ? agentsQuery.data.items.filter(
            (a): a is TeamHubTenantAgent =>
              isObj(a) && isObj(a.actor) && Boolean(nonEmpty(a.actor.id)),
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
          bindingVersion: num(data.binding_version),
          items: Array.isArray(data.items)
            ? data.items.filter(
                (b): b is TeamHubAgentSkillBinding =>
                  isObj(b) &&
                  isObj(b.skill) &&
                  typeof b.skill.skill_id === "string",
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
        createdByActorId?: string;
        description: string;
        isDefault: boolean;
        name: string;
        ownerActorId?: string;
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
          (m): m is TeamHubSkillManifest =>
            isObj(m) && Boolean(nonEmpty(m.skill_id)),
        )
      : [];
    for (const manifest of manifests) {
      const skillId = manifest.skill_id;
      const manifestVersion = str(manifest.manifest_version);
      const name =
        nonEmpty(manifest.name) ?? nonEmpty(manifest.package_name) ?? skillId;
      const packageName =
        nonEmpty(manifest.package_name) ?? nonEmpty(manifest.name) ?? skillId;
      let group = groups.get(skillId);
      if (!group) {
        group = {
          accessScope:
            manifest.access_scope === "platform" ||
            manifest.access_scope === "owner"
              ? manifest.access_scope
              : "tenant",
          boundAgentIds: new Set<string>(),
          createdByActorId: nonEmpty(manifest.created_by_actor_id),
          description: str(manifest.description),
          isDefault: false,
          name,
          ownerActorId: nonEmpty(manifest.owner_actor_id),
          packageName,
          skillId,
          versions: new Map(),
        };
        groups.set(skillId, group);
      }
      group.versions.set(manifestVersion, {
        availability:
          manifest.availability === "disabled" ? "disabled" : "active",
        createdAt: Date.parse(str(manifest.created_at)) || 0,
        fileCount: num(manifest.file_count),
        manifestVersion,
        packageSha256: str(manifest.package_sha256),
        sizeBytes: num(manifest.size_bytes),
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
        if (!isObj(skill) || !nonEmpty(skill.skill_id)) continue;
        const skillName = nonEmpty(skill.name) ?? skill.skill_id;
        const skillVersion = str(skill.manifest_version);
        let group = groups.get(skill.skill_id);
        if (!group) {
          group = {
            accessScope: skill.is_default ? "platform" : "tenant",
            boundAgentIds: new Set<string>(),
            description: str(skill.description),
            isDefault: Boolean(skill.is_default),
            name: skillName,
            packageName: skillName,
            skillId: skill.skill_id,
            versions: new Map([
              [
                skillVersion,
                {
                  availability: "active",
                  createdAt: 0,
                  fileCount: 1,
                  manifestVersion: skillVersion,
                  packageSha256: "",
                  sizeBytes: 0,
                },
              ],
            ]),
          };
          groups.set(skill.skill_id, group);
        } else if (skill.is_default) {
          group.isDefault = true;
        }
        group.boundAgentIds.add(agent.actor.id);
      }
    }

    const result: CatalogSkillGroup[] = [];
    for (const group of groups.values()) {
      const versions = [...group.versions.values()].sort(
        (left, right) =>
          right.createdAt - left.createdAt ||
          str(right.manifestVersion).localeCompare(str(left.manifestVersion)),
      );
      const latest = versions[0];
      if (!latest) continue;
      const latestManifest = manifests.find(
        (item: TeamHubSkillManifest) =>
          item.skill_id === group.skillId &&
          str(item.manifest_version) === latest.manifestVersion,
      );
      result.push({
        accessScope: group.accessScope,
        boundAgentCount: group.boundAgentIds.size,
        createdByActorId: group.createdByActorId,
        description:
          typeof latestManifest?.description === "string"
            ? latestManifest.description
            : group.description,
        isDefault: group.isDefault,
        latestVersion: latest.manifestVersion,
        name: group.name,
        ownerActorId: group.ownerActorId,
        packageName: group.packageName,
        skillId: group.skillId,
        versions: versions.map(({ createdAt: _createdAt, ...rest }) => rest),
      });
    }
    result.sort((left, right) => {
      const rankDiff =
        CATEGORY_SORT_RANK[catalogGroupCategory(left)] -
        CATEGORY_SORT_RANK[catalogGroupCategory(right)];
      if (rankDiff !== 0) return rankDiff;
      return str(left.name).localeCompare(str(right.name));
    });
    return result;
  }, [allAgents, bindingsByAgentId, manifestsQuery.data]);

  const categoryCounts = useMemo(() => {
    const counts: Record<LibraryFilter, number> = {
      all: catalogGroups.length,
      custom: 0,
      platform: 0,
      builtin: 0,
    };
    for (const group of catalogGroups) {
      counts[catalogGroupCategory(group)] += 1;
    }
    return counts;
  }, [catalogGroups]);

  const filteredCatalog = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase();
    return catalogGroups.filter((group) => {
      const category = catalogGroupCategory(group);
      if (libraryFilter !== "all" && category !== libraryFilter) return false;
      if (!query) return true;
      return `${group.name} ${group.packageName} ${group.skillId} ${group.description}`
        .toLocaleLowerCase()
        .includes(query);
    });
  }, [catalogGroups, libraryFilter, searchQuery]);

  const activeSkill = useMemo(() => {
    if (selectedSkillParam) {
      const found = filteredCatalog.find(
        (group) =>
          group.skillId === selectedSkillParam ||
          group.packageName === selectedSkillParam ||
          group.name === selectedSkillParam,
      );
      if (found) return found;
    }
    return (
      filteredCatalog.find((group) => group.latestVersion.length > 0) ??
      filteredCatalog[0] ??
      null
    );
  }, [filteredCatalog, selectedSkillParam]);

  const effectiveAgentId =
    selectedAgentParam &&
    allAgents.some((agent) => agent.actor.id === selectedAgentParam)
      ? selectedAgentParam
      : (ownedAgents[0]?.actor.id ?? allAgents[0]?.actor.id ?? "");

  // When a Skill is already bound to an owned Agent, keep updating that binding
  // atomically on edit; otherwise SkillContentViewer publishes directly to the
  // standalone Skill Library without forcing Agent selection.
  const boundOwnedAgentForActiveSkill = useMemo(() => {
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
    return undefined;
  }, [activeSkill, bindingsByAgentId, ownedAgents]);

  const canDeleteActiveSkill = useMemo(() => {
    if (!activeSkill || activeSkill.isDefault) return false;
    if (activeSkill.accessScope === "platform") return false;
    if (activeSkill.accessScope === "owner") {
      return (
        !activeSkill.ownerActorId ||
        !currentActorId ||
        activeSkill.ownerActorId === currentActorId
      );
    }
    if (activeSkill.accessScope === "tenant") {
      return (
        !activeSkill.createdByActorId ||
        !currentActorId ||
        activeSkill.createdByActorId === currentActorId
      );
    }
    return false;
  }, [activeSkill, currentActorId]);

  const rehearsalAgent = boundOwnedAgentForActiveSkill
    ? ownedAgents.find(
        (agent) => agent.actor.id === boundOwnedAgentForActiveSkill,
      )
    : undefined;
  const rehearsalRecord = boundOwnedAgentForActiveSkill
    ? bindingsByAgentId.get(boundOwnedAgentForActiveSkill)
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

  const boundOwnedAgentCount = useMemo(() => {
    if (!activeSkill || activeSkill.isDefault) return 0;
    let count = 0;
    for (const agent of ownedAgents) {
      const record = bindingsByAgentId.get(agent.actor.id);
      if (
        Array.isArray(record?.items) &&
        record.items.some(
          (item) => item?.skill?.skill_id === activeSkill.skillId,
        )
      ) {
        count += 1;
      }
    }
    return count;
  }, [activeSkill, bindingsByAgentId, ownedAgents]);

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
    onSuccess: (_data, variables) => {
      setMatrixError(null);
      if (variables.action === "unbind") {
        setUnbindError(null);
        setPendingUnbind(null);
      }
    },
    onError: (error, variables) => {
      const message =
        error instanceof Error ? error.message : t(m.bindingActionFailed);
      setMatrixError(message);
      if (variables.action === "unbind") {
        setUnbindError(message);
      }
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

  const deleteSkillMutation = useMutation({
    mutationFn: async (target: PendingSkillDelete) => {
      await deleteSkillManifest(client, tenantId, target.skillId);
      await invalidateSkillQueries(queryClient, tenantId);
      return target;
    },
    onSuccess: (target) => {
      setDeleteSkillError(null);
      setPendingSkillDelete(null);
      setHubStatus(t(m.deleteSkillSucceeded, { name: target.packageName }));
      const nextSkill = filteredCatalog.find(
        (group) => group.skillId !== target.skillId,
      );
      updateHubSearchParams({
        skill: nextSkill?.skillId ?? null,
        tab: "library",
      });
    },
    onError: (error) => {
      setDeleteSkillError(
        error instanceof Error ? error.message : t(m.deleteSkillFailed),
      );
    },
  });

  function scopeLabel(group: CatalogSkillGroup): string {
    if (group.isDefault) return t(m.scopePlatform);
    if (group.accessScope === "platform") return t(m.scopePlatformLibrary);
    if (group.accessScope === "owner") return t(m.scopePersonal);
    return t(m.scopeWorkspace);
  }

  const hubTabs = useMemo(
    () =>
      [
        { id: "library", label: t(m.tabLibrary) },
        { id: "agents", label: t(m.tabByAgent) },
        { id: "local", label: t(m.tabLocalComputers) },
      ] as const,
    [t],
  );

  const libraryFilters = useMemo(
    () =>
      [
        ["all", m.filterAll],
        ["custom", m.filterCustom],
        ["platform", m.filterPlatformLibrary],
        ["builtin", m.filterBuiltin],
      ] as const,
    [],
  );

  return (
    <div className="mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-6 pb-8">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
        <SettingsPageHeading
          description={t(m.pageDescription)}
          title={t(m.pageTitle)}
        />
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
          <Button
            onClick={() => setUploadDialogMode("upload")}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={Upload04Icon} size={14} />
            {t(m.uploadPackageButton)}
          </Button>
          <Button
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

      {hubStatus ? (
        <p
          className="min-w-0 break-words [overflow-wrap:anywhere] text-xs text-app-ink"
          role="status"
        >
          {hubStatus}
        </p>
      ) : null}

      <UnderlineTabs
        className="border-b border-app-border"
        items={hubTabs}
        label={t(m.tabsLabel)}
        onChange={(nextTab) => updateHubSearchParams({ tab: nextTab })}
        value={activeTab}
      />

      {activeTab === "library" ? (
        manifestsQuery.isPending || agentsQuery.isPending ? (
          <p className="text-sm text-app-muted" role="status">
            {t(m.loadingSkills)}
          </p>
        ) : manifestsQuery.isError || agentsQuery.isError ? (
          <div className="flex flex-col items-start gap-2" role="alert">
            <p className="text-sm text-app-danger">{t(m.loadSkillsFailed)}</p>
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
          <div className="grid min-h-[28rem] min-w-0 grid-cols-1 gap-5 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
            <section className="flex min-w-0 flex-col gap-3">
              <div className="relative flex min-w-0 items-center">
                <Icon
                  className="pointer-events-none absolute left-3 text-app-muted"
                  icon={Search01Icon}
                  size={14}
                />
                <input
                  aria-label={t(m.searchLabel)}
                  className="w-full rounded-lg border border-app-border bg-app-surface py-1.5 pr-8 pl-8 text-xs text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring"
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={t(m.searchPlaceholder)}
                  type="search"
                  value={searchQuery}
                />
                {searchQuery ? (
                  <button
                    aria-label={t(m.clearFilter)}
                    className="absolute right-2 flex size-5 items-center justify-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink"
                    onClick={() => setSearchQuery("")}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={11} />
                  </button>
                ) : null}
              </div>

              <div
                aria-label={t(m.libraryFilterLabel)}
                className="flex min-w-0 flex-wrap items-center gap-1"
                role="group"
              >
                {libraryFilters.map(([filterKey, label]) => {
                  const selected = libraryFilter === filterKey;
                  return (
                    <button
                      aria-pressed={selected}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        selected
                          ? "bg-app-selected text-app-ink"
                          : "text-app-muted hover:bg-app-hover hover:text-app-ink"
                      }`}
                      key={filterKey}
                      onClick={() => setLibraryFilter(filterKey)}
                      type="button"
                    >
                      <span>{t(label)}</span>
                      <span className="text-[11px] font-normal tabular-nums text-app-muted">
                        {categoryCounts[filterKey]}
                      </span>
                    </button>
                  );
                })}
              </div>

              {filteredCatalog.length === 0 ? (
                <div className="rounded-xl border border-dashed border-app-border bg-app-surface px-4 py-8 text-center">
                  <p className="text-sm font-medium text-app-ink">
                    {t(m.emptyLibraryTitle)}
                  </p>
                  <p className="mt-1 text-xs text-app-muted">
                    {t(m.emptyLibraryHint)}
                  </p>
                </div>
              ) : (
                <ul
                  aria-label={t(m.tabLibrary)}
                  className="workspace-scrollbar max-h-[42rem] min-w-0 divide-y divide-app-border/70 overflow-x-hidden overflow-y-auto rounded-xl bg-app-surface shadow-outline"
                >
                  {filteredCatalog.map((group) => {
                    const selected = activeSkill?.skillId === group.skillId;
                    return (
                      <li
                        className="min-w-0 overflow-hidden"
                        key={group.skillId}
                      >
                        <button
                          aria-pressed={selected}
                          className={`flex w-full min-w-0 flex-col gap-1 overflow-hidden px-3.5 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                            selected
                              ? "bg-app-selected"
                              : "hover:bg-app-hover/70"
                          }`}
                          onClick={() => {
                            setHubStatus(null);
                            updateHubSearchParams({
                              skill: group.skillId,
                              tab: "library",
                            });
                          }}
                          type="button"
                        >
                          <div className="flex w-full min-w-0 items-center justify-between gap-2">
                            <span className="min-w-0 flex-1 truncate break-words [overflow-wrap:anywhere] font-mono text-xs font-semibold text-app-ink">
                              /{group.packageName}
                            </span>
                            <span className="max-w-full shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                              {scopeLabel(group)}
                            </span>
                          </div>
                          <p className="line-clamp-2 min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-app-muted">
                            {group.description}
                          </p>
                          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-2 text-[11px] tabular-nums text-app-muted">
                            {group.latestVersion ? (
                              <>
                                <span className="min-w-0 max-w-full truncate font-mono">
                                  v{group.latestVersion}
                                </span>
                                <span>·</span>
                              </>
                            ) : null}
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

            <section className="flex min-w-0 flex-col gap-5 overflow-hidden rounded-2xl bg-app-surface p-5 shadow-outline">
              {activeSkill && activeVersion ? (
                <>
                  <header className="flex min-w-0 flex-wrap items-start justify-between gap-3 border-b border-app-border/70 pb-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <h2 className="min-w-0 max-w-full break-words [overflow-wrap:anywhere] font-mono text-base font-semibold text-app-ink">
                          /{activeSkill.packageName}
                        </h2>
                        <span className="max-w-full truncate rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-app-muted">
                          {scopeLabel(activeSkill)}
                        </span>
                        {activeVersion.availability === "disabled" ? (
                          <span className="max-w-full truncate rounded-md bg-app-status-danger-surface px-2 py-0.5 text-[11px] font-medium text-app-danger">
                            {t(m.availabilityDisabled)}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1.5 min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-sm leading-relaxed text-app-muted">
                        {activeSkill.description}
                      </p>
                      <div className="mt-2.5 flex min-w-0 flex-wrap items-center gap-3 text-[11px] tabular-nums text-app-muted">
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
                          <span className="min-w-0 max-w-full break-words [overflow-wrap:anywhere] font-mono">
                            {t(m.packageShaLabel)}:{" "}
                            {activeVersion.packageSha256.slice(0, 12)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
                      {activeSkill.versions.length > 1 ? (
                        <div className="flex shrink-0 items-center gap-1.5 text-xs text-app-muted">
                          <span>{t(m.versionLabel)}</span>
                          <Select
                            aria-label={t(m.versionLabel)}
                            className="font-mono text-xs tabular-nums"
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
                      {canDeleteActiveSkill ? (
                        <Button
                          data-voice-risk="never"
                          disabled={deleteSkillMutation.isPending}
                          onClick={() => {
                            setDeleteSkillError(null);
                            setPendingSkillDelete({
                              boundAgentCount: activeSkill.boundAgentCount,
                              packageName: activeSkill.packageName,
                              skillId: activeSkill.skillId,
                            });
                          }}
                          size="compact"
                          tone="ghost"
                          type="button"
                        >
                          <Icon icon={Delete02Icon} size={13} />
                          <span>{t(m.deleteSkillButton)}</span>
                        </Button>
                      ) : null}
                    </div>
                  </header>

                  <div className="-mx-1.5 flex min-w-0 flex-col gap-2">
                    {matrixError ? (
                      <p
                        className="min-w-0 break-words [overflow-wrap:anywhere] px-3 text-xs text-app-danger"
                        role="alert"
                      >
                        {matrixError}
                      </p>
                    ) : null}
                    <SettingsGroup
                      footer={t(
                        activeSkill.isDefault
                          ? m.builtinAlwaysEnabledHint
                          : m.assignedAgentsHint,
                      )}
                      label={t(m.assignedAgentsHeading)}
                      meta={
                        !activeSkill.isDefault && ownedAgents.length > 0
                          ? `${boundOwnedAgentCount} / ${ownedAgents.length}`
                          : undefined
                      }
                    >
                      {activeSkill.isDefault ? (
                        <SettingsRow>
                          <SettingsRowText
                            muted
                            title={t(m.boundAgentsCount, {
                              count: activeSkill.boundAgentCount,
                            })}
                          />
                        </SettingsRow>
                      ) : ownedAgents.length === 0 ? (
                        <SettingsRow>
                          <SettingsRowText muted title={t(m.noOwnedAgents)} />
                        </SettingsRow>
                      ) : (
                        <ul className="min-w-0 divide-y divide-app-border/70">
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
                            const isEnabled = Boolean(binding?.enabled);
                            const boundVersion = str(
                              binding?.skill?.manifest_version,
                            );
                            const statusText = binding
                              ? binding.enabled
                                ? `${t(m.statusEnabled)}${boundVersion ? ` · v${boundVersion}` : ""}`
                                : `${t(m.statusDisabled)}${boundVersion ? ` · v${boundVersion}` : ""}`
                              : t(m.statusNotBound);
                            const switchLabel = isEnabled
                              ? t(m.disableAgentSwitch, {
                                  agent: agent.actor.display_name,
                                  skill: activeSkill.packageName,
                                })
                              : t(m.bindAndEnableAgentSwitch, {
                                  agent: agent.actor.display_name,
                                  skill: activeSkill.packageName,
                                });
                            return (
                              <li
                                className="min-w-0 overflow-hidden"
                                key={agent.actor.id}
                              >
                                <SettingsRow
                                  icon={
                                    <ActorAvatar
                                      actorId={agent.actor.id}
                                      kind="agent"
                                      name={agent.actor.display_name}
                                      size="xs"
                                    />
                                  }
                                >
                                  <SettingsRowText
                                    description={
                                      <span className="min-w-0 break-words [overflow-wrap:anywhere] tabular-nums">
                                        {statusText}
                                      </span>
                                    }
                                    title={
                                      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                                        <span className="min-w-0 truncate">
                                          {agent.actor.display_name}
                                        </span>
                                        {runtimeType ? (
                                          <span className="max-w-full shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                                            {formatLocalSkillRuntimeLabel(
                                              runtimeType,
                                            )}
                                          </span>
                                        ) : null}
                                      </span>
                                    }
                                  />
                                  <div className="flex shrink-0 items-center gap-2">
                                    <input
                                      aria-label={switchLabel}
                                      checked={isEnabled}
                                      className="agent-connector-switch"
                                      disabled={
                                        agentBindingMutation.isPending ||
                                        (!binding &&
                                          activeVersion.availability !==
                                            "active")
                                      }
                                      onChange={() =>
                                        handleAgentBindingMutation({
                                          action: binding ? "toggle" : "bind",
                                          agent,
                                          manifestVersion:
                                            activeVersion.manifestVersion,
                                          skillId: activeSkill.skillId,
                                        })
                                      }
                                      role="switch"
                                      type="checkbox"
                                    />
                                    {binding ? (
                                      <button
                                        aria-label={t(
                                          m.removeSkillFromAgentAction,
                                          {
                                            agent: agent.actor.display_name,
                                            skill: activeSkill.packageName,
                                          },
                                        )}
                                        className="flex size-7 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
                                        data-voice-risk="never"
                                        disabled={
                                          agentBindingMutation.isPending
                                        }
                                        onClick={() => {
                                          setUnbindError(null);
                                          setPendingUnbind({
                                            agent,
                                            manifestVersion:
                                              activeVersion.manifestVersion,
                                            skillId: activeSkill.skillId,
                                            skillName: activeSkill.packageName,
                                          });
                                        }}
                                        title={t(m.unbindAction)}
                                        type="button"
                                      >
                                        <Icon icon={Delete02Icon} size={14} />
                                      </button>
                                    ) : null}
                                  </div>
                                </SettingsRow>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </SettingsGroup>
                  </div>

                  {activeVersion.manifestVersion ? (
                    <section className="min-w-0 overflow-hidden border-t border-app-border/70 pt-4">
                      <SkillContentViewer
                        allowStandalonePublish={!activeSkill.isDefault}
                        key={JSON.stringify([
                          tenantId,
                          currentActorId,
                          activeSkill.skillId,
                        ])}
                        editableAgentId={boundOwnedAgentForActiveSkill}
                        manifestVersion={activeVersion.manifestVersion}
                        onManifestPublished={(manifest) => {
                          setHubStatus(null);
                          updateHubSearchParams({
                            skill: manifest.skill_id,
                            tab: "library",
                          });
                          setSelectedVersionBySkill((current) => ({
                            ...current,
                            [manifest.skill_id]: manifest.manifest_version,
                          }));
                        }}
                        onPublished={(binding) => {
                          setHubStatus(null);
                          updateHubSearchParams({
                            skill: binding.skill.skill_id,
                            tab: "library",
                          });
                          setSelectedVersionBySkill((current) => ({
                            ...current,
                            [binding.skill.skill_id]:
                              binding.skill.manifest_version,
                          }));
                        }}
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
                        skillId={activeSkill.skillId}
                        tenantId={tenantId}
                      />
                    </section>
                  ) : null}
                </>
              ) : (
                <p className="my-auto text-center text-sm text-app-muted">
                  {t(m.selectSkillPrompt)}
                </p>
              )}
            </section>
          </div>
        )
      ) : null}

      {activeTab === "library" ? (
        <DshExtensionsSkillsSection
          existingSkillNames={catalogGroups.map((group) => group.name)}
          tenantId={tenantId}
        />
      ) : null}

      {activeTab === "agents" ? (
        <div className="flex min-w-0 flex-col gap-5">
          {allAgents.length === 0 ? (
            <p className="text-sm text-app-muted" role="status">
              {t(m.noOwnedAgents)}
            </p>
          ) : (
            <>
              <div
                aria-label={t(m.selectAgentTabsLabel)}
                className="flex min-w-0 flex-wrap items-center gap-2"
                role="group"
              >
                {allAgents.map((agent) => {
                  const selected = effectiveAgentId === agent.actor.id;
                  const runtimeType = agent.runtime?.placement?.runtime_type;
                  return (
                    <button
                      aria-pressed={selected}
                      className={`inline-flex min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        selected
                          ? "border-app-border-strong bg-app-selected text-app-ink"
                          : "border-app-border bg-app-surface text-app-muted hover:text-app-ink hover:bg-app-hover/70"
                      }`}
                      key={agent.actor.id}
                      onClick={() =>
                        updateHubSearchParams({
                          agent: agent.actor.id,
                          tab: "agents",
                        })
                      }
                      type="button"
                    >
                      <ActorAvatar
                        actorId={agent.actor.id}
                        kind="agent"
                        name={agent.actor.display_name}
                        size="xs"
                      />
                      <span className="min-w-0 max-w-36 truncate">
                        {agent.actor.display_name}
                      </span>
                      {runtimeType ? (
                        <span className="max-w-full shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-app-muted">
                          {formatLocalSkillRuntimeLabel(runtimeType)}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              {effectiveAgentId ? (
                <div className="min-w-0 overflow-hidden rounded-2xl bg-app-surface p-5 shadow-outline">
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
        <div className="min-w-0 overflow-hidden rounded-2xl bg-app-surface p-5 shadow-outline">
          <LocalSkillsPanel tenantId={tenantId} />
        </div>
      ) : null}

      {uploadDialogMode ? (
        <SkillUploadDialog
          agents={ownedAgents}
          initialMode={uploadDialogMode}
          onClose={() => setUploadDialogMode(null)}
          onManifestPublished={(manifest, meta) => {
            setHubStatus(
              t(m.uploadLibrarySuccess, {
                name: meta?.name || manifest.package_name || manifest.name,
              }),
            );
            updateHubSearchParams({
              skill: manifest.skill_id,
              tab: "library",
            });
            setSelectedVersionBySkill((current) => ({
              ...current,
              [manifest.skill_id]: manifest.manifest_version,
            }));
          }}
          tenantId={tenantId}
        />
      ) : null}

      {pendingSkillDelete ? (
        <ConfirmDialog
          confirmLabel={t(m.deleteSkillConfirmAction)}
          confirmTone="danger"
          description={
            pendingSkillDelete.boundAgentCount > 0
              ? t(m.deleteSkillConfirmDescriptionBound, {
                  count: pendingSkillDelete.boundAgentCount,
                  name: pendingSkillDelete.packageName,
                })
              : t(m.deleteSkillConfirmDescriptionUnbound, {
                  name: pendingSkillDelete.packageName,
                })
          }
          error={deleteSkillError}
          onCancel={() => {
            if (!deleteSkillMutation.isPending) {
              setDeleteSkillError(null);
              setPendingSkillDelete(null);
            }
          }}
          onConfirm={() => {
            if (deleteSkillMutation.isPending) return;
            deleteSkillMutation.mutate(pendingSkillDelete);
          }}
          pending={deleteSkillMutation.isPending}
          title={t(m.deleteSkillConfirmTitle, {
            name: pendingSkillDelete.packageName,
          })}
        />
      ) : null}

      {pendingUnbind ? (
        <ConfirmDialog
          confirmLabel={t(m.unbindAction)}
          confirmTone="danger"
          description={t(m.unbindFromAgentConfirmDescription, {
            agent: pendingUnbind.agent.actor.display_name,
          })}
          error={unbindError}
          onCancel={() => {
            setUnbindError(null);
            setPendingUnbind(null);
          }}
          onConfirm={() =>
            handleAgentBindingMutation({
              action: "unbind",
              agent: pendingUnbind.agent,
              manifestVersion: pendingUnbind.manifestVersion,
              skillId: pendingUnbind.skillId,
            })
          }
          pending={agentBindingMutation.isPending}
          title={t(m.unbindFromAgentConfirmTitle, {
            agent: pendingUnbind.agent.actor.display_name,
            skill: pendingUnbind.skillName,
          })}
        />
      ) : null}
    </div>
  );
}
