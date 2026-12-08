import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { fieldControlClassName } from "@/components/ui/field";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { dashboardWorkItemPath } from "@/features/work-items/work-item-routes";
import { tenantWorkItemsDashboardQueryPrefix } from "@/features/work-items/work-item-queries";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { handOffCandidates } from "./hand-off";
import { roomActionsMessages as m } from "./room-actions.messages";
import {
  roomMembersQueryOptions,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
} from "./room-queries";

export function HandOffPage() {
  const t = useT();
  const { tenantId = "", roomId = "" } = useParams();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const titleId = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState("");
  const [handed, setHanded] = useState<{
    name: string;
    workItemId: string;
  } | null>(null);
  const room = useQuery(roomQueryOptions(client, tenantId, roomId));
  const members = useQuery(roomMembersQueryOptions(client, tenantId, roomId));
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const handOff = useMutation({
    mutationFn: async (actorId: string) => {
      const created = await teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/work-items", {
          params: {
            path: { tenantId },
            header: idempotencyHeader(createTeamHubIdempotencyKey()),
          },
          body: {
            assignee_actor_ids: [actorId],
            description: "",
            kind: "issue",
            origin_room_id: roomId,
            priority: "medium",
            title: title.trim(),
          },
        }),
      );
      return created.id;
    },
    onSuccess: async (workItemId, actorId) => {
      const memberItems = Array.isArray(members.data?.items)
        ? members.data.items
        : [];
      const person = memberItems.find(
        (member) => member?.actor?.id === actorId,
      );
      setHanded({
        name: person?.actor?.display_name ?? t(m.handOffFallbackAssignee),
        workItemId,
      });
      await queryClient.invalidateQueries({
        queryKey: tenantWorkItemsDashboardQueryPrefix(tenantId),
      });
    },
  });

  const ready = !room.isPending && !members.isPending && !identity.isPending;
  useEffect(() => {
    if (ready) titleRef.current?.focus();
  }, [ready]);

  if (!ready) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto bg-app-surface">
        <section className="mx-auto w-full max-w-xl px-6 py-10">
          <p role="status">{t(m.loadingRoom)}</p>
        </section>
      </div>
    );
  }

  if (room.isError || !room.data || members.isError || identity.isError) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto bg-app-surface">
        <section className="mx-auto w-full max-w-xl px-6 py-10">
          <div className="flex flex-col items-start gap-3" role="alert">
            <p className="text-sm text-destructive">{t(m.roomOpenFailed)}</p>
            <Button
              onClick={() => {
                if (room.isError) void room.refetch();
                if (members.isError) void members.refetch();
                if (identity.isError) void identity.refetch();
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        </section>
      </div>
    );
  }

  const chatPath = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`;

  if (room.data.kind === "thread") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto bg-app-surface">
        <section className="mx-auto w-full max-w-xl px-6 py-10">
          <h1 className="text-2xl text-foreground">{t(m.handOffTitle)}</h1>
          <p className="mt-3 text-sm text-muted-foreground">
            {t(m.handOffThreadNotice)}
          </p>
          <Link
            className="mt-6 inline-block text-sm text-foreground underline"
            to={`/t/${encodeURIComponent(tenantId)}/rooms`}
          >
            {t(m.backToRooms)}
          </Link>
        </section>
      </div>
    );
  }

  const identityActors = Array.isArray(identity.data?.actors)
    ? identity.data.actors
    : [];
  const currentActorId = identityActors.find(
    (actor) => actor?.tenant_id === tenantId,
  )?.id;
  const memberItems = Array.isArray(members.data?.items)
    ? members.data.items
    : [];
  const people = handOffCandidates(
    memberItems.flatMap((member) => (member?.actor ? [member.actor] : [])),
    currentActorId,
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-app-surface">
      <section className="mx-auto w-full max-w-xl px-4 py-8 sm:px-6 sm:py-10">
        <p className="truncate text-sm text-muted-foreground">
          {room.data.name}
        </p>
        <h1 className="mt-1 text-2xl text-foreground">{t(m.handOffTitle)}</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">
          {t(m.handOffDescription)}
        </p>
        {handed ? (
          <div className="mt-8">
            <p role="status">{t(m.handOffDone, { name: handed.name })}</p>
            <Link
              className="mt-4 inline-block text-sm text-foreground underline"
              to={dashboardWorkItemPath(tenantId, handed.workItemId)}
            >
              {t(m.handOffSeeDashboard)}
            </Link>
          </div>
        ) : (
          <div className="mt-8">
            <div className="ui-field">
              <label
                className="mb-1.5 block text-sm font-medium text-foreground"
                htmlFor={titleId}
              >
                {t(m.handOffJobLabel)}
              </label>
              <div className="ui-field-frame">
                <input
                  className={cn(
                    fieldControlClassName,
                    "focus:outline-none focus-visible:outline-none",
                  )}
                  id={titleId}
                  maxLength={240}
                  onChange={(event) => setTitle(event.target.value)}
                  ref={titleRef}
                  value={title}
                />
              </div>
            </div>
            {people.length === 0 ? (
              <p className="mt-6 text-sm text-muted-foreground" role="status">
                {t(m.handOffNoCandidates)}
              </p>
            ) : (
              <ul className="mt-6 flex flex-col gap-2">
                {people.map((person) => {
                  const label = t(m.handOffToPerson, {
                    name: person.display_name,
                  });
                  return (
                    <li className="min-w-0 max-w-full" key={person.id}>
                      <Button
                        className="max-w-full justify-start"
                        disabled={!title.trim() || handOff.isPending}
                        onClick={() => handOff.mutate(person.id)}
                        title={label}
                        type="button"
                      >
                        <span className="min-w-0 truncate">{label}</span>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
            {handOff.isError ? (
              <p className="mt-4 text-sm text-destructive" role="alert">
                {t(m.handOffFailed)}
              </p>
            ) : null}
          </div>
        )}
        <Link
          className="mt-8 inline-block max-w-full truncate text-sm text-muted-foreground underline"
          to={chatPath}
        >
          {t(m.backToNamedRoom, { name: room.data.name })}
        </Link>
      </section>
    </div>
  );
}
