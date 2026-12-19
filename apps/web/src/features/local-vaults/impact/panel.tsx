import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { Composer } from "./composer";
import { impactMessages as m } from "./impact.messages";
import type { Citation, Scope, Target } from "./model";
import { commitDecision, type Action } from "./read";
import { scan } from "./review";
import { ReviewRow } from "./review-row";
import { Failure } from "./shared";
import { saveCitation } from "./storage";

interface PanelProps {
  tenantId: string;
  target?: Target;
  onClose: () => void;
}

export default function ImpactPanel(props: PanelProps) {
  const { client } = useTeamHubRuntime();
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const actors = Array.isArray(identity.data?.actors)
    ? identity.data.actors
    : [];
  const actor = actors.find((a) => a.tenant_id === props.tenantId);
  const t = useT();
  if (identity.isPending)
    return <p role="status">{t(commonMessages.loading)}</p>;
  if (identity.isError || !identity.data || !actor)
    return (
      <Failure error={identity.error} retry={() => void identity.refetch()} />
    );
  const scope = {
    accountId: identity.data.account.id,
    tenantId: props.tenantId,
    actorId: actor.id,
  };
  return (
    <ReviewPanel
      {...props}
      scope={scope}
      key={JSON.stringify([scope, props.target])}
    />
  );
}

function ReviewPanel({
  scope,
  target,
  onClose,
}: PanelProps & { scope: Scope }) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const review = useQuery({
    queryKey: ["vault-impact", scope, target ?? null],
    queryFn: ({ signal }) => scan(client, scope, target, signal),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: "always",
  });
  const refresh = () => {
    setError(undefined);
    setAdding(false);
    void review.refetch();
  };

  async function submit(item: Citation, action: Action) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const { signal } = controller;
      if (
        action.kind === "accept" ||
        action.kind === "undo" ||
        action.kind === "track"
      ) {
        await commitDecision(client, scope, item, action, signal);
      } else {
        const next =
          action.kind === "forget"
            ? undefined
            : action.kind === "lock"
              ? { ...item, locked: !item.locked }
              : {
                  ...item,
                  deferred:
                    action.kind === "defer" ? action.fingerprint : undefined,
                };
        await saveCitation(scope, item, next, signal);
      }
      if (action.kind === "track") setAdding(false);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause);
        setAdding(false);
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        void review.refetch();
      }
    }
  }

  const rows = review.data ?? [];
  const count = rows.filter(
    (row) =>
      row.conflict ||
      (row.error && !row.fingerprint) ||
      (row.fingerprint && row.fingerprint !== row.item.deferred),
  ).length;
  return (
    <section
      className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-3 text-sm [overflow-wrap:anywhere]"
      aria-label={t(m.overview)}
    >
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(m.privacy)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {target && !adding && review.isSuccess && (
          <Button
            size="compact"
            disabled={busy || review.isFetching}
            onClick={() => setAdding(true)}
          >
            {t(m.add)}
          </Button>
        )}
        <Button
          size="compact"
          tone="secondary"
          disabled={busy || review.isFetching}
          onClick={refresh}
        >
          {t(m.check)}
        </Button>
        <Button
          size="compact"
          tone="ghost"
          data-voice-close="true"
          onClick={onClose}
        >
          {t(
            busy || review.isFetching
              ? commonMessages.cancel
              : commonMessages.close,
          )}
        </Button>
      </div>
      {error ? <Failure error={error} retry={refresh} /> : null}
      {adding && target && review.isSuccess && (
        <Composer
          scope={scope}
          target={target}
          busy={busy}
          submit={(item, action) => void submit(item, action)}
          cancel={() => {
            setAdding(false);
            setError(undefined);
          }}
        />
      )}
      {(busy || review.isFetching) && (
        <p role="status">{t(commonMessages.loading)}</p>
      )}
      <div hidden={busy || review.isFetching} className="space-y-3">
        {review.error ? (
          <Failure error={review.error} retry={refresh} />
        ) : !rows.length ? (
          !adding && (
            <p className="text-muted-foreground">
              {t(target ? m.empty : m.emptyAll)}
            </p>
          )
        ) : (
          <>
            <p className="text-xs font-medium" role="status">
              {t(m.summary, { count, total: rows.length })}
            </p>
            {rows.map((row) => (
              <ReviewRow
                key={JSON.stringify([
                  row.item.changeId,
                  row.fingerprint,
                  row.conflict,
                ])}
                row={row}
                scope={scope}
                linked={!target}
                submit={(item, action) => void submit(item, action)}
              />
            ))}
          </>
        )}
      </div>
    </section>
  );
}
