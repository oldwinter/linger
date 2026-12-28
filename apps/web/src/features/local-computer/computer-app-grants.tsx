import { LaptopIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  computerAppGrantsQueryKey,
  computerAppGrantsQueryOptions,
  revokeComputerAppGrant,
} from "./app-grants-api";
import { ComputerRow, RowMark } from "./computer-row";
import { computersMessages } from "./computers.messages";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeAppGrants<
  T extends {
    id: string;
    app_name: string;
    bundle_id: string;
    agent_display_name: string;
  },
>(raw: unknown): T[] {
  if (!Array.isArray(raw)) return [];
  const normalized: T[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) continue;
    const bundleId =
      typeof entry.bundle_id === "string" ? entry.bundle_id.trim() : "";
    const appName =
      typeof entry.app_name === "string" && entry.app_name.trim()
        ? entry.app_name.trim()
        : bundleId || id;
    const agentDisplayName =
      typeof entry.agent_display_name === "string"
        ? entry.agent_display_name.trim()
        : "";
    normalized.push({
      ...(entry as T),
      agent_display_name: agentDisplayName,
      app_name: appName,
      bundle_id: bundleId,
      id,
    });
  }
  return normalized;
}

/** Persistent per-app desktop grants on one Local Computer, with Revoke actions. */
export function ComputerAppGrants({
  computerId,
  tenantId,
}: {
  computerId: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const revokePendingRef = useRef(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const grants = useQuery(
    computerAppGrantsQueryOptions(client, tenantId, computerId),
  );
  type AppGrantItem = NonNullable<typeof grants.data>["items"][number];
  const [pendingRevokeGrant, setPendingRevokeGrant] =
    useState<AppGrantItem | null>(null);

  useEffect(() => {
    return () => {
      revokePendingRef.current = false;
    };
  }, []);

  const revokeMutation = useMutation({
    mutationFn: (grantId: string) =>
      revokeComputerAppGrant(client, tenantId, computerId, grantId),
    onMutate: (grantId) => {
      setRevokingId(grantId);
    },
    onSuccess: () => {
      setPendingRevokeGrant(null);
    },
    onSettled: async () => {
      revokePendingRef.current = false;
      setRevokingId(null);
      await queryClient.invalidateQueries({
        queryKey: computerAppGrantsQueryKey(tenantId, computerId),
      });
    },
  });

  const items = normalizeAppGrants<AppGrantItem>(grants.data?.items);
  // Nothing granted yet is nothing to show; the Access list just omits it.
  if (items.length === 0 && !grants.isError && !revokeMutation.isError) {
    return null;
  }

  return (
    <div className="divide-inset" ref={containerRef}>
      <div className="px-4 py-2.5">
        <h4 className="text-xs font-medium text-muted-foreground">
          {t(computersMessages.allowedDesktopApps)}
        </h4>
        {grants.isError ? (
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <p className="text-xs text-app-danger" role="alert">
              {t(computersMessages.loadAppGrantsError)}
            </p>
            <Button
              disabled={grants.isFetching}
              onClick={() => void grants.refetch()}
              size="compact"
              tone="ghost"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : null}
        {revokeMutation.isError && !pendingRevokeGrant ? (
          <p className="mt-1 text-xs text-app-danger" role="alert">
            {t(computersMessages.revokeAppGrantError)}
          </p>
        ) : null}
      </div>
      {items.map((grant) => {
        const pending = revokingId === grant.id && revokeMutation.isPending;
        const subtitle = grant.agent_display_name
          ? t(computersMessages.allowedForAgent, {
              agent: grant.agent_display_name,
              bundleId: grant.bundle_id,
            })
          : grant.bundle_id;
        return (
          <ComputerRow
            action={
              <Button
                data-voice-risk="confirm"
                disabled={pending}
                onClick={() => {
                  if (revokePendingRef.current || revokeMutation.isPending) {
                    return;
                  }
                  revokeMutation.reset();
                  setPendingRevokeGrant(grant);
                }}
                size="compact"
                tone="ghost"
              >
                {pending
                  ? t(computersMessages.revoking)
                  : t(computersMessages.revoke)}
              </Button>
            }
            key={grant.id}
            mark={
              <RowMark>
                <Icon icon={LaptopIcon} size={20} />
              </RowMark>
            }
            subtitle={subtitle}
            title={grant.app_name}
          />
        );
      })}
      {pendingRevokeGrant ? (
        <ConfirmDialog
          confirmLabel={t(computersMessages.revokeAppGrantConfirmAction)}
          confirmTone="danger"
          description={
            pendingRevokeGrant.agent_display_name
              ? t(computersMessages.revokeAppGrantConfirmDescription, {
                  agent: pendingRevokeGrant.agent_display_name,
                  app: pendingRevokeGrant.app_name,
                })
              : t(computersMessages.revokeAppGrantConfirmDescriptionGeneric, {
                  app: pendingRevokeGrant.app_name,
                })
          }
          error={
            revokeMutation.isError
              ? t(computersMessages.revokeAppGrantError)
              : null
          }
          onCancel={() => {
            if (revokePendingRef.current || revokeMutation.isPending) return;
            revokeMutation.reset();
            setPendingRevokeGrant(null);
          }}
          onConfirm={() => {
            if (revokePendingRef.current || revokeMutation.isPending) return;
            revokePendingRef.current = true;
            try {
              revokeMutation.mutate(pendingRevokeGrant.id);
            } catch (error) {
              revokePendingRef.current = false;
              throw error;
            }
          }}
          pending={revokeMutation.isPending}
          returnFocusTo={() =>
            containerRef.current?.querySelector<HTMLElement>(
              "button:not([disabled])",
            ) ?? null
          }
          title={t(computersMessages.revokeAppGrantConfirmTitle, {
            app: pendingRevokeGrant.app_name,
          })}
        />
      ) : null}
    </div>
  );
}
