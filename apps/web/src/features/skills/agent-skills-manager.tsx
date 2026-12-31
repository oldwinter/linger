import "@/app/library-surface.css";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  Cancel01Icon,
  Delete02Icon,
  FileCodeIcon,
  LaptopIcon,
  LinkSquare02Icon,
  PencilEdit02Icon,
  PlayIcon,
  PlusSignIcon,
  Search01Icon,
  Settings01Icon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button, buttonClassName } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  SettingsGroup,
  SettingsGroupAction,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import {
  teamHubIdentityQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubSkillManifest } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  formatLocalSkillSourceLabel,
  LocalSkillsPanel,
  useLocalInheritedSkillsSummary,
} from "./local-skills-panel";
import { SkillContentViewer } from "./skill-content-viewer";
import {
  isSkillFilterActive,
  matchesSkillFilter,
  parseSkillFilterQuery,
} from "./skill-filter";
import {
  formatLocalSkillRuntimeLabel,
  isLocalSkillRuntime,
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
import {
  isPlainObject,
  nonEmptyString,
  normalizeSkillManifests,
  normalizeTenantAgents,
  parseAgentBindingsSnapshot,
  safeString,
} from "./skills-settings-resilience";
import { localSkillsA11yMessages as lx } from "./local-skills-a11y.messages";
import { skillsMessages as m } from "./skills.messages";
import { rehearsalMessages as r } from "./rehearsal/rehearsal.messages";

type BuiltinSkillDomain =
  | "documents"
  | "personal"
  | "collaboration"
  | "tools"
  | "other";

const BUILTIN_DOMAIN_ORDER: readonly BuiltinSkillDomain[] = [
  "documents",
  "personal",
  "collaboration",
  "tools",
  "other",
];

/** Structured domain mapping keyed by canonical catalog skill_id (never prose matching). */
const BUILTIN_SKILL_DOMAINS: Readonly<Record<string, BuiltinSkillDomain>> = {
  simplexai_artifact: "documents",
  simplexai_builtin_docx: "documents",
  simplexai_builtin_pdf: "documents",
  simplexai_builtin_pptx: "documents",
  simplexai_builtin_xlsx: "documents",
  simplexai_canvas: "documents",
  simplexai_chat_card: "documents",
  simplexai_media_generation: "documents",
  simplexai_slide_deck: "documents",
  simplexai_collaborate: "collaboration",
  simplexai_create_meeting_minutes: "collaboration",
  simplexai_crew_advisor: "collaboration",
  simplexai_teamhub_files: "collaboration",
  simplexai_annual_weight_scale: "personal",
  simplexai_magi_reading_club: "personal",
  simplexai_personal_profile: "personal",
  simplexai_proactive_response: "personal",
  simplexai_sunday_folding_zine: "personal",
  simplexai_builtin_skill_installer: "tools",
  simplexai_herdr: "tools",
  simplexai_herdr_core: "tools",
  simplexai_humanlike_browse: "tools",
};

function summarizeBuiltinDomains(
  skills: ReadonlyArray<{ readonly skill_id: string }>,
  t: Translate,
): string {
  const counts: Record<BuiltinSkillDomain, number> = {
    collaboration: 0,
    documents: 0,
    other: 0,
    personal: 0,
    tools: 0,
  };
  for (const skill of skills) {
    const domain = BUILTIN_SKILL_DOMAINS[skill.skill_id] ?? "other";
    counts[domain] += 1;
  }
  const recognizedTotal =
    counts.documents + counts.personal + counts.collaboration + counts.tools;
  if (recognizedTotal === 0) {
    return t(m.builtinSkillsSummary, { count: skills.length });
  }
  const parts: string[] = [];
  for (const domain of BUILTIN_DOMAIN_ORDER) {
    const count = counts[domain];
    if (count === 0) continue;
    switch (domain) {
      case "documents":
        parts.push(t(m.builtinDomainDocuments, { count }));
        break;
      case "personal":
        parts.push(t(m.builtinDomainPersonal, { count }));
        break;
      case "collaboration":
        parts.push(t(m.builtinDomainCollaboration, { count }));
        break;
      case "tools":
        parts.push(t(m.builtinDomainTools, { count }));
        break;
      case "other":
        parts.push(t(m.builtinDomainOther, { count }));
        break;
    }
  }
  return parts.join(" · ");
}

function hasConfigSchemaProperties(
  schema: Record<string, unknown> | undefined,
): boolean {
  if (!schema || typeof schema !== "object") return false;
  const props = schema.properties;
  return Boolean(
    props && typeof props === "object" && Object.keys(props).length > 0,
  );
}

interface InspectedSkillModal {
  readonly initialAction: "view" | "edit" | "rehearse";
  readonly isDefault: boolean;
  readonly manifestVersion: string;
  readonly name: string;
  readonly skillId: string;
}

interface PendingUnbindState {
  readonly displayName: string;
  readonly skillId: string;
}

interface EditingConfigState {
  readonly displayName: string;
  readonly skillId: string;
}

interface AgentSkillsManagerProps {
  readonly agentId: string;
  readonly compact?: boolean;
  readonly showHubLink?: boolean;
  readonly tenantId: string;
}

/**
 * Town-aligned Skills manager for one Agent: single-row filter + Add menu + Skills Hub
 * deep link, SettingsGroup sections for Custom, Inherited Local, and collapsed Built-in
 * Skills, plus wide ModalDialog detail/preview/editor, searchable Library picker, and
 * ConfirmDialog removal guard.
 */
export function AgentSkillsManager(props: AgentSkillsManagerProps) {
  return (
    <ScopedAgentSkillsManager
      key={JSON.stringify([props.tenantId, props.agentId])}
      {...props}
    />
  );
}

function ScopedAgentSkillsManager({
  agentId,
  compact: _compact = false,
  showHubLink = true,
  tenantId,
}: AgentSkillsManagerProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const bindingsQuery = useQuery(
    agentSkillBindingsQueryOptions(client, tenantId, agentId),
  );
  const manifestsQuery = useQuery(skillManifestsQueryOptions(client, tenantId));

  const [filterQuery, setFilterQuery] = useState("");
  const [uploadDialogMode, setUploadDialogMode] =
    useState<SkillUploadDialogMode | null>(null);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [librarySearchQuery, setLibrarySearchQuery] = useState("");
  const [inspectedSkill, setInspectedSkill] =
    useState<InspectedSkillModal | null>(null);
  const [editingConfig, setEditingConfig] = useState<EditingConfigState | null>(
    null,
  );
  const [configDraft, setConfigDraft] = useState("{}");
  const [configError, setConfigError] = useState<string | null>(null);
  const [pendingUnbind, setPendingUnbind] = useState<PendingUnbindState | null>(
    null,
  );
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [showLocalSection, setShowLocalSection] = useState(false);
  const [showBuiltinSection, setShowBuiltinSection] = useState(false);

  const currentActorId = Array.isArray(identityQuery.data?.actors)
    ? identityQuery.data.actors.find((actor) => actor?.tenant_id === tenantId)
        ?.id
    : undefined;
  const agents = useMemo(
    () => normalizeTenantAgents(agentsQuery.data?.items),
    [agentsQuery.data?.items],
  );
  const agent = agents.find((item) => item.actor.id === agentId);
  const canEdit = Boolean(
    !agent?.created_by?.id ||
    !currentActorId ||
    agent.created_by.id === currentActorId,
  );

  const placement = agent?.runtime?.placement;
  const localPlacement = useMemo(
    () =>
      placement?.type === "local" &&
      placement.computer_id &&
      placement.runtime_type &&
      isLocalSkillRuntime(placement.runtime_type)
        ? {
            computerId: placement.computer_id,
            runtimeType: placement.runtime_type,
          }
        : null,
    [placement],
  );

  const {
    computer: localComputer,
    computersPending: localComputersPending,
    isOnline: isLocalComputerOnline,
    items: localScannedItems,
    scanError: localScanError,
    scanPending: localScanPending,
    scanSuccess: localScanSuccess,
  } = useLocalInheritedSkillsSummary(tenantId, localPlacement);

  const allAgentSkills = useMemo(
    () =>
      Array.isArray(agent?.skill_bindings)
        ? agent.skill_bindings.flatMap((skill) => {
            if (!isPlainObject(skill)) return [];
            const skillId = nonEmptyString(skill.skill_id);
            if (!skillId) return [];
            return [
              {
                ...skill,
                description: safeString(skill.description),
                manifest_version: safeString(skill.manifest_version),
                name: nonEmptyString(skill.name) ?? skillId,
                skill_id: skillId,
              },
            ];
          })
        : [],
    [agent?.skill_bindings],
  );
  const bindingsSnapshot = useMemo(
    () => parseAgentBindingsSnapshot(bindingsQuery.data),
    [bindingsQuery.data],
  );
  const explicitBindings = useMemo(
    () =>
      Array.isArray(bindingsQuery.data?.items)
        ? bindingsQuery.data.items.filter(
            (item): item is NonNullable<typeof item> =>
              isPlainObject(item) &&
              isPlainObject(item.skill) &&
              Boolean(nonEmptyString(item.skill.skill_id)),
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
    () => normalizeSkillManifests(manifestsQuery.data),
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
        (Date.parse(manifest.created_at) || 0) >=
          (Date.parse(existing.created_at) || 0)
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
        map.set(manifest.skill_id, manifest.package_name || manifest.name);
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

  const parsedLibraryFilter = useMemo(
    () => parseSkillFilterQuery(librarySearchQuery),
    [librarySearchQuery],
  );

  const filteredLibrarySkills = useMemo(() => {
    if (!isSkillFilterActive(parsedLibraryFilter)) return bindableLibrarySkills;
    return bindableLibrarySkills.filter((manifest) =>
      matchesSkillFilter(parsedLibraryFilter, {
        fields: [manifest.name, manifest.description, manifest.access_scope],
        slashNames: [manifest.package_name || manifest.name],
      }),
    );
  }, [bindableLibrarySkills, parsedLibraryFilter]);

  const parsedFilter = useMemo(
    () => parseSkillFilterQuery(filterQuery),
    [filterQuery],
  );
  const isFiltering = isSkillFilterActive(parsedFilter);

  const filteredCustomBindings = useMemo(() => {
    if (!isFiltering) return explicitBindings;
    return explicitBindings.filter((binding) => {
      const skillId = binding.skill.skill_id;
      const version = binding.skill.manifest_version;
      const manifest = manifestsBySkillVersion.get(
        `${skillId}\u0000${version}`,
      );
      const displayName =
        manifest?.package_name ??
        manifest?.name ??
        namesBySkillId.get(skillId) ??
        skillId;
      return matchesSkillFilter(parsedFilter, {
        fields: [
          manifest?.package_name,
          manifest?.name,
          namesBySkillId.get(skillId),
          manifest?.description,
          manifest?.access_scope,
          skillId,
        ],
        slashNames: [displayName],
      });
    });
  }, [
    explicitBindings,
    isFiltering,
    manifestsBySkillVersion,
    namesBySkillId,
    parsedFilter,
  ]);

  const filteredDefaultSkills = useMemo(() => {
    if (!isFiltering) return defaultSkills;
    return defaultSkills.filter((skill) =>
      matchesSkillFilter(parsedFilter, {
        fields: [skill.description, skill.skill_id],
        slashNames: [skill.name],
      }),
    );
  }, [defaultSkills, isFiltering, parsedFilter]);

  const matchingLocalCount = useMemo(() => {
    if (!isFiltering) return localScannedItems.length;
    const runtimeLabel = localPlacement
      ? formatLocalSkillRuntimeLabel(localPlacement.runtimeType)
      : "";
    return localScannedItems.filter((candidate) =>
      matchesSkillFilter(parsedFilter, {
        fields: [
          candidate.description,
          candidate.native_source,
          formatLocalSkillSourceLabel(candidate.native_source, t),
          localPlacement?.runtimeType,
          runtimeLabel,
        ],
        slashNames: [candidate.name],
      }),
    ).length;
  }, [isFiltering, localPlacement, localScannedItems, parsedFilter, t]);

  const builtinDomainSummary = useMemo(
    () => summarizeBuiltinDomains(defaultSkills, t),
    [defaultSkills, t],
  );

  const mutationInFlightRef = useRef(false);
  const releaseMutationLock = () => {
    mutationInFlightRef.current = false;
  };

  const toggleMutation = useMutation({
    mutationFn: async (skillId: string) => {
      const snapshot = parseAgentBindingsSnapshot(bindingsQuery.data);
      const binding = snapshot?.items.find(
        (item) => item.skill.skill_id === skillId,
      );
      if (!snapshot || !binding) throw new Error(t(m.loadSkillsFailed));
      const saved = await putAgentSkillBinding(
        client,
        tenantId,
        agentId,
        skillId,
        {
          config: isPlainObject(binding.config) ? binding.config : {},
          enabled: !binding.enabled,
          expected_binding_version: snapshot.bindingVersion,
          manifest_version: safeString(binding.skill.manifest_version),
        },
      );
      if (!isPlainObject(saved)) throw new Error(t(m.bindingActionFailed));
      return saved;
    },
    onSuccess: async () => {
      setActionError(null);
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      setActionError(formatSafeUiError(error, t(m.bindingActionFailed)));
    },
    onSettled: releaseMutationLock,
  });

  const bindFromLibraryMutation = useMutation({
    mutationFn: async (manifest: TeamHubSkillManifest) => {
      const snapshot = parseAgentBindingsSnapshot(bindingsQuery.data);
      if (!snapshot) throw new Error(t(m.loadSkillsFailed));
      const saved = await putAgentSkillBinding(
        client,
        tenantId,
        agentId,
        manifest.skill_id,
        {
          config: {},
          enabled: true,
          expected_binding_version: snapshot.bindingVersion,
          manifest_version: manifest.manifest_version,
        },
      );
      if (!isPlainObject(saved)) throw new Error(t(m.bindingActionFailed));
      return saved;
    },
    onSuccess: async () => {
      setActionError(null);
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      setActionError(formatSafeUiError(error, t(m.bindingActionFailed)));
    },
    onSettled: releaseMutationLock,
  });

  const unbindMutation = useMutation({
    mutationFn: async (skillId: string) => {
      const snapshot = parseAgentBindingsSnapshot(bindingsQuery.data);
      if (!snapshot) throw new Error(t(m.loadSkillsFailed));
      return deleteAgentSkillBinding(
        client,
        tenantId,
        agentId,
        skillId,
        snapshot.bindingVersion,
      );
    },
    onSuccess: async () => {
      setActionError(null);
      setUnbindError(null);
      setPendingUnbind(null);
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      const msg = formatSafeUiError(error, t(m.bindingActionFailed));
      setUnbindError(msg);
      setActionError(msg);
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
      const snapshot = parseAgentBindingsSnapshot(bindingsQuery.data);
      const binding = snapshot?.items.find(
        (item) => item.skill.skill_id === skillId,
      );
      if (!snapshot || !binding) throw new Error(t(m.loadSkillsFailed));
      const saved = await putAgentSkillBinding(
        client,
        tenantId,
        agentId,
        skillId,
        {
          config,
          enabled: binding.enabled,
          expected_binding_version: snapshot.bindingVersion,
          manifest_version: safeString(binding.skill.manifest_version),
        },
      );
      if (!isPlainObject(saved)) throw new Error(t(m.bindingActionFailed));
      return saved;
    },
    onSuccess: async () => {
      setConfigError(null);
      setEditingConfig(null);
      setActionStatus(t(m.configSaved));
      await invalidateSkillQueries(queryClient, tenantId, agentId);
    },
    onError: (error) => {
      setConfigError(formatSafeUiError(error, t(m.bindingActionFailed)));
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

  function openLibraryPicker() {
    setLibrarySearchQuery("");
    setLibraryPickerOpen(true);
  }

  if (bindingsQuery.isPending || agentsQuery.isPending) {
    return (
      <p className="px-3 text-xs text-app-muted" role="status">
        {t(m.loadingSkills)}
      </p>
    );
  }

  if (bindingsQuery.isError || agentsQuery.isError) {
    return (
      <div className="flex flex-col items-start gap-2 px-3" role="alert">
        <p className="text-xs text-app-danger">{t(m.loadSkillsFailed)}</p>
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

  const addMenuItems: ActionMenuItem[] = [
    {
      icon: <Icon icon={BookOpen01Icon} size={14} />,
      id: "add-from-library",
      label: t(m.addFromLibraryMenuItem),
      onSelect: () => openLibraryPicker(),
    },
    {
      icon: <Icon icon={FileCodeIcon} size={14} />,
      id: "new-skill-md",
      label: t(m.newSkillMenuItem),
      onSelect: () => setUploadDialogMode("write"),
    },
    {
      icon: <Icon icon={Upload04Icon} size={14} />,
      id: "upload-skill-package",
      label: t(m.uploadPackageMenuItem),
      onSelect: () => setUploadDialogMode("upload"),
    },
  ];

  const effectiveBuiltinExpanded = isFiltering
    ? filteredDefaultSkills.length > 0
    : showBuiltinSection;
  const effectiveLocalExpanded = isFiltering
    ? matchingLocalCount > 0
    : showLocalSection;
  const noFilterMatchesAnywhere =
    isFiltering &&
    filteredCustomBindings.length === 0 &&
    filteredDefaultSkills.length === 0 &&
    matchingLocalCount === 0;

  const inspectedBinding = inspectedSkill
    ? explicitBindings.find(
        (item) => item.skill.skill_id === inspectedSkill.skillId,
      )
    : undefined;

  const localRuntimeLabel = localPlacement
    ? formatLocalSkillRuntimeLabel(localPlacement.runtimeType)
    : "";
  const localComputerName =
    localComputer?.display_name || t(m.localComputerSelectLabel);

  return (
    <div className="flex flex-col gap-5">
      {/* Single-row Town toolbar: search + unique primary [+ Add ▾] + quiet [Skills Hub ↗] */}
      <div className="flex flex-nowrap items-center gap-1.5 px-1.5">
        <label className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-app-border bg-app-surface px-2.5 text-app-muted transition-colors hover:border-border-hover focus-within:border-foreground/60 focus-within:ring-2 focus-within:ring-ring/40">
          <Icon className="shrink-0" icon={Search01Icon} size={13} />
          <input
            aria-label={t(m.filterSkillsLabel)}
            className="w-full min-w-0 flex-1 bg-transparent text-xs leading-4 text-app-ink outline-none placeholder:text-app-placeholder"
            onChange={(event) => setFilterQuery(event.target.value)}
            placeholder={t(m.filterSkillsPlaceholder)}
            role="searchbox"
            type="text"
            value={filterQuery}
          />
          {filterQuery ? (
            <button
              aria-label={t(m.clearFilter)}
              className="flex size-5 shrink-0 items-center justify-center rounded-full text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setFilterQuery("")}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={11} />
            </button>
          ) : null}
        </label>

        {canEdit ? (
          <ActionMenu
            buttonClassName={buttonClassName({
              className: "shrink-0 whitespace-nowrap",
              size: "compact",
              tone: "primary",
            })}
            items={addMenuItems}
            label={t(m.addSkillMenuLabel)}
            placement="bottom-end"
            trigger={
              <>
                <Icon icon={PlusSignIcon} size={13} />
                <span>{t(m.addSkillMenuButton)}</span>
                <Icon icon={ArrowDown01Icon} size={12} />
              </>
            }
          />
        ) : null}

        {showHubLink ? (
          <Link
            aria-label={t(m.openFullSkillsHub)}
            className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            title={t(m.openFullSkillsHub)}
            to={`/t/${encodeURIComponent(tenantId)}/settings/skills?tab=agents&agent=${encodeURIComponent(agentId)}`}
          >
            <span>{t(m.skillsHubShortLink)}</span>
            <Icon className="shrink-0" icon={LinkSquare02Icon} size={12} />
          </Link>
        ) : null}
      </div>

      {!canEdit ? (
        <p className="px-3 text-xs text-app-muted">{t(m.readOnlyAgentHint)}</p>
      ) : null}

      {actionError ? (
        <p className="px-3 text-xs text-app-danger" role="alert">
          {actionError}
        </p>
      ) : null}
      {actionStatus ? (
        <p className="px-3 text-xs text-app-ink" role="status">
          {actionStatus}
        </p>
      ) : null}

      {noFilterMatchesAnywhere ? (
        <SettingsGroup ariaLabel={t(m.filterSkillsLabel)}>
          <div className="flex items-center justify-between gap-2 px-3.5 py-3">
            <p className="text-xs text-app-muted" role="status">
              {t(m.noMatchingSkills, { query: filterQuery.trim() })}
            </p>
            <Button
              onClick={() => setFilterQuery("")}
              size="compact"
              tone="ghost"
              type="button"
            >
              {t(m.clearFilter)}
            </Button>
          </div>
        </SettingsGroup>
      ) : null}

      {/* Section 1: Custom Skills */}
      {!isFiltering || filteredCustomBindings.length > 0 ? (
        <SettingsGroup
          action={
            canEdit && explicitBindings.length > 0 ? (
              <SettingsGroupAction onClick={openLibraryPicker}>
                {t(m.addFromLibraryShort)}
              </SettingsGroupAction>
            ) : undefined
          }
          ariaLabel={t(m.customSkillsHeading)}
          label={t(m.customSkillsHeading)}
          meta={
            isFiltering
              ? `${filteredCustomBindings.length} / ${explicitBindings.length}`
              : String(explicitBindings.length)
          }
        >
          {filteredCustomBindings.length > 0 ? (
            <ul
              aria-label={t(m.customSkillsHeading)}
              className="divide-y divide-app-border/70"
            >
              {filteredCustomBindings.map((binding) => {
                const skillId = binding.skill.skill_id;
                const version = binding.skill.manifest_version;
                const manifest = manifestsBySkillVersion.get(
                  `${skillId}\u0000${version}`,
                );
                const displayName =
                  manifest?.package_name ??
                  manifest?.name ??
                  namesBySkillId.get(skillId) ??
                  skillId;
                const configurableSchema = hasConfigSchemaProperties(
                  manifest?.config_schema,
                );
                const canRehearse = Boolean(
                  canEdit &&
                  currentActorId &&
                  agent &&
                  bindingsQuery.data &&
                  manifest?.access_scope === "owner" &&
                  manifest.file_count === 1 &&
                  manifest.availability === "active",
                );

                const versionMeta =
                  manifest?.access_scope === "platform"
                    ? t(m.platformLibraryMeta, { version })
                    : manifest?.access_scope === "tenant"
                      ? t(m.workspaceLibraryMeta, { version })
                      : `v${version}`;

                const rowMenuItems: ActionMenuItem[] = [
                  {
                    icon: <Icon icon={FileCodeIcon} size={14} />,
                    id: "inspect",
                    label: t(m.inspectSkillAction),
                    onSelect: () =>
                      setInspectedSkill({
                        initialAction: "view",
                        isDefault: false,
                        manifestVersion: version,
                        name: displayName,
                        skillId,
                      }),
                  },
                  ...(canEdit
                    ? [
                        {
                          icon: <Icon icon={PencilEdit02Icon} size={14} />,
                          id: "edit",
                          label: t(m.editSkillMd),
                          onSelect: () =>
                            setInspectedSkill({
                              initialAction: "edit",
                              isDefault: false,
                              manifestVersion: version,
                              name: displayName,
                              skillId,
                            }),
                        },
                      ]
                    : []),
                  ...(canRehearse
                    ? [
                        {
                          icon: <Icon icon={PlayIcon} size={14} />,
                          id: "rehearse",
                          label: t(r.open),
                          onSelect: () =>
                            setInspectedSkill({
                              initialAction: "rehearse",
                              isDefault: false,
                              manifestVersion: version,
                              name: displayName,
                              skillId,
                            }),
                        },
                      ]
                    : []),
                  ...(canEdit && configurableSchema
                    ? [
                        {
                          icon: <Icon icon={Settings01Icon} size={14} />,
                          id: "config",
                          label: t(m.configSkillAction),
                          onSelect: () => {
                            setConfigDraft(
                              JSON.stringify(binding.config ?? {}, null, 2),
                            );
                            setConfigError(null);
                            setEditingConfig({ displayName, skillId });
                          },
                        },
                      ]
                    : []),
                  ...(canEdit
                    ? [
                        {
                          danger: true,
                          icon: <Icon icon={Delete02Icon} size={14} />,
                          id: "remove",
                          label: t(m.removeSkillAction),
                          onSelect: () => {
                            setUnbindError(null);
                            setPendingUnbind({ displayName, skillId });
                          },
                          separatorBefore: true,
                          voiceRisk: "never" as const,
                        },
                      ]
                    : []),
                ];

                return (
                  <li key={skillId}>
                    <SettingsRow className="transition-colors hover:bg-app-hover/50">
                      <button
                        className="flex min-w-0 flex-1 flex-col rounded-md py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() =>
                          setInspectedSkill({
                            initialAction: "view",
                            isDefault: false,
                            manifestVersion: version,
                            name: displayName,
                            skillId,
                          })
                        }
                        type="button"
                      >
                        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                          <span
                            className={`max-w-full truncate font-mono text-xs font-medium ${
                              binding.enabled
                                ? "text-app-ink"
                                : "text-app-muted"
                            }`}
                          >
                            /{displayName}
                          </span>
                          <span className="shrink-0 text-[11px] tabular-nums text-app-subtle">
                            {versionMeta}
                          </span>
                          {!binding.enabled ? (
                            <span className="shrink-0 text-[11px] text-app-muted">
                              · {t(m.statusDisabled)}
                            </span>
                          ) : null}
                        </span>
                        {manifest?.description ? (
                          <span className="mt-0.5 line-clamp-1 text-xs leading-4 text-app-muted">
                            {manifest.description}
                          </span>
                        ) : null}
                      </button>

                      {canEdit ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <input
                            aria-label={t(
                              binding.enabled
                                ? m.disableSkillSwitch
                                : m.enableSkillSwitch,
                              { name: displayName },
                            )}
                            checked={binding.enabled}
                            className="agent-connector-switch"
                            disabled={isBusy}
                            onChange={() => {
                              if (!acquireMutationLock()) return;
                              toggleMutation.mutate(skillId);
                            }}
                            role="switch"
                            type="checkbox"
                          />
                          <ActionMenu
                            buttonClassName="flex size-7 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            items={rowMenuItems}
                            label={t(m.skillActionsMenuLabel, {
                              name: displayName,
                            })}
                            placement="bottom-end"
                          />
                        </div>
                      ) : (
                        <Icon
                          className="shrink-0 text-app-subtle"
                          icon={ArrowRight01Icon}
                          size={14}
                        />
                      )}
                    </SettingsRow>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3">
              <p className="text-xs text-app-muted" role="status">
                {t(m.noCustomSkillsBound)}
              </p>
              {canEdit ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    onClick={openLibraryPicker}
                    size="compact"
                    tone="subtle"
                    type="button"
                  >
                    <Icon icon={BookOpen01Icon} size={13} />
                    {t(m.addFromLibraryShort)}
                  </Button>
                  <Button
                    onClick={() => setUploadDialogMode("write")}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    <Icon icon={PlusSignIcon} size={13} />
                    {t(m.newSkillButton)}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </SettingsGroup>
      ) : null}

      {/* Section 2: Inherited Local Skills (read-only) */}
      {localPlacement && (!isFiltering || matchingLocalCount > 0) ? (
        <SettingsGroup
          ariaLabel={`${t(m.localSkillsShortHeading)} · ${localRuntimeLabel}`}
          label={`${t(m.localSkillsShortHeading)} · ${localRuntimeLabel}`}
          meta={
            isLocalComputerOnline && localScanSuccess
              ? isFiltering
                ? `${matchingLocalCount} / ${localScannedItems.length}`
                : String(localScannedItems.length)
              : undefined
          }
        >
          {!isFiltering ? (
            <button
              aria-expanded={showLocalSection}
              className="block w-full text-left transition-colors hover:bg-app-hover/60 focus-visible:bg-app-hover focus-visible:outline-none"
              onClick={() => setShowLocalSection((value) => !value)}
              type="button"
            >
              <SettingsRow icon={<Icon icon={LaptopIcon} size={16} />}>
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-xs font-medium leading-4 text-app-ink">
                    {localComputersPending
                      ? t(m.loadingSkills)
                      : !isLocalComputerOnline
                        ? t(m.localSummaryOffline, {
                            computer: localComputerName,
                          })
                        : localScanPending
                          ? t(m.scanningLocalSkills)
                          : localScanError
                            ? t(m.localSummaryUnavailable)
                            : localScannedItems.length > 0
                              ? t(m.localSummaryReady, {
                                  computer: localComputerName,
                                  count: localScannedItems.length,
                                })
                              : t(m.localSummaryEmpty, {
                                  computer: localComputerName,
                                })}
                  </span>
                </span>
                {!localComputersPending ? (
                  <span
                    className={`town-badge shrink-0 ${
                      isLocalComputerOnline
                        ? "town-badge-success"
                        : "town-badge-neutral"
                    }`}
                  >
                    {isLocalComputerOnline
                      ? t(m.localReadOnlyBadge)
                      : t(m.localOfflineBadge)}
                  </span>
                ) : null}
                <Icon
                  className={`shrink-0 text-app-subtle transition-transform duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none ${showLocalSection ? "rotate-90" : ""}`}
                  icon={ArrowRight01Icon}
                  size={14}
                />
              </SettingsRow>
            </button>
          ) : null}
          {effectiveLocalExpanded ? (
            <LocalSkillsPanel
              boundSkillIds={explicitIds}
              compact
              embedded
              externalSearchQuery={filterQuery}
              fixedComputerId={localPlacement.computerId}
              fixedRuntimeType={localPlacement.runtimeType}
              targetAgentId={canEdit ? agentId : undefined}
              targetAgentName={agent?.actor.display_name}
              tenantId={tenantId}
            />
          ) : null}
        </SettingsGroup>
      ) : null}

      {/* Section 3: Included by default (collapsed summary card by default; auto-expands on filter) */}
      {defaultSkills.length > 0 &&
      (!isFiltering || filteredDefaultSkills.length > 0) ? (
        <SettingsGroup
          action={
            !isFiltering ? (
              <SettingsGroupAction
                aria-expanded={showBuiltinSection}
                onClick={() => setShowBuiltinSection((value) => !value)}
              >
                <span>
                  {t(showBuiltinSection ? m.collapseSection : m.expandSection)}
                </span>
                <Icon
                  className={`transition-transform duration-(--app-micro-duration) ease-(--app-emphasized-curve) motion-reduce:transition-none ${showBuiltinSection ? "rotate-90" : ""}`}
                  icon={ArrowRight01Icon}
                  size={12}
                />
              </SettingsGroupAction>
            ) : undefined
          }
          ariaLabel={t(m.builtinSkillsHeading)}
          label={t(m.builtinSkillsHeading)}
          meta={
            isFiltering
              ? `${filteredDefaultSkills.length} / ${defaultSkills.length}`
              : defaultSkills.length
          }
        >
          {effectiveBuiltinExpanded ? (
            <ul
              aria-label={t(m.builtinSkillsHeading)}
              className="divide-y divide-app-border/70"
            >
              {filteredDefaultSkills.map((skill) => (
                <li key={skill.skill_id}>
                  <button
                    className="block w-full text-left transition-colors hover:bg-app-hover/60 focus-visible:bg-app-hover focus-visible:outline-none"
                    onClick={() =>
                      setInspectedSkill({
                        initialAction: "view",
                        isDefault: true,
                        manifestVersion: skill.manifest_version,
                        name: skill.name,
                        skillId: skill.skill_id,
                      })
                    }
                    type="button"
                  >
                    <SettingsRow>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-mono text-xs font-medium text-app-ink">
                          /{skill.name}
                        </span>
                        {skill.description ? (
                          <span className="mt-0.5 line-clamp-1 text-xs leading-4 text-app-muted">
                            {skill.description}
                          </span>
                        ) : null}
                      </span>
                      <Icon
                        className="shrink-0 text-app-subtle"
                        icon={ArrowRight01Icon}
                        size={14}
                      />
                    </SettingsRow>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <button
              aria-expanded={false}
              className="block w-full text-left transition-colors hover:bg-app-hover/60 focus-visible:bg-app-hover focus-visible:outline-none"
              onClick={() => setShowBuiltinSection(true)}
              type="button"
            >
              <SettingsRow>
                <SettingsRowText
                  description={t(m.builtinCollapsedHint)}
                  title={builtinDomainSummary}
                  titleClassName="text-xs font-medium whitespace-normal leading-4"
                />
                <Icon
                  className="shrink-0 text-app-subtle"
                  icon={ArrowRight01Icon}
                  size={14}
                />
              </SettingsRow>
            </button>
          )}
        </SettingsGroup>
      ) : null}

      {/* Wide ModalDialog for Skill Preview / Source / Edit / Rehearsal */}
      {inspectedSkill ? (
        <ModalDialog
          closeOnBackdrop
          description={
            inspectedSkill.isDefault
              ? t(m.builtinModalDescription, {
                  version: inspectedSkill.manifestVersion,
                })
              : t(m.customModalDescription, {
                  version: inspectedSkill.manifestVersion,
                })
          }
          onClose={() => setInspectedSkill(null)}
          size="xl"
          title={<span className="font-mono">/{inspectedSkill.name}</span>}
        >
          <div className="px-5 py-4">
            <SkillContentViewer
              editableAgentId={
                canEdit && !inspectedSkill.isDefault ? agentId : undefined
              }
              initialEditing={inspectedSkill.initialAction === "edit"}
              initialRehearsing={inspectedSkill.initialAction === "rehearse"}
              key={`${inspectedSkill.skillId}@${inspectedSkill.manifestVersion}:${inspectedSkill.initialAction}`}
              manifestVersion={inspectedSkill.manifestVersion}
              onPublished={(nextBinding) => {
                setInspectedSkill((current) =>
                  current
                    ? {
                        ...current,
                        initialAction: "view",
                        manifestVersion: nextBinding.skill.manifest_version,
                        skillId: nextBinding.skill.skill_id,
                      }
                    : null,
                );
              }}
              rehearsal={
                currentActorId &&
                agent &&
                canEdit &&
                bindingsSnapshot &&
                inspectedBinding
                  ? {
                      actorId: currentActorId,
                      agentName: agent.actor.display_name,
                      binding: inspectedBinding,
                      revision: bindingsSnapshot.bindingVersion,
                      versions: manifests
                        .filter(
                          (v) =>
                            v.skill_id === inspectedSkill.skillId &&
                            v.file_count === 1 &&
                            v.availability === "active",
                        )
                        .map((v) => v.manifest_version),
                    }
                  : undefined
              }
              skillId={inspectedSkill.skillId}
              tenantId={tenantId}
            />
          </div>
        </ModalDialog>
      ) : null}

      {/* Searchable ModalDialog for "Add from Library" */}
      {libraryPickerOpen && canEdit ? (
        <ModalDialog
          closeOnBackdrop
          description={t(m.libraryPickerDescription)}
          onClose={() => setLibraryPickerOpen(false)}
          size="md"
          title={t(m.addFromLibraryButton)}
        >
          <div className="flex flex-col gap-3 px-5 py-4">
            <label className="flex h-9 items-center gap-2 rounded-lg border border-app-border bg-background px-3 text-app-muted transition-colors hover:border-border-hover focus-within:border-foreground/60 focus-within:ring-2 focus-within:ring-ring/40">
              <Icon className="shrink-0" icon={Search01Icon} size={14} />
              <input
                aria-label={t(m.librarySearchPlaceholder)}
                className="w-full min-w-0 flex-1 bg-transparent text-xs leading-4 text-app-ink outline-none placeholder:text-app-placeholder"
                onChange={(event) => setLibrarySearchQuery(event.target.value)}
                placeholder={t(m.librarySearchPlaceholder)}
                role="searchbox"
                type="text"
                value={librarySearchQuery}
              />
            </label>

            {bindableLibrarySkills.length === 0 ? (
              <p className="py-4 text-center text-xs text-app-muted">
                {t(m.noBindableLibrarySkills)}
              </p>
            ) : filteredLibrarySkills.length === 0 ? (
              <p className="py-4 text-center text-xs text-app-muted">
                {t(m.noMatchingLibrarySkills, {
                  query: librarySearchQuery.trim(),
                })}
              </p>
            ) : (
              <ul className="workspace-scrollbar max-h-[min(24rem,55vh)] divide-y divide-app-border/70 overflow-y-auto rounded-xl border border-app-border bg-app-surface">
                {filteredLibrarySkills.map((manifest) => {
                  const scopeLabel =
                    manifest.access_scope === "platform"
                      ? t(m.scopePlatformLibrary)
                      : manifest.access_scope === "tenant"
                        ? t(m.scopeWorkspace)
                        : t(m.scopePersonal);
                  const displayName = manifest.package_name || manifest.name;
                  return (
                    <li
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                      key={`${manifest.skill_id}@${manifest.manifest_version}`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-mono text-xs font-medium text-app-ink">
                            /{displayName}
                          </span>
                          <span className="text-[11px] tabular-nums text-app-subtle">
                            {scopeLabel} · v{manifest.manifest_version}
                          </span>
                        </div>
                        {manifest.description ? (
                          <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-app-muted">
                            {manifest.description}
                          </p>
                        ) : null}
                      </div>
                      <Button
                        aria-label={t(lx.bindSkillAction, {
                          name: displayName,
                        })}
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
                  );
                })}
              </ul>
            )}
          </div>
        </ModalDialog>
      ) : null}

      {/* ModalDialog for JSON config editor */}
      {editingConfig && canEdit ? (
        <ModalDialog
          closeDisabled={saveConfigMutation.isPending}
          closeOnBackdrop
          description={t(m.configModalDescription)}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button
                disabled={saveConfigMutation.isPending}
                onClick={() => {
                  setEditingConfig(null);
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
                      skillId: editingConfig.skillId,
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
          }
          onClose={() => {
            setEditingConfig(null);
            setConfigError(null);
          }}
          size="md"
          title={t(m.configModalTitle, { name: editingConfig.displayName })}
        >
          <div className="flex flex-col gap-2 px-5 py-4">
            <label
              className="text-xs font-medium text-app-ink"
              htmlFor="skill-json-config-editor"
            >
              {t(m.configEditorLabel)}
            </label>
            <textarea
              className="min-h-40 w-full resize-y rounded-lg border border-app-border bg-background p-3 font-mono text-xs leading-5 text-app-ink outline-none placeholder:text-app-placeholder focus-visible:ring-2 focus-visible:ring-ring"
              id="skill-json-config-editor"
              onChange={(event) => setConfigDraft(event.target.value)}
              rows={8}
              value={configDraft}
            />
            {configError ? (
              <p className="text-xs text-app-danger" role="alert">
                {configError}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}

      {/* ConfirmDialog for destructive unbind */}
      {pendingUnbind && canEdit ? (
        <ConfirmDialog
          confirmLabel={t(m.unbindAction)}
          confirmTone="danger"
          description={t(m.unbindConfirmDescription)}
          error={unbindError}
          onCancel={() => {
            setPendingUnbind(null);
            setUnbindError(null);
          }}
          onConfirm={() => {
            if (!acquireMutationLock()) return;
            unbindMutation.mutate(pendingUnbind.skillId);
          }}
          pending={unbindMutation.isPending}
          title={t(m.unbindConfirmTitle, { name: pendingUnbind.displayName })}
        />
      ) : null}

      {/* New / Upload Skill ModalDialog */}
      {uploadDialogMode ? (
        <SkillUploadDialog
          agents={agents}
          fixedAgentId={agentId}
          initialMode={uploadDialogMode}
          onClose={() => setUploadDialogMode(null)}
          onUploaded={(binding, meta) => {
            const readableName =
              meta?.name ||
              namesBySkillId.get(binding.skill.skill_id) ||
              binding.skill.skill_id;
            setActionStatus(t(m.uploadSuccess, { name: readableName }));
            setInspectedSkill({
              initialAction: "view",
              isDefault: false,
              manifestVersion: binding.skill.manifest_version,
              name: readableName,
              skillId: binding.skill.skill_id,
            });
          }}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}
