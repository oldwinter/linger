import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  computerPermissionActionLabel,
  computerPermissionName,
  computerPermissionStateLabel,
  computerSubjectName,
  nextComputerPermissionStep,
} from "./computer-can-do";
import {
  actOnComputerPermission,
  type ComputerPermissionAction,
  computerPermissionsQueryKey,
  computerPermissionsQueryOptions,
} from "./computer-permissions-api";
import { computersMessages } from "./computers.messages";
import { localComputersQueryOptions } from "./local-computer-queries";

/** The owner asks macOS what this computer may do, then relaunches when a grant needs it. */
export function ComputerCanDoPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const computerId = requireRoomRouteParam(useParams().computerId, "Computer");
  const computers = useQuery(localComputersQueryOptions(client, tenantId));
  const permissions = useQuery(
    computerPermissionsQueryOptions(client, tenantId, computerId, true),
  );
  const computer = (
    Array.isArray(computers.data?.items) ? computers.data.items : []
  ).find((item) => item.computer_id === computerId);
  const act = useMutation({
    mutationFn: (action: ComputerPermissionAction) =>
      actOnComputerPermission(client, tenantId, computerId, action),
    onSuccess: (status) => {
      queryClient.setQueryData(
        computerPermissionsQueryKey(tenantId, computerId),
        status,
      );
    },
  });
  const name =
    computer?.display_name ?? t(computersMessages.thisComputerFallback);

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-6 pb-4">
      <header>
        <h1 className="text-2xl text-foreground">
          {t(computersMessages.whatComputerCanDo, { name })}
        </h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          {t(computersMessages.canDoIntro)}
        </p>
      </header>
      {permissions.isPending ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(computersMessages.checkingPermissions)}
        </p>
      ) : permissions.isError ? (
        <p className="text-sm text-destructive" role="alert">
          {t(computersMessages.permissionsReadError)}
        </p>
      ) : !Array.isArray(permissions.data?.subjects) ||
        permissions.data.subjects.length === 0 ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t(computersMessages.noMacPermissions)}
        </p>
      ) : (
        permissions.data.subjects.map((subject) => {
          const subjectLabel = computerSubjectName(subject.subject, t);
          const subjectPermissions = Array.isArray(subject.permissions)
            ? subject.permissions
            : [];
          return (
            <section
              aria-label={subjectLabel}
              className="flex flex-col gap-3"
              key={subject.subject}
            >
              <h2 className="text-sm text-foreground">{subjectLabel}</h2>
              <ul className="flex flex-col gap-2">
                {subjectPermissions.map((entry) => {
                  const step = nextComputerPermissionStep(
                    subject.subject,
                    entry,
                  );
                  return (
                    <li
                      className="flex items-center justify-between gap-3 rounded-2xl border border-border px-4 py-3"
                      key={entry.id}
                    >
                      <span className="text-sm text-foreground">
                        {computerPermissionName(entry.id, t)}
                        <span className="mt-1 block text-muted-foreground">
                          {computerPermissionStateLabel(entry.state, t)}
                        </span>
                      </span>
                      {step ? (
                        <Button
                          disabled={act.isPending}
                          onClick={() => act.mutate(step)}
                          type="button"
                        >
                          {computerPermissionActionLabel(step, t)}
                        </Button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })
      )}
      {act.isError ? (
        <p className="text-sm text-destructive" role="alert">
          {t(computersMessages.permissionStepFailed)}
        </p>
      ) : null}
      <Link
        className="text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        to={`/t/${encodeURIComponent(tenantId)}/settings/computers?computer=${encodeURIComponent(computerId)}`}
      >
        {t(computersMessages.backToComputer)}
      </Link>
    </div>
  );
}
