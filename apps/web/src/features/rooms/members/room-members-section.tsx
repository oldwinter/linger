import {
  InviteStatus,
  useInlineInvite,
  type InviteState,
} from "../privacy-hold-lingerx/inline-invite";
import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import {
  Cancel01Icon,
  Delete02Icon,
  PlusSignIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import {
  SettingsGroup,
  SettingsGroupAction,
} from "@/components/ui/settings-group";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { HighlightedText } from "@/features/search/search-highlight";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActor,
  TeamHubActorRef,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import {
  roomMembersQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
} from "../room-queries";
import { eligibleRoomAgents } from "../agent-admission";
import { AgentHostTag } from "../agent-computer-badge";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import { useAgentComputerDirectory } from "../use-agent-computer-directory";
import { roomSettingsMessages as m } from "../room-settings.messages";
import { roomSurfaceMessages } from "../room-surface.messages";
import { agentStatusAvatarMessages } from "./agent-status-avatar.messages";
import { ActorAvatar } from "./actor-avatar";
import { agentInfoMessages } from "./agent-info.messages";
import { availabilityLabel } from "./agent-availability-text";
import { AgentStatus, AgentStatusDot } from "./agent-status";
import { searchRoomMembers } from "./room-member-search";
import { roomMembersMarkdown } from "./room-members-markdown";

/** Long enough to read, matching the other copy actions. */
const MEMBERS_COPIED_MS = 1200;

type AgentAvailability = TeamHubTenantAgentAvailabilitySnapshot["availability"];

/** The roles TeamHub names today; any other value is shown as it was sent. */
const ROLE_LABELS: Record<string, Message<string> | undefined> = {
  owner: m.roleOwner,
  member: m.roleMember,
};

export function RoomMembersSection({
  onOpenProfile,
  roomId,
  roomName,
  tenantId,
}: {
  onOpenProfile?: (actorId: string) => void;
  roomId: string;
  /** The heading of the copied roster names the Room. */
  roomName: string;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const queryClient = useQueryClient();
  const [addOpen, setAddOpen] = useState(false);
  const invite = useInlineInvite(client.api);
  const [added, setAdded] = useState<
    Map<string, { actor: TeamHubActor; status: InviteState }>
  >(new Map());
  const [lastAddedName, setLastAddedName] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<TeamHubActorRef | null>(
    null,
  );
  const [copyState, setCopyState] = useState<"copied" | "failed">();
  const copyResetTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyResetTimer.current), []);
  const { data: identity } = useSuspenseQuery(
    teamHubIdentityQueryOptions(client),
  );
  const membersQuery = roomMembersQueryOptions(client, tenantId, roomId);
  const membersResult = useQuery(membersQuery);
  const memberItems = membersResult.data?.items ?? [];
  const membersPending = membersResult.isPending;
  const [query, setQuery] = useState("");
  // A search belongs to one look at one Room's roster; another Room starts over.
  useEffect(() => {
    setQuery("");
  }, [roomId]);
  const filtering = query.trim().length > 0;
  const search = searchRoomMembers(memberItems, query);
  const copyDisabled = membersPending || memberItems.length === 0;
  function copyMembers() {
    if (copyDisabled) return;
    window.clearTimeout(copyResetTimer.current);
    setCopyState(undefined);
    void writeClipboardText(
      roomMembersMarkdown({ members: memberItems, roomName }),
    ).then(
      () => {
        setCopyState("copied");
        copyResetTimer.current = window.setTimeout(
          () => setCopyState(undefined),
          MEMBERS_COPIED_MS,
        );
      },
      () => setCopyState("failed"),
    );
  }
  const { data: actors } = useSuspenseQuery({
    ...tenantActorsQueryOptions(client, tenantId),
    refetchOnMount: "always",
  });
  const currentActorId = identity.actors.find(
    (actor) => actor.tenant_id === tenantId,
  )?.id;
  const isOwner = memberItems.some(
    (member) => member.actor.id === currentActorId && member.role === "owner",
  );
  const agentDirectory = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    refetchOnMount: "always",
    retry: false,
  });
  const agentAvailability = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    refetchOnMount: "always",
    retry: false,
  });
  const { agentComputerByActorId } = useAgentComputerDirectory({
    agents: agentDirectory.data?.items,
    availability: agentAvailability.data?.items,
    client,
    currentActorId,
    enabled: true,
    tenantId,
  });
  const availabilityByActorId = useMemo(
    () =>
      new Map(
        (agentAvailability.data?.items ?? []).map((snapshot) => [
          snapshot.actor_id,
          snapshot.availability,
        ]),
      ),
    [agentAvailability.data?.items],
  );
  const availableActors = useMemo(() => {
    const memberIds = new Set(
      (membersResult.data?.items ?? []).map((member) => member.actor.id),
    );
    const availableHumans = actors.items.filter(
      (actor) => actor.kind === "human" && !memberIds.has(actor.id),
    );
    const availableAgents = eligibleRoomAgents({
      agents: agentDirectory.data?.items ?? [],
      roomMemberIds: memberIds,
      sponsorActorId: currentActorId,
    });
    const choices = [...availableHumans, ...availableAgents];
    return [
      ...choices,
      ...Array.from(added.values(), (entry) => entry.actor).filter(
        (actor) => !choices.some((choice) => choice.id === actor.id),
      ),
    ];
  }, [
    added,
    actors.items,
    agentDirectory.data?.items,
    currentActorId,
    membersResult.data?.items,
  ]);
  const refreshMembers = () =>
    queryClient.invalidateQueries({ queryKey: membersQuery.queryKey });

  const removeMemberInFlightRef = useRef<Set<string>>(new Set());
  const putMember = useMutation({
    mutationFn: (actorId: string) =>
      teamHubData(
        client.api.PUT("/v0/rooms/{roomId}/members/{actorId}", {
          params: { path: { roomId, actorId } },
          body: { role: "member" },
        }),
      ),
    onSuccess: refreshMembers,
    networkMode: "always",
  });
  const removeMember = useMutation({
    mutationFn: (actorId: string) =>
      teamHubDone(
        client.api.DELETE("/v0/rooms/{roomId}/members/{actorId}", {
          params: { path: { roomId, actorId } },
        }),
      ),
    onSuccess: async () => {
      await refreshMembers();
      setRemoveTarget(null);
    },
    onSettled: (_data, _error, actorId) => {
      removeMemberInFlightRef.current.delete(actorId);
    },
  });

  return (
    <>
      <SettingsGroup
        action={
          <SettingsGroupAction
            onClick={() => {
              putMember.reset();
              setAdded(new Map());
              invite.reset();
              setLastAddedName(null);
              setAddOpen(true);
            }}
          >
            <Icon icon={PlusSignIcon} size={14} />
            {t(m.addMember)}
          </SettingsGroupAction>
        }
        ariaLabel={t(m.roomMembers)}
        label={t(m.members)}
        meta={memberItems.length}
      >
        {membersPending ? (
          <p className="px-3.5 py-2 text-xs text-app-muted" role="status">
            {t(m.loadingMembers)}
          </p>
        ) : null}
        {!membersPending && memberItems.length > 0 ? (
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-muted-foreground transition-colors hover:border-border-hover focus-within:border-foreground focus-within:ring-2 focus-within:ring-ring/40">
              <Icon icon={Search01Icon} size={14} />
              <input
                aria-label={t(m.searchMembers)}
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t(m.searchMembers)}
                role="searchbox"
                type="text"
                value={query}
              />
              {query ? (
                <button
                  aria-label={t(m.clearMemberSearch)}
                  className="flex size-8 shrink-0 items-center justify-center rounded-full hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  onClick={() => setQuery("")}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              ) : null}
            </label>
            {filtering ? (
              <span
                aria-live="polite"
                className="shrink-0 text-2xs text-app-subtle"
              >
                {t(m.membersFilteredCount, {
                  count: search.count,
                  n: memberItems.length,
                })}
              </span>
            ) : null}
          </div>
        ) : null}
        {filtering && search.count === 0 ? (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
            <p className="text-xs text-app-muted">
              {t(m.noMembersMatch, { query: query.trim() })}
            </p>
            <Button
              onClick={() => setQuery("")}
              size="compact"
              tone="secondary"
            >
              {t(roomSurfaceMessages.clearSearch)}
            </Button>
          </div>
        ) : (
          search.items.map((member) => {
            const agent = agentDirectory.data?.items.find(
              (candidate) => candidate.actor.id === member.actor.id,
            );
            const agentComputer =
              member.actor.kind === "agent"
                ? agentComputerByActorId.get(member.actor.id)
                : undefined;
            const role = ROLE_LABELS[member.role];
            const status =
              member.actor.kind === "agent" && agent
                ? availabilityByActorId.get(member.actor.id)
                : undefined;
            const statusId = `room-member-status-${member.actor.id}`;
            const displayName = actorDisplayName(member.actor, t);
            return (
              <div
                className="group flex w-full items-center transition-colors duration-150 hover:bg-accent/60"
                key={member.actor.id}
              >
                <button
                  aria-describedby={status ? statusId : undefined}
                  aria-label={t(agentStatusAvatarMessages.openProfile, {
                    name: displayName,
                  })}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 py-1.5 pl-3.5 pr-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-app-focus"
                  onClick={() => onOpenProfile?.(member.actor.id)}
                  type="button"
                >
                  {/* An Agent's status is a dot on its avatar, as in the Room
                      header; its words stay available to screen readers. */}
                  <span className="relative shrink-0">
                    <ActorAvatar
                      actorId={member.actor.id}
                      kind={member.actor.kind}
                      name={member.actor.display_name}
                      size="sm"
                    />
                    {status ? (
                      <AgentStatusDot
                        availability={status}
                        className="absolute -right-0.5 -bottom-0.5"
                      />
                    ) : null}
                  </span>
                  {status ? (
                    <span className="sr-only" id={statusId}>
                      {availabilityLabel(status, t)}
                    </span>
                  ) : null}
                  {/* One line per member: the name and its tags; only a
                      non-member role is named. */}
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className="truncate text-[14px] font-medium leading-[18px]">
                      <HighlightedText query={query} text={displayName} />
                    </span>
                    {member.role !== "member" ? (
                      <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                        {role ? t(role) : member.role}
                      </span>
                    ) : null}
                    {member.actor.kind === "agent" ? (
                      <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
                        {t(agentInfoMessages.agent)}
                      </span>
                    ) : null}
                    {agentComputer ? (
                      <AgentHostTag identity={agentComputer} />
                    ) : null}
                  </span>
                </button>
                {isOwner && member.actor.id !== currentActorId ? (
                  <Button
                    data-voice-risk="never"
                    aria-label={t(m.removeMember, {
                      name: displayName,
                    })}
                    className="mr-1 opacity-70 group-hover:opacity-100"
                    onClick={() => {
                      removeMember.reset();
                      setRemoveTarget(member.actor);
                    }}
                    size="compactIcon"
                    title={t(m.removeMember, {
                      name: displayName,
                    })}
                    tone="ghost"
                  >
                    <Icon icon={Delete02Icon} size={16} />
                  </Button>
                ) : null}
              </div>
            );
          })
        )}
      </SettingsGroup>

      <div className="flex items-center justify-between gap-3 px-1.5">
        <Button
          disabled={copyDisabled}
          onClick={copyMembers}
          size="compact"
          tone="secondary"
        >
          {t(m.copyMembers)}
        </Button>
        {copyState === "copied" ? (
          <span className="text-xs leading-4 text-app-muted" role="status">
            {t(commonMessages.copied)}
          </span>
        ) : null}
        {copyState === "failed" ? (
          <span className="text-xs leading-4 text-app-danger" role="alert">
            {t(commonMessages.copyFailed)}
          </span>
        ) : null}
      </div>

      {!addOpen && putMember.error ? (
        <p className="px-3 text-sm text-app-danger" role="alert">
          {putMember.error.message}
        </p>
      ) : null}

      {addOpen ? (
        <AddMemberDialog
          added={added}
          agentComputerByActorId={agentComputerByActorId}
          agentDirectoryError={agentDirectory.isError}
          agentDirectoryLoading={agentDirectory.isPending}
          actors={availableActors}
          availabilityByActorId={availabilityByActorId}
          error={invite.error}
          pendingId={invite.busy}
          lastAddedName={lastAddedName}
          onAdd={(actor) => {
            if (added.has(actor.id)) return;
            void invite.submit(
              actor.id,
              async () => {
                const member = await putMember.mutateAsync(actor.id);
                if (member.actor.id !== actor.id) throw new Error();
                return "joined";
              },
              (status) => {
                setLastAddedName(actorDisplayName(actor, t));
                setAdded((prev) =>
                  new Map(prev).set(actor.id, { actor, status }),
                );
              },
            );
          }}
          onClose={() => {
            putMember.reset();
            setAdded(new Map());
            setLastAddedName(null);
            setAddOpen(false);
          }}
          onRetryAgentDirectory={() => void agentDirectory.refetch()}
        />
      ) : null}
      {removeTarget ? (
        <RemoveMemberDialog
          actor={removeTarget}
          error={removeMember.error?.message}
          isPending={removeMember.isPending}
          onClose={() => {
            removeMember.reset();
            setRemoveTarget(null);
          }}
          onRemove={() => {
            if (removeMemberInFlightRef.current.has(removeTarget.id)) return;
            removeMemberInFlightRef.current.add(removeTarget.id);
            removeMember.mutate(removeTarget.id);
          }}
        />
      ) : null}
    </>
  );
}

function RemoveMemberDialog({
  actor,
  error,
  isPending,
  onClose,
  onRemove,
}: {
  actor: TeamHubActorRef;
  error?: string;
  isPending: boolean;
  onClose: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const displayName = actorDisplayName(actor, t);
  const title = t(m.removeMemberTitle, { name: displayName });
  return (
    <ModalDialog
      description={t(m.removeMemberDescription)}
      onClose={onClose}
      size="sm"
      title={title}
      footer={
        <>
          <Button disabled={isPending} onClick={onClose}>
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            loading={isPending}
            onClick={onRemove}
            tone="danger"
          >
            {t(commonMessages.remove)}
          </Button>
        </>
      }
    >
      {actor.kind === "agent" ? (
        <p className="px-5 py-3 text-xs leading-5 text-app-muted">
          {t(helperUiMsg.removeFromCollaborationDescription, {
            name: displayName,
          })}
        </p>
      ) : null}
      {error ? (
        <p className="px-5 py-4 text-sm text-app-danger" role="alert">
          {error}
        </p>
      ) : null}
    </ModalDialog>
  );
}

function AddMemberDialog({
  added,
  agentComputerByActorId,
  agentDirectoryError,
  agentDirectoryLoading,
  actors,
  availabilityByActorId,
  error,
  pendingId,
  lastAddedName,
  onAdd,
  onClose,
  onRetryAgentDirectory,
}: {
  added: Map<string, { actor: TeamHubActor; status: InviteState }>;
  agentComputerByActorId: ReadonlyMap<string, AgentComputerIdentity>;
  agentDirectoryError: boolean;
  agentDirectoryLoading: boolean;
  actors: TeamHubActor[];
  availabilityByActorId: ReadonlyMap<string, AgentAvailability>;
  error?: string;
  pendingId?: string;
  lastAddedName: string | null;
  onAdd: (actor: TeamHubActor) => void;
  onClose: () => void;
  onRetryAgentDirectory: () => void;
}) {
  const t = useT();
  const addedCount = added.size;
  const [searchQuery, setSearchQuery] = useState("");
  const needle = searchQuery.trim().toLowerCase();
  const filteredActors = useMemo(
    () =>
      needle
        ? actors.filter((actor) =>
            actorDisplayName(actor, t).toLowerCase().includes(needle),
          )
        : actors,
    [actors, needle, t],
  );
  return (
    <ModalDialog
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <div className="min-w-0 text-xs text-muted-foreground" role="status">
            {addedCount === 1 && lastAddedName
              ? t(m.addedMember, { name: lastAddedName })
              : addedCount > 1
                ? t(m.addedMembersCount, { count: addedCount })
                : null}
          </div>
          <Button onClick={onClose} tone="primary">
            {t(commonMessages.done)}
          </Button>
        </div>
      }
      onCancel={() => {
        if (searchQuery) {
          setSearchQuery("");
          return;
        }
        onClose();
      }}
      onClose={onClose}
      size="md"
      title={t(m.addRoomMember)}
    >
      <div className="p-3">
        {actors.length > 0 ? (
          <div className="mb-3">
            <label className="flex h-9 w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-muted-foreground transition-colors hover:border-border-hover focus-within:border-foreground focus-within:ring-2 focus-within:ring-ring/40">
              <Icon icon={Search01Icon} size={14} />
              <input
                aria-label={t(m.searchAvailableMembers)}
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t(m.searchMembersPlaceholder)}
                role="searchbox"
                type="text"
                value={searchQuery}
              />
              {searchQuery ? (
                <button
                  aria-label={t(m.clearMemberSearch)}
                  className="flex size-8 shrink-0 items-center justify-center rounded-full hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  onClick={() => setSearchQuery("")}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              ) : null}
            </label>
          </div>
        ) : null}
        {agentDirectoryError ? (
          <div
            className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 p-3"
            role="alert"
          >
            <span className="text-sm text-muted-foreground">
              {t(m.agentsUnavailable)}
            </span>
            <Button
              onClick={onRetryAgentDirectory}
              size="compact"
              tone="secondary"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : null}
        {agentDirectoryLoading ? (
          <p className="mb-3 text-xs text-muted-foreground" role="status">
            {t(m.loadingAgents)}
          </p>
        ) : null}
        {error ? (
          <p
            className="mb-3 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-3 text-sm text-app-danger"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        {actors.length === 0 ? (
          <p className="p-4 text-center text-sm text-muted-foreground">
            {t(m.everyoneInSpaceAdded)}
          </p>
        ) : filteredActors.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
            <p className="text-xs text-app-muted">
              {t(m.noMembersMatch, { query: searchQuery.trim() })}
            </p>
            <Button
              onClick={() => setSearchQuery("")}
              size="compact"
              tone="secondary"
            >
              {t(roomSurfaceMessages.clearSearch)}
            </Button>
          </div>
        ) : (
          filteredActors.map((actor) => {
            const actorComputer =
              actor.kind === "agent"
                ? agentComputerByActorId.get(actor.id)
                : undefined;
            return (
              <button
                className="flex min-h-13 w-full items-center gap-3 rounded-lg px-2 text-left transition-colors duration-300 hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-app-focus disabled:opacity-50"
                data-voice-risk="never"
                disabled={Boolean(pendingId) || added.has(actor.id)}
                key={actor.id}
                onClick={() => onAdd(actor)}
                type="button"
              >
                <ActorAvatar
                  actorId={actor.id}
                  kind={actor.kind}
                  name={actor.display_name}
                  size="sm"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate text-sm font-medium">
                      <HighlightedText
                        query={searchQuery}
                        text={actorDisplayName(actor, t)}
                      />
                    </span>
                    {actorComputer ? (
                      <AgentHostTag identity={actorComputer} />
                    ) : null}
                  </span>
                  <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="truncate">
                      {t(
                        actor.kind === "human"
                          ? agentInfoMessages.human
                          : agentInfoMessages.agent,
                      )}
                    </span>
                    {availabilityByActorId.has(actor.id) ? (
                      <>
                        <span aria-hidden>·</span>
                        <AgentStatus
                          availability={availabilityByActorId.get(actor.id)!}
                          showDetails
                        />
                      </>
                    ) : null}
                  </span>
                </span>
                <InviteStatus
                  busy={pendingId === actor.id}
                  status={added.get(actor.id)?.status}
                />
              </button>
            );
          })
        )}
      </div>
    </ModalDialog>
  );
}
