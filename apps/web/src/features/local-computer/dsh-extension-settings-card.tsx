import { ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { dshSettingsMessages as m } from "./dsh-settings.messages";
import {
  localDshSettingsQueryKey,
  localDshSettingsQueryOptions,
  setLocalComputerDshSettings,
  type LocalDshSettingsView,
} from "./dsh-settings-queries";
import { RuntimeLogo } from "./runtime-logo";

// Module-level monotonic generation counter so remounting the same Computer
// (e.g. ComputersPage A -> B -> A where key={computer_id} unmounts & remounts)
// always allocates a globally unique query/mutation generation and can never
// collide with an unmounted instance's in-flight PUT rollback.
let nextDshSettingsGeneration = 0;

function allocateDshSettingsGeneration(): number {
  nextDshSettingsGeneration += 1;
  return nextDshSettingsGeneration;
}

export function DshExtensionSettingsCard({
  computerId,
  online,
  teamHubApi,
  tenantId,
}: {
  readonly computerId: string;
  readonly online: boolean;
  readonly teamHubApi: TeamHubApi;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [activeMutationGen, setActiveMutationGen] = useState<number | null>(
    null,
  );

  // Track a globally unique connection generation per mount and per
  // (tenantId, computerId, online) scope so stale in-flight GET/PUT callbacks
  // from an earlier mount or earlier connection can never write back, roll
  // back, or clear a newer mount/connection's error state.
  const scopeKey = `${tenantId}\0${computerId}\0${online ? "1" : "0"}`;
  const [scopeGen, setScopeGen] = useState(() => ({
    gen: allocateDshSettingsGeneration(),
    scopeKey,
  }));
  const connectionGen =
    scopeGen.scopeKey === scopeKey
      ? scopeGen.gen
      : allocateDshSettingsGeneration();
  if (scopeGen.scopeKey !== scopeKey) {
    setScopeGen({ gen: connectionGen, scopeKey });
  }
  const activeGenRef = useRef<number | null>(connectionGen);

  const activeQueryKey = localDshSettingsQueryKey(
    tenantId,
    computerId,
    connectionGen,
  );

  const query = useQuery({
    ...localDshSettingsQueryOptions(
      teamHubApi,
      tenantId,
      computerId,
      connectionGen,
    ),
    enabled: Boolean(tenantId && computerId && online),
  });

  useEffect(() => {
    activeGenRef.current = connectionGen;
    if (tenantId && computerId) {
      const prefixKey = localDshSettingsQueryKey(tenantId, computerId);
      if (!online) {
        // Discard cached settings on disconnect so a failed read after reconnect
        // can never re-enable the switch with a stale pre-disconnect boolean.
        queryClient.removeQueries({ queryKey: prefixKey });
      }
      setErrorMessage(null);
    }
    return () => {
      // Invalidate this generation on unmount or scope switch so any late
      // in-flight PUT callback from this mount/scope is discarded cleanly.
      activeGenRef.current = null;
    };
  }, [computerId, connectionGen, online, queryClient, tenantId]);

  const mutation = useMutation({
    mutationFn: (allowHostPlugins: boolean) =>
      setLocalComputerDshSettings(
        teamHubApi,
        tenantId,
        computerId,
        allowHostPlugins,
      ),
    onMutate: async (allowHostPlugins) => {
      const gen = connectionGen;
      const key = activeQueryKey;
      setErrorMessage(null);
      setActiveMutationGen(gen);
      await queryClient.cancelQueries({ queryKey: key });
      if (activeGenRef.current !== gen) {
        return { gen, key, previous: undefined };
      }
      const previous = queryClient.getQueryData<LocalDshSettingsView>(key);
      queryClient.setQueryData<LocalDshSettingsView>(key, {
        allow_host_plugins: allowHostPlugins,
        computer_id: computerId,
        online,
        ...(previous?.updated_at ? { updated_at: previous.updated_at } : {}),
      });
      return { gen, key, previous };
    },
    onSuccess: (updated, _vars, context) => {
      if (!context || activeGenRef.current !== context.gen) {
        return;
      }
      queryClient.setQueryData(context.key, updated);
    },
    onError: (_err, _vars, context) => {
      if (!context || activeGenRef.current !== context.gen) {
        return;
      }
      if (context.previous) {
        queryClient.setQueryData(context.key, context.previous);
      } else {
        void queryClient.invalidateQueries({ queryKey: context.key });
      }
      setErrorMessage(t(m.saveFailed));
    },
    onSettled: (_data, _err, _vars, context) => {
      if (activeGenRef.current === null) return;
      setActiveMutationGen((current) =>
        current === context?.gen ? null : current,
      );
    },
  });

  const isSaving = mutation.isPending && activeMutationGen === connectionGen;

  const confirmedValue =
    online &&
    !query.isError &&
    !query.isRefetchError &&
    query.data?.online === true &&
    typeof query.data.allow_host_plugins === "boolean"
      ? query.data.allow_host_plugins
      : undefined;
  const isOffline = !online || (!query.isError && query.data?.online === false);
  const isLoading =
    online &&
    !isOffline &&
    confirmedValue === undefined &&
    (query.isPending || query.isFetching);
  const isReadFailed =
    online && !isOffline && !isLoading && confirmedValue === undefined;
  const isConfirmed = confirmedValue !== undefined;
  const allowHostPlugins = confirmedValue ?? false;
  const disabled = !isConfirmed || isSaving;

  const statusTone = isSaving
    ? "bg-muted text-muted-foreground"
    : isOffline || isLoading
      ? "bg-muted text-muted-foreground"
      : isReadFailed
        ? "bg-(--app-status-warning-surface) text-app-warning"
        : allowHostPlugins
          ? "bg-(--app-status-warning-surface) text-app-warning"
          : "bg-(--app-status-success-surface) text-app-success";

  const statusText = isSaving
    ? t(m.statusSaving)
    : isOffline
      ? t(m.statusOffline)
      : isLoading
        ? t(m.statusLoading)
        : isReadFailed
          ? t(m.statusUnavailable)
          : allowHostPlugins
            ? t(m.statusReusing)
            : t(m.statusIsolated);

  const descriptionText = isOffline
    ? t(m.descOffline)
    : isLoading
      ? t(m.descLoading)
      : isReadFailed
        ? t(m.descUnavailable)
        : allowHostPlugins
          ? t(m.descReusing)
          : t(m.descIsolated);

  return (
    <section
      aria-label={t(m.regionLabel)}
      className="rounded-2xl border border-border bg-card px-4 py-3.5"
      data-dsh-extension-settings-card=""
    >
      <div className="flex items-start justify-between gap-3 sm:items-center">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span
            aria-hidden
            className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/40"
          >
            <RuntimeLogo active={!isOffline} size={18} type="dsh" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium text-foreground">
                {t(m.toggleLabel)}
              </h3>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
                  statusTone,
                )}
                data-dsh-extension-status=""
              >
                {statusText}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {descriptionText}
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground/85">
              {isOffline ? t(m.offlineHint) : t(m.safetyHint)}
            </p>
            {tenantId && computerId ? (
              <div className="mt-2.5">
                <Link
                  className="inline-flex items-center gap-1 rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1 text-xs font-medium text-foreground/90 transition-colors hover:bg-muted/80"
                  data-dsh-manage-extensions-link=""
                  to={`/t/${encodeURIComponent(tenantId)}/settings/tools/deepseek-extensions?computer=${encodeURIComponent(computerId)}`}
                >
                  <span>{t(m.manageExtensionsLink)}</span>
                  <Icon icon={ArrowRight01Icon} size={13} />
                </Link>
              </div>
            ) : null}
          </div>
        </div>

        <label className="mt-0.5 inline-flex shrink-0 items-center sm:mt-0">
          <input
            aria-label={t(m.toggleAria)}
            checked={allowHostPlugins}
            className="agent-connector-switch"
            data-dsh-extension-switch=""
            disabled={disabled}
            onChange={(event) => {
              mutation.mutate(event.target.checked);
            }}
            role="switch"
            type="checkbox"
          />
        </label>
      </div>

      {isReadFailed ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <FormFeedback tone="danger">{t(m.loadFailed)}</FormFeedback>
          <Button
            data-dsh-extension-retry=""
            onClick={() => void query.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(m.retryLoad)}
          </Button>
        </div>
      ) : errorMessage ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">{errorMessage}</FormFeedback>
        </div>
      ) : null}
    </section>
  );
}
